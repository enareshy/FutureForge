"""Pure mapping from enterprise PDM snapshots to AI product records (no I/O).

The enterprise `ai.forward` handler attaches a bounded snapshot of the changed object to each
event, so the AI platform never needs an enterprise credential to read it. This module turns
those snapshots into the arguments of ``ProductService`` upserts and decides which events are not
projectable at all (``Unprojectable`` -> inbox status ``skipped`` with the reason).
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

from ai_api.domain.product import BOM_TYPES, LINE_USAGES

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
PROJECTED_EVENTS = (
    ITEM_EVENTS
    | {ITEM_DELETED}
    | REVISION_EVENTS
    | BOM_EVENTS
    | BOM_REVISION_EVENTS
    | BOM_LINE_EVENTS
    | {BOM_LINE_REMOVED}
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
        "revision": revision,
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
        "revision": revision,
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
