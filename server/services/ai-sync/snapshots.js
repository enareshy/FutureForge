// Bounded object snapshots attached to forwarded events, so the AI platform can project the
// changed object without holding an enterprise credential. Field lists are explicit allowlists:
// only what the AI product model needs leaves the enterprise (see ai_api/domain/sync_projection.py).
//
// `itemSnapshot` / `revisionSnapshot` take raw table rows and are shared with the backfill.
import { queryOne } from "../../db.js";
import { getItemRow } from "../pdm/items.js";
import { getRevisionRow } from "../pdm/revisions.js";
import { getBomRow } from "../bom/definitions.js";
import { getRevisionRow as getBomRevisionRow } from "../bom/revisions.js";
import { getLineRow } from "../bom/lines.js";
import { getSubstituteRow } from "../bom/substitutes.js";

const ITEM_EVENTS = new Set(["PdmItemCreated", "PdmItemUpdated", "PdmItemStatusChanged"]);
const REVISION_EVENTS = new Set([
  "PdmRevisionCreated",
  "PdmRevisionRevised",
  "PdmRevisionReleased",
  "PdmRevisionStatusChanged",
]);

const BOM_EVENTS = new Set(["BomCreated", "BomUpdated"]);
const BOM_REVISION_EVENTS = new Set(["BomRevisionCreated", "BomRevisionRevised", "BomRevisionReleased", "BomRevisionStatusChanged"]);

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
  return bomSnapshotFor(db, event, payload);
}

// ── BOM ─────────────────────────────────────────────────────────────────────────────────────────
// BOM lines name parts by `parent_object_id` / `child_object_id`: an objects.id linked from
// pdm_items.object_id, or the item number itself. The AI model is item-based, so the references are
// resolved here (on the enterprise side) to {item_number, item_type}; unresolvable references are
// sent as null and the AI side skips the line with a reason instead of inventing an item.
export function resolveItemRef(db, tenantId, ref) {
  const text = String(ref ?? "").trim();
  if (!text) return null;
  let row = null;
  if (/^\d+$/.test(text)) {
    row = queryOne(db, "SELECT item_number, item_type FROM pdm_items WHERE tenant_id = ? AND object_id = ?", [Number(tenantId), Number(text)]);
  }
  row ||= queryOne(db, "SELECT item_number, item_type FROM pdm_items WHERE tenant_id = ? AND lower(item_number) = lower(?)", [Number(tenantId), text]);
  return row ? { item_number: row.item_number, item_type: row.item_type } : null;
}

export function bomSnapshot(header) {
  return {
    id: header.id,
    bom_ref: header.bom_ref || "",
    bom_number: header.bom_number,
    name: header.name || "",
    description: header.description || "",
    bom_type: header.bom_type,
    status: header.status,
    version: header.version,
    updated_at: header.updated_at,
  };
}

export function bomRevisionSnapshot(revision, header, rootItem) {
  return {
    id: revision.id,
    revision_ref: revision.revision_ref || "",
    bom_number: header.bom_number,
    bom_type: header.bom_type,
    revision_number: revision.revision_number,
    status: revision.status,
    valid_from: revision.valid_from ?? null,
    valid_to: revision.valid_to ?? null,
    root_item: rootItem,
    version: revision.version,
    updated_at: revision.updated_at,
  };
}

function lineBase(line, revision, header) {
  return {
    id: line.id,
    line_ref: line.line_ref || "",
    bom_number: header.bom_number,
    bom_type: header.bom_type,
    revision_number: revision.revision_number,
    revision_status: revision.status,
  };
}

export function bomLineSnapshot(line, revision, header, { rootItem, parent, child }) {
  return {
    ...lineBase(line, revision, header),
    root_item: rootItem,
    parent_item: parent, // null => the line hangs off the BOM revision's root item
    child_item: child,
    child_ref: line.child_object_id ?? null,
    parent_ref: line.parent_object_id ?? null,
    quantity: line.quantity,
    uom: line.uom || "EA",
    find_number: line.find_number || "",
    sequence: line.sequence ?? 0,
    usage: line.usage,
    optional: Boolean(line.optional),
    line_status: line.line_status,
    version: line.version,
    updated_at: line.updated_at,
  };
}

// The AI platform keys an enterprise substitute as the alternate line `SUB-<id>`.
export function substituteLineKey(substituteId) {
  return `SUB-${substituteId}`;
}

export function bomSubstituteSnapshot(sub, revision, header, { rootItem, parent, primary, primaryLineRef, primaryRef, substitute }) {
  return {
    id: sub.id,
    bom_number: header.bom_number,
    bom_type: header.bom_type,
    revision_number: revision.revision_number,
    revision_status: revision.status,
    root_item: rootItem,
    parent_item: parent, // null => the substitute sits under the BOM revision's root item
    primary_item: primary,
    primary_line_ref: primaryLineRef || null, // set when the substitute is attached to a specific line
    primary_ref: primaryRef ?? null,
    substitute_item: substitute,
    substitute_ref: sub.substitute_object_id ?? null,
    substitute_group: sub.substitute_group || "",
    priority: sub.priority,
    ratio: sub.ratio,
    status: sub.status,
  };
}

// Substitute attached to a line => primary is that line's child; otherwise `primary_object_id` names it.
function substitutePrimary(db, tenantId, sub) {
  const line = sub.line_id == null ? null : getLineRow(db, tenantId, sub.line_id);
  if (line) {
    return {
      primary: resolveItemRef(db, tenantId, line.child_object_id),
      primaryRef: line.child_object_id,
      primaryLineRef: line.line_ref,
      parent: line.parent_object_id ? resolveItemRef(db, tenantId, line.parent_object_id) : null,
    };
  }
  return { primary: resolveItemRef(db, tenantId, sub.primary_object_id), primaryRef: sub.primary_object_id, primaryLineRef: null, parent: null };
}

export function bomSubstituteSnapshotFor(db, tenantId, sub) {
  const context = bomContext(db, tenantId, sub.bom_revision_id);
  if (!context) return null;
  return bomSubstituteSnapshot(sub, context.revision, context.header, {
    rootItem: context.rootItem,
    ...substitutePrimary(db, tenantId, sub),
    substitute: resolveItemRef(db, tenantId, sub.substitute_object_id),
  });
}

function bomContext(db, tenantId, revisionId) {
  const revision = getBomRevisionRow(db, tenantId, revisionId);
  const header = revision ? getBomRow(db, tenantId, revision.bom_id) : null;
  if (!revision || !header) return null;
  const rootItem = revision.object_id == null ? null : resolveItemRef(db, tenantId, revision.object_id);
  return { revision, header, rootItem };
}

export function bomSnapshotFor(db, event, payload = {}) {
  const type = event.event_type_code;
  const tenantId = event.tenant_id;
  if (BOM_EVENTS.has(type)) {
    const header = getBomRow(db, tenantId, event.source_object_id);
    return header ? bomSnapshot(header) : null;
  }
  if (BOM_REVISION_EVENTS.has(type)) {
    const context = bomContext(db, tenantId, event.source_object_id);
    return context ? bomRevisionSnapshot(context.revision, context.header, context.rootItem) : null;
  }
  if (type === "BomLineAdded" || type === "BomLineUpdated") {
    const line = getLineRow(db, tenantId, event.source_object_id);
    const context = line ? bomContext(db, tenantId, line.bom_revision_id) : null;
    if (!line || !context) return null;
    return bomLineSnapshot(line, context.revision, context.header, {
      rootItem: context.rootItem,
      parent: line.parent_object_id ? resolveItemRef(db, tenantId, line.parent_object_id) : null,
      child: resolveItemRef(db, tenantId, line.child_object_id),
    });
  }
  if (type === "BomSubstituteAdded") {
    const sub = getSubstituteRow(db, tenantId, event.source_object_id);
    return sub ? bomSubstituteSnapshotFor(db, tenantId, sub) : null;
  }
  if (type === "BomSubstituteRemoved") {
    // The substitute row is gone; the event names its revision and the substitute id is the object id.
    const context = payload.revision_id == null ? null : bomContext(db, tenantId, payload.revision_id);
    if (!context || event.source_object_id == null) return null;
    return { removed: true, line_ref: substituteLineKey(event.source_object_id), bom_number: context.header.bom_number, bom_type: context.header.bom_type, revision_number: context.revision.revision_number };
  }
  if (type === "BomLineRemoved") {
    // The line may already be deleted; the event names its revision and line_ref.
    const context = payload.revision_id == null ? null : bomContext(db, tenantId, payload.revision_id);
    if (!context || !payload.line_ref) return null;
    return { removed: true, line_ref: payload.line_ref, bom_number: context.header.bom_number, bom_type: context.header.bom_type, revision_number: context.revision.revision_number };
  }
  return null;
}
