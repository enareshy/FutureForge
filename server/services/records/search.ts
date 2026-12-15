// Read side of the records for screens and the load test (data model phase 1, step 9): the item screen and the searches.
// One place owns the statements, so the screen, the API and the load test run exactly the same SQL.
// Only TypeScript syntax Node can strip; see server/migrations/runner.ts.
import { queryAllAsync } from "../../db-async.js";
import { readEvents } from "../outbox/index.ts";
import { findByNumber, listRevisions, related, bomLines } from "./index.ts";
import { whereUsedTree } from "./where-used.ts";

type Db = any;

export const SEARCH_MODES = ["number", "name", "type_state", "ext"] as const;
export type SearchMode = (typeof SEARCH_MODES)[number];
const EXT_KEY = /^[a-z][a-z0-9_]*$/;

export class SearchError extends Error {
  code = "BAD_SEARCH";
}

/**
 * The statement of a search. `ext` filters on one field of the record's ext JSONB; the key is written INTO the statement (an
 * expression index can only serve a literal expression), so it must be a plain key: the caller checks it against the registry.
 */
export function searchStatement(mode: SearchMode, tenantId: number, a: { q?: string; type_key?: string; key?: string; limit?: number }): { sql: string; params: any[] } {
  const limit = Math.min(Math.max(Number(a.limit ?? 50), 1), 200);
  switch (mode) {
    case "number":
      return { sql: `SELECT id, number, name, state_category FROM records WHERE tenant_id = $1 AND number LIKE $2 ORDER BY number LIMIT ${limit}`, params: [tenantId, `${a.q ?? ""}%`] };
    case "name":
      return { sql: `SELECT id, number, name, state_category FROM records WHERE tenant_id = $1 AND name ILIKE $2 ORDER BY number LIMIT ${limit}`, params: [tenantId, `%${a.q ?? ""}%`] };
    case "type_state":
      return { sql: `SELECT id, number, name FROM records WHERE tenant_id = $1 AND type_key = $2 AND state_category = 'released' ORDER BY updated_at DESC LIMIT ${limit}`, params: [tenantId, a.type_key ?? ""] };
    case "ext": {
      if (!a.key || !EXT_KEY.test(a.key)) throw new SearchError("ext search needs a field key (lower-case letters, digits, underscores)");
      return { sql: `SELECT id, number, name FROM records WHERE tenant_id = $1 AND ext->>'${a.key}' = $2 ORDER BY number LIMIT ${limit}`, params: [tenantId, a.q ?? ""] };
    }
    default:
      throw new SearchError(`unknown search mode ${mode}`);
  }
}

export async function searchRecords(db: Db, tenantId: number, mode: SearchMode, a: { q?: string; type_key?: string; key?: string; limit?: number }) {
  const s = searchStatement(mode, tenantId, a);
  return queryAllAsync(db, s.sql, s.params);
}

/** Everything behind one item screen: the item, its revisions, links both ways, its BOM lines, where it is used, its recent events. */
export async function itemScreen(db: Db, tenantId: number, number: string) {
  const record = await findByNumber(db, tenantId, number);
  if (!record) return null;
  const revisions = await listRevisions(db, tenantId, record.master_id);
  const out = await related(db, tenantId, record.id, "out");
  const incoming = await related(db, tenantId, record.id, "in");
  const lines = await bomLines(db, tenantId, record.id);
  const usedBy = await whereUsedTree(db, tenantId, record.number, { maxDepth: 1 });
  const events = await readEvents(db, tenantId, { recordId: record.id, limit: 20 });
  return { record, revisions, links: { out, in: incoming }, bom_lines: lines, used_by: usedBy, events };
}
