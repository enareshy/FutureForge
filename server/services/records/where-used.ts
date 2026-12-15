// Where-used and uses as ONE recursive query (data model phase 1, step 7c). See docs/PRODUCT_CORE.md.
//
// The old service (bom/where-used.js) walked up the BOMs one level at a time with a query per node. Here the whole walk is
// a single recursive SQL statement over the typed BOM lines: the nodes reachable upward from an object key with the
// shortest depth of each (every object is expanded once, as before), then the lines that use each node. Cycles end at
// maxDepth and at the shortest-depth rule. Everything is scoped to one customer.
// Only TypeScript syntax Node can strip; see server/migrations/runner.ts.
import { queryAllAsync, queryOneAsync } from "../../db-async.js";

type Db = any;

export interface UsedLine {
  depth: number;
  line_id: string;
  legacy_line_id: number | null;
  bom_id: string | null;
  parent_key: string | null;
  child_key: string;
  position: number;
}

/** Every line that uses `objectKey`, directly (depth 1) or through the assemblies that use it, up to maxDepth. */
export async function whereUsedTree(db: Db, tenantId: number, objectKey: string, opts: { objectType?: string | null; maxDepth?: number } = {}): Promise<UsedLine[]> {
  const rows = await queryAllAsync(
    db,
    `WITH RECURSIVE up(node, depth) AS (
       SELECT $2::text, 1
       UNION
       SELECT l.parent_key, up.depth + 1
         FROM up JOIN record_bom_lines l
           ON l.tenant_id = $1 AND l.child_key = up.node AND ($4::text IS NULL OR l.child_type = $4)
          AND l.line_status <> 'OBSOLETE' AND l.parent_key IS NOT NULL AND l.parent_key <> ''
        WHERE up.depth < $3
     ), best AS (SELECT node, min(depth) AS depth FROM up GROUP BY node)
     SELECT best.depth, l.id AS line_id, l.legacy_line_id, l.bom_id, l.parent_key, l.child_key, l.position
       FROM best JOIN record_bom_lines l
         ON l.tenant_id = $1 AND l.child_key = best.node AND ($4::text IS NULL OR l.child_type = $4) AND l.line_status <> 'OBSOLETE'
      ORDER BY best.depth, l.bom_id, l.position, l.id`,
    [tenantId, objectKey, Math.max(1, Number(opts.maxDepth ?? 5)), opts.objectType ? String(opts.objectType).toLowerCase() : null]
  );
  return rows.map((r: any) => ({ ...r, depth: Number(r.depth), legacy_line_id: r.legacy_line_id === null ? null : Number(r.legacy_line_id), position: Number(r.position) }));
}

/** What a BOM revision (by its record) consumes: its lines, in order. */
export async function usesOfBom(db: Db, tenantId: number, bomRecordId: string) {
  return queryAllAsync(
    db,
    "SELECT id AS line_id, legacy_line_id, parent_key, child_key, quantity, uom, find_number, position, line_status FROM record_bom_lines WHERE tenant_id = $1 AND bom_id = $2 ORDER BY position, id",
    [tenantId, bomRecordId]
  );
}

/**
 * True when every old line of the customer has its typed line, so the recursive query answers like the old engine.
 * A cheap check on the newest old line id; a customer whose BOMs were never mirrored falls back to the old walk.
 */
export async function typedLinesCurrent(db: Db, tenantId: number): Promise<boolean> {
  const legacy = await queryOneAsync(db, "SELECT max(id) AS m FROM bom_lines WHERE tenant_id = $1", [tenantId]);
  if (legacy?.m === null || legacy?.m === undefined) return true;
  const typed = await queryOneAsync(db, "SELECT max(legacy_line_id) AS m FROM record_bom_lines WHERE tenant_id = $1", [tenantId]);
  return typed?.m !== null && typed?.m !== undefined && Number(typed.m) >= Number(legacy.m);
}
