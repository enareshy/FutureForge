"""Copilot tools over purchasing: routing, authorization, module licence, bounded summaries."""

from __future__ import annotations

import asyncio
import json

import httpx

from ai_api.application.services.enterprise_tools import (
    TOOL_PROC_CHEAPEST,
    TOOL_PROC_LATE_ORDERS,
    TOOL_PROC_ON_ORDER,
    build_enterprise_tool_client,
    module_allows,
    tool_module,
)
from ai_api.config.settings import get_settings
from ai_api.security.policies import Policy, Principal
from ai_api.security.request_token import session_token_scope

TOKEN = "proc-session"


def _principal(*permissions: str, modules=None) -> Principal:
    return Principal(
        user_id="1",
        username="buyer",
        tenant_id=1,
        actor_id=1,
        permissions=frozenset(permissions or {"*:*"}),
        modules=modules,
    )


def _handler(calls: list[httpx.Request]):
    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        path = request.url.path
        if path == "/api/v1/procurement/analytics/work-orders/WO-000021/on-order":
            return httpx.Response(
                200,
                json={
                    "work_order": "WO-000021",
                    "requisitions": [
                        {"number": "REQ-000001", "title": "Secret title", "status": "APPROVED"}
                    ],
                    "orders": [
                        {
                            "number": "PO-000001",
                            "vendor": "PV-A",
                            "status": "SENT",
                            "total_minor": 5000,
                        }
                    ],
                    "outside_processing": [
                        {
                            "order": "PO-000002",
                            "operation": "OP20",
                            "item": "SHAFT",
                            "sent": 20,
                            "at_vendor": 20,
                        }
                    ],
                    "open_lines": [
                        {
                            "order": "PO-000001",
                            "line_no": 1,
                            "item": "NUT",
                            "ordered": 10,
                            "received": 4,
                            "due": "2027-03-01",
                        }
                    ],
                },
            )
        if path == "/api/v1/procurement/orders":
            return httpx.Response(
                200,
                json={
                    "total": 12,
                    "items": [
                        {
                            "number": f"PO-{i:06d}",
                            "vendor_code": "PV-A",
                            "status": "SENT",
                            "sent_at": "2027-01-02 10:00:00",
                            "total_minor": 1000,
                            "currency": "INR",
                            "notes": "internal remark",
                        }
                        for i in range(12)
                    ],
                },
            )
        if path == "/api/v1/procurement/analytics/items/NUT/cheapest-vendors":
            return httpx.Response(
                200,
                json={
                    "item": "NUT",
                    "currency": "INR",
                    "cheapest": "PV-B",
                    "vendors": [
                        {
                            "vendor": "PV-B",
                            "usable": True,
                            "price_source": "contract",
                            "unit_price_default_minor": 800,
                            "holds": [],
                        },
                        {
                            "vendor": "PV-A",
                            "usable": False,
                            "price_source": "last order",
                            "unit_price_default_minor": 700,
                            "holds": ["blocked on the approved vendor list"],
                        },
                    ],
                },
            )
        return httpx.Response(404, json={})

    return handler


def _client(calls):
    return build_enterprise_tool_client(
        get_settings(), Policy(), transport=httpx.MockTransport(_handler(calls))
    )


def _run(client, tool, args, principal=None):
    with session_token_scope(TOKEN):
        return asyncio.run(client.run(principal or _principal(), tool, args))


def test_questions_about_what_is_on_order_late_orders_and_cheapest_vendors_pick_the_tools() -> None:
    client = _client([])
    assert TOOL_PROC_ON_ORDER in client.select("what is on order for work order WO-000021", limit=3)
    assert TOOL_PROC_LATE_ORDERS in client.select(
        "which orders are late from the supplier", limit=3
    )
    assert TOOL_PROC_CHEAPEST in client.select("who is the cheapest vendor for NUT", limit=3)


def test_on_order_goes_to_the_work_order_path_and_returns_numbers_and_statuses_only() -> None:
    calls: list[httpx.Request] = []
    outcome = _run(_client(calls), TOOL_PROC_ON_ORDER, {"work_order": "WO-000021"})
    assert outcome.status == "succeeded" and calls[0].headers["authorization"] == f"Bearer {TOKEN}"
    assert outcome.summary["orders"][0]["vendor"] == "PV-A"
    assert outcome.summary["open_lines"][0]["due"] == "2027-03-01"
    assert outcome.summary["outside_processing"][0]["at_vendor"] == 20
    assert "Secret title" not in json.dumps(outcome.summary)


def test_late_orders_are_asked_for_by_view_and_bounded_without_notes() -> None:
    calls: list[httpx.Request] = []
    outcome = _run(_client(calls), TOOL_PROC_LATE_ORDERS, {"vendor": "PV-A"})
    assert dict(calls[0].url.params) == {"view": "late", "pageSize": "10", "vendor": "PV-A"}
    assert outcome.summary["total"] == 12 and outcome.summary["returned"] == 5
    assert "internal remark" not in json.dumps(outcome.summary)


def test_cheapest_vendors_marks_the_ones_that_cannot_be_used() -> None:
    outcome = _run(_client([]), TOOL_PROC_CHEAPEST, {"item": "NUT"})
    assert outcome.summary["cheapest"] == "PV-B"
    assert [(r["vendor"], r["usable"], r["unit_price_minor"]) for r in outcome.summary["rows"]] == [
        ("PV-B", True, 800),
        ("PV-A", False, 700),
    ]
    assert outcome.summary["rows"][1]["holds"] == ["blocked on the approved vendor list"]


def test_a_caller_without_the_permission_or_the_module_never_reaches_the_enterprise() -> None:
    calls: list[httpx.Request] = []
    nobody = _principal("iam.search.global:read")
    for tool, args in (
        (TOOL_PROC_ON_ORDER, {"work_order": "x"}),
        (TOOL_PROC_LATE_ORDERS, {}),
        (TOOL_PROC_CHEAPEST, {"item": "x"}),
    ):
        outcome = _run(_client(calls), tool, args, nobody)
        assert (outcome.status, outcome.error_class) == ("denied", "authorization_denied")
        assert tool_module(tool) == "procurement"
        assert not module_allows(_principal(modules={"pdm"}), tool)
        assert module_allows(_principal(modules={"procurement"}), tool)
    assert calls == []
