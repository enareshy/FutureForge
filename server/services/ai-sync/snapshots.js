// Bounded object snapshots attached to forwarded events, so the AI platform can project the
// changed object without holding an enterprise credential. Field lists are explicit allowlists:
// only what the AI product model needs leaves the enterprise (see ai_api/domain/sync_projection.py).
//
// `itemSnapshot` / `revisionSnapshot` take raw table rows and are shared with the backfill.
import { getItemRow } from "../pdm/items.js";
import { getRevisionRow } from "../pdm/revisions.js";

const ITEM_EVENTS = new Set(["PdmItemCreated", "PdmItemUpdated", "PdmItemStatusChanged"]);
const REVISION_EVENTS = new Set([
  "PdmRevisionCreated",
  "PdmRevisionRevised",
  "PdmRevisionReleased",
  "PdmRevisionStatusChanged",
]);

export function itemSnapshot(row) {
  return {
    id: row.id,
    item_ref: row.item_ref || "",
    item_number: row.item_number,
    name: row.name || "",
    description: row.description || "",
    item_type: row.item_type,
    status: row.status,
    version: row.version,
    updated_at: row.updated_at,
  };
}

export function revisionSnapshot(revisionRow, itemRow) {
  return {
    id: revisionRow.id,
    revision_ref: revisionRow.revision_ref || "",
    item_ref: itemRow.item_ref || "",
    item_number: itemRow.item_number,
    item_type: itemRow.item_type,
    revision_number: revisionRow.revision_number,
    status: revisionRow.status,
    valid_from: revisionRow.valid_from ?? null,
    valid_to: revisionRow.valid_to ?? null,
    version: revisionRow.version,
    updated_at: revisionRow.updated_at,
  };
}

// Returns the snapshot for an event, or null when there is nothing to attach (unsupported event
// type, or the object has since been deleted). The AI side then skips the event with a reason.
export function snapshotFor(db, event, payload = {}) {
  const type = event.event_type_code;
  const tenantId = event.tenant_id;
  if (type === "PdmItemDeleted") {
    // The row is gone; the delete event itself carries what the AI needs to archive its copy.
    if (!payload.item_number) return null;
    return { deleted: true, item_ref: payload.item_ref || "", item_number: payload.item_number, item_type: payload.item_type };
  }
  if (ITEM_EVENTS.has(type)) {
    const row = getItemRow(db, tenantId, event.source_object_id);
    return row ? itemSnapshot(row) : null;
  }
  if (REVISION_EVENTS.has(type)) {
    const revision = getRevisionRow(db, tenantId, event.source_object_id);
    if (!revision) return null;
    const item = getItemRow(db, tenantId, revision.item_id);
    return item ? revisionSnapshot(revision, item) : null;
  }
  return null;
}
