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
    assert not executor.supports("change.release_order")
    with pytest.raises(FeatureUnavailableError):
        _run(
            executor.execute(
                _principal(9, "a"), {"action_type": "change.release_order", "target": "x"}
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
