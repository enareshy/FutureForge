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

Slice 1 supports one action: adding an affected item to a change order.
"""

from __future__ import annotations

import re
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


class EnterpriseActionExecutor:
    """``ActionExecutor`` for the allowlisted enterprise write actions."""

    SUPPORTED = frozenset({ACTION_CHANGE_ADD_AFFECTED_ITEM})

    def __init__(
        self, settings: Settings, *, transport: httpx.AsyncBaseTransport | None = None
    ) -> None:
        self._settings = settings
        self._transport = transport

    def supports(self, action_type: str) -> bool:
        return action_type in self.SUPPORTED

    def validate(self, action_type: str, target: str, arguments: dict[str, Any]) -> dict[str, Any]:
        """Check a proposal of a supported type up front, so bad ones never reach a reviewer."""

        if action_type == ACTION_CHANGE_ADD_AFFECTED_ITEM:
            return normalise_add_affected_item(target, arguments)
        raise ValidationError("unsupported action type", details={"action_type": action_type})

    async def execute(self, principal: Principal, action: dict[str, Any]) -> dict[str, Any]:
        action_type = str(action.get("action_type") or "")
        if action_type != ACTION_CHANGE_ADD_AFFECTED_ITEM:
            # Unknown types never reach the enterprise: the service marks the action failed.
            raise FeatureUnavailableError(
                "no approved integration executor is configured for this action"
            )
        args = normalise_add_affected_item(
            str(action.get("target") or ""), dict(action.get("arguments") or {})
        )
        token = current_session_token()
        if not token:
            raise AuthorizationError("a session token is required to run an enterprise action")
        path = f"/api/v1/change/orders/{quote(args['order_ref'], safe='')}/affected-items"
        body = {k: args[k] for k in ("object_type", "object_id", "disposition", "notes")}
        async with httpx.AsyncClient(
            base_url=self._settings.enterprise_api_base_url.rstrip("/"),
            timeout=self._settings.ai_copilot_tool_timeout_seconds,
            transport=self._transport,
        ) as client:
            response = await client.post(
                path,
                json=body,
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
            raise ConflictError("that item is already an affected item of the change order")
        if response.status_code in (400, 404, 422):
            raise ValidationError(
                _enterprise_message(response) or "the enterprise rejected the change"
            )
        if response.status_code >= 400:
            raise RuntimeError(f"enterprise returned {response.status_code}")
        created = response.json() if response.content else {}
        return {
            "order_ref": args["order_ref"],
            "object_id": args["object_id"],
            "disposition": args["disposition"],
            "affected_item_id": created.get("id") if isinstance(created, dict) else None,
        }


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
