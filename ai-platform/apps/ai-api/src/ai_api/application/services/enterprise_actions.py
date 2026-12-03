"""Executes approved Copilot actions against the enterprise API (closing the loop).

The Copilot only proposes; this executor runs *after* a different, authorised person approved
the exact operation (see ``copilot_actions.py``). Three properties keep that safe:

* **Allowlist.** Only the action types registered here can run. Everything else fails closed.
* **The caller's own identity.** The request carries the executing user's session token, so
  the enterprise applies its own authorisation, validation, audit trail and workflow rules.
  The AI service holds no enterprise credential and cannot do more than the person executing
  could do by hand.
* **Exact arguments.** Arguments are validated and normalised here; the operation hash the
  approver saw is computed over the same arguments, so nothing is swapped between approval
  and execution.

Supported actions: add an affected item to a change order, create a change request, create a
corrective action on a quality issue, request material for a work order (which the AI may
propose) and release a work order (only a person may propose it).
"""

from __future__ import annotations

import re
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any
from urllib.parse import quote

import httpx

from ai_api.config.settings import Settings
from ai_api.domain.errors import (
    AuthorizationError,
    ConflictError,
    FeatureUnavailableError,
    ValidationError,
)
from ai_api.security.policies import Principal
from ai_api.security.request_token import current_session_token

ACTION_CHANGE_ADD_AFFECTED_ITEM = "change.add_affected_item"
ACTION_CHANGE_CREATE_REQUEST = "change.create_request"
ACTION_CHANGE_APPROVE_ORDER = "change.approve_order"
ACTION_CHANGE_RELEASE_ORDER = "change.release_order"
ACTION_QUALITY_CREATE_CORRECTIVE_ACTION = "quality.create_corrective_action"
ACTION_MES_REQUEST_MATERIAL = "mes.request_material"
ACTION_MES_RELEASE_WORK_ORDER = "mes.release_work_order"

_ORDER_REF = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
_OBJECT_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._/ -]{0,119}$")
_OBJECT_TYPES = frozenset({"pdm_item"})
_DISPOSITIONS = frozenset({"NEW_REVISION", "OBSOLETE", "NO_CHANGE", "SUPERSEDED"})
_NOTES_LIMIT = 500
_ARGUMENT_KEYS = frozenset({"order_ref", "object_type", "object_id", "disposition", "notes"})


def change_order_target(order_ref: str) -> str:
    return f"change_order:{order_ref}"


def normalise_add_affected_item(target: str, arguments: dict[str, Any]) -> dict[str, Any]:
    """Validate the arguments of ``change.add_affected_item``; raise ``ValidationError``."""

    unknown = set(arguments) - _ARGUMENT_KEYS - {"required_capabilities"}
    if unknown:
        raise ValidationError("unexpected action argument", details={"arguments": sorted(unknown)})
    order_ref = str(arguments.get("order_ref") or "").strip()
    if not _ORDER_REF.match(order_ref):
        raise ValidationError("order_ref is missing or malformed")
    if target != change_order_target(order_ref):
        raise ValidationError("the action target must be the change order named in order_ref")
    object_type = str(arguments.get("object_type") or "pdm_item").strip()
    if object_type not in _OBJECT_TYPES:
        raise ValidationError(
            "unsupported affected object type", details={"allowed": sorted(_OBJECT_TYPES)}
        )
    object_id = str(arguments.get("object_id") or "").strip()
    if not _OBJECT_ID.match(object_id):
        raise ValidationError("object_id is missing or malformed")
    disposition = str(arguments.get("disposition") or "NEW_REVISION").strip().upper()
    if disposition not in _DISPOSITIONS:
        raise ValidationError("unsupported disposition", details={"allowed": sorted(_DISPOSITIONS)})
    notes = str(arguments.get("notes") or "").strip()
    if len(notes) > _NOTES_LIMIT:
        raise ValidationError("notes are too long", details={"max": _NOTES_LIMIT})
    return {
        "order_ref": order_ref,
        "object_type": object_type,
        "object_id": object_id,
        "disposition": disposition,
        "notes": notes,
    }


_REQUEST_CATEGORIES = frozenset(
    {"DESIGN", "PROCESS", "DOCUMENTATION", "SUPPLIER", "QUALITY", "OTHER"}
)
_REQUEST_PRIORITIES = frozenset({"LOW", "NORMAL", "HIGH", "URGENT"})
_ACTION_TYPES = frozenset({"CORRECTIVE", "PREVENTIVE", "CONTAINMENT"})
_ISSUE_REF = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
CHANGE_REQUESTS_TARGET = "change_requests"


def quality_issue_target(issue_ref: str) -> str:
    return f"quality_issue:{issue_ref}"


def _text(arguments: dict[str, Any], key: str, *, limit: int, required: bool = False) -> str:
    value = str(arguments.get(key) or "").strip()
    if required and not value:
        raise ValidationError(f"{key} is required")
    if len(value) > limit:
        raise ValidationError(f"{key} is too long", details={"max": limit})
    return value


def _reject_unknown(arguments: dict[str, Any], allowed: frozenset[str]) -> None:
    unknown = set(arguments) - allowed - {"required_capabilities"}
    if unknown:
        raise ValidationError("unexpected action argument", details={"arguments": sorted(unknown)})


def normalise_create_request(target: str, arguments: dict[str, Any]) -> dict[str, Any]:
    _reject_unknown(
        arguments, frozenset({"title", "description", "category", "priority", "reason"})
    )
    if target != CHANGE_REQUESTS_TARGET:
        raise ValidationError("the action target must be change_requests")
    category = str(arguments.get("category") or "OTHER").strip().upper()
    priority = str(arguments.get("priority") or "NORMAL").strip().upper()
    if category not in _REQUEST_CATEGORIES:
        raise ValidationError(
            "unsupported category", details={"allowed": sorted(_REQUEST_CATEGORIES)}
        )
    if priority not in _REQUEST_PRIORITIES:
        raise ValidationError(
            "unsupported priority", details={"allowed": sorted(_REQUEST_PRIORITIES)}
        )
    return {
        "title": _text(arguments, "title", limit=200, required=True),
        "description": _text(arguments, "description", limit=2000),
        "category": category,
        "priority": priority,
        "reason": _text(arguments, "reason", limit=1000),
    }


def normalise_create_corrective_action(target: str, arguments: dict[str, Any]) -> dict[str, Any]:
    _reject_unknown(arguments, frozenset({"issue_ref", "title", "description", "action_type"}))
    issue_ref = str(arguments.get("issue_ref") or "").strip()
    if not _ISSUE_REF.match(issue_ref):
        raise ValidationError("issue_ref is missing or malformed")
    if target != quality_issue_target(issue_ref):
        raise ValidationError("the action target must be the quality issue named in issue_ref")
    action_type = str(arguments.get("action_type") or "CORRECTIVE").strip().upper()
    if action_type not in _ACTION_TYPES:
        raise ValidationError("unsupported action_type", details={"allowed": sorted(_ACTION_TYPES)})
    return {
        "issue_ref": issue_ref,
        "title": _text(arguments, "title", limit=200, required=True),
        "description": _text(arguments, "description", limit=2000),
        "action_type": action_type,
    }


_WORK_ORDER_REF = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
_ITEM_REF = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._/ -]{0,119}$")
_MAX_MATERIAL_LINES = 20


def work_order_target(ref: str) -> str:
    return f"mes_work_order:{ref}"


def _work_order_ref_for(target: str, arguments: dict[str, Any]) -> str:
    ref = str(arguments.get("work_order") or "").strip()
    if not _WORK_ORDER_REF.match(ref):
        raise ValidationError("work_order is missing or malformed")
    if target != work_order_target(ref):
        raise ValidationError("the action target must be the work order named in work_order")
    return ref


def normalise_request_material(target: str, arguments: dict[str, Any]) -> dict[str, Any]:
    _reject_unknown(arguments, frozenset({"work_order", "purpose", "lines"}))
    work_order = _work_order_ref_for(target, arguments)
    raw = arguments.get("lines")
    if not isinstance(raw, list) or not raw:
        raise ValidationError("lines is required: a list of {item, quantity}")
    if len(raw) > _MAX_MATERIAL_LINES:
        raise ValidationError("too many lines", details={"max": _MAX_MATERIAL_LINES})
    lines: list[dict[str, Any]] = []
    seen: set[str] = set()
    for entry in raw:
        if not isinstance(entry, dict) or set(entry) - {"item", "quantity"}:
            raise ValidationError("each line is {item, quantity}")
        item = str(entry.get("item") or "").strip()
        if not _ITEM_REF.match(item):
            raise ValidationError("a line has no item or a malformed one")
        if item.lower() in seen:
            raise ValidationError("an item is on the request twice", details={"item": item})
        seen.add(item.lower())
        quantity = entry.get("quantity")
        if isinstance(quantity, bool) or not isinstance(quantity, (int, float)):
            raise ValidationError("quantity must be a number")
        if not 0 < float(quantity) <= 1_000_000:
            raise ValidationError("quantity must be above 0 and at most 1000000")
        lines.append({"item": item, "quantity": quantity})
    return {
        "work_order": work_order,
        "purpose": _text(arguments, "purpose", limit=300),
        "lines": lines,
    }


def normalise_release_work_order(target: str, arguments: dict[str, Any]) -> dict[str, Any]:
    _reject_unknown(arguments, frozenset({"work_order"}))
    return {"work_order": _work_order_ref_for(target, arguments)}


def normalise_approve_order(target: str, arguments: dict[str, Any]) -> dict[str, Any]:
    _reject_unknown(arguments, frozenset({"order_ref", "reason"}))
    order_ref = _order_ref_for(target, arguments)
    return {"order_ref": order_ref, "reason": _text(arguments, "reason", limit=1000, required=True)}


def normalise_release_order(target: str, arguments: dict[str, Any]) -> dict[str, Any]:
    _reject_unknown(arguments, frozenset({"order_ref"}))
    return {"order_ref": _order_ref_for(target, arguments)}


def _order_ref_for(target: str, arguments: dict[str, Any]) -> str:
    order_ref = str(arguments.get("order_ref") or "").strip()
    if not _ORDER_REF.match(order_ref):
        raise ValidationError("order_ref is missing or malformed")
    if target != change_order_target(order_ref):
        raise ValidationError("the action target must be the change order named in order_ref")
    return order_ref


@dataclass(frozen=True, slots=True)
class ActionSpec:
    """One allowlisted enterprise write: how to validate it, where to send it, what to report."""

    normalise: Callable[[str, dict[str, Any]], dict[str, Any]]
    path: Callable[[dict[str, Any]], str]
    body: Callable[[dict[str, Any]], dict[str, Any]]
    result: Callable[[dict[str, Any], Any], dict[str, Any]]
    conflict_message: str
    # Decisions that change what is released are re-checked against the order's *current* status,
    # with the executing user's token, just before the write: an approval given yesterday must
    # not act on an order that has since moved on.
    expects_status: str | None = None
    # Where to read that status and what to call the record in the message (default: change order).
    status_path: Callable[[dict[str, Any]], str] | None = None
    subject: str = "change order"
    # Never raised by the AI on its own: a person has to propose it.
    human_only: bool = False


def _created(created: Any) -> dict[str, Any]:
    return created if isinstance(created, dict) else {}


_SPECS: dict[str, ActionSpec] = {
    ACTION_MES_REQUEST_MATERIAL: ActionSpec(
        normalise=normalise_request_material,
        path=lambda a: "/api/v1/mes-core/material-requests",
        body=lambda a: dict(a),
        result=lambda a, c: {
            "work_order": a["work_order"],
            "request_number": _created(c).get("number"),
            "status": _created(c).get("status"),
            "lines": len(a["lines"]),
        },
        conflict_message="the material request cannot be made for that work order",
    ),
    ACTION_MES_RELEASE_WORK_ORDER: ActionSpec(
        normalise=normalise_release_work_order,
        path=lambda a: f"/api/v1/mes-core/work-orders/{quote(a['work_order'], safe='')}/release",
        body=lambda a: {},
        result=lambda a, c: {"work_order": a["work_order"], "status": _created(c).get("status")},
        conflict_message="the work order cannot be released in its current state",
        expects_status="DRAFT",
        status_path=lambda a: f"/api/v1/mes-core/work-orders/{quote(a['work_order'], safe='')}",
        subject="work order",
        human_only=True,
    ),
    ACTION_CHANGE_ADD_AFFECTED_ITEM: ActionSpec(
        normalise=normalise_add_affected_item,
        path=lambda a: f"/api/v1/change/orders/{quote(a['order_ref'], safe='')}/affected-items",
        body=lambda a: {k: a[k] for k in ("object_type", "object_id", "disposition", "notes")},
        result=lambda a, c: {
            "order_ref": a["order_ref"],
            "object_id": a["object_id"],
            "disposition": a["disposition"],
            "affected_item_id": _created(c).get("id"),
        },
        conflict_message="that item is already an affected item of the change order",
    ),
    ACTION_CHANGE_CREATE_REQUEST: ActionSpec(
        normalise=normalise_create_request,
        path=lambda a: "/api/v1/change/requests",
        body=lambda a: dict(a),
        result=lambda a, c: {
            "request_ref": _created(c).get("request_ref"),
            "request_number": _created(c).get("request_number"),
            "title": a["title"],
        },
        conflict_message="a change request with that number already exists",
    ),
    ACTION_CHANGE_APPROVE_ORDER: ActionSpec(
        normalise=normalise_approve_order,
        path=lambda a: f"/api/v1/change/orders/{quote(a['order_ref'], safe='')}/decide",
        body=lambda a: {"decision": "APPROVED", "reason": a["reason"]},
        result=lambda a, c: {
            "order_ref": a["order_ref"],
            "status": _created(c).get("status"),
            "decision": "APPROVED",
        },
        conflict_message="the change order cannot be approved in its current state",
        expects_status="IN_REVIEW",
        human_only=True,
    ),
    ACTION_CHANGE_RELEASE_ORDER: ActionSpec(
        normalise=normalise_release_order,
        path=lambda a: f"/api/v1/change/orders/{quote(a['order_ref'], safe='')}/release",
        body=lambda a: {},
        result=lambda a, c: {
            "order_ref": a["order_ref"],
            "status": _created(c).get("status"),
        },
        conflict_message="the change order cannot be released in its current state",
        expects_status="APPROVED",
        human_only=True,
    ),
    ACTION_QUALITY_CREATE_CORRECTIVE_ACTION: ActionSpec(
        normalise=normalise_create_corrective_action,
        path=lambda a: "/api/v1/manufacturing-quality/corrective-actions",
        body=lambda a: dict(a),
        result=lambda a, c: {
            "issue_ref": a["issue_ref"],
            "action_ref": _created(c).get("action_ref"),
            "code": _created(c).get("code"),
        },
        conflict_message="that corrective action already exists",
    ),
}


class EnterpriseActionExecutor:
    """``ActionExecutor`` for the allowlisted enterprise write actions."""

    SUPPORTED = frozenset(_SPECS)

    def __init__(
        self, settings: Settings, *, transport: httpx.AsyncBaseTransport | None = None
    ) -> None:
        self._settings = settings
        self._transport = transport

    def supports(self, action_type: str) -> bool:
        return action_type in _SPECS

    def human_only(self, action_type: str) -> bool:
        spec = _SPECS.get(action_type)
        return bool(spec and spec.human_only)

    def validate(self, action_type: str, target: str, arguments: dict[str, Any]) -> dict[str, Any]:
        """Check a proposal of a supported type up front, so bad ones never reach a reviewer."""

        spec = _SPECS.get(action_type)
        if spec is None:
            raise ValidationError("unsupported action type", details={"action_type": action_type})
        return spec.normalise(target, arguments)

    async def execute(self, principal: Principal, action: dict[str, Any]) -> dict[str, Any]:
        spec = _SPECS.get(str(action.get("action_type") or ""))
        if spec is None:
            # Unknown types never reach the enterprise: the service marks the action failed.
            raise FeatureUnavailableError(
                "no approved integration executor is configured for this action"
            )
        args = spec.normalise(str(action.get("target") or ""), dict(action.get("arguments") or {}))
        token = current_session_token()
        if not token:
            raise AuthorizationError("a session token is required to run an enterprise action")
        async with httpx.AsyncClient(
            base_url=self._settings.enterprise_api_base_url.rstrip("/"),
            timeout=self._settings.ai_copilot_tool_timeout_seconds,
            transport=self._transport,
        ) as client:
            if spec.expects_status:
                await self._require_status(client, token, args, spec)
            response = await client.post(
                spec.path(args),
                json=spec.body(args),
                headers={
                    "Authorization": f"Bearer {token}",
                    "Accept": "application/json",
                    # The approved operation, so the enterprise audit trail can tie the write to it.
                    "X-Helix-Ai-Operation": str(action.get("operation_hash") or "")[:64],
                },
            )
        if response.status_code in (401, 403):
            raise AuthorizationError("the enterprise refused this change for the executing user")
        if response.status_code == 409:
            raise ConflictError(spec.conflict_message)
        if response.status_code in (400, 404, 422):
            raise ValidationError(
                _enterprise_message(response) or "the enterprise rejected the change"
            )
        if response.status_code >= 400:
            raise RuntimeError(f"enterprise returned {response.status_code}")
        created = response.json() if response.content else {}
        return spec.result(args, created)

    async def _require_status(
        self, client: httpx.AsyncClient, token: str, args: dict[str, Any], spec: ActionSpec
    ) -> None:
        expected = spec.expects_status or ""
        path = (
            spec.status_path(args)
            if spec.status_path
            else f"/api/v1/change/orders/{quote(args['order_ref'], safe='')}"
        )
        response = await client.get(
            path,
            headers={"Authorization": f"Bearer {token}", "Accept": "application/json"},
        )
        if response.status_code in (401, 403):
            raise AuthorizationError("the enterprise refused this change for the executing user")
        if response.status_code == 404:
            raise ValidationError(f"the {spec.subject} no longer exists")
        if response.status_code >= 400:
            raise RuntimeError(f"enterprise returned {response.status_code}")
        order = response.json() if response.content else {}
        current = str((order or {}).get("status") or "").upper()
        if current != expected:
            raise ConflictError(
                f"the {spec.subject} is {current or 'in an unknown state'}, not {expected}",
                details={"expected_status": expected, "current_status": current},
            )


def _enterprise_message(response: httpx.Response) -> str:
    try:
        payload = response.json()
    except ValueError:
        return ""
    if isinstance(payload, dict):
        error = payload.get("error")
        if isinstance(error, dict):
            return str(error.get("message") or "")[:300]
        return str(error or payload.get("message") or "")[:300]
    return ""
