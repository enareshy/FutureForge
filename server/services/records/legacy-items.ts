// Mirror of the old PDM items and revisions onto the shared record header (data model phase 1, steps 7a and 7b).
// See docs/PRODUCT_CORE.md.
//
// The old tables (pdm_items, pdm_item_revisions) stay the writable source until a later contract step. Every change to
// them calls mirrorItemAsync (through pdm/history.js, the one place all item and revision writes pass). An item of type
// DOCUMENT becomes a `document` record, every other item an `item` record (7b). backfillItemsAsync does the same for
// every item and is safe to run again.
// Only TypeScript syntax Node can strip; see server/migrations/runner.ts.
import { queryAllAsync, queryOneAsync } from "../../db-async.js";
import { reconcile, mirrorEnabled } from "./legacy-mirror.ts";
import type { Wanted } from "./legacy-mirror.ts";

export { mirrorStats, mirrorEnabled } from "./legacy-mirror.ts";

/** The old status to the state of the core "basic" lifecycle. Core logic reads the category, never the old name. */
const STATE_OF: Record<string, string> = { DRAFT: "in_work", IN_WORK: "in_work", IN_REVIEW: "in_review", RELEASED: "released", OBSOLETE: "obsolete" };

const text = (v: unknown) => (v === null || v === undefined ? "" : String(v));

async function wantedRecords(db: any, tenantId: number, itemId: number): Promise<Wanted[]> {
  const item = await queryOneAsync(
    db,
    "SELECT id, item_number, name, description, item_type, classification_code, status, created_at, created_by, updated_by FROM pdm_items WHERE tenant_id = $1 AND id = $2",
    [tenantId, itemId]
  );
  if (!item) return [];
  const revisions = await queryAllAsync(
    db,
    "SELECT id, revision_number, revision_sequence, description, status, created_at, created_by, updated_by FROM pdm_item_revisions WHERE tenant_id = $1 AND item_id = $2 ORDER BY revision_sequence, id",
    [tenantId, itemId]
  );
  const isDocument = item.item_type === "DOCUMENT";
  const type_key = isDocument ? "document" : "item";
  const ext = (description: unknown) =>
    isDocument
      ? { classification_code: text(item.classification_code), description: text(description) }
      : { item_type: item.item_type, classification_code: text(item.classification_code), description: text(description) };
  const name = text(item.name) || item.item_number;
  if (!revisions.length) {
    return [{ legacy_kind: "pdm_item", legacy_id: Number(item.id), type_key, number: item.item_number, name, revision: "A", revision_seq: 1, state: STATE_OF[item.status] ?? "in_work", ext: ext(item.description), created_at: item.created_at, created_by: text(item.created_by), updated_by: text(item.updated_by) }];
  }
  return revisions.map((r: any) => ({
    legacy_kind: "pdm_item_revision",
    legacy_id: Number(r.id),
    type_key,
    number: item.item_number,
    name,
    revision: r.revision_number,
    revision_seq: Number(r.revision_sequence) || 1,
    state: STATE_OF[r.status] ?? "in_work",
    ext: ext(r.description || item.description),
    created_at: r.created_at,
    created_by: text(r.created_by),
    updated_by: text(r.updated_by),
  }));
}

/** Bring the records of one old item (all its revisions) in line with the old rows. Idempotent. */
export async function mirrorItemAsync(db: any, tenantId: number, itemId: number, alsoRevisionIds: number[] = []): Promise<void> {
  if (!mirrorEnabled()) return;
  const revisionIds = [...(await queryAllAsync(db, "SELECT id FROM pdm_item_revisions WHERE tenant_id = $1 AND item_id = $2", [tenantId, itemId])).map((r: any) => Number(r.id)), ...alsoRevisionIds];
  await reconcile(db, tenantId, { pdm_item: [itemId], pdm_item_revision: revisionIds }, await wantedRecords(db, tenantId, itemId), `item ${itemId}`);
}

/** Mirror every old item of a customer (or of all customers). Returns how many items were visited. */
export async function backfillItemsAsync(db: any, tenantId?: number): Promise<number> {
  const rows = await queryAllAsync(db, "SELECT tenant_id, id FROM pdm_items WHERE ($1::bigint IS NULL OR tenant_id = $1) ORDER BY tenant_id, id", [tenantId ?? null]);
  for (const r of rows) await mirrorItemAsync(db, Number(r.tenant_id), Number(r.id));
  return rows.length;
}

/** The record(s) mirroring an old item, oldest revision first. */
export async function recordsOfItemAsync(db: any, tenantId: number, itemId: number) {
  return queryAllAsync(
    db,
    `SELECT r.* FROM records r WHERE r.tenant_id = $1 AND r.master_id IN (
       SELECT r2.master_id FROM record_legacy_map m JOIN records r2 ON r2.tenant_id = m.tenant_id AND r2.id = m.record_id
        WHERE m.tenant_id = $1 AND ((m.legacy_kind = 'pdm_item' AND m.legacy_id = $2)
           OR (m.legacy_kind = 'pdm_item_revision' AND m.legacy_id IN (SELECT id FROM pdm_item_revisions WHERE tenant_id = $1 AND item_id = $2))))
     ORDER BY r.revision_seq`,
    [tenantId, itemId]
  );
}
