"""Pure mapping from enterprise PDM snapshots to AI product records (no I/O).

The enterprise `ai.forward` handler attaches a bounded snapshot of the changed object to each
event, so the AI platform never needs an enterprise credential to read it. This module turns
those snapshots into the arguments of ``ProductService`` upserts and decides which events are not
projectable at all (``Unprojectable`` -> inbox status ``skipped`` with the reason).
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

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
PROJECTED_EVENTS = ITEM_EVENTS | {ITEM_DELETED} | REVISION_EVENTS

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
