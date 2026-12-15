// Shared engine of the legacy mirrors (data model phase 1, steps 7a-7c). See docs/PRODUCT_CORE.md.
//
// An adapter (items and documents, process plans, BOM headers) says which records a group of old rows should have
// (`wanted`) and which old rows belong to the group; `reconcile` brings the records in line inside the caller's
// transaction: deletes first (a revision that takes over a number must not meet the one it replaces), then creates and
// changes. One outbox event per record created, changed or deleted; nothing is written when nothing the record carries
// changed, so running it again is harmless. A failure is counted and logged and never raised to the old save.
// Only TypeScript syntax Node can strip; see server/migrations/runner.ts.
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";
import { uuidv7 } from "../ids/uuidv7.ts";
import { appendEvent } from "../outbox/index.ts";
import { getDefinition } from "../registry/index.ts";

type Db = any;

export const mirrorStats = { mirrored: 0, errors: 0, lastError: "" };
export const mirrorEnabled = () => !/^(0|false|off|no)$/i.test(String(process.env.RECORDS_MIRROR ?? "on"));

export interface Wanted {
  legacy_kind: string;
  legacy_id: number;
  type_key: string;
  number: string;
  name: string;
  revision: string;
  revision_seq: number;
  /** A state of the core "basic" lifecycle (in_work, in_review, released, superseded, obsolete). */
  state: string;
  ext: Record<string, any>;
  created_at: string;
  created_by: string;
  updated_by: string;
}

/** Old rows the group covers, by legacy kind. Rows already deleted from the old table are named here so their record goes. */
export type Group = Record<string, number[]>;

const payloadOf = (r: any) => ({ number: r.number, name: r.name, revision: r.revision, state: r.state, state_category: r.state_category, lifecycle_key: r.lifecycle_key });
const sortKeys = (o: Record<string, any>) => Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]]));
const MAPPED = `m.legacy_kind, m.legacy_id, m.record_id, r.type_key, r.master_id, r.row_version, r.number, r.name, r.revision, r.revision_seq, r.state, r.state_category, r.ext, r.lifecycle_key`;

export async function reconcile(db: Db, tenantId: number, group: Group, wanted: Wanted[], label: string): Promise<void> {
  if (!mirrorEnabled()) return;
  try {
    await transactionAsync(db, async () => {
      const lifecycle = await getDefinition(db, tenantId, "lifecycle", "basic");
      const categoryOf = (state: string) => (lifecycle!.body.states as any[]).find((s) => s.key === state)!.category as string;
      const wantedKeys = new Set(wanted.map((w) => `${w.legacy_kind}:${w.legacy_id}`));

      const existing = new Map<string, any>();
      for (const [kind, ids] of Object.entries(group)) {
        if (!ids.length) continue;
        const rows = await queryAllAsync(
          db,
          `SELECT ${MAPPED} FROM record_legacy_map m JOIN records r ON r.tenant_id = m.tenant_id AND r.id = m.record_id
            WHERE m.tenant_id = $1 AND m.legacy_kind = $2 AND m.legacy_id = ANY($3::bigint[])`,
          [tenantId, kind, ids]
        );
        for (const r of rows) existing.set(`${r.legacy_kind}:${r.legacy_id}`, r);
      }
      // Rows mapped to the same masters but no longer named by the group (an old row deleted earlier) go too.
      const masters = [...new Set([...existing.values()].map((m: any) => m.master_id))];
      if (masters.length) {
        const rows = await queryAllAsync(
          db,
          `SELECT ${MAPPED} FROM record_legacy_map m JOIN records r ON r.tenant_id = m.tenant_id AND r.id = m.record_id
            WHERE m.tenant_id = $1 AND r.master_id = ANY($2::uuid[])`,
          [tenantId, masters]
        );
        for (const r of rows) existing.set(`${r.legacy_kind}:${r.legacy_id}`, r);
      }
      const master: string = [...existing.values()][0]?.master_id ?? uuidv7();

      for (const [key, cur] of existing) {
        if (wantedKeys.has(key)) continue;
        await runAsync(db, "DELETE FROM record_legacy_map WHERE tenant_id = $1 AND legacy_kind = $2 AND legacy_id = $3", [tenantId, cur.legacy_kind, cur.legacy_id]);
        await runAsync(db, "DELETE FROM records WHERE tenant_id = $1 AND id = $2", [tenantId, cur.record_id]);
        await appendEvent(db, { tenant_id: tenantId, event_type: "record.deleted", type_key: cur.type_key, record_id: cur.record_id, row_version: Number(cur.row_version) + 1, payload: payloadOf(cur) });
      }

      for (const w of wanted) {
        const category = categoryOf(w.state);
        const cur = existing.get(`${w.legacy_kind}:${w.legacy_id}`);
        if (!cur) {
          const id = uuidv7();
          const row = await queryOneAsync(
            db,
            `INSERT INTO records (tenant_id, id, type_key, number, name, master_id, revision, revision_seq, lifecycle_key, state, state_category, ext, created_at, created_by, updated_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'basic', $9, $10, $11::jsonb, $12, $13, $14) RETURNING *`,
            [tenantId, id, w.type_key, w.number, w.name, master, w.revision, w.revision_seq, w.state, category, JSON.stringify(w.ext), w.created_at, w.created_by, w.updated_by]
          );
          await runAsync(db, "INSERT INTO record_legacy_map (tenant_id, legacy_kind, legacy_id, record_id) VALUES ($1, $2, $3, $4)", [tenantId, w.legacy_kind, w.legacy_id, id]);
          await appendEvent(db, { tenant_id: tenantId, event_type: "record.created", type_key: w.type_key, record_id: id, row_version: 1, payload: payloadOf(row) });
          continue;
        }
        const curExt = typeof cur.ext === "string" ? JSON.parse(cur.ext) : cur.ext;
        const same =
          cur.type_key === w.type_key && cur.number === w.number && cur.name === w.name && cur.revision === w.revision && Number(cur.revision_seq) === w.revision_seq &&
          cur.state === w.state && JSON.stringify(sortKeys(curExt)) === JSON.stringify(sortKeys(w.ext));
        if (same) continue;
        const row = await queryOneAsync(
          db,
          `UPDATE records SET type_key = $3, number = $4, name = $5, revision = $6, revision_seq = $7, state = $8, state_category = $9, ext = $10::jsonb,
                  row_version = row_version + 1, updated_at = now(), updated_by = $11
            WHERE tenant_id = $1 AND id = $2 RETURNING *`,
          [tenantId, cur.record_id, w.type_key, w.number, w.name, w.revision, w.revision_seq, w.state, category, JSON.stringify(w.ext), w.updated_by]
        );
        await appendEvent(db, { tenant_id: tenantId, event_type: "record.changed", type_key: w.type_key, record_id: cur.record_id, row_version: Number(row.row_version), payload: payloadOf(row) });
      }
      mirrorStats.mirrored += 1;
    });
  } catch (err: any) {
    mirrorStats.errors += 1;
    mirrorStats.lastError = String(err?.message ?? err);
    console.warn(`records mirror: ${label} of tenant ${tenantId}: ${mirrorStats.lastError}`);
  }
}
