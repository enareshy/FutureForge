"""Department access on the AI side: scope from the enterprise, owner recorded by the projector."""

from __future__ import annotations

import json

import httpx

from ai_api.domain.sync_projection import access_owner
from ai_api.infrastructure.db.tenant_context import current_rls_context, tenant_scope
from ai_api.security.enterprise_identity import EnterpriseIdentityClient, EnterpriseIdentityProvider


def _transport(scope_status: int = 200, scope_body: dict | None = None) -> httpx.MockTransport:
    def handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path == "/api/auth/me":
            return httpx.Response(
                200,
                json={
                    "user": {
                        "id": 7,
                        "username": "eng.lead",
                        "status": "active",
                        "tenant_id": 1,
                        "organization_id": 14,
                    },
                    "access": {"roles": []},
                },
            )
        if path.startswith("/api/authorization/effective/"):
            return httpx.Response(200, json={"permissions": [{"code": "iam.pdm.items:read"}]})
        if path == "/api/v1/access/scope":
            return httpx.Response(scope_status, json=scope_body or {})
        return httpx.Response(404)

    return httpx.MockTransport(handler)


async def _resolve(transport: httpx.MockTransport):
    client = EnterpriseIdentityClient("http://enterprise.test", transport=transport)
    return await EnterpriseIdentityProvider(client, cache_ttl_seconds=0).resolve("token")


async def test_principal_carries_the_callers_department_scope() -> None:
    scope = {
        "user_id": 7,
        "tenant_id": 1,
        "types": {
            "pdm_item": {
                "allow_all": False,
                "allow_orgs": [14, 15],
                "deny_orgs": [],
                "allow_ids": [],
                "deny_ids": [],
                "truncated": False,
            }
        },
    }
    principal = await _resolve(_transport(200, scope))
    parsed = json.loads(principal.access_scope or "{}")
    assert parsed["types"]["pdm_item"]["allow_orgs"] == [14, 15]


async def test_scope_that_cannot_be_read_fails_closed() -> None:
    principal = await _resolve(_transport(404))
    assert json.loads(principal.access_scope or "{}") == {"types": {}}, (
        "no scope means no synced records, not all of them"
    )


def test_request_scope_reaches_the_database_context() -> None:
    assert current_rls_context().access_scope == ""
    with tenant_scope(1, access_scope='{"types":{}}'):
        assert current_rls_context().access_scope == '{"types":{}}'
        assert current_rls_context().tenant_id == 1
    with tenant_scope(1):
        assert current_rls_context().access_scope == "", (
            "no scope means unscoped (workers, system identities)"
        )


def test_projector_reads_the_owner_from_snapshots() -> None:
    assert access_owner("PdmItemCreated", {"id": 5, "organization_id": 14}) == ("pdm_item", "5", 14)
    assert access_owner("BomCreated", {"id": 9, "organization_id": None}) == (
        "bom_header",
        "9",
        None,
    )
    assert access_owner("ChangeOrderApproved", {"id": 3, "organization_id": "16"}) == (
        "change_order",
        "3",
        16,
    )
    assert access_owner("QualityIssueCreated", {"id": 2}) == ("quality_issue", "2", None)
    assert access_owner("CorrectiveActionChanged", {"id": 4, "organization_id": 14}) == (
        "quality_action",
        "4",
        14,
    )
    assert access_owner("PdmRevisionCreated", {"id": 1, "organization_id": 14}) is None, (
        "revisions follow their item"
    )
    assert access_owner("PdmItemCreated", {"organization_id": 14}) is None, (
        "no id, nothing to record"
    )


def test_a_background_run_keeps_the_starters_department_scope() -> None:
    from ai_api.application.services.agent_execution_service import AgentExecutionService

    scope = '{"types":{"pdm_item":{"allow_orgs":[14]}}}'
    principal = AgentExecutionService._caller_principal(
        1, {"user_id": "7", "username": "eng.lead", "actor_id": 7, "access_scope": scope}
    )
    assert principal.access_scope == scope
    system = AgentExecutionService._caller_principal(1, {})
    assert system.access_scope is None, "a system-started run stays unscoped"
