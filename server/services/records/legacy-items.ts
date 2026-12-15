// Mirror of the old PDM items and revisions onto the shared record header (data model phase 1, step 7a).
// See docs/PRODUCT_CORE.md.
//
// The old tables (pdm_items, pdm_item_revisions) stay the writable source until a later contract step. Every change to
// them calls mirrorItemAsync (through pdm/history.js, the one place all item and revision writes pass), which brings the
// item's records up to date inside the same transaction, writing one outbox event per record that is created, changed or
// deleted. backfillItemsAsync does the same for every item and is safe to run again. A mirror failure is counted and
// logged, never raised to the old save; the backfill heals it.
// Only TypeScript syntax Node can strip; see server/migrations/runner.ts.
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";
import { uuidv7 } from "../ids/uuidv7.ts";
import { appendEvent } from "../outbox/index.ts";
import { getDefinition } from "../registry/index.ts";

type Db = any;

export const mirrorStats = { mirrored: 0, errors: 0, lastError: "" };

/** The old status to the state of the core "basic" lifecycle. Core logic reads the category, never the old name. */
const STATE_OF: Record<string, string> = { DRAFT: "in_work", IN_WORK: "in_work", IN_REVIEW: "in_review", RELEASED: "released", OBSOLETE: "obsolete" };

export const mirrorEnabled = () => !/^(0|false|off|no)$/i.test(String(process.env.RECORDS_MIRROR ?? "on"));

interface Wanted {
  legacy_kind: "pdm_item" | "pdm_item_revision";
  legacy_id: number;
  number: string;
  name: string;
  revision: string;
  revision_seq: number;
  state: string;
  ext: Record<string, any>;
  created_at: string;
  created_by: string;
  updated_by: string;
}

const text = (v: unknown) => (v === null || v === undefined ? "" : String(v));

async function wantedRecords(db: Db, tenantId: number, itemId: number): Promise<Wanted[]> {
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
  const ext = (description: unknown) => ({ item_type: item.item_type, classification_code: text(item.classification_code), description: text(description) });
  if (!revisions.length) {
    return [{ legacy_kind: "pdm_item", legacy_id: Number(item.id), number: item.item_number, name: text(item.name) || item.item_number, revision: "A", revision_seq: 1, state: STATE_OF[item.status] ?? "in_work", ext: ext(item.description), created_at: item.created_at, created_by: text(item.created_by), updated_by: text(item.updated_by) }];
  }
  return revisions.map((r: any) => ({
    legacy_kind: "pdm_item_revision" as const,
    legacy_id: Number(r.id),
    number: item.item_number,
    name: text(item.name) || item.item_number,
    revision: r.revision_number,
    revision_seq: Number(r.revision_sequence) || 1,
    state: STATE_OF[r.status] ?? "in_work",
    ext: ext(r.description || item.description),
    created_at: r.created_at,
    created_by: text(r.created_by),
    updated_by: text(r.updated_by),
  }));
}

const payloadOf = (r: any) => ({ number: r.number, name: r.name, revision: r.revision, state: r.state, state_category: r.state_category, lifecycle_key: r.lifecycle_key });

/** Bring the records of one old item (all its revisions) in line with the old rows. Idempotent. */
export async function mirrorItemAsync(db: Db, tenantId: number, itemId: number, alsoRevisionIds: number[] = []): Promise<void> {
  if (!mirrorEnabled()) return;
  try {
    await transactionAsync(db, async () => {
      const lifecycle = await getDefinition(db, tenantId, "lifecycle", "basic");
      const categoryOf = (state: string) => (lifecycle!.body.states as any[]).find((s) => s.key === state)!.category as string;
      const wanted = await wantedRecords(db, tenantId, itemId);
      const wantedKeys = new Set(wanted.map((w) => `${w.legacy_kind}:${w.legacy_id}`));

      const revisionIds = [...(await queryAllAsync(db, "SELECT id FROM pdm_item_revisions WHERE tenant_id = $1 AND item_id = $2", [tenantId, itemId])).map((r: any) => Number(r.id)), ...alsoRevisionIds];
      const mapped = await queryAllAsync(
        db,
        `SELECT m.legacy_kind, m.legacy_id, m.record_id, r.master_id, r.row_version, r.number, r.name, r.revision, r.revision_seq, r.state, r.state_category, r.ext, r.type_key, r.lifecycle_key
           FROM record_legacy_map m JOIN records r ON r.tenant_id = m.tenant_id AND r.id = m.record_id
          WHERE m.tenant_id = $1 AND ((m.legacy_kind = 'pdm_item' AND m.legacy_id = $2) OR (m.legacy_kind = 'pdm_item_revision' AND m.legacy_id = ANY($3::bigint[])))`,
        [tenantId, itemId, revisionIds]
      );
      // Revisions already deleted from the old table are still mapped: find them through the master.
      const masters = [...new Set(mapped.map((m: any) => m.master_id))];
      const stale = masters.length
        ? await queryAllAsync(
            db,
            `SELECT m.legacy_kind, m.legacy_id, m.record_id, r.master_id, r.row_version, r.number, r.name, r.revision, r.revision_seq, r.state, r.state_category, r.ext, r.type_key, r.lifecycle_key
               FROM record_legacy_map m JOIN records r ON r.tenant_id = m.tenant_id AND r.id = m.record_id
              WHERE m.tenant_id = $1 AND r.master_id = ANY($2::uuid[])`,
            [tenantId, masters]
          )
        : [];
      const existing = new Map<string, any>();
      for (const m of [...mapped, ...stale]) existing.set(`${m.legacy_kind}:${m.legacy_id}`, m);

      const master: string = (stale[0] ?? mapped[0])?.master_id ?? uuidv7();

      // deletions first: a revision that takes over a number must not meet the one it replaces
      for (const [key, cur] of existing) {
        if (wantedKeys.has(key)) continue;
        await runAsync(db, "DELETE FROM record_legacy_map WHERE tenant_id = $1 AND legacy_kind = $2 AND legacy_id = $3", [tenantId, cur.legacy_kind, cur.legacy_id]);
        await runAsync(db, "DELETE FROM records WHERE tenant_id = $1 AND id = $2", [tenantId, cur.record_id]);
        await appendEvent(db, { tenant_id: tenantId, event_type: "record.deleted", type_key: "item", record_id: cur.record_id, row_version: Number(cur.row_version) + 1, payload: payloadOf(cur) });
      }
      for (const w of wanted) {
        const key = `${w.legacy_kind}:${w.legacy_id}`;
        const category = categoryOf(w.state);
        const cur = existing.get(key);
        if (!cur) {
          const id = uuidv7();
          const row = await queryOneAsync(
            db,
            `INSERT INTO records (tenant_id, id, type_key, number, name, master_id, revision, revision_seq, lifecycle_key, state, state_category, ext, created_at, created_by, updated_by)
             VALUES ($1, $2, 'item', $3, $4, $5, $6, $7, 'basic', $8, $9, $10::jsonb, $11, $12, $13) RETURNING *`,
            [tenantId, id, w.number, w.name, master, w.revision, w.revision_seq, w.state, category, JSON.stringify(w.ext), w.created_at, w.created_by, w.updated_by]
          );
          await runAsync(db, "INSERT INTO record_legacy_map (tenant_id, legacy_kind, legacy_id, record_id) VALUES ($1, $2, $3, $4)", [tenantId, w.legacy_kind, w.legacy_id, id]);
          await appendEvent(db, { tenant_id: tenantId, event_type: "record.created", type_key: "item", record_id: id, row_version: 1, payload: payloadOf(row) });
          continue;
        }
        const curExt = typeof cur.ext === "string" ? JSON.parse(cur.ext) : cur.ext;
        const same =
          cur.number === w.number && cur.name === w.name && cur.revision === w.revision && Number(cur.revision_seq) === w.revision_seq &&
          cur.state === w.state && JSON.stringify(sortKeys(curExt)) === JSON.stringify(sortKeys(w.ext));
        if (same) continue;
        const row = await queryOneAsync(
          db,
          `UPDATE records SET number = $3, name = $4, revision = $5, revision_seq = $6, state = $7, state_category = $8, ext = $9::jsonb,
                  row_version = row_version + 1, updated_at = now(), updated_by = $10
            WHERE tenant_id = $1 AND id = $2 RETURNING *`,
          [tenantId, cur.record_id, w.number, w.name, w.revision, w.revision_seq, w.state, category, JSON.stringify(w.ext), w.updated_by]
        );
        await appendEvent(db, { tenant_id: tenantId, event_type: "record.changed", type_key: "item", record_id: cur.record_id, row_version: Number(row.row_version), payload: payloadOf(row) });
      }

      mirrorStats.mirrored += 1;
    });
  } catch (err: any) {
    mirrorStats.errors += 1;
    mirrorStats.lastError = String(err?.message ?? err);
    console.warn(`records mirror: item ${itemId} of tenant ${tenantId}: ${mirrorStats.lastError}`);
  }
}

function sortKeys(o: Record<string, any>): Record<string, any> {
  return Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]]));
}

/** Mirror every old item of a customer (or of all customers). Returns how many items were visited. */
export async function backfillItemsAsync(db: Db, tenantId?: number): Promise<number> {
  const rows = await queryAllAsync(db, "SELECT tenant_id, id FROM pdm_items WHERE ($1::bigint IS NULL OR tenant_id = $1) ORDER BY tenant_id, id", [tenantId ?? null]);
  for (const r of rows) await mirrorItemAsync(db, Number(r.tenant_id), Number(r.id));
  return rows.length;
}

/** The record(s) mirroring an old item, newest revision last. */
export async function recordsOfItemAsync(db: Db, tenantId: number, itemId: number) {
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
