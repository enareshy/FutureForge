"""One tenant's users share an allowance, so a busy tenant cannot starve the others."""

from __future__ import annotations

from collections.abc import Iterator

import pytest
from fastapi.testclient import TestClient

from ai_api.api import deps as deps_module
from ai_api.api.deps import Principal, get_principal, get_settings
from ai_api.config.settings import Settings
from ai_api.main import create_app

PATH = "/api/v1/ai/capabilities"


def _client(user: str, tenant: str, tenant_limit: int) -> Iterator[TestClient]:
    app = create_app()
    app.dependency_overrides[get_settings] = lambda: Settings(
        ai_rate_limit_per_minute=100, ai_tenant_rate_limit_per_minute=tenant_limit
    )
    app.dependency_overrides[get_principal] = lambda: Principal(
        user_id=user, username=user, tenant_id=tenant, permissions=frozenset({"*:*"})
    )
    with TestClient(app) as test_client:
        yield test_client
    app.dependency_overrides.clear()


@pytest.fixture(autouse=True)
def _fresh_limiters() -> None:
    deps_module._rate_limiters.clear()


def _call(user: str, tenant: str, tenant_limit: int) -> int:
    for client in _client(user, tenant, tenant_limit):
        return client.get(PATH).status_code
    raise AssertionError("no client")


def test_users_of_one_tenant_share_the_allowance_and_other_tenants_are_unaffected() -> None:
    assert _call("alice", "tenant-a", 2) == 200
    assert _call("bob", "tenant-a", 2) == 200
    # a third user of the same tenant is over the tenant's two a minute
    assert _call("carol", "tenant-a", 2) == 429
    assert _call("dave", "tenant-b", 2) == 200  # another tenant still has its own


def test_the_refusal_names_the_tenant_scope() -> None:
    _call("alice", "tenant-a", 1)
    for client in _client("bob", "tenant-a", 1):
        response = client.get(PATH)
    assert response.status_code == 429
    assert response.json()["error"]["details"]["scope"] == "tenant"


def test_zero_turns_the_tenant_limit_off() -> None:
    assert all(_call(f"user{i}", "tenant-a", 0) == 200 for i in range(5))
