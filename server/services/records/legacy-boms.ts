// Mirror of the old BOM engine onto the shared record header and the typed BOM line table (data model phase 1, step 7c).
// See docs/PRODUCT_CORE.md.
//
// A BOM revision is a `bom` record (revisions of one BOM share a master). Its lines are rows of record_bom_lines keyed by
// object key, with an optional link to the record the key names. bom/events.js calls mirrorBomRevisionAsync /
// mirrorBomHeaderAsync from publishBomEventAsync, the one place every BOM, revision and line write already passes.
// The old tables stay the writable source. A failure is counted and logged and never fails the old save; the backfill heals it.
// Only TypeScript syntax Node can strip; see server/migrations/runner.ts.
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";
import { uuidv7 } from "../ids/uuidv7.ts";
import { reconcile, mirrorEnabled, mirrorStats } from "./legacy-mirror.ts";
import type { Wanted } from "./legacy-mirror.ts";

type Db = any;

const STATE_OF: Record<string, string> = { DRAFT: "in_work", IN_REVIEW: "in_review", RELEASED: "released", SUPERSEDED: "superseded", OBSOLETE: "obsolete" };
const text = (v: unknown) => (v === null || v === undefined ? "" : String(v));

async function wantedBoms(db: Db, tenantId: number, bomId: number): Promise<Wanted[]> {
  const bom = await queryOneAsync(db, "SELECT id, bom_number, name, description, bom_type, status, created_at, created_by, updated_by FROM bom_headers WHERE tenant_id = $1 AND id = $2", [tenantId, bomId]);
  if (!bom) return [];
  const revisions = await queryAllAsync(
    db,
    "SELECT id, revision_number, revision_sequence, status, created_at, created_by, updated_by FROM bom_revisions WHERE tenant_id = $1 AND bom_id = $2 ORDER BY revision_sequence, id",
    [tenantId, bomId]
  );
  const name = text(bom.name) || bom.bom_number;
  const ext = { bom_type: bom.bom_type, description: text(bom.description) };
  if (!revisions.length) {
    return [{ legacy_kind: "bom_header", legacy_id: Number(bom.id), type_key: "bom", number: bom.bom_number, name, revision: "A", revision_seq: 1, state: STATE_OF[bom.status] ?? "in_work", ext, created_at: bom.created_at, created_by: text(bom.created_by), updated_by: text(bom.updated_by) }];
  }
  return revisions.map((r: any) => ({
    legacy_kind: "bom_revision",
    legacy_id: Number(r.id),
    type_key: "bom",
    number: bom.bom_number,
    name,
    revision: r.revision_number,
    revision_seq: Number(r.revision_sequence) || 1,
    state: STATE_OF[r.status] ?? "in_work",
    ext,
    created_at: r.created_at,
    created_by: text(r.created_by),
    updated_by: text(r.updated_by),
  }));
}

/** The newest revision record whose display number is this object key, if the key names an item, document or process. */
async function linkOf(db: Db, tenantId: number, key: string | null, revision: string, cache: Map<string, string | null>): Promise<string | null> {
  if (!key) return null;
  const k = `${key}\t${revision}`;
  if (cache.has(k)) return cache.get(k) ?? null;
  const row = await queryOneAsync(
    db,
    `SELECT id FROM records WHERE tenant_id = $1 AND number = $2 AND type_key <> 'bom' ORDER BY (revision = $3) DESC, revision_seq DESC LIMIT 1`,
    [tenantId, key, revision]
  );
  cache.set(k, row?.id ?? null);
  return row?.id ?? null;
}

/** Bring the typed lines of one BOM revision in line with bom_lines. Needs the revision's bom record to exist. */
async function syncLines(db: Db, tenantId: number, revisionId: number): Promise<void> {
  const map = await queryOneAsync(db, "SELECT record_id FROM record_legacy_map WHERE tenant_id = $1 AND legacy_kind = 'bom_revision' AND legacy_id = $2", [tenantId, revisionId]);
  if (!map) return; // the revision is gone (its record and, by cascade, its lines went with it) or was not mirrored
  const bomRecord: string = map.record_id;
  const lines = await queryAllAsync(db, "SELECT * FROM bom_lines WHERE tenant_id = $1 AND bom_revision_id = $2 ORDER BY sequence, id", [tenantId, revisionId]);
  const existing = new Map<number, any>();
  for (const r of await queryAllAsync(db, "SELECT * FROM record_bom_lines WHERE tenant_id = $1 AND bom_id = $2", [tenantId, bomRecord])) existing.set(Number(r.legacy_line_id), r);
  const wantedIds = new Set(lines.map((l: any) => Number(l.id)));
  for (const [legacyId, cur] of existing) {
    if (!wantedIds.has(legacyId)) await runAsync(db, "DELETE FROM record_bom_lines WHERE tenant_id = $1 AND id = $2", [tenantId, cur.id]);
  }
  const cache = new Map<string, string | null>();
  for (const l of lines) {
    const parentKey = l.parent_object_id === null || l.parent_object_id === undefined || l.parent_object_id === "" ? null : String(l.parent_object_id);
    const childKey = String(l.child_object_id ?? "");
    const parentId = await linkOf(db, tenantId, parentKey, "", cache);
    const childId = await linkOf(db, tenantId, childKey, text(l.child_revision), cache);
    const ext = { child_revision: text(l.child_revision), usage: text(l.usage), optional: Boolean(Number(l.optional)), substitute: Boolean(Number(l.substitute)), reference_designator: text(l.reference_designator), notes: text(l.notes) };
    const values = [parentKey, childKey, l.parent_object_type || "part", l.child_object_type || "part", parentId, childId, Number(l.quantity), l.uom || "EA", text(l.find_number), Number(l.sequence) || 0, l.line_status || "ACTIVE", JSON.stringify(ext)];
    const cur = existing.get(Number(l.id));
    if (!cur) {
      await runAsync(
        db,
        `INSERT INTO record_bom_lines (tenant_id, id, bom_id, legacy_line_id, parent_key, child_key, parent_type, child_type, parent_id, child_id, quantity, uom, find_number, position, line_status, ext, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::jsonb, $17)`,
        [tenantId, uuidv7(), bomRecord, Number(l.id), ...values, text(l.created_by)]
      );
      continue;
    }
    const curExt = typeof cur.ext === "string" ? JSON.parse(cur.ext) : cur.ext;
    const same =
      cur.parent_key === parentKey && cur.child_key === childKey && cur.parent_type === values[2] && cur.child_type === values[3] && (cur.parent_id ?? null) === parentId && (cur.child_id ?? null) === childId &&
      Number(cur.quantity) === values[6] && cur.uom === values[7] && cur.find_number === values[8] && Number(cur.position) === values[9] && cur.line_status === values[10] && JSON.stringify(curExt) === JSON.stringify(ext);
    if (same) continue;
    await runAsync(
      db,
      `UPDATE record_bom_lines SET parent_key = $3, child_key = $4, parent_type = $5, child_type = $6, parent_id = $7, child_id = $8, quantity = $9, uom = $10, find_number = $11,
              position = $12, line_status = $13, ext = $14::jsonb, row_version = row_version + 1 WHERE tenant_id = $1 AND id = $2`,
      [tenantId, cur.id, ...values]
    );
  }
}

/** The header's BOM records (every revision) and the lines of one revision, or of every revision when none is named. */
async function mirror(db: Db, tenantId: number, bomId: number, revisionIds: number[], alsoRevisionIds: number[], label: string): Promise<void> {
  if (!mirrorEnabled()) return;
  try {
    await transactionAsync(db, async () => {
      const all = (await queryAllAsync(db, "SELECT id FROM bom_revisions WHERE tenant_id = $1 AND bom_id = $2", [tenantId, bomId])).map((r: any) => Number(r.id));
      await reconcile(db, tenantId, { bom_header: [bomId], bom_revision: [...all, ...alsoRevisionIds] }, await wantedBoms(db, tenantId, bomId), label);
      for (const id of revisionIds.length ? revisionIds : all) await syncLines(db, tenantId, id);
    });
  } catch (err: any) {
    mirrorStats.errors += 1;
    mirrorStats.lastError = String(err?.message ?? err);
    console.warn(`records mirror: ${label} of tenant ${tenantId}: ${mirrorStats.lastError}`);
  }
}

/** A BOM header event: every revision and every line of it. */
export async function mirrorBomHeaderAsync(db: Db, tenantId: number, bomId: number, alsoRevisionIds: number[] = []): Promise<void> {
  await mirror(db, tenantId, bomId, [], alsoRevisionIds, `bom ${bomId}`);
}

/** A revision or line event: the header's records and this revision's lines. */
export async function mirrorBomRevisionAsync(db: Db, tenantId: number, revisionId: number): Promise<void> {
  const rev = await queryOneAsync(db, "SELECT bom_id FROM bom_revisions WHERE tenant_id = $1 AND id = $2", [tenantId, revisionId]);
  if (rev) {
    await mirror(db, tenantId, Number(rev.bom_id), [revisionId], [], `bom revision ${revisionId}`);
    return;
  }
  // the revision was deleted: find its record's master through the map and let the header reconcile remove it
  const gone = await queryOneAsync(
    db,
    `SELECT DISTINCT r2.number FROM record_legacy_map m JOIN records r ON r.tenant_id = m.tenant_id AND r.id = m.record_id
       JOIN records r2 ON r2.tenant_id = r.tenant_id AND r2.master_id = r.master_id AND r2.type_key = 'bom'
      WHERE m.tenant_id = $1 AND m.legacy_kind = 'bom_revision' AND m.legacy_id = $2 LIMIT 1`,
    [tenantId, revisionId]
  );
  if (!gone) return;
  const header = await queryOneAsync(db, "SELECT id FROM bom_headers WHERE tenant_id = $1 AND bom_number = $2", [tenantId, gone.number]);
  if (header) await mirror(db, tenantId, Number(header.id), [], [revisionId], `bom revision ${revisionId}`);
}

/** Mirror a line event: the line's revision, or (a removed line) the revision its typed line belonged to. */
export async function mirrorBomLineAsync(db: Db, tenantId: number, lineId: number, revisionId: number | null): Promise<void> {
  let rev = revisionId;
  if (rev == null) {
    const l = await queryOneAsync(db, "SELECT bom_revision_id FROM bom_lines WHERE tenant_id = $1 AND id = $2", [tenantId, lineId]);
    rev = l ? Number(l.bom_revision_id) : null;
  }
  if (rev == null) {
    const t = await queryOneAsync(
      db,
      `SELECT m.legacy_id FROM record_bom_lines b JOIN record_legacy_map m ON m.tenant_id = b.tenant_id AND m.record_id = b.bom_id AND m.legacy_kind = 'bom_revision'
        WHERE b.tenant_id = $1 AND b.legacy_line_id = $2`,
      [tenantId, lineId]
    );
    rev = t ? Number(t.legacy_id) : null;
  }
  if (rev != null) await mirrorBomRevisionAsync(db, tenantId, rev);
}

export async function backfillBomsAsync(db: Db, tenantId?: number): Promise<number> {
  const rows = await queryAllAsync(db, "SELECT tenant_id, id FROM bom_headers WHERE ($1::bigint IS NULL OR tenant_id = $1) ORDER BY tenant_id, id", [tenantId ?? null]);
  for (const r of rows) await mirrorBomHeaderAsync(db, Number(r.tenant_id), Number(r.id));
  return rows.length;
}
