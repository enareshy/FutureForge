"""POST /sync/usage: the enterprise reads one tenant's AI use with the shared secret."""

from __future__ import annotations

import json
import time

from fastapi.testclient import TestClient
from pydantic import SecretStr

from ai_api.api.deps import get_usage_service
from ai_api.application.services.usage_service import UsageService
from ai_api.config.settings import get_settings
from ai_api.infrastructure.repositories.memory_ai_repository import InMemoryAiRepository
from ai_api.main import create_app
from ai_api.security.sync_signature import SIGNATURE_HEADER, sign

SECRET = "usage-secret"
URL = "/api/v1/ai/sync/usage"
_APP = create_app()


async def _repo() -> InMemoryAiRepository:
    repo = InMemoryAiRepository()
    await repo.record_usage(7, {"kind": "input", "quantity": 100, "unit": "tokens"})
    out = {"kind": "output", "quantity": 40, "unit": "tokens", "total_cost": 0.002}
    await repo.record_usage(7, out)
    await repo.record_usage(8, {"kind": "input", "quantity": 999, "unit": "tokens"})
    return repo


def _client(repo: InMemoryAiRepository, **overrides: object) -> TestClient:
    settings = get_settings().model_copy(
        update={"ai_sync_enabled": True, "ai_sync_secret": SecretStr(SECRET), **overrides}
    )
    _APP.dependency_overrides[get_settings] = lambda: settings
    _APP.dependency_overrides[get_usage_service] = lambda: UsageService(repository=repo)
    return TestClient(_APP)


def _post(client: TestClient, body: dict, *, secret: str = SECRET):
    raw = json.dumps(body).encode("utf-8")
    header = sign(secret, raw, int(time.time()))
    return client.post(
        URL, content=raw, headers={SIGNATURE_HEADER: header, "Content-Type": "application/json"}
    )


async def test_reports_one_tenants_use_only() -> None:
    client = _client(await _repo())
    res = _post(client, {"tenant_id": 7})
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["quantity"] == 140
    assert {k["kind"]: k["quantity"] for k in body["by_kind"]} == {"input": 100, "output": 40}
    assert _post(client, {"tenant_id": 8}).json()["quantity"] == 999


async def test_a_future_start_time_reports_nothing() -> None:
    client = _client(await _repo())
    assert _post(client, {"tenant_id": 7, "since": "2099-01-01T00:00:00Z"}).json()["quantity"] == 0


async def test_a_wrong_signature_or_a_bad_body_is_refused() -> None:
    client = _client(await _repo())
    assert _post(client, {"tenant_id": 7}, secret="not-the-secret").status_code == 401
    assert _post(client, {"tenant_id": 0}).status_code in (400, 422)
    assert _post(client, {"tenant_id": 7, "extra": 1}).status_code in (400, 422)


async def test_it_is_off_when_sync_is_not_enabled() -> None:
    client = _client(await _repo(), ai_sync_enabled=False)
    assert _post(client, {"tenant_id": 7}).status_code == 503
