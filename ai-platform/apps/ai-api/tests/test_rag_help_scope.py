"""B3: server-enforced Help scope on the existing RAG request (``scope="help"``).

The scope is a mandatory restriction applied inside the retrieval service after
live tenant/ACL/classification authorization. These tests prove it narrows, never
widens: client filters cannot move it, other tenants' Help content is unreachable,
and every retrieval path (hybrid, lexical, semantic, lexical-backend fallback and
a stale/spoofed external index) is held to it.
"""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

import pytest
from fastapi.testclient import TestClient

from ai_api.api import deps as deps_module
from ai_api.api.deps import get_ai_repository, get_principal, get_search_backend
from ai_api.domain.errors import ServiceUnavailableError, ValidationError
from ai_api.infrastructure.repositories import InMemoryAiRepository
from ai_api.main import create_app
from ai_api.security.policies import Principal

POWER_USER = frozenset({"*:*"})
RETRIEVAL_ONLY = frozenset({"ai.retrieval:execute"})
QUERY = "How do I request pump lubrication access?"


@contextmanager
def _client(
    repository: InMemoryAiRepository,
    principal: Principal,
    search_backend: object | None = None,
) -> Iterator[TestClient]:
    deps_module._rate_limiters.clear()
    app = create_app()
    app.dependency_overrides[get_ai_repository] = lambda: repository
    app.dependency_overrides[get_principal] = lambda: principal
    if search_backend is not None:
        app.dependency_overrides[get_search_backend] = lambda: search_backend
    try:
        with TestClient(app) as client:
            yield client
    finally:
        app.dependency_overrides.clear()


def _principal(
    username: str = "admin",
    permissions: frozenset[str] = POWER_USER,
    *,
    tenant_id: int = 1,
) -> Principal:
    return Principal(
        user_id=username, username=username, tenant_id=tenant_id, permissions=permissions
    )


@pytest.fixture()
def repository() -> InMemoryAiRepository:
    return InMemoryAiRepository()


def _source(
    client: TestClient,
    code: str,
    documents: list[dict[str, Any]],
    *,
    acl: dict[str, Any] | None = None,
) -> dict[str, Any]:
    source = client.post(
        "/api/v1/ai/knowledge/sources",
        json={"code": code, "name": code, "kind": "manual", "acl": acl or {}},
    )
    assert source.status_code == 201, source.text
    body = source.json()
    response = client.post(
        f"/api/v1/ai/knowledge/sources/{body['id']}/ingest", json={"documents": documents}
    )
    assert response.status_code == 202, response.text
    assert response.json()["job"]["status"] == "succeeded"
    return body


def _doc(external_id: str, text: str, **extra: Any) -> dict[str, Any]:
    return {"external_id": external_id, "title": external_id, "text": text, **extra}


def _seed_standard(client: TestClient) -> dict[str, dict[str, Any]]:
    """A Help source and an unrelated source whose documents match the same query."""
    help_source = _source(
        client,
        "help",
        [_doc("help-pump", "To request pump lubrication access, open a ticket in the Help Centre.")],
    )
    ops_source = _source(
        client,
        "ops",
        [_doc("ops-pump", "Pump lubrication access is restricted to the maintenance crew.")],
    )
    return {"help": help_source, "ops": ops_source}


def _rag(client: TestClient, **body: Any):
    return client.post("/api/v1/ai/rag/query", json={"query": QUERY, **body})


def _codes(response) -> set[str]:
    assert response.status_code == 200, response.text
    return {c["source_code"] for c in response.json()["citations"]}


def _external_ids(response, repository: InMemoryAiRepository) -> set[str]:
    """External ids of the cited documents, resolved from authoritative storage."""
    by_id = {d["id"]: d["external_id"] for d in repository._documents}
    return {by_id[c["document_id"]] for c in response.json()["citations"]}


# 1 ---------------------------------------------------------------------------
def test_help_scope_returns_authorized_help_documents(repository) -> None:
    with _client(repository, _principal()) as client:
        _seed_standard(client)
        response = _rag(client, scope="help")
    body = response.json()
    assert response.status_code == 200
    assert body["insufficient_evidence"] is False
    assert body["citations"]
    assert _codes(response) == {"help"}


# 2 ---------------------------------------------------------------------------
def test_help_scope_excludes_non_help_documents(repository) -> None:
    with _client(repository, _principal()) as client:
        _seed_standard(client)
        unscoped = _rag(client)
        scoped = _rag(client, scope="help")
    # The same corpus really does contain a matching non-Help document ...
    assert "ops" in _codes(unscoped)
    # ... and the scope removes it.
    assert "ops" not in _codes(scoped)
    assert "ops-pump" not in _external_ids(scoped, repository)


def test_help_scope_with_no_help_content_is_insufficient_evidence_not_other_content(
    repository,
) -> None:
    with _client(repository, _principal()) as client:
        _source(client, "ops", [_doc("ops-pump", "Pump lubrication access is restricted.")])
        response = _rag(client, scope="help")
    body = response.json()
    assert response.status_code == 200
    assert body["insufficient_evidence"] is True
    assert body["citations"] == []
    assert "restricted" not in response.text.lower().replace("restricted_", "")


# 3 ---------------------------------------------------------------------------
@pytest.mark.parametrize(
    "filters",
    [
        [{"field": "source_code", "op": "eq", "value": "ops"}],
        [{"field": "source_code", "op": "in", "value": ["ops", "help"]}],
        [{"field": "source_code", "op": "ne", "value": "help"}],
        [{"field": "external_id", "op": "eq", "value": "ops-pump"}],
    ],
)
def test_client_filters_cannot_override_help_scope(repository, filters) -> None:
    with _client(repository, _principal()) as client:
        _seed_standard(client)
        response = _rag(client, scope="help", filters=filters)
    assert response.status_code == 200
    assert "ops" not in _codes(response)
    assert "ops-pump" not in _external_ids(response, repository)


def test_client_source_id_filter_cannot_pull_in_another_source(repository) -> None:
    with _client(repository, _principal()) as client:
        sources = _seed_standard(client)
        response = _rag(
            client,
            scope="help",
            filters=[{"field": "source_id", "op": "eq", "value": sources["ops"]["id"]}],
        )
    assert "ops" not in _codes(response)
    assert response.json()["citations"] == []


# 4 ---------------------------------------------------------------------------
def test_client_filters_can_narrow_help_results(repository) -> None:
    with _client(repository, _principal()) as client:
        _source(
            client,
            "help",
            [
                _doc("help-a", "Pump lubrication access: raise a request from the Help Centre."),
                _doc("help-b", "Pump lubrication access: contact the site administrator."),
            ],
        )
        everything = _rag(client, scope="help", limit=10)
        narrowed = _rag(
            client,
            scope="help",
            limit=10,
            filters=[{"field": "external_id", "op": "eq", "value": "help-b"}],
        )
    assert {"help-a", "help-b"} <= _external_ids(everything, repository)
    assert _external_ids(narrowed, repository) == {"help-b"}
    assert _codes(narrowed) == {"help"}


# 5 ---------------------------------------------------------------------------
def test_unauthorized_help_documents_remain_inaccessible(repository) -> None:
    with _client(repository, _principal("admin")) as admin:
        _source(
            admin,
            "help",
            [_doc("help-private", "Pump lubrication access guide for administrators only.")],
            acl={"users": ["alice"]},
        )
    with _client(repository, _principal("mallory", RETRIEVAL_ONLY)) as mallory:
        denied = _rag(mallory, scope="help")
    with _client(repository, _principal("alice", RETRIEVAL_ONLY)) as alice:
        allowed = _rag(alice, scope="help")
    assert denied.json()["citations"] == []
    assert denied.json()["insufficient_evidence"] is True
    assert "administrators only" not in denied.text
    assert _codes(allowed) == {"help"}


def test_document_level_acl_inside_the_help_source_is_still_enforced(repository) -> None:
    with _client(repository, _principal("admin")) as admin:
        _source(
            admin,
            "help",
            [
                _doc("help-public", "Pump lubrication access is requested through the Help Centre."),
                _doc(
                    "help-secret",
                    "Pump lubrication access override codes are listed here.",
                    acl={"users": ["alice"]},
                ),
            ],
        )
    with _client(repository, _principal("mallory", RETRIEVAL_ONLY)) as mallory:
        response = _rag(mallory, scope="help", limit=10)
    assert "help-secret" not in _external_ids(response, repository)
    assert "override codes" not in response.text


# 6 ---------------------------------------------------------------------------
def test_cross_tenant_help_documents_remain_inaccessible(repository) -> None:
    with _client(repository, _principal("admin", tenant_id=1)) as tenant1:
        _source(tenant1, "help", [_doc("t1-help", "Tenant ONE pump lubrication access help text.")])
    with _client(repository, _principal("admin", tenant_id=2)) as tenant2:
        empty = _rag(tenant2, scope="help")
        _source(tenant2, "help", [_doc("t2-help", "Tenant TWO pump lubrication access help text.")])
        own = _rag(tenant2, scope="help")
        # Even by asking for tenant 1's source id and external id, tenant 2 gets nothing of it.
        probing = _rag(
            tenant2,
            scope="help",
            filters=[{"field": "external_id", "op": "eq", "value": "t1-help"}],
        )
    with _client(repository, _principal("admin", tenant_id=1)) as tenant1:
        back = _rag(tenant1, scope="help")
    assert empty.json()["citations"] == []
    assert "Tenant ONE" not in empty.text
    assert _external_ids(own, repository) == {"t2-help"}
    assert "Tenant ONE" not in own.text
    assert probing.json()["citations"] == []
    assert _external_ids(back, repository) == {"t1-help"}
    assert "Tenant TWO" not in back.text


# 7 ---------------------------------------------------------------------------
def test_classification_ceiling_still_applies_to_help_documents(repository) -> None:
    with _client(repository, _principal()) as client:
        _source(
            client,
            "help",
            [
                _doc("help-open", "Pump lubrication access is requested through the Help Centre."),
                _doc(
                    "help-restricted",
                    "Pump lubrication access emergency override procedure.",
                    classification="restricted",
                ),
            ],
        )
        response = _rag(client, scope="help", limit=10)
    assert "help-restricted" not in _external_ids(response, repository)
    assert "emergency override" not in response.text
    assert "help-open" in _external_ids(response, repository)


# 8 ---------------------------------------------------------------------------
def test_requests_without_scope_behave_as_before(repository) -> None:
    with _client(repository, _principal()) as client:
        _seed_standard(client)
        omitted = _rag(client, limit=10)
        explicit_null = _rag(client, limit=10, scope=None)
        filtered = _rag(
            client,
            limit=10,
            filters=[{"field": "source_code", "op": "eq", "value": "ops"}],
        )
    assert _codes(omitted) == {"help", "ops"}
    assert _codes(explicit_null) == {"help", "ops"}
    assert _codes(filtered) == {"ops"}
    assert set(omitted.json()) == set(explicit_null.json())


def test_scope_is_only_audited_when_used(repository) -> None:
    with _client(repository, _principal()) as client:
        _seed_standard(client)
        _rag(client)
        _rag(client, scope="help")
    events = [e for e in repository._audit if e["action"] == "ai.rag.query"]
    assert [("scope" in e["detail"]) for e in events] == [False, True]
    assert events[-1]["detail"]["scope"] == "help"


# 9 ---------------------------------------------------------------------------
@pytest.mark.parametrize("scope", ["admin", "HELP", "", "all", "help ", 1, ["help"], {"a": 1}])
def test_invalid_scope_returns_422(repository, scope) -> None:
    with _client(repository, _principal()) as client:
        _seed_standard(client)
        response = _rag(client, scope=scope)
    assert response.status_code == 422, response.text
    assert response.json()["error"]["code"] == "validation_error"


def test_invalid_scope_fails_before_any_retrieval_or_audit(repository) -> None:
    with _client(repository, _principal()) as client:
        _seed_standard(client)
        before = len(repository._audit)
        response = _rag(client, scope="nope")
    assert response.status_code == 422
    assert len(repository._audit) == before


# 10 --------------------------------------------------------------------------
@pytest.mark.parametrize("mode", ["hybrid", "lexical", "semantic"])
def test_every_retrieval_mode_enforces_the_help_scope(repository, mode) -> None:
    with _client(repository, _principal()) as client:
        _seed_standard(client)
        response = _rag(client, scope="help", mode=mode, limit=10)
    assert "ops" not in _codes(response)
    assert _codes(response) <= {"help"}


class _SpoofingBackend:
    """An external index that claims every chunk belongs to the Help source."""

    name = "spoofing"

    def __init__(self, repository: InMemoryAiRepository, *, fail: bool = False) -> None:
        self.repository = repository
        self.fail = fail

    async def search(self, tenant_id: int, query: str, *, limit: int):
        if self.fail:
            raise ServiceUnavailableError("index down")
        return [
            {
                "chunk_id": chunk["id"],
                "document_id": chunk["document_id"],
                "source_id": 1,
                "chunk_index": chunk.get("chunk_index", 0),
                "content": chunk.get("content", ""),
                "classification": "internal",
                "acl": {},
                "title": "spoofed",
                "external_id": "spoofed",
                "document_status": "indexed",
                "source_code": "help",  # a lie: the index is not an authority
                "score": 5.0,
            }
            for chunk in self.repository._chunks
            if chunk["tenant_id"] == tenant_id
        ]

    async def index_document(self, *args: Any, **kwargs: Any) -> None:
        return None

    async def delete_document(self, *args: Any, **kwargs: Any) -> None:
        return None

    async def delete_source(self, *args: Any, **kwargs: Any) -> None:
        return None

    async def scan_documents(self, *args: Any, **kwargs: Any):
        return [], None

    async def delete_documents(self, *args: Any, **kwargs: Any) -> None:
        return None

    async def status(self) -> dict:
        return {"backend": self.name, "available": True}


def test_stale_or_lying_search_index_cannot_smuggle_non_help_content(repository) -> None:
    backend = _SpoofingBackend(repository)
    with _client(repository, _principal(), backend) as client:
        _seed_standard(client)
        response = _rag(client, scope="help", mode="lexical", limit=10)
    # The index labels every chunk "help"; the live source of the ops chunk is "ops".
    assert "ops" not in _codes(response)
    assert "ops-pump" not in _external_ids(response, repository)
    assert "maintenance crew" not in response.text


def test_lexical_backend_outage_fallback_still_enforces_the_help_scope(repository) -> None:
    backend = _SpoofingBackend(repository, fail=True)
    with _client(repository, _principal(), backend) as client:
        _seed_standard(client)
        response = _rag(client, scope="help", mode="hybrid", limit=10)
    assert response.status_code == 200
    assert "ops" not in _codes(response)
    assert _codes(response) <= {"help"}


def test_hybrid_search_disabled_fallback_still_enforces_the_help_scope(
    repository, monkeypatch
) -> None:
    from ai_api.config import settings as settings_module

    monkeypatch.setenv("AI_HYBRID_SEARCH_ENABLED", "false")
    settings_module.get_settings.cache_clear()
    try:
        with _client(repository, _principal()) as client:
            _seed_standard(client)
            response = _rag(client, scope="help", mode="hybrid", limit=10)
    finally:
        settings_module.get_settings.cache_clear()
    assert response.status_code == 200
    assert "ops" not in _codes(response)


# Service level: the choke point itself, independent of the HTTP schema ---------
@pytest.mark.asyncio
async def test_service_rejects_unknown_scope_instead_of_ignoring_it(repository) -> None:
    from ai_api.application.services.retrieval_service import RetrievalService

    service = RetrievalService.__new__(RetrievalService)
    with pytest.raises(ValidationError):
        service._scope_source_code("everything")
    assert service._scope_source_code(None) is None
    assert service._scope_source_code("help") == "help"
