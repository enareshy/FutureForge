// How other modules show and filter by a record's project: a short reference { id, number, name } in their public shapes, and a list filter for
// `project=<id | number | none>`. Read-only and free of the project rules (those are in projects.js).
import { queryAllAsync, queryOneAsync } from "../../db-async.js";
import { HttpError } from "../../validation.js";

const ref = (r) => ({ id: Number(r.id), number: r.number, name: r.name });

/** { id, number, name } for each project id (a Map); unknown ids are left out. */
export async function projectRefs(db, ids) {
  const wanted = [...new Set((ids ?? []).filter((x) => x != null).map(Number))];
  if (!wanted.length) return new Map();
  const rows = await queryAllAsync(db, `SELECT id, number, name FROM projects WHERE id IN (${wanted.map(() => "?").join(",")})`, wanted);
  return new Map(rows.map((r) => [Number(r.id), ref(r)]));
}

/** The reference of one project id, or null. */
export async function projectRef(db, id) {
  if (id == null) return null;
  const row = await queryOneAsync(db, "SELECT id, number, name FROM projects WHERE id = ?", [Number(id)]);
  return row ? ref(row) : null;
}

/** Adds `project` to each row of a list from its project_id (one query for the page). */
export async function withProjects(db, rows, key = "project_id") {
  const map = await projectRefs(db, rows.map((r) => r[key]));
  return rows.map((r) => ({ ...r, project: r[key] == null ? null : map.get(Number(r[key])) ?? null }));
}

/**
 * A list filter on `column` for `project=<id | number | none>`: { sql, params }, or null when no filter is asked. An unknown project number is
 * refused as 422, so a typo does not look like an empty project.
 */
export async function projectFilter(db, tenantId, value, column) {
  if (value == null || String(value).trim() === "") return null;
  const v = String(value).trim();
  if (v.toLowerCase() === "none") return { sql: `${column} IS NULL`, params: [] };
  const row = /^[0-9]+$/.test(v)
    ? await queryOneAsync(db, "SELECT id FROM projects WHERE id = ? AND tenant_id = ?", [Number(v), Number(tenantId)])
    : await queryOneAsync(db, "SELECT id FROM projects WHERE number = ? AND tenant_id = ?", [v.toUpperCase(), Number(tenantId)]);
  if (!row) throw new HttpError(422, `Unknown project ${v}`);
  return { sql: `${column} = ?`, params: [Number(row.id)] };
}
