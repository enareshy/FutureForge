// Reference resolvers shared by the snapshot builders and the backfill.
//
// Enterprise records name parts by free-form references (`child_object_id`, `object_id`, ...): an
// `objects.id` linked from `pdm_items.object_id`, or the item/BOM number itself. The AI model is
// item-based, so these are resolved here (on the enterprise side) to canonical identities; an
// unresolvable reference stays `null` and the AI side skips the record with a reason instead of
// inventing an item.
import { queryOne } from "../../db.js";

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

export function resolveBomRef(db, tenantId, ref) {
  const text = String(ref ?? "").trim();
  if (!text) return null;
  const row = queryOne(db, "SELECT bom_number, bom_type FROM bom_headers WHERE tenant_id = ? AND lower(bom_number) = lower(?)", [Number(tenantId), text]);
  return row ? { bom_number: row.bom_number, bom_type: row.bom_type } : null;
}

// What a change order's affected item points at: a BOM when the object type says so and it resolves,
// otherwise a PDM item. `kind` tells the AI side which graph entity to link.
export function resolveAffectedTarget(db, tenantId, objectType, objectId, { item = resolveItemRef, bom = resolveBomRef } = {}) {
  if (String(objectType || "").toLowerCase().includes("bom")) {
    const header = bom(db, tenantId, objectId);
    if (header) return { kind: "bom", ...header };
  }
  const found = item(db, tenantId, objectId);
  return found ? { kind: "item", ...found } : null;
}
