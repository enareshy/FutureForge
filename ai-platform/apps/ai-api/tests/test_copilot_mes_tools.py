"""Copilot tools over MES: routing, authorization and bounded summaries."""

from __future__ import annotations

import asyncio
import json

import httpx

from ai_api.application.services.enterprise_tools import (
    TOOL_MES_ANALYTICS,
    TOOL_MES_PRODUCTION,
    TOOL_MES_TRACE,
    build_enterprise_tool_client,
)
from ai_api.config.settings import get_settings
from ai_api.security.policies import Policy, Principal
from ai_api.security.request_token import session_token_scope

TOKEN = "mes-session"


def _principal(*permissions: str) -> Principal:
    return Principal(
        user_id="1",
        username="planner",
        tenant_id=1,
        actor_id=1,
        permissions=frozenset(permissions or {"*:*"}),
    )


def _handler(calls: list[httpx.Request]):
    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        path = request.url.path
        if path == "/api/v1/mes-core/analytics/production":
            return httpx.Response(
                200,
                json={
                    "from": "2031-03-01T00:00:00Z",
                    "to": "2031-03-31T00:00:00Z",
                    "group_by": "machine",
                    "truncated": False,
                    "totals": {"executions": 4, "yield": 0.9, "oee": 0.61, "operator": "Asha"},
                    "groups": [
                        {"key": f"M{i}", "executions": 1, "oee": 0.5, "operator": "Asha"}
                        for i in range(9)
                    ],
                    "downtime": [{"kind": "WAITING_MATERIAL", "minutes": 20, "count": 2}],
                    "scrap": [{"reason": "burr", "quantity": 3, "count": 1}],
                },
            )
        if path == "/api/v1/mes-core/wip":
            return httpx.Response(
                200,
                json={
                    "total": 2,
                    "summary": {"orders": 2, "overdue": 1, "in_progress": 1, "working_now": 1},
                    "items": [
                        {
                            "number": "WO-000001",
                            "name": "Pump batch",
                            "status": "IN_PROGRESS",
                            "due_date": "2031-03-01",
                            "overdue": True,
                            "progress_percent": 40,
                            "current_operation": "OP20",
                            "working_now": 1,
                            "operations": [{"working": [{"operator": "Asha"}]}],
                        }
                    ],
                },
            )
        if path.startswith("/api/v1/mes-core/trace/serials/") or path.startswith(
            "/api/v1/mes-core/trace/lots/"
        ):
            return httpx.Response(
                200,
                json={
                    "type": "lot",
                    "item_number": "NUT",
                    "lot_number": "RCV-1",
                    "status": "AVAILABLE",
                    "split_from": None,
                    "backward": None,
                    "forward": [
                        {
                            "work_order": "WO-000001",
                            "quantity": 4,
                            "produced": [{"type": "serial", "serial_number": "PUMP-0001"}],
                        }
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


def test_questions_about_oee_orders_and_lots_pick_the_mes_tools() -> None:
    client = _client([])
    assert TOOL_MES_ANALYTICS in client.select("what was our OEE and scrap last month", limit=3)
    assert TOOL_MES_PRODUCTION in client.select(
        "which work orders are overdue on the floor", limit=3
    )
    assert TOOL_MES_TRACE in client.select("recall: where did lot number RCV-1 go", limit=3)


def test_analytics_asks_for_the_period_and_grouping_and_bounds_the_answer() -> None:
    calls: list[httpx.Request] = []
    outcome = _run(
        _client(calls),
        TOOL_MES_ANALYTICS,
        {"days": 9999, "group_by": "machine", "machine": "CNC-1"},
    )
    assert outcome.status == "succeeded"
    params = dict(calls[0].url.params)
    assert params["group_by"] == "machine" and params["machine"] == "CNC-1"
    assert params["from"] < params["to"]
    assert calls[0].headers["authorization"] == f"Bearer {TOKEN}"
    summary = outcome.summary
    assert summary["totals"]["oee"] == 0.61 and "operator" not in summary["totals"]
    assert summary["returned"] == 5 and summary["total"] == 9
    assert all("operator" not in row for row in summary["rows"])
    assert summary["downtime"][0]["kind"] == "WAITING_MATERIAL"
    assert summary["scrap"][0]["reason"] == "burr"
    assert "Asha" not in json.dumps(summary)


def test_a_bad_grouping_falls_back_to_day() -> None:
    calls: list[httpx.Request] = []
    _run(_client(calls), TOOL_MES_ANALYTICS, {"group_by": "operator"})
    assert dict(calls[0].url.params)["group_by"] == "day"


def test_production_status_names_no_operators() -> None:
    calls: list[httpx.Request] = []
    outcome = _run(_client(calls), TOOL_MES_PRODUCTION, {"overdue": True})
    assert dict(calls[0].url.params)["overdue"] == "true"
    row = outcome.summary["rows"][0]
    assert (row["id"], row["status"], row["overdue"], row["progress_percent"]) == (
        "WO-000001",
        "IN_PROGRESS",
        True,
        40,
    )
    assert outcome.summary["summary"]["overdue"] == 1
    assert "Asha" not in json.dumps(outcome.summary)


def test_trace_builds_the_path_from_kind_and_number_and_summarises_where_it_went() -> None:
    calls: list[httpx.Request] = []
    outcome = _run(_client(calls), TOOL_MES_TRACE, {"kind": "lot", "ref": "RCV-1", "item": "NUT"})
    assert calls[0].url.path == "/api/v1/mes-core/trace/lots/RCV-1"
    assert dict(calls[0].url.params) == {"item": "NUT"}
    assert outcome.summary["used_in"] == [
        {"work_order": "WO-000001", "quantity": 4, "produced": ["PUMP-0001"]}
    ]
    _run(_client(calls), TOOL_MES_TRACE, {"kind": "serial", "ref": "A/B 1"})
    assert calls[1].url.raw_path.decode().startswith("/api/v1/mes-core/trace/serials/A%2FB%201")


def test_a_caller_without_the_permission_never_reaches_the_enterprise() -> None:
    calls: list[httpx.Request] = []
    nobody = _principal("iam.search.global:read")
    for tool, args in (
        (TOOL_MES_ANALYTICS, {}),
        (TOOL_MES_PRODUCTION, {}),
        (TOOL_MES_TRACE, {"ref": "x"}),
    ):
        outcome = _run(_client(calls), tool, args, nobody)
        assert (outcome.status, outcome.error_class) == ("denied", "authorization_denied")
    assert calls == []


def test_the_enterprise_denying_a_department_is_reported_not_raised() -> None:
    client = build_enterprise_tool_client(
        get_settings(),
        Policy(),
        transport=httpx.MockTransport(lambda r: httpx.Response(403, json={})),
    )
    outcome = _run(client, TOOL_MES_ANALYTICS, {})
    assert (outcome.status, outcome.error_class) == ("denied", "enterprise_denied")
