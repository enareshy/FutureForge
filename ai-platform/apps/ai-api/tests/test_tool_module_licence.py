"""Copilot tools follow the customer's module licences: not offered, not selected, not run."""

from __future__ import annotations

import asyncio

import httpx

from ai_api.application.services.enterprise_tools import (
    TOOL_BOM_EXPAND,
    TOOL_ENTERPRISE_SEARCH,
    TOOL_GRAPH_SEARCH,
    TOOL_MES_PRODUCTION,
    TOOL_PRED_RISK_LOOKUP,
    build_enterprise_tool_client,
    module_allows,
    tool_module,
)
from ai_api.config.settings import get_settings
from ai_api.security.enterprise_identity import EnterpriseIdentityClient
from ai_api.security.policies import Policy, Principal


def _principal(modules):
    return Principal(
        user_id="1",
        username="u",
        tenant_id=1,
        actor_id=1,
        permissions=frozenset({"*:*"}),
        modules=None if modules is None else frozenset(modules),
    )


def _client():
    settings = get_settings()
    calls: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        return httpx.Response(200, json={"total": 0, "items": []})

    transport = httpx.MockTransport(handler)
    return build_enterprise_tool_client(settings, Policy(settings), transport=transport), calls


def test_module_of_each_kind_of_tool():
    assert tool_module(TOOL_BOM_EXPAND) == "bom"
    assert tool_module(TOOL_MES_PRODUCTION) == "mes_core"
    assert tool_module(TOOL_PRED_RISK_LOOKUP) == "predictive_intelligence"
    assert tool_module(TOOL_ENTERPRISE_SEARCH) is None


def test_an_unrestricted_caller_may_use_every_tool():
    for name in (TOOL_BOM_EXPAND, TOOL_MES_PRODUCTION, TOOL_PRED_RISK_LOOKUP):
        assert module_allows(None, name)
        assert module_allows(_principal(None), name)


def test_a_customer_without_the_module_is_not_offered_its_tools():
    client, _ = _client()
    names = {t["name"] for t in client.describe(_principal({"pdm"}))}
    assert TOOL_BOM_EXPAND not in names
    assert TOOL_MES_PRODUCTION not in names
    assert TOOL_ENTERPRISE_SEARCH in names  # needs no module
    assert TOOL_GRAPH_SEARCH in names
    everything = {t["name"] for t in client.describe()}
    assert TOOL_BOM_EXPAND in everything


def test_a_customer_with_the_module_is_offered_it():
    client, _ = _client()
    names = {t["name"] for t in client.describe(_principal({"bom"}))}
    assert TOOL_BOM_EXPAND in names
    assert TOOL_MES_PRODUCTION not in names


def test_selection_skips_tools_of_modules_the_customer_lacks():
    client, _ = _client()
    text = "bill of materials expand structure"
    assert client.select(text, limit=8)  # something matches for an unrestricted caller
    selected = client.select(text, limit=8, principal=_principal({"change_management"}))
    assert all(tool_module(n) in (None, "change_management") for n in selected)


def test_running_a_tool_of_an_unlicensed_module_is_refused_before_any_call():
    client, calls = _client()
    outcome = asyncio.run(client.run(_principal({"pdm"}), TOOL_MES_PRODUCTION, {"query": "wip"}))
    assert outcome.status == "denied"
    assert outcome.error_class == "module_not_licensed"
    assert calls == []


def test_identity_reads_the_customers_modules_from_the_enterprise():
    features = {"pdm": True, "bom": True, "mes_core": False, "reporting": None}
    me = {"deployment": {"features": features}}
    assert EnterpriseIdentityClient._modules(me) == ("bom", "pdm")
    assert EnterpriseIdentityClient._modules({}) is None
    assert EnterpriseIdentityClient._modules({"deployment": {}}) is None
