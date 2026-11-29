"""INC-05: error responses are consistent, carry a reference and never leak internals."""

from __future__ import annotations

from fastapi.testclient import TestClient

from ai_api.api import deps as deps_module
from ai_api.api.deps import get_ai_repository, get_principal
from ai_api.domain.errors import (
    ConfigurationError,
    ConflictError,
    ProviderError,
    RateLimitError,
    ServiceUnavailableError,
    ValidationError,
)
from ai_api.infrastructure.repositories import InMemoryAiRepository
from ai_api.main import create_app
from ai_api.security.policies import Principal

POWER_USER = frozenset({"*:*"})


def _client(raising: Exception | None = None) -> TestClient:
    deps_module._rate_limiters.clear()
    app = create_app()
    repository = InMemoryAiRepository()
    app.dependency_overrides[get_ai_repository] = lambda: repository

    def principal() -> Principal:
        if raising is not None:
            raise raising
        return Principal(user_id="u", username="u", tenant_id=1, permissions=POWER_USER)

    app.dependency_overrides[get_principal] = principal
    # Return the 500 response instead of re-raising inside the test process.
    return TestClient(app, raise_server_exceptions=False)


def test_validation_errors_report_fields_but_never_echo_the_submitted_input() -> None:
    client = _client()
    response = client.post(
        "/api/v1/ai/rag/query",
        json={"query": "pump", "limit": "SUPER-SECRET-VALUE-123", "scope": "admin-token-xyz"},
    )
    assert response.status_code == 422
    body = response.json()["error"]
    assert body["code"] == "validation_error"
    assert body["request_id"]
    errors = body["details"]["errors"]
    assert {tuple(e["loc"])[-1] for e in errors} >= {"limit", "scope"}
    for item in errors:
        assert set(item) == {"loc", "msg", "type"}
    assert "SUPER-SECRET-VALUE-123" not in response.text
    assert "admin-token-xyz" not in response.text


def test_unexpected_exceptions_return_a_generic_message_and_a_reference() -> None:
    client = _client(RuntimeError("password=hunter2 host=10.0.0.5 SELECT * FROM secrets"))
    response = client.get("/api/v1/ai/knowledge/sources", headers={"x-request-id": "ref-500"})
    assert response.status_code == 500
    body = response.json()["error"]
    assert body["code"] == "internal_error"
    assert body["message"] == "Internal server error"
    assert body["request_id"] == "ref-500"
    assert response.headers["x-request-id"] == "ref-500"
    for leaked in ("hunter2", "10.0.0.5", "SELECT", "Traceback", "secrets"):
        assert leaked not in response.text


def test_server_side_domain_errors_are_scrubbed_of_upstream_detail() -> None:
    client = _client(
        ProviderError(
            "MLflow request failed",
            details={"error": "connect ECONNREFUSED http://10.1.2.3:5000", "provider": "mlflow"},
        )
    )
    response = client.get("/api/v1/ai/knowledge/sources")
    assert response.status_code == 502
    body = response.json()["error"]
    assert body["code"] == "provider_error"
    assert body["details"] == {"provider": "mlflow"}
    assert "10.1.2.3" not in response.text


def test_configuration_errors_do_not_reveal_settings() -> None:
    client = _client(
        ConfigurationError(
            "ML_TRACKING_BACKEND=mlflow requires MLFLOW_TRACKING_URI",
            details={"role_profile": "ai_app_internal"},
        )
    )
    response = client.get("/api/v1/ai/knowledge/sources")
    assert response.status_code == 500
    body = response.json()["error"]
    assert body["code"] == "configuration_error"
    assert "MLFLOW_TRACKING_URI" not in response.text
    assert "ai_app_internal" not in response.text
    assert body["details"] == {}


def test_client_errors_keep_their_message_code_status_and_details() -> None:
    cases = [
        (ValidationError("limit is invalid", details={"field": "limit"}), 422, "validation_error"),
        (ConflictError("changed during deletion", details={"document_id": 4}), 409, "conflict"),
        (RateLimitError("slow down", details={"retry_after": 7}), 429, "rate_limited"),
        (ServiceUnavailableError("search is unavailable"), 503, "service_unavailable"),
    ]
    for exc, status, code in cases:
        response = _client(exc).get("/api/v1/ai/knowledge/sources")
        assert response.status_code == status, code
        body = response.json()["error"]
        assert body["code"] == code
        assert body["message"] == exc.message
        assert body["request_id"]
        if status < 500:
            assert body["details"] == exc.details


def test_request_id_is_honoured_only_when_it_is_a_plain_token() -> None:
    client = _client()
    good = client.get("/healthz", headers={"x-request-id": "support-ref-42"})
    assert good.headers["x-request-id"] == "support-ref-42"
    for bad in ("has spaces", "x" * 200, "semi;colon", "<script>"):
        response = client.get("/healthz", headers={"x-request-id": bad})
        assert response.headers["x-request-id"] != bad
        assert len(response.headers["x-request-id"]) <= 64
