"""Closing the loop: the Copilot proposes, a person approves, the enterprise applies (slice 1).

The enterprise API is replaced with ``httpx.MockTransport``; the real action service, executor and
repository run unchanged.
"""

from __future__ import annotations

import asyncio
import json
from typing import Any

import httpx
import pytest

from ai_api.application.services.copilot_actions import CopilotActionService
from ai_api.application.services.enterprise_actions import (
    ACTION_CHANGE_ADD_AFFECTED_ITEM,
    EnterpriseActionExecutor,
    change_order_target,
)
from ai_api.config.settings import get_settings
from ai_api.domain.errors import (
    AuthorizationError,
    ConflictError,
    FeatureUnavailableError,
    ValidationError,
)
from ai_api.infrastructure.repositories import InMemoryAiRepository
from ai_api.security.policies import Policy, Principal
from ai_api.security.request_token import session_token_scope

TENANT = 1
REF = "CHG-ECO-ECO-000001"
ARGS = {
    "order_ref": REF,
    "object_type": "pdm_item",
    "object_id": "DEMO-HOUSING-001",
    "disposition": "NEW_REVISION",
    "notes": "Uses the changed seal",
}


class _Audit:
    async def record(self, **_: Any) -> None:
        return None


def _principal(actor: int, name: str) -> Principal:
    return Principal(
        user_id=str(actor),
        username=name,
        tenant_id=TENANT,
        actor_id=actor,
        permissions=frozenset({"*:*"}),
    )


def _run(awaitable):
    return asyncio.run(awaitable)


def _enterprise(status: int = 201, body: dict[str, Any] | None = None):
    calls: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        return httpx.Response(status, json=body if body is not None else {"id": 77})

    return calls, httpx.MockTransport(handler)


def _service(transport: httpx.AsyncBaseTransport):
    executor = EnterpriseActionExecutor(get_settings(), transport=transport)
    return CopilotActionService(
        repository=InMemoryAiRepository(),
        audit=_Audit(),
        policy=Policy(),
        settings=get_settings(),
        executor=executor,
    )


def _propose(
    service: CopilotActionService,
    arguments: dict[str, Any] | None = None,
    target: str | None = None,
):
    args = ARGS if arguments is None else arguments
    return _run(
        service.propose(
            _principal(1, "requester"),
            action_type=ACTION_CHANGE_ADD_AFFECTED_ITEM,
            target=target or change_order_target(args.get("order_ref", REF)),
            summary="Add DEMO-HOUSING-001 to the order",
            arguments=args,
        )
    )


def test_a_valid_proposal_is_recorded_and_makes_no_enterprise_call() -> None:
    calls, transport = _enterprise()
    proposed = _propose(_service(transport))
    assert proposed["status"] == "proposed"
    assert calls == []


@pytest.mark.parametrize(
    "arguments",
    [
        {**ARGS, "order_ref": "../../admin"},
        {**ARGS, "object_id": ""},
        {**ARGS, "object_id": "x; DROP TABLE"},
        {**ARGS, "object_type": "user"},
        {**ARGS, "disposition": "DELETE_EVERYTHING"},
        {**ARGS, "notes": "n" * 501},
        {**ARGS, "release": True},
    ],
)
def test_a_malformed_proposal_is_rejected_before_it_reaches_a_reviewer(
    arguments: dict[str, Any],
) -> None:
    _, transport = _enterprise()
    with pytest.raises(ValidationError):
        _propose(_service(transport), arguments, target=change_order_target(REF))


def test_the_target_must_name_the_same_order() -> None:
    _, transport = _enterprise()
    with pytest.raises(ValidationError):
        _propose(_service(transport), target="change_order:CHG-ECO-OTHER")


def test_approval_then_execution_posts_as_the_executing_user() -> None:
    calls, transport = _enterprise()
    service = _service(transport)
    proposed = _propose(service)
    approver = _principal(9, "approver")
    _run(service.approve(approver, proposed["id"], "looks right"))
    with session_token_scope("approver-session"):
        executed = _run(service.execute(approver, proposed["id"]))
    assert executed["status"] == "executed"
    assert executed["result"]["affected_item_id"] == 77
    (request,) = calls
    assert request.method == "POST"
    assert request.url.path == f"/api/v1/change/orders/{REF}/affected-items"
    assert request.headers["authorization"] == "Bearer approver-session"
    assert request.headers["x-helix-ai-operation"] == proposed["operation_hash"][:64]
    assert json.loads(request.content) == {
        "object_type": "pdm_item",
        "object_id": "DEMO-HOUSING-001",
        "disposition": "NEW_REVISION",
        "notes": "Uses the changed seal",
    }
    # A replay cannot write twice.
    with session_token_scope("approver-session"), pytest.raises(ConflictError):
        _run(service.execute(approver, proposed["id"]))
    assert len(calls) == 1


def test_nothing_is_sent_without_approval_or_a_session_token() -> None:
    calls, transport = _enterprise()
    service = _service(transport)
    proposed = _propose(service)
    approver = _principal(9, "approver")
    with session_token_scope("t"), pytest.raises(ConflictError):
        _run(service.execute(approver, proposed["id"]))
    _run(service.approve(approver, proposed["id"], "ok"))
    with pytest.raises(
        ConflictError
    ):  # no token: the executor refuses, the action is marked failed
        _run(service.execute(approver, proposed["id"]))
    assert calls == []
    assert _run(service.get(approver, proposed["id"]))["status"] == "failed"


@pytest.mark.parametrize(
    ("status", "error_class"),
    [
        (403, "AuthorizationError"),
        (409, "ConflictError"),
        (422, "ValidationError"),
        (500, "RuntimeError"),
    ],
)
def test_enterprise_refusals_mark_the_action_failed_and_are_not_retried(
    status: int, error_class: str
) -> None:
    calls, transport = _enterprise(status, {"error": {"message": "nope"}})
    service = _service(transport)
    proposed = _propose(service)
    approver = _principal(9, "approver")
    _run(service.approve(approver, proposed["id"], "ok"))
    with session_token_scope("approver-session"), pytest.raises(ConflictError):
        _run(service.execute(approver, proposed["id"]))
    stored = _run(service.get(approver, proposed["id"]))
    assert stored["status"] == "failed"
    assert stored["error_class"] == error_class
    assert len(calls) == 1


def test_the_executor_refuses_types_it_does_not_know() -> None:
    _, transport = _enterprise()
    executor = EnterpriseActionExecutor(get_settings(), transport=transport)
    assert executor.supports(ACTION_CHANGE_ADD_AFFECTED_ITEM)
    assert not executor.supports("change.cancel_order")
    with pytest.raises(FeatureUnavailableError):
        _run(
            executor.execute(
                _principal(9, "a"), {"action_type": "change.cancel_order", "target": "x"}
            )
        )
    with pytest.raises(AuthorizationError):
        _run(
            executor.execute(
                _principal(9, "a"),
                {
                    "action_type": ACTION_CHANGE_ADD_AFFECTED_ITEM,
                    "target": change_order_target(REF),
                    "arguments": ARGS,
                },
            )
        )


# --- create_request and create_corrective_action -------------------------------------------------

REQUEST_ARGS = {
    "title": "Housing wall too thin",
    "description": "Cracks seen at 2 mm",
    "category": "design",
    "priority": "high",
    "reason": "NCR-001",
}
ACTION_ARGS = {
    "issue_ref": "QI-4",
    "title": "Re-cast housing",
    "description": "Switch foundry",
    "action_type": "corrective",
}


def _propose_generic(service, action_type, target, arguments):
    return _run(
        service.propose(
            _principal(1, "requester"),
            action_type=action_type,
            target=target,
            summary="x",
            arguments=arguments,
        )
    )


def _approve_and_run(service, action_id, token="approver-session"):
    approver = _principal(9, "approver")
    _run(service.approve(approver, action_id, "ok"))
    with session_token_scope(token):
        return _run(service.execute(approver, action_id))


def test_a_change_request_is_created_with_normalised_fields() -> None:
    calls, transport = _enterprise(
        201, {"request_ref": "CHG-ECR-ECR-000009", "request_number": "ECR-000009"}
    )
    service = _service(transport)
    proposed = _propose_generic(service, "change.create_request", "change_requests", REQUEST_ARGS)
    executed = _approve_and_run(service, proposed["id"])
    assert executed["result"] == {
        "request_ref": "CHG-ECR-ECR-000009",
        "request_number": "ECR-000009",
        "title": "Housing wall too thin",
    }
    (request,) = calls
    assert request.url.path == "/api/v1/change/requests"
    assert request.headers["authorization"] == "Bearer approver-session"
    assert json.loads(request.content) == {
        "title": "Housing wall too thin",
        "description": "Cracks seen at 2 mm",
        "category": "DESIGN",
        "priority": "HIGH",
        "reason": "NCR-001",
    }


@pytest.mark.parametrize(
    "arguments",
    [
        {**REQUEST_ARGS, "title": ""},
        {**REQUEST_ARGS, "title": "t" * 201},
        {**REQUEST_ARGS, "category": "WORLD_DOMINATION"},
        {**REQUEST_ARGS, "priority": "ASAP"},
        {**REQUEST_ARGS, "status": "APPROVED"},
    ],
)
def test_a_bad_change_request_is_rejected_at_proposal(arguments: dict[str, Any]) -> None:
    _, transport = _enterprise()
    with pytest.raises(ValidationError):
        _propose_generic(_service(transport), "change.create_request", "change_requests", arguments)


def test_a_change_request_must_target_change_requests() -> None:
    _, transport = _enterprise()
    with pytest.raises(ValidationError):
        _propose_generic(
            _service(transport), "change.create_request", "change_order:X", REQUEST_ARGS
        )


def test_a_corrective_action_is_created_on_the_named_issue() -> None:
    calls, transport = _enterprise(201, {"action_ref": "CA-12", "code": "CAPA-12"})
    service = _service(transport)
    proposed = _propose_generic(
        service, "quality.create_corrective_action", "quality_issue:QI-4", ACTION_ARGS
    )
    executed = _approve_and_run(service, proposed["id"])
    assert executed["result"] == {"issue_ref": "QI-4", "action_ref": "CA-12", "code": "CAPA-12"}
    (request,) = calls
    assert request.url.path == "/api/v1/manufacturing-quality/corrective-actions"
    assert json.loads(request.content) == {
        "issue_ref": "QI-4",
        "title": "Re-cast housing",
        "description": "Switch foundry",
        "action_type": "CORRECTIVE",
    }


@pytest.mark.parametrize(
    ("target", "arguments"),
    [
        ("quality_issue:QI-5", ACTION_ARGS),
        ("quality_issue:QI-4", {**ACTION_ARGS, "issue_ref": "../x"}),
        ("quality_issue:QI-4", {**ACTION_ARGS, "action_type": "DELETE"}),
        ("quality_issue:QI-4", {**ACTION_ARGS, "title": ""}),
        ("quality_issue:QI-4", {**ACTION_ARGS, "owner_user_id": 1}),
    ],
)
def test_a_bad_corrective_action_is_rejected_at_proposal(
    target: str, arguments: dict[str, Any]
) -> None:
    _, transport = _enterprise()
    with pytest.raises(ValidationError):
        _propose_generic(_service(transport), "quality.create_corrective_action", target, arguments)


def test_the_enterprise_refusal_of_a_new_action_is_not_retried() -> None:
    calls, transport = _enterprise(403, {"error": {"message": "no"}})
    service = _service(transport)
    proposed = _propose_generic(
        service, "quality.create_corrective_action", "quality_issue:QI-4", ACTION_ARGS
    )
    with pytest.raises(ConflictError):
        _approve_and_run(service, proposed["id"])
    assert len(calls) == 1


# --- approve / release a change order -----------------------------------------------------------


def _order_enterprise(current_status: str, *, post_status: int = 200, post_body=None):
    """GET returns the order in ``current_status``; POST answers ``post_status``."""

    calls: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        if request.method == "GET":
            return httpx.Response(200, json={"status": current_status})
        return httpx.Response(post_status, json=post_body if post_body is not None else {})

    return calls, httpx.MockTransport(handler)


def test_approving_an_order_in_review_posts_the_decision_with_the_reason() -> None:
    calls, transport = _order_enterprise("IN_REVIEW", post_body={"status": "APPROVED"})
    service = _service(transport)
    proposed = _propose_generic(
        service,
        "change.approve_order",
        change_order_target(REF),
        {"order_ref": REF, "reason": "Reviewed with the CCB"},
    )
    executed = _approve_and_run(service, proposed["id"])
    assert executed["result"] == {"order_ref": REF, "status": "APPROVED", "decision": "APPROVED"}
    get, post = calls
    assert get.method == "GET" and get.url.path == f"/api/v1/change/orders/{REF}"
    assert post.url.path == f"/api/v1/change/orders/{REF}/decide"
    assert post.headers["authorization"] == "Bearer approver-session"
    assert json.loads(post.content) == {"decision": "APPROVED", "reason": "Reviewed with the CCB"}


def test_releasing_an_approved_order_posts_to_release() -> None:
    calls, transport = _order_enterprise("APPROVED", post_body={"status": "RELEASED"})
    service = _service(transport)
    proposed = _propose_generic(
        service, "change.release_order", change_order_target(REF), {"order_ref": REF}
    )
    executed = _approve_and_run(service, proposed["id"])
    assert executed["result"] == {"order_ref": REF, "status": "RELEASED"}
    assert calls[-1].url.path == f"/api/v1/change/orders/{REF}/release"


@pytest.mark.parametrize(
    ("action_type", "arguments", "current"),
    [
        ("change.approve_order", {"order_ref": REF, "reason": "ok"}, "DRAFT"),
        ("change.approve_order", {"order_ref": REF, "reason": "ok"}, "RELEASED"),
        ("change.release_order", {"order_ref": REF}, "IN_REVIEW"),
        ("change.release_order", {"order_ref": REF}, "CANCELLED"),
    ],
)
def test_a_stale_approval_does_not_act_on_an_order_that_moved_on(
    action_type: str, arguments: dict[str, Any], current: str
) -> None:
    calls, transport = _order_enterprise(current)
    service = _service(transport)
    proposed = _propose_generic(service, action_type, change_order_target(REF), arguments)
    with pytest.raises(ConflictError):
        _approve_and_run(service, proposed["id"])
    assert [c.method for c in calls] == ["GET"], "nothing is written when the status is wrong"
    stored = _run(service.get(_principal(9, "approver"), proposed["id"]))
    assert (stored["status"], stored["error_class"]) == ("failed", "ConflictError")


@pytest.mark.parametrize(
    ("action_type", "arguments"),
    [
        ("change.approve_order", {"order_ref": REF}),
        ("change.approve_order", {"order_ref": REF, "reason": "  "}),
        ("change.approve_order", {"order_ref": REF, "reason": "ok", "decision": "REJECTED"}),
        ("change.release_order", {"order_ref": REF, "effective": "now"}),
        ("change.release_order", {"order_ref": "../x"}),
    ],
)
def test_malformed_order_decisions_are_rejected_at_proposal(
    action_type: str, arguments: dict[str, Any]
) -> None:
    _, transport = _order_enterprise("IN_REVIEW")
    with pytest.raises(ValidationError):
        _propose_generic(_service(transport), action_type, change_order_target(REF), arguments)


def test_the_enterprise_refusing_the_decision_is_reported_and_not_retried() -> None:
    calls, transport = _order_enterprise("IN_REVIEW", post_status=403, post_body={"error": "no"})
    service = _service(transport)
    proposed = _propose_generic(
        service,
        "change.approve_order",
        change_order_target(REF),
        {"order_ref": REF, "reason": "ok"},
    )
    with pytest.raises(ConflictError):
        _approve_and_run(service, proposed["id"])
    assert [c.method for c in calls] == ["GET", "POST"]
    stored = _run(service.get(_principal(9, "approver"), proposed["id"]))
    assert stored["error_class"] == "AuthorizationError"


@pytest.mark.parametrize("action_type", ["change.approve_order", "change.release_order"])
def test_the_ai_can_never_propose_an_approval_or_a_release_on_its_own(action_type: str) -> None:
    _, transport = _order_enterprise("IN_REVIEW")
    service = _service(transport)
    with pytest.raises(AuthorizationError):
        _run(
            service.propose(
                _principal(1, "x"),
                action_type=action_type,
                target=change_order_target(REF),
                summary="x",
                arguments={"order_ref": REF, "reason": "r"},
                system_requester="ai-assistant",
            )
        )
    # …but a person can.
    assert (
        _propose_generic(
            service, action_type, change_order_target(REF), {"order_ref": REF, "reason": "r"}
        )
        if action_type == "change.approve_order"
        else _propose_generic(service, action_type, change_order_target(REF), {"order_ref": REF})
    )


# --- re-proposing -------------------------------------------------------------------------------


def test_a_person_can_propose_again_after_the_first_attempt_failed() -> None:
    calls, transport = _order_enterprise("IN_REVIEW")  # release needs APPROVED: the first try fails
    service = _service(transport)
    first = _propose_generic(
        service, "change.release_order", change_order_target(REF), {"order_ref": REF}
    )
    with pytest.raises(ConflictError):
        _approve_and_run(service, first["id"])
    assert _run(service.get(_principal(9, "a"), first["id"]))["status"] == "failed"

    # While an attempt is still open, proposing again just returns it.
    second = _propose_generic(
        service, "change.release_order", change_order_target(REF), {"order_ref": REF}
    )
    assert second["id"] != first["id"] and second["duplicate"] is False
    again = _propose_generic(
        service, "change.release_order", change_order_target(REF), {"order_ref": REF}
    )
    assert again["id"] == second["id"] and again["duplicate"] is True
    assert second["operation_hash"] != first["operation_hash"]


def test_the_scanner_can_never_re_raise_a_finished_proposal() -> None:
    _, transport = _enterprise()
    service = _service(transport)
    args = {"order_ref": REF, "object_type": "pdm_item", "object_id": "DEMO-X"}
    first = _run(
        service.propose(
            _principal(1, "x"),
            action_type=ACTION_CHANGE_ADD_AFFECTED_ITEM,
            target=change_order_target(REF),
            summary="x",
            arguments=args,
            system_requester="ai-assistant",
        )
    )
    _run(service.reject(_principal(9, "approver"), first["id"], "no"))
    again = _run(
        service.propose(
            _principal(1, "x"),
            action_type=ACTION_CHANGE_ADD_AFFECTED_ITEM,
            target=change_order_target(REF),
            summary="x",
            arguments=args,
            system_requester="ai-assistant",
        )
    )
    assert again["id"] == first["id"] and again["duplicate"] is True


# --- MES actions -------------------------------------------------------------------------

WO = "WO-000021"
MATERIAL = {
    "work_order": WO,
    "purpose": "First five pumps",
    "lines": [{"item": "NUT-M8", "quantity": 12}, {"item": "SEAL-1", "quantity": 5}],
}


def test_the_ai_may_propose_a_material_request_and_a_person_approves_it() -> None:
    calls, transport = _enterprise(201, {"number": "MR-000003", "status": "SUBMITTED"})
    service = _service(transport)
    proposed = _run(
        service.propose(
            _principal(1, "assistant"),
            action_type="mes.request_material",
            target=f"mes_work_order:{WO}",
            summary="Material for the first five pumps",
            arguments=MATERIAL,
            system_requester="ai-assistant",
        )
    )
    assert calls == [], "a proposal makes no enterprise call"
    executed = _approve_and_run(service, proposed["id"])
    assert executed["result"] == {
        "work_order": WO,
        "request_number": "MR-000003",
        "status": "SUBMITTED",
        "lines": 2,
    }
    (post,) = calls
    assert post.url.path == "/api/v1/mes-core/material-requests"
    assert post.headers["authorization"] == "Bearer approver-session"
    assert json.loads(post.content) == MATERIAL


@pytest.mark.parametrize(
    "arguments",
    [
        {**MATERIAL, "work_order": "../x"},
        {**MATERIAL, "lines": []},
        {**MATERIAL, "lines": [{"item": "A", "quantity": 0}]},
        {**MATERIAL, "lines": [{"item": "A", "quantity": "5"}]},
        {**MATERIAL, "lines": [{"item": "A", "quantity": 1}, {"item": "a", "quantity": 2}]},
        {**MATERIAL, "lines": [{"item": "A", "quantity": 1, "lot": "x"}]},
        {**MATERIAL, "lines": [{"item": "A; DROP", "quantity": 1}]},
        {**MATERIAL, "lines": [{"item": f"I{i}", "quantity": 1} for i in range(21)]},
        {**MATERIAL, "purpose": "p" * 301},
        {**MATERIAL, "issue": True},
    ],
)
def test_a_malformed_material_request_never_reaches_a_reviewer(arguments: dict[str, Any]) -> None:
    _, transport = _enterprise()
    with pytest.raises(ValidationError):
        _propose_generic(
            _service(transport), "mes.request_material", f"mes_work_order:{WO}", arguments
        )


def test_the_target_must_be_the_work_order_in_the_arguments() -> None:
    _, transport = _enterprise()
    with pytest.raises(ValidationError):
        _propose_generic(
            _service(transport), "mes.request_material", "mes_work_order:WO-9", MATERIAL
        )


def _wo_enterprise(current_status: str, post_body=None):
    calls: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        if request.method == "GET":
            return httpx.Response(200, json={"status": current_status})
        return httpx.Response(200, json=post_body or {})

    return calls, httpx.MockTransport(handler)


def test_releasing_a_draft_work_order_checks_its_status_then_releases() -> None:
    calls, transport = _wo_enterprise("DRAFT", {"status": "RELEASED"})
    service = _service(transport)
    proposed = _propose_generic(
        service, "mes.release_work_order", f"mes_work_order:{WO}", {"work_order": WO}
    )
    executed = _approve_and_run(service, proposed["id"])
    assert executed["result"] == {"work_order": WO, "status": "RELEASED"}
    get, post = calls
    assert get.url.path == f"/api/v1/mes-core/work-orders/{WO}"
    assert post.url.path == f"/api/v1/mes-core/work-orders/{WO}/release"


@pytest.mark.parametrize("current", ["RELEASED", "IN_PROGRESS", "CANCELLED"])
def test_a_stale_release_does_not_act_on_a_work_order_that_moved_on(current: str) -> None:
    calls, transport = _wo_enterprise(current)
    service = _service(transport)
    proposed = _propose_generic(
        service, "mes.release_work_order", f"mes_work_order:{WO}", {"work_order": WO}
    )
    with pytest.raises(ConflictError):
        _approve_and_run(service, proposed["id"])
    assert [c.method for c in calls] == ["GET"]


def test_the_ai_can_never_propose_a_release_on_its_own() -> None:
    _, transport = _wo_enterprise("DRAFT")
    with pytest.raises(AuthorizationError):
        _run(
            _service(transport).propose(
                _principal(1, "x"),
                action_type="mes.release_work_order",
                target=f"mes_work_order:{WO}",
                summary="x",
                arguments={"work_order": WO},
                system_requester="ai-assistant",
            )
        )
