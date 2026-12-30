"""Pure mapping from enterprise PDM snapshots to AI product records (no I/O).

The enterprise `ai.forward` handler attaches a bounded snapshot of the changed object to each
event, so the AI platform never needs an enterprise credential to read it. This module turns
those snapshots into the arguments of ``ProductService`` upserts and decides which events are not
projectable at all (``Unprojectable`` -> inbox status ``skipped`` with the reason).
"""

from __future__ import annotations

import hashlib
from datetime import UTC, datetime
from typing import Any

from ai_api.domain.product import BOM_TYPES, LINE_USAGES
from ai_api.domain.quality import (
    ACTION_EFFECTIVENESS,
    ACTION_STATUSES,
    ACTION_TYPES,
    INSPECTION_STATUSES,
    INSPECTION_TYPES,
    ISSUE_DISPOSITIONS,
    ISSUE_SEVERITIES,
    ISSUE_STATUSES,
    ISSUE_TYPES,
)

SOURCE_SYSTEM = "helix-enterprise"

ITEM_EVENTS = frozenset({"PdmItemCreated", "PdmItemUpdated", "PdmItemStatusChanged"})
ITEM_DELETED = "PdmItemDeleted"
REVISION_EVENTS = frozenset(
    {
        "PdmRevisionCreated",
        "PdmRevisionRevised",
        "PdmRevisionReleased",
        "PdmRevisionStatusChanged",
    }
)
BOM_EVENTS = frozenset({"BomCreated", "BomUpdated"})
BOM_REVISION_EVENTS = frozenset(
    {"BomRevisionCreated", "BomRevisionRevised", "BomRevisionReleased", "BomRevisionStatusChanged"}
)
BOM_LINE_EVENTS = frozenset({"BomLineAdded", "BomLineUpdated"})
BOM_LINE_REMOVED = "BomLineRemoved"
BOM_SUBSTITUTE_ADDED = "BomSubstituteAdded"
BOM_SUBSTITUTE_REMOVED = "BomSubstituteRemoved"

# Events that are valid but deliberately never projected, with the reason recorded on the inbox row.
# Every enterprise PDM/BOM event is therefore either projected or explicitly out of scope.
NOT_APPLICABLE: dict[str, str] = {
    "BomBaselineCreated": "the AI model has no baselines",
    "BomBaselineFrozen": "the AI model has no baselines",
    "BomTransformed": "derived result: the AI platform runs its own EBOM->MBOM transformation",
    "BomValidationCompleted": "derived result: the AI platform runs its own BOM quality checks",
    "BomCompared": "derived result: the AI platform computes BOM comparisons itself",
    "BomRollupCompleted": "derived result: the AI platform computes roll-ups itself",
    "BomBulkCompleted": "derived result: a bulk-operation summary, not an object change",
}

PROJECTED_EVENTS = (
    ITEM_EVENTS
    | {ITEM_DELETED}
    | REVISION_EVENTS
    | BOM_EVENTS
    | BOM_REVISION_EVENTS
    | BOM_LINE_EVENTS
    | {BOM_LINE_REMOVED, BOM_SUBSTITUTE_ADDED, BOM_SUBSTITUTE_REMOVED}
)

# Enterprise PDM item types -> AI product item types. DOCUMENT items are not physical product
# structure, so they are not projected into the product/BOM model.
ITEM_TYPE_MAP: dict[str, str] = {
    "PART": "part",
    "PRODUCT": "product",
    "ASSEMBLY": "assembly",
    "OTHER": "component",
}

# Enterprise lifecycle statuses (items and revisions) -> AI lifecycle states.
STATUS_MAP: dict[str, str] = {
    "DRAFT": "draft",
    "IN_WORK": "active",
    "IN_REVIEW": "active",
    "RELEASED": "released",
    "OBSOLETE": "obsolete",
}


class Unprojectable(Exception):
    """The event is valid but deliberately not mapped. ``str(exc)`` is the recorded reason."""


class Deferred(Exception):
    """A prerequisite (for example the parent item) is not projected yet; retry later."""


def _text(snapshot: dict[str, Any], key: str) -> str:
    return str(snapshot.get(key) or "").strip()


def item_type_of(snapshot: dict[str, Any]) -> str:
    enterprise_type = _text(snapshot, "item_type").upper()
    if enterprise_type == "DOCUMENT":
        raise Unprojectable("document items are not product items")
    mapped = ITEM_TYPE_MAP.get(enterprise_type)
    if mapped is None:
        raise Unprojectable(f"unsupported item type {enterprise_type or '(missing)'}")
    return mapped


def lifecycle_of(snapshot: dict[str, Any]) -> str:
    return STATUS_MAP.get(_text(snapshot, "status").upper(), "draft")


def parse_timestamp(value: Any) -> datetime | None:
    """ISO-8601 or ``YYYY-MM-DD[ HH:MM:SS]`` text -> aware UTC datetime, else ``None``."""

    text = str(value or "").strip()
    if not text:
        return None
    try:
        parsed = datetime.fromisoformat(text.replace("Z", "+00:00").replace(" ", "T"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=UTC)


def item_fields(snapshot: dict[str, Any]) -> dict[str, Any]:
    """Keyword arguments for ``ProductItemCreate`` from an item snapshot."""

    key = _text(snapshot, "item_number")
    if not key:
        raise Unprojectable("item snapshot has no item_number")
    return {
        "item_type": item_type_of(snapshot),
        "item_key": key,
        "name": _text(snapshot, "name") or None,
        "description": _text(snapshot, "description") or None,
        "lifecycle_status": lifecycle_of(snapshot),
        "external_id": str(snapshot["id"]) if snapshot.get("id") is not None else None,
        "source_system": SOURCE_SYSTEM,
        "source_ref": _text(snapshot, "item_ref") or None,
    }


def revision_fields(snapshot: dict[str, Any]) -> dict[str, Any]:
    """Keyword arguments for ``ProductRevisionCreate`` from a revision snapshot."""

    revision = _text(snapshot, "revision_number")
    if not revision:
        raise Unprojectable("revision snapshot has no revision_number")
    return {
        "revision": revision,
        "lifecycle_status": lifecycle_of(snapshot),
        "effectivity_from": parse_timestamp(snapshot.get("valid_from")),
        "effectivity_to": parse_timestamp(snapshot.get("valid_to")),
        "external_id": str(snapshot["id"]) if snapshot.get("id") is not None else None,
        "source_system": SOURCE_SYSTEM,
        "source_ref": _text(snapshot, "revision_ref") or None,
    }


# --- BOM ------------------------------------------------------------------------------------------
# Enterprise BOM status -> AI BOM header lifecycle.
BOM_STATUS_MAP: dict[str, str] = {
    "DRAFT": "draft",
    "IN_REVIEW": "in_review",
    "RELEASED": "released",
    "SUPERSEDED": "superseded",
    "OBSOLETE": "obsolete",
}

# A BOM revision becomes the structure revision of its root item, so its status maps onto the *item*
# revision lifecycle (draft / active / released / obsolete).
BOM_REVISION_STATUS_MAP: dict[str, str] = {
    "DRAFT": "draft",
    "IN_REVIEW": "active",
    "RELEASED": "released",
    "SUPERSEDED": "obsolete",
    "OBSOLETE": "obsolete",
}

LINE_STATUS_MAP: dict[str, str] = {
    "DRAFT": "draft",
    "ACTIVE": "active",
    "INACTIVE": "inactive",
    "OBSOLETE": "obsolete",
}


MAX_REVISION_LENGTH = 64


def structure_revision_label(bom_number: str, revision_number: str) -> str:
    """Label of the product revision that represents a BOM revision: ``<bom number>/<revision>``.

    Namespacing by BOM keeps BOM structure revisions apart from PDM revisions of the same item
    (both may be called "A") and keeps the same item in two BOMs from sharing one structure
    revision. Labels over 64 characters are cut and gain a short digest of the full label, so they
    stay unique.
    """

    label = f"{bom_number.strip()}/{revision_number.strip()}"
    if len(label) <= MAX_REVISION_LENGTH:
        return label
    digest = hashlib.sha1(label.encode("utf-8")).hexdigest()[:8]  # noqa: S324 - not security
    return f"{label[: MAX_REVISION_LENGTH - 9]}~{digest}"


def bom_type_of(snapshot: dict[str, Any]) -> str:
    bom_type = _text(snapshot, "bom_type").upper()
    if bom_type not in BOM_TYPES:
        raise Unprojectable(f"unsupported BOM type {bom_type or '(missing)'}")
    return bom_type


def bom_number_of(snapshot: dict[str, Any]) -> str:
    number = _text(snapshot, "bom_number")
    if not number:
        raise Unprojectable("BOM snapshot has no bom_number")
    return number


def item_ref_of(ref: Any, *, role: str, reference: Any = None) -> tuple[str, str]:
    """``(ai_item_type, item_number)`` from a resolved ``{item_number, item_type}`` reference.

    ``None`` means the enterprise could not resolve the reference to a PDM item; the line is then
    skipped with a reason instead of inventing an item the PDM does not have.
    """

    if not isinstance(ref, dict) or not _text(ref, "item_number"):
        detail = f" ({reference})" if reference else ""
        raise Unprojectable(f"{role} is not a PDM item{detail}")
    return item_type_of(ref), _text(ref, "item_number")


def bom_header_fields(snapshot: dict[str, Any]) -> dict[str, Any]:
    """Keyword arguments for ``BomHeaderCreate``."""

    return {
        "bom_type": bom_type_of(snapshot),
        "bom_key": bom_number_of(snapshot),
        "name": _text(snapshot, "name") or None,
        "description": _text(snapshot, "description") or None,
        "lifecycle_status": BOM_STATUS_MAP.get(_text(snapshot, "status").upper(), "draft"),
        "external_id": str(snapshot["id"]) if snapshot.get("id") is not None else None,
        "source_system": SOURCE_SYSTEM,
        "source_ref": _text(snapshot, "bom_ref") or None,
    }


def bom_revision_fields(snapshot: dict[str, Any]) -> dict[str, Any]:
    """Keyword arguments for the ``ProductRevisionCreate`` that represents a BOM revision."""

    revision = _text(snapshot, "revision_number")
    if not revision:
        raise Unprojectable("BOM revision snapshot has no revision_number")
    status = BOM_REVISION_STATUS_MAP.get(_text(snapshot, "status").upper(), "draft")
    return {
        "revision": structure_revision_label(bom_number_of(snapshot), revision),
        "lifecycle_status": status,
        "effectivity_from": parse_timestamp(snapshot.get("valid_from")),
        "effectivity_to": parse_timestamp(snapshot.get("valid_to")),
        "external_id": str(snapshot["id"]) if snapshot.get("id") is not None else None,
        "source_system": SOURCE_SYSTEM,
        "source_ref": _text(snapshot, "revision_ref") or None,
    }


def bom_line_fields(snapshot: dict[str, Any]) -> dict[str, Any]:
    """Resolved identities and ``BomLineCreate`` arguments for a BOM line snapshot.

    The parent is the line's own parent when it has one, otherwise the BOM revision's root item.
    The parent revision label is the BOM revision number (see ``bom_revision_fields``).
    """

    line_ref = _text(snapshot, "line_ref")
    if not line_ref:
        raise Unprojectable("BOM line snapshot has no line_ref")
    revision = _text(snapshot, "revision_number")
    if not revision:
        raise Unprojectable("BOM line snapshot has no revision_number")
    child_type, child_number = item_ref_of(
        snapshot.get("child_item"), role="child", reference=snapshot.get("child_ref")
    )
    parent_ref = snapshot.get("parent_item") or snapshot.get("root_item")
    if not parent_ref:
        raise Unprojectable("line has no resolvable parent: the BOM revision has no root item")
    parent_type, parent_number = item_ref_of(parent_ref, role="parent")
    usage = _text(snapshot, "usage").upper()
    quantity = snapshot.get("quantity")
    try:
        quantity = float(quantity)
    except (TypeError, ValueError):
        quantity = 1.0
    return {
        "parent": (parent_type, parent_number),
        "child": (child_type, child_number),
        "revision": structure_revision_label(bom_number_of(snapshot), revision),
        "revision_lifecycle": BOM_REVISION_STATUS_MAP.get(
            _text(snapshot, "revision_status").upper(), "draft"
        ),
        "line": {
            "line_key": line_ref,
            "quantity": quantity if quantity > 0 else 1.0,
            "unit_of_measure": _text(snapshot, "uom") or "EA",
            "find_number": _text(snapshot, "find_number") or None,
            "sequence": max(int(snapshot.get("sequence") or 0), 0),
            "usage": usage if usage in LINE_USAGES else "DESIGN",
            "line_status": LINE_STATUS_MAP.get(_text(snapshot, "line_status").upper(), "active"),
            "is_reference": usage == "REFERENCE",
            "source_system": SOURCE_SYSTEM,
            "source_ref": line_ref,
            "external_id": str(snapshot["id"]) if snapshot.get("id") is not None else None,
        },
    }


def bom_substitute_fields(snapshot: dict[str, Any]) -> dict[str, Any]:
    """Resolved identities and ``BomLineCreate`` arguments for a BOM substitute snapshot.

    An enterprise substitute becomes an AI *alternate line*: a line under the same parent whose
    child is the substitute item, with ``substitute_for_item_id`` = the primary item and, when the
    substitute is attached to a specific line, ``alternate_of_line_id`` = that (projected) line.
    """

    substitute_id = snapshot.get("id")
    if substitute_id is None:
        raise Unprojectable("substitute snapshot has no id")
    revision = _text(snapshot, "revision_number")
    if not revision:
        raise Unprojectable("substitute snapshot has no revision_number")
    substitute_type, substitute_number = item_ref_of(
        snapshot.get("substitute_item"),
        role="substitute",
        reference=snapshot.get("substitute_ref"),
    )
    primary = snapshot.get("primary_item")
    if not primary:
        raise Unprojectable("substitute has no resolvable primary item")
    primary_type, primary_number = item_ref_of(
        primary, role="primary item", reference=snapshot.get("primary_ref")
    )
    parent_ref = snapshot.get("parent_item") or snapshot.get("root_item")
    if not parent_ref:
        raise Unprojectable(
            "substitute has no resolvable parent: the BOM revision has no root item"
        )
    parent_type, parent_number = item_ref_of(parent_ref, role="parent")
    status = _text(snapshot, "status").upper()
    try:
        ratio = float(snapshot.get("ratio"))
    except (TypeError, ValueError):
        ratio = 1.0
    return {
        "parent": (parent_type, parent_number),
        "child": (substitute_type, substitute_number),
        "primary": (primary_type, primary_number),
        "primary_line_ref": _text(snapshot, "primary_line_ref") or None,
        "revision": structure_revision_label(bom_number_of(snapshot), revision),
        "revision_lifecycle": BOM_REVISION_STATUS_MAP.get(
            _text(snapshot, "revision_status").upper(), "draft"
        ),
        "line": {
            "line_key": substitute_line_key(substitute_id),
            "quantity": ratio if ratio > 0 else 1.0,
            "unit_of_measure": "EA",
            "usage": "DESIGN",
            "line_status": "active" if status in ("", "ACTIVE") else "inactive",
            "attributes": {
                "substitute_group": _text(snapshot, "substitute_group"),
                "priority": snapshot.get("priority"),
                "ratio": ratio,
            },
            "source_system": SOURCE_SYSTEM,
            "source_ref": substitute_line_key(substitute_id),
            "external_id": str(substitute_id),
        },
    }


def substitute_line_key(substitute_id: Any) -> str:
    """The AI line key that represents an enterprise substitute (distinct from ``line_ref``s)."""

    return f"SUB-{substitute_id}"


# --- Change management (graph) --------------------------------------------------------------------
CHANGE_REQUEST_EVENTS = frozenset(
    {
        "ChangeRequestCreated",
        "ChangeRequestSubmitted",
        "ChangeRequestScreened",
        "ChangeRequestPromoted",
    }
)
CHANGE_ORDER_EVENTS = frozenset(
    {
        "ChangeOrderCreated",
        "ChangeOrderSubmitted",
        "ChangeOrderApproved",
        "ChangeOrderRejected",
        "ChangeOrderReturned",
        "ChangeOrderReleased",
        "ChangeOrderCancelled",
    }
)
CHANGE_AFFECTED_EVENTS = frozenset({"ChangeAffectedItemAdded", "ChangeAffectedItemRemoved"})
QUALITY_ISSUE_EVENTS = frozenset({"QualityIssueCreated", "QualityIssueStatusChanged"})

PROJECTED_EVENTS = (
    PROJECTED_EVENTS
    | CHANGE_REQUEST_EVENTS
    | CHANGE_ORDER_EVENTS
    | CHANGE_AFFECTED_EVENTS
    | QUALITY_ISSUE_EVENTS
)

# Enterprise statuses after which a change no longer proceeds. The graph entity stays (history,
# where-changed queries) but is marked inactive; the real status is always kept in `properties`.
_INACTIVE_CHANGE_STATUSES = frozenset({"REJECTED", "WITHDRAWN", "CANCELLED"})

REQUEST_ENTITY_TYPE = "change_request"
ORDER_ENTITY_TYPE = "engineering_change"
AFFECTS = "affects"


def _change_entity(
    snapshot: dict[str, Any], *, key_field: str, entity_type: str, properties: dict[str, Any]
) -> dict[str, Any]:
    key = _text(snapshot, key_field)
    if not key:
        raise Unprojectable(f"change snapshot has no {key_field}")
    status = _text(snapshot, "status").upper()
    ref_field = "order_ref" if entity_type == ORDER_ENTITY_TYPE else "request_ref"
    return {
        "entity_type": entity_type,
        "stable_key": key,
        "name": _text(snapshot, "title") or key,
        "description": _text(snapshot, "description") or None,
        "lifecycle_status": "inactive" if status in _INACTIVE_CHANGE_STATUSES else "active",
        "external_id": str(snapshot["id"]) if snapshot.get("id") is not None else None,
        "source_system": SOURCE_SYSTEM,
        "source_ref": _text(snapshot, ref_field) or None,
        "properties": {"status": status, **properties},
    }


def change_request_fields(snapshot: dict[str, Any]) -> dict[str, Any]:
    """``GraphEntityCreate`` arguments for a change request."""

    return _change_entity(
        snapshot,
        key_field="request_number",
        entity_type=REQUEST_ENTITY_TYPE,
        properties={
            "category": _text(snapshot, "category"),
            "priority": _text(snapshot, "priority"),
            "reason": _text(snapshot, "reason"),
        },
    )


def change_order_fields(snapshot: dict[str, Any]) -> dict[str, Any]:
    """``GraphEntityCreate`` arguments for a change order."""

    return _change_entity(
        snapshot,
        key_field="order_number",
        entity_type=ORDER_ENTITY_TYPE,
        properties={
            "request_number": _text(snapshot, "request_number") or None,
            "effective_strategy": _text(snapshot, "effective_strategy"),
            "released_at": _text(snapshot, "released_at") or None,
        },
    )


def change_affected_fields(snapshot: dict[str, Any]) -> dict[str, Any]:
    """The order, the graph target and the edge properties for one affected item.

    The target is a PDM item or a BOM (the enterprise resolved it); anything else is skipped with a
    reason instead of linking the change to an entity that does not exist in the AI graph.
    """

    order_number = _text(snapshot, "order_number")
    if not order_number:
        raise Unprojectable("affected-item snapshot has no order_number")
    target = snapshot.get("target")
    if not isinstance(target, dict):
        unknown = _text(snapshot, "object_id") or "unknown"
        raise Unprojectable(f"affected object is not a PDM item or BOM ({unknown})")
    if target.get("kind") == "bom":
        number = _text(target, "bom_number")
        bom_type = _text(target, "bom_type").upper()
        if not number or bom_type not in BOM_TYPES:
            raise Unprojectable("affected BOM reference is incomplete")
        resolved: tuple[str, str, str] = ("bom", bom_type, number)
    else:
        item_type, number = item_ref_of(target, role="affected item")
        resolved = ("item", item_type, number)
    return {
        "order_number": order_number,
        "target": resolved,
        "removed": bool(snapshot.get("removed")),
        "properties": {
            "disposition": _text(snapshot, "disposition") or None,
            "object_type": _text(snapshot, "object_type") or None,
            "label": _text(snapshot, "object_label") or None,
        },
        "source_ref": ":".join(
            (order_number, _text(snapshot, "object_type"), _text(snapshot, "object_id"))
        ),
    }


# --- Quality issues -
def _choice(snapshot: dict[str, Any], field: str, allowed: tuple[str, ...], default: str) -> str:
    value = _text(snapshot, field).lower() or default
    if value not in allowed:
        raise Unprojectable(f"unsupported quality {field} {value}")
    return value


def quality_issue_fields(snapshot: dict[str, Any]) -> dict[str, Any]:
    """``QualityIssueCreate`` arguments plus the product/component item references of an issue."""

    code = _text(snapshot, "code")
    if not code:
        raise Unprojectable("quality issue snapshot has no code")
    product = snapshot.get("product_item")
    component = snapshot.get("component_item")
    return {
        "issue": {
            "issue_key": code,
            "title": _text(snapshot, "title") or None,
            "description": _text(snapshot, "description") or None,
            "issue_type": _choice(snapshot, "issue_type", ISSUE_TYPES, "nonconformance"),
            "severity": _choice(snapshot, "severity", ISSUE_SEVERITIES, "medium"),
            "status": _choice(snapshot, "status", ISSUE_STATUSES, "open"),
            "disposition": _choice(snapshot, "disposition", ISSUE_DISPOSITIONS, "none"),
            "detected_at": parse_timestamp(snapshot.get("detected_at")),
            "external_id": str(snapshot["id"]) if snapshot.get("id") is not None else None,
            "source_system": SOURCE_SYSTEM,
            "source_ref": _text(snapshot, "issue_ref") or None,
        },
        "product": item_ref_of(product, role="product") if product else None,
        "component": item_ref_of(component, role="component") if component else None,
    }


# --- Corrective actions and inspections -----------------------------------------------------------
QUALITY_ACTION_EVENTS = frozenset({"CorrectiveActionChanged"})
QUALITY_INSPECTION_EVENTS = frozenset(
    {"QualityInspectionRecorded", "QualityInspectionStatusChanged"}
)

PROJECTED_EVENTS = PROJECTED_EVENTS | QUALITY_ACTION_EVENTS | QUALITY_INSPECTION_EVENTS

_MAX_EVIDENCE = 200  # the AI schema's own bound


def _count(snapshot: dict[str, Any], field: str) -> int | None:
    try:
        number = int(snapshot.get(field))
    except (TypeError, ValueError):
        return None
    return number if number >= 0 else None


def quality_action_fields(snapshot: dict[str, Any]) -> dict[str, Any]:
    """``QualityActionCreate`` arguments (minus the issue id) and the issue code it belongs to.

    An action cannot exist without its issue, so a snapshot that names none is unprojectable; one
    that names an issue the AI platform has not received yet is retried by the projector.
    """

    code = _text(snapshot, "code")
    if not code:
        raise Unprojectable("corrective action snapshot has no code")
    issue_code = _text(snapshot, "issue_code")
    if not issue_code:
        raise Unprojectable("corrective action has no quality issue")
    evidence = snapshot.get("evidence")
    entries = evidence if isinstance(evidence, list) else []
    kept = [e for e in entries if isinstance(e, dict)][:_MAX_EVIDENCE]
    return {
        "issue_key": issue_code,
        "action": {
            "action_key": code,
            "title": _text(snapshot, "title") or None,
            "description": _text(snapshot, "description") or None,
            "action_type": _choice(snapshot, "action_type", ACTION_TYPES, "corrective"),
            "status": _choice(snapshot, "status", ACTION_STATUSES, "open"),
            "owner_user": _text(snapshot, "owner") or None,
            "due_at": parse_timestamp(snapshot.get("due_at")),
            "effectiveness": _choice(snapshot, "effectiveness", ACTION_EFFECTIVENESS, "pending"),
            "evidence": kept,
            "external_id": str(snapshot["id"]) if snapshot.get("id") is not None else None,
            "source_system": SOURCE_SYSTEM,
            "source_ref": _text(snapshot, "action_ref") or None,
        },
    }


def quality_inspection_fields(snapshot: dict[str, Any]) -> dict[str, Any]:
    """``InspectionCreate`` arguments plus the item and issue references of an inspection.

    The enterprise links inspections to products and components through objects, and to operations
    through manufacturing objects; only the item references have an AI counterpart, so the operation
    link is not projected.
    """

    code = _text(snapshot, "code")
    if not code:
        raise Unprojectable("inspection snapshot has no code")
    product = snapshot.get("product_item")
    component = snapshot.get("component_item")
    result = snapshot.get("result")
    return {
        "issue_key": _text(snapshot, "issue_code") or None,
        "product": item_ref_of(product, role="product") if product else None,
        "component": item_ref_of(component, role="component") if component else None,
        "inspection": {
            "inspection_key": code,
            "title": _text(snapshot, "title") or None,
            "description": _text(snapshot, "requirement_text") or None,
            "inspection_type": _choice(snapshot, "inspection_type", INSPECTION_TYPES, "incoming"),
            "status": _choice(snapshot, "status", INSPECTION_STATUSES, "planned"),
            "characteristic": _text(snapshot, "characteristic") or None,
            "sample_size": _count(snapshot, "sample_size"),
            "passed_count": _count(snapshot, "passed_count"),
            "failed_count": _count(snapshot, "failed_count"),
            "performed_by": _text(snapshot, "performed_by") or None,
            "performed_at": parse_timestamp(snapshot.get("performed_at")),
            "result": result if isinstance(result, dict) else {},
            "external_id": str(snapshot["id"]) if snapshot.get("id") is not None else None,
            "source_system": SOURCE_SYSTEM,
            "source_ref": _text(snapshot, "inspection_ref") or None,
        },
    }


# --- Department access ---------------------------------------------------------------------
# The owning organization of a synced record travels in its snapshot. The projector stores it in
# ``ai.record_access`` so the database can apply the caller's department scope (migration 0029).
# --- MES core (factory nodes, resources, process plans, work orders) ---------------------------
# Each is a graph entity whose type is the enterprise record type, so department access links it
# directly (``ai.record_access`` / ``graph_entities.access_type``). A plan or order carries its
# relationships in the snapshot as codes; the projector resolves them to entities and keeps the
# edges equal to the snapshot (adds the new, removes the stale).
MES_NODE_EVENTS = frozenset({"MesFactoryNodeCreated", "MesFactoryNodeUpdated"})
MES_RESOURCE_EVENTS = frozenset(
    {"MesResourceCreated", "MesResourceUpdated", "MesResourceStatusChanged"}
)
MES_PLAN_EVENTS = frozenset(
    {
        "MesProcessPlanCreated",
        "MesProcessPlanUpdated",
        "MesProcessPlanReleased",
        "MesProcessPlanRevised",
        "MesProcessPlanObsoleted",
        "MesOperationChanged",
    }
)
MES_ORDER_EVENTS = frozenset(
    {
        "MesWorkOrderCreated",
        "MesWorkOrderUpdated",
        "MesWorkOrderReleased",
        "MesWorkOrderCancelled",
        "MesOperationScheduled",
        "MesOperationUnscheduled",
        "MesWorkOrderStarted",
        "MesWorkOrderCompleted",
        "MesOperationCompleted",
    }
)
# Genealogy: lots, serials and the executions that made and used them. A lot is keyed by item and
# lot number, a serial by item and its id (a serial can be renumbered), an execution by its id.
MES_LOT_EVENTS = frozenset({"MesLotCreated", "MesLotUpdated", "MesLotSplit"})
MES_SERIAL_EVENTS = frozenset({"MesSerialCreated", "MesSerialUpdated", "MesSerialRenumbered"})
MES_EXECUTION_EVENTS = frozenset(
    {
        "MesExecutionStarted",
        "MesExecutionEnded",
        "MesExecutionSigned",
        "MesExecutionAmended",
        "MesMaterialConsumed",
    }
)
MES_SERVICE_EVENTS = frozenset(
    {"MesServiceRequestCreated", "MesServiceRequestChanged", "MesServiceActionRecorded"}
)
MES_DISPATCH_EVENTS = frozenset({"MesDispatchListChanged"})
MES_VENDOR_EVENTS = frozenset({"MesVendorChanged"})
MES_SOURCING_EVENTS = frozenset({"MesSourcingEventChanged", "MesSourcingBidReceived"})
MES_AGREEMENT_EVENTS = frozenset({"MesPurchaseAgreementChanged"})
# Purchasing (the procurement module): requisitions, purchase orders and vendor invoices.
PROC_REQUISITION_EVENTS = frozenset(
    {
        "ProcRequisitionSubmitted",
        "ProcRequisitionApproved",
        "ProcRequisitionDecided",
        "ProcRequisitionStepTaken",
    }
)
PROC_ORDER_EVENTS = frozenset(
    {
        "ProcOrderChanged",
        "ProcOrderApproved",
        "ProcOrderAcknowledged",
        "ProcOrderReceived",
        "ProcOrderStepTaken",
        "ProcOrderImported",
    }
)
PROC_INVOICE_EVENTS = frozenset(
    {"ProcInvoiceRouted", "ProcInvoiceChanged", "ProcInvoiceHandedOff", "ProcInvoicePaid"}
)
MES_DELETED_EVENTS: dict[str, str] = {
    "MesFactoryNodeDeleted": "mes_factory_node",
    "MesResourceDeleted": "mes_resource",
    "MesProcessPlanDeleted": "mes_process_plan",
    "MesWorkOrderDeleted": "mes_work_order",
}
PROJECTED_EVENTS = (
    PROJECTED_EVENTS
    | MES_NODE_EVENTS
    | MES_RESOURCE_EVENTS
    | MES_PLAN_EVENTS
    | MES_ORDER_EVENTS
    | MES_LOT_EVENTS
    | MES_SERIAL_EVENTS
    | MES_EXECUTION_EVENTS
    | MES_SERVICE_EVENTS
    | MES_DISPATCH_EVENTS
    | MES_VENDOR_EVENTS
    | MES_SOURCING_EVENTS
    | MES_AGREEMENT_EVENTS
    | PROC_REQUISITION_EVENTS
    | PROC_ORDER_EVENTS
    | PROC_INVOICE_EVENTS
    | frozenset(MES_DELETED_EVENTS)
)

MES_NODE = "mes_factory_node"
MES_RESOURCE = "mes_resource"
MES_PLAN = "mes_process_plan"
MES_ORDER = "mes_work_order"
MES_LOT = "mes_lot"
MES_SERIAL = "mes_serial"
MES_EXECUTION = "mes_operation_execution"
MES_SERVICE = "mes_service_request"
MES_DISPATCH = "mes_dispatch_list"
MES_VENDOR = "mes_vendor"
MES_SOURCING = "mes_sourcing_event"
MES_AGREEMENT = "mes_purchase_agreement"
PROC_REQUISITION = "proc_requisition"
PROC_ORDER = "proc_order"
PROC_INVOICE = "proc_invoice"

# Enterprise status -> AI lifecycle state. The enterprise status is always kept in ``properties``.
_MES_LIFECYCLE: dict[str, dict[str, str]] = {
    MES_NODE: {"ACTIVE": "active", "INACTIVE": "inactive"},
    MES_RESOURCE: {
        "ACTIVE": "active",
        "MAINTENANCE": "inactive",
        "OUT_OF_SERVICE": "inactive",
        "RETIRED": "archived",
    },
    MES_PLAN: {
        "DRAFT": "draft",
        "RELEASED": "released",
        "SUPERSEDED": "obsolete",
        "OBSOLETE": "obsolete",
    },
    MES_ORDER: {
        "DRAFT": "draft",
        "RELEASED": "released",
        "IN_PROGRESS": "active",
        "COMPLETED": "inactive",
        "CANCELLED": "inactive",
    },
    MES_LOT: {
        "AVAILABLE": "active",
        "QUARANTINED": "inactive",
        "CONSUMED": "inactive",
        "SCRAPPED": "archived",
    },
    MES_SERIAL: {
        "IN_PROCESS": "active",
        "FINISHED": "released",
        "CONSUMED": "inactive",
        "SCRAPPED": "archived",
    },
    MES_EXECUTION: {"OPEN": "active", "ENDED": "inactive"},
    MES_SERVICE: {
        "OPEN": "active",
        "PLANNED": "active",
        "IN_SERVICE": "active",
        "COMPLETED": "inactive",
        "CANCELLED": "archived",
    },
    MES_DISPATCH: {
        "DRAFT": "draft",
        "READY": "released",
        "DISPATCHED": "active",
        "DELIVERED": "inactive",
        "CANCELLED": "archived",
    },
    MES_VENDOR: {
        "CANDIDATE": "draft",
        "QUALIFIED": "active",
        "SUSPENDED": "inactive",
        "DISQUALIFIED": "archived",
    },
    MES_SOURCING: {
        "DRAFT": "draft",
        "RFP_ISSUED": "active",
        "UNDER_REVIEW": "active",
        "RECOMMENDED": "active",
        "APPROVED": "active",
        "AWARDED": "inactive",
        "CANCELLED": "archived",
    },
    MES_AGREEMENT: {
        "DRAFT": "draft",
        "SENT": "active",
        "EXECUTED": "released",
        "CANCELLED": "archived",
    },
    # The customer names its own purchasing statuses; the enterprise sends a fixed vocabulary here
    # (``status``) and the customer's own wording as ``status_label``.
    PROC_REQUISITION: {
        "DRAFT": "draft",
        "IN_APPROVAL": "active",
        "APPROVED": "released",
        "OPEN": "active",
        "DONE": "inactive",
        "CANCELLED": "archived",
    },
    PROC_ORDER: {
        "DRAFT": "draft",
        "IN_APPROVAL": "active",
        "APPROVED": "released",
        "OPEN": "active",
        "DONE": "inactive",
        "CANCELLED": "archived",
    },
    PROC_INVOICE: {"OPEN": "active", "DONE": "inactive", "CANCELLED": "archived"},
}


def _mes_entity(
    snapshot: dict[str, Any], *, entity_type: str, key: str, name: str, properties: dict[str, Any]
) -> dict[str, Any]:
    if not key:
        raise Unprojectable(f"{entity_type} snapshot has no identifier")
    status = _text(snapshot, "status").upper()
    lifecycle = _MES_LIFECYCLE[entity_type].get(status)
    if lifecycle is None:
        raise Unprojectable(f"unsupported {entity_type} status {status or '(missing)'}")
    return {
        "entity_type": entity_type,
        "stable_key": key,
        "name": name or key,
        "description": _text(snapshot, "description") or None,
        "lifecycle_status": lifecycle,
        "external_id": str(snapshot["id"]) if snapshot.get("id") is not None else None,
        "source_system": SOURCE_SYSTEM,
        "source_ref": key,
        "properties": {"status": status, **properties},
    }


def _codes(snapshot: dict[str, Any], field: str) -> list[str]:
    value = snapshot.get(field)
    if not isinstance(value, list):
        return []
    return sorted({str(code).strip() for code in value if str(code).strip()})


def _bom_ref(value: Any) -> tuple[str, str] | None:
    """``(bom_type, bom_number)`` of a BOM the snapshot names, else None."""

    if not isinstance(value, dict):
        return None
    number = _text(value, "bom_number")
    bom_type = _text(value, "bom_type").upper()
    if not number:
        return None
    if bom_type not in BOM_TYPES:
        raise Unprojectable(f"unsupported BOM type {bom_type or '(missing)'}")
    return bom_type, number


def mes_plan_key(code: str, revision: Any) -> str:
    return f"{str(code).strip()}@{int(revision)}"


def mes_node_fields(snapshot: dict[str, Any]) -> dict[str, Any]:
    """The entity of a factory node and the code of its parent node."""

    code = _text(snapshot, "code")
    return {
        "entity": _mes_entity(
            snapshot,
            entity_type=MES_NODE,
            key=code,
            name=_text(snapshot, "name"),
            properties={
                "code": code,
                "node_type": _text(snapshot, "node_type"),
                "time_zone": _text(snapshot, "time_zone") or None,
                "parent_code": _text(snapshot, "parent_code") or None,
            },
        ),
        "parent": _text(snapshot, "parent_code") or None,
    }


def mes_resource_fields(snapshot: dict[str, Any]) -> dict[str, Any]:
    """The entity of a resource and the code of the node it stands at."""

    code = _text(snapshot, "code")
    return {
        "entity": _mes_entity(
            snapshot,
            entity_type=MES_RESOURCE,
            key=code,
            name=_text(snapshot, "name"),
            properties={
                "code": code,
                "resource_type": _text(snapshot, "resource_type"),
                "manufacturer": _text(snapshot, "manufacturer") or None,
                "model": _text(snapshot, "model") or None,
                "serial_number": _text(snapshot, "serial_number") or None,
                "capacity_per_hour": snapshot.get("capacity_per_hour"),
                "calibration_due_on": snapshot.get("calibration_due_on"),
                "skills": _codes(snapshot, "skills"),
                "node_code": _text(snapshot, "node_code") or None,
            },
        ),
        "node": _text(snapshot, "node_code") or None,
    }


def mes_plan_fields(snapshot: dict[str, Any]) -> dict[str, Any]:
    """A process plan revision as an entity, and what it points at (MBOM, BOP, centres...)."""

    code = _text(snapshot, "code")
    try:
        revision = int(snapshot.get("revision"))
    except (TypeError, ValueError):
        raise Unprojectable("process plan snapshot has no revision") from None
    mbom = _bom_ref(snapshot.get("mbom"))
    if mbom is not None and mbom[0] != "MBOM":
        raise Unprojectable(f"a plan builds an MBOM, not a {mbom[0]}")
    bop = _bom_ref(snapshot.get("bop"))
    operations = snapshot.get("operations") if isinstance(snapshot.get("operations"), list) else []
    return {
        "entity": _mes_entity(
            snapshot,
            entity_type=MES_PLAN,
            key=mes_plan_key(code, revision) if code else "",
            name=f"{_text(snapshot, 'name') or code} (rev {revision})",
            properties={
                "code": code,
                "revision": revision,
                "mbom": snapshot.get("mbom"),
                "bop": snapshot.get("bop"),
                "operations": operations,
                "operations_truncated": bool(snapshot.get("operations_truncated")),
                "released_at": snapshot.get("released_at"),
            },
        ),
        "mbom": mbom,
        "bop": bop,
        "work_centres": _codes(snapshot, "work_centres"),
        "resources": _codes(snapshot, "resources"),
    }


def mes_order_fields(snapshot: dict[str, Any]) -> dict[str, Any]:
    """The entity of a work order, the plan revision it executes and the resources booked for it."""

    number = _text(snapshot, "number")
    plan = snapshot.get("plan")
    plan_key = None
    if isinstance(plan, dict) and _text(plan, "code"):
        try:
            plan_key = mes_plan_key(_text(plan, "code"), plan.get("revision"))
        except (TypeError, ValueError):
            raise Unprojectable("work order names no plan revision") from None
    operations = snapshot.get("operations") if isinstance(snapshot.get("operations"), list) else []
    return {
        "entity": _mes_entity(
            snapshot,
            entity_type=MES_ORDER,
            key=number,
            name=_text(snapshot, "name") or number,
            properties={
                "number": number,
                "reference": _text(snapshot, "reference") or None,
                "quantity": snapshot.get("quantity"),
                "uom": _text(snapshot, "uom") or None,
                "priority": snapshot.get("priority"),
                "due_date": snapshot.get("due_date"),
                "plan": plan if isinstance(plan, dict) else None,
                "planned_minutes": snapshot.get("planned_minutes"),
                "operations": operations,
                "operations_truncated": bool(snapshot.get("operations_truncated")),
                "released_at": snapshot.get("released_at"),
                "documents": snapshot.get("documents")
                if isinstance(snapshot.get("documents"), list)
                else [],
            },
        ),
        "plan": plan_key,
        "resources": _codes(snapshot, "resources"),
    }


def mes_lot_key(item: str, lot: str) -> str:
    return f"{item.strip()}:{lot.strip()}"


def mes_serial_key(item: str, serial_id: Any) -> str:
    return f"{item.strip()}#{int(serial_id)}"


def mes_execution_key(execution_id: Any) -> str:
    return f"EX-{int(execution_id)}"


def mes_lot_fields(snapshot: dict[str, Any]) -> dict[str, Any]:
    """The entity of a lot, the work order that made it and the lot it was split from."""

    item = _text(snapshot, "item_number")
    lot = _text(snapshot, "lot_number")
    if not item or not lot:
        raise Unprojectable("lot snapshot has no item or lot number")
    split_from = _text(snapshot, "split_from")
    return {
        "entity": _mes_entity(
            snapshot,
            entity_type=MES_LOT,
            key=mes_lot_key(item, lot),
            name=f"Lot {lot} ({item})",
            properties={
                "item_number": item,
                "lot_number": lot,
                "source": _text(snapshot, "source") or None,
                "quantity_initial": snapshot.get("quantity_initial"),
                "quantity_remaining": snapshot.get("quantity_remaining"),
                "uom": _text(snapshot, "uom") or None,
                "expires_on": snapshot.get("expires_on"),
                "supplier_ref": _text(snapshot, "supplier_ref") or None,
                "work_order": _text(snapshot, "work_order") or None,
                "split_from": split_from or None,
            },
        ),
        "work_order": _text(snapshot, "work_order") or None,
        "split_from": mes_lot_key(item, split_from) if split_from else None,
    }


def mes_serial_fields(snapshot: dict[str, Any]) -> dict[str, Any]:
    """The entity of a serial and the work order that made it."""

    item = _text(snapshot, "item_number")
    serial = _text(snapshot, "serial_number")
    if not item or not serial or snapshot.get("id") is None:
        raise Unprojectable("serial snapshot has no item, number or id")
    return {
        "entity": _mes_entity(
            snapshot,
            entity_type=MES_SERIAL,
            key=mes_serial_key(item, snapshot["id"]),
            name=f"Serial {serial} ({item})",
            properties={
                "item_number": item,
                "serial_number": serial,
                "work_order": _text(snapshot, "work_order") or None,
            },
        ),
        "work_order": _text(snapshot, "work_order") or None,
    }


def mes_execution_fields(snapshot: dict[str, Any]) -> dict[str, Any]:
    """The entity of an execution, its work order and what it used (lot keys and serial keys)."""

    if snapshot.get("id") is None:
        raise Unprojectable("execution snapshot has no id")
    order = _text(snapshot, "work_order")
    operation = _text(snapshot, "operation")
    lots: list[str] = []
    serials: list[str] = []
    consumed = snapshot.get("consumed") if isinstance(snapshot.get("consumed"), list) else []
    for use in consumed:
        if not isinstance(use, dict):
            continue
        item = _text(use, "item_number")
        if use.get("serial_id") is not None and item:
            serials.append(mes_serial_key(item, use["serial_id"]))
        elif _text(use, "lot_number") and item:
            lots.append(mes_lot_key(item, _text(use, "lot_number")))
    return {
        "entity": _mes_entity(
            snapshot,
            entity_type=MES_EXECUTION,
            key=mes_execution_key(snapshot["id"]),
            name=f"{order} {operation}".strip() or mes_execution_key(snapshot["id"]),
            properties={
                "work_order": order or None,
                "operation": operation or None,
                "kind": _text(snapshot, "kind") or None,
                "started_at": snapshot.get("started_at"),
                "ended_at": snapshot.get("ended_at"),
                "qty_accepted": snapshot.get("qty_accepted"),
                "qty_rejected": snapshot.get("qty_rejected"),
                "time_source": _text(snapshot, "time_source") or None,
                "signed": bool(snapshot.get("signed")),
                "consumed": consumed,
                "consumed_truncated": bool(snapshot.get("consumed_truncated")),
            },
        ),
        "work_order": order or None,
        "lots": sorted(set(lots)),
        "serials": sorted(set(serials)),
    }


def mes_service_fields(snapshot: dict[str, Any]) -> dict[str, Any]:
    """The entity of a service request, the unit (or the factory's machine) it is for and the parts
    it put in and took out."""

    number = _text(snapshot, "number")
    serial = snapshot.get("serial") if isinstance(snapshot.get("serial"), dict) else {}
    machine = snapshot.get("machine") if isinstance(snapshot.get("machine"), dict) else {}
    serial_key = None
    if _text(serial, "item_number") and serial.get("id") is not None:
        serial_key = mes_serial_key(_text(serial, "item_number"), serial["id"])
    installed: set[tuple[str, str]] = set()
    removed: set[tuple[str, str]] = set()
    actions = snapshot.get("actions") if isinstance(snapshot.get("actions"), list) else []

    def part_key(part: Any) -> tuple[str, str] | None:
        if not isinstance(part, dict) or not _text(part, "item_number"):
            return None
        if _text(part, "lot_number"):
            return MES_LOT, mes_lot_key(_text(part, "item_number"), _text(part, "lot_number"))
        if part.get("serial_id") is not None:
            return MES_SERIAL, mes_serial_key(_text(part, "item_number"), part["serial_id"])
        return None

    for action in actions:
        if not isinstance(action, dict):
            continue
        if (key := part_key(action.get("installed"))) is not None:
            installed.add(key)
        if (key := part_key(action.get("removed"))) is not None:
            removed.add(key)
    return {
        "entity": _mes_entity(
            snapshot,
            entity_type=MES_SERVICE,
            key=number,
            name=f"{number} {_text(snapshot, 'title')}".strip(),
            properties={
                "number": number,
                "title": _text(snapshot, "title") or None,
                "priority": snapshot.get("priority"),
                "serial": serial or None,
                "machine": machine or None,
                "started_at": snapshot.get("started_at"),
                "completed_at": snapshot.get("completed_at"),
                "actions": actions,
                "actions_truncated": bool(snapshot.get("actions_truncated")),
            },
        ),
        "serial": serial_key,
        "installed": sorted(installed),
        "removed": sorted(removed),
    }


def _goods_keys(lines: list[Any]) -> tuple[set[tuple[str, str]], set[str]]:
    """The lots and serials the lines name, as ``(entity type, key)``, and their orders."""

    goods: set[tuple[str, str]] = set()
    orders: set[str] = set()
    for line in lines:
        if not isinstance(line, dict) or not _text(line, "item_number"):
            continue
        if _text(line, "lot_number"):
            goods.add((MES_LOT, mes_lot_key(_text(line, "item_number"), _text(line, "lot_number"))))
        elif line.get("serial_id") is not None:
            goods.add((MES_SERIAL, mes_serial_key(_text(line, "item_number"), line["serial_id"])))
        if _text(line, "work_order"):
            orders.add(_text(line, "work_order"))
    return goods, orders


def mes_dispatch_fields(snapshot: dict[str, Any]) -> dict[str, Any]:
    """The entity of a dispatch list, the goods on it and the orders they came from."""

    number = _text(snapshot, "number")
    lines = snapshot.get("lines") if isinstance(snapshot.get("lines"), list) else []
    goods, orders = _goods_keys(lines)
    return {
        "entity": _mes_entity(
            snapshot,
            entity_type=MES_DISPATCH,
            key=number,
            name=f"{number} {_text(snapshot, 'customer')}".strip(),
            properties={
                "number": number,
                "customer": _text(snapshot, "customer") or None,
                "customer_ref": _text(snapshot, "customer_ref") or None,
                "planned_date": snapshot.get("planned_date"),
                "carrier": _text(snapshot, "carrier") or None,
                "dispatched_at": snapshot.get("dispatched_at"),
                "delivered_at": snapshot.get("delivered_at"),
                "lines": lines,
                "lines_truncated": bool(snapshot.get("lines_truncated")),
            },
        ),
        "goods": sorted(goods),
        "orders": sorted(orders),
    }


def mes_vendor_fields(snapshot: dict[str, Any]) -> dict[str, Any]:
    """The entity of a vendor (code, name, qualification status)."""

    code = _text(snapshot, "code")
    return {
        "entity": _mes_entity(
            snapshot,
            entity_type=MES_VENDOR,
            key=code,
            name=_text(snapshot, "name") or code,
            properties={"code": code, "qualified_at": snapshot.get("qualified_at")},
        )
    }


def mes_sourcing_fields(snapshot: dict[str, Any]) -> dict[str, Any]:
    """The entity of a sourcing event, the order it buys for and the vendors invited."""

    number = _text(snapshot, "number")
    bidders = snapshot.get("bidders") if isinstance(snapshot.get("bidders"), list) else []
    vendors = sorted(
        {_text(b, "vendor") for b in bidders if isinstance(b, dict) and _text(b, "vendor")}
    )
    return {
        "entity": _mes_entity(
            snapshot,
            entity_type=MES_SOURCING,
            key=number,
            name=f"{number} {_text(snapshot, 'title')}".strip(),
            properties={
                "number": number,
                "title": _text(snapshot, "title") or None,
                "work_order": _text(snapshot, "work_order") or None,
                "bids_due": snapshot.get("bids_due"),
                "lines": snapshot.get("lines") if isinstance(snapshot.get("lines"), list) else [],
                "bidders": bidders,
                "bids": snapshot.get("bids") if isinstance(snapshot.get("bids"), list) else [],
            },
        ),
        "order": _text(snapshot, "work_order") or None,
        "vendors": vendors,
    }


def mes_agreement_fields(snapshot: dict[str, Any]) -> dict[str, Any]:
    """The entity of a purchase agreement, its event and vendor, and the lots received."""

    number = _text(snapshot, "number")
    received = (
        snapshot.get("received_lots") if isinstance(snapshot.get("received_lots"), list) else []
    )
    lots = sorted(
        {
            mes_lot_key(_text(lot, "item_number"), _text(lot, "lot_number"))
            for lot in received
            if isinstance(lot, dict) and _text(lot, "item_number") and _text(lot, "lot_number")
        }
    )
    return {
        "entity": _mes_entity(
            snapshot,
            entity_type=MES_AGREEMENT,
            key=number,
            name=number,
            properties={
                "number": number,
                "event": _text(snapshot, "event") or None,
                "vendor": _text(snapshot, "vendor") or None,
                "total": snapshot.get("total"),
                "currency": _text(snapshot, "currency") or None,
                "erp_reference": _text(snapshot, "erp_reference") or None,
                "sent_at": snapshot.get("sent_at"),
                "executed_at": snapshot.get("executed_at"),
                "lines": snapshot.get("lines") if isinstance(snapshot.get("lines"), list) else [],
                "received_lots": received,
            },
        ),
        "event": _text(snapshot, "event") or None,
        "vendor": _text(snapshot, "vendor") or None,
        "lots": lots,
    }


def proc_requisition_fields(snapshot: dict[str, Any]) -> dict[str, Any]:
    """The entity of a purchase requisition, the work order it is for and the items it asks for."""

    number = _text(snapshot, "number")
    return {
        "entity": _mes_entity(
            snapshot,
            entity_type=PROC_REQUISITION,
            key=number,
            name=f"{number} {_text(snapshot, 'title')}".strip(),
            properties={
                "number": number,
                "title": _text(snapshot, "title") or None,
                "status_label": _text(snapshot, "status_label") or None,
                "source_kind": _text(snapshot, "source_kind") or None,
                "source_ref": _text(snapshot, "source_ref") or None,
                "work_order": _text(snapshot, "work_order") or None,
                "need_by": snapshot.get("need_by"),
                "currency": _text(snapshot, "currency") or None,
                "total_minor": snapshot.get("total_minor"),
                "lines": snapshot.get("lines") if isinstance(snapshot.get("lines"), list) else [],
            },
        ),
        "work_order": _text(snapshot, "work_order") or None,
    }


def proc_order_fields(snapshot: dict[str, Any]) -> dict[str, Any]:
    """The entity of a purchase order: its vendor, requisitions it fulfils, lots received."""

    number = _text(snapshot, "number")
    received = (
        snapshot.get("received_lots") if isinstance(snapshot.get("received_lots"), list) else []
    )
    lots = sorted(
        {
            mes_lot_key(_text(lot, "item_number"), _text(lot, "lot_number"))
            for lot in received
            if isinstance(lot, dict) and _text(lot, "item_number") and _text(lot, "lot_number")
        }
    )
    return {
        "entity": _mes_entity(
            snapshot,
            entity_type=PROC_ORDER,
            key=number,
            name=number,
            properties={
                "number": number,
                "status_label": _text(snapshot, "status_label") or None,
                "revision": snapshot.get("revision"),
                "vendor": _text(snapshot, "vendor") or None,
                "mode": _text(snapshot, "mode") or None,
                "currency": _text(snapshot, "currency") or None,
                "total_minor": snapshot.get("total_minor"),
                "source_kind": _text(snapshot, "source_kind") or None,
                "sent_at": snapshot.get("sent_at"),
                "acknowledged_at": snapshot.get("acknowledged_at"),
                "lines": snapshot.get("lines") if isinstance(snapshot.get("lines"), list) else [],
                "received_lots": received,
            },
        ),
        "vendor": _text(snapshot, "vendor") or None,
        "requisitions": _codes(snapshot, "requisitions"),
        "work_orders": _codes(snapshot, "work_orders"),
        "lots": lots,
    }


def proc_invoice_fields(snapshot: dict[str, Any]) -> dict[str, Any]:
    """The entity of a vendor invoice, its vendor and the orders it bills."""

    number = _text(snapshot, "number")
    return {
        "entity": _mes_entity(
            snapshot,
            entity_type=PROC_INVOICE,
            key=number,
            name=f"{number} {_text(snapshot, 'vendor_invoice_number')}".strip(),
            properties={
                "number": number,
                "status_label": _text(snapshot, "status_label") or None,
                "vendor": _text(snapshot, "vendor") or None,
                "vendor_invoice_number": _text(snapshot, "vendor_invoice_number") or None,
                "invoice_date": snapshot.get("invoice_date"),
                "due_date": snapshot.get("due_date"),
                "currency": _text(snapshot, "currency") or None,
                "total_minor": snapshot.get("total_minor"),
                "match_status": _text(snapshot, "match_status") or None,
                "on_hold": bool(snapshot.get("on_hold")),
                "paid_on": snapshot.get("paid_on"),
                "orders": _codes(snapshot, "orders"),
            },
        ),
        "vendor": _text(snapshot, "vendor") or None,
        "orders": _codes(snapshot, "orders"),
    }


def mes_deleted_ref(event_type: str, snapshot: dict[str, Any]) -> tuple[str, str]:
    """``(entity type, stable key)`` of the record a delete event names."""

    entity_type = MES_DELETED_EVENTS[event_type]
    if not snapshot.get("deleted"):
        raise Unprojectable("delete event has no deletion snapshot")
    if entity_type == MES_ORDER:
        key = _text(snapshot, "number")
    elif entity_type == MES_PLAN:
        code = _text(snapshot, "code")
        key = mes_plan_key(code, snapshot.get("revision") or 1) if code else ""
    else:
        key = _text(snapshot, "code")
    if not key:
        raise Unprojectable("deletion snapshot has no identifier")
    return entity_type, key


ACCESS_TYPE_BY_EVENT_GROUP: tuple[tuple[frozenset[str], str], ...] = (
    (ITEM_EVENTS, "pdm_item"),
    (BOM_EVENTS, "bom_header"),
    (CHANGE_REQUEST_EVENTS, "change_request"),
    (CHANGE_ORDER_EVENTS, "change_order"),
    (QUALITY_ISSUE_EVENTS, "quality_issue"),
    (QUALITY_ACTION_EVENTS, "quality_action"),
    (MES_NODE_EVENTS, "mes_factory_node"),
    (MES_RESOURCE_EVENTS, "mes_resource"),
    (MES_PLAN_EVENTS, "mes_process_plan"),
    (MES_ORDER_EVENTS, "mes_work_order"),
    (MES_LOT_EVENTS, "mes_lot"),
    (MES_SERIAL_EVENTS, "mes_serial"),
    (MES_EXECUTION_EVENTS, "mes_operation_execution"),
    (MES_SERVICE_EVENTS, "mes_service_request"),
    (MES_DISPATCH_EVENTS, "mes_dispatch_list"),
    (MES_VENDOR_EVENTS, "mes_vendor"),
    (MES_SOURCING_EVENTS, "mes_sourcing_event"),
    (MES_AGREEMENT_EVENTS, "mes_purchase_agreement"),
    (PROC_REQUISITION_EVENTS, "proc_requisition"),
    (PROC_ORDER_EVENTS, "proc_order"),
    (PROC_INVOICE_EVENTS, "proc_invoice"),
)


def access_owner(event_type: str, snapshot: dict[str, Any]) -> tuple[str, str, int | None] | None:
    """``(object_type, enterprise id, owner organization)`` of a governed record, else None."""

    for events, object_type in ACCESS_TYPE_BY_EVENT_GROUP:
        if event_type in events:
            if snapshot.get("id") is None:
                return None
            org = snapshot.get("organization_id")
            owner = int(org) if isinstance(org, (int, str)) and str(org).isdigit() else None
            return object_type, str(snapshot["id"]), owner
    return None
