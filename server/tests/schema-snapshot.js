// Schema snapshot: a deterministic, comparable fingerprint of a PostgreSQL schema.
//
// Reads the catalogue (not pg_dump, so it needs no client tools and does not depend on the pg_dump version) and
// returns one line per object: `kind<TAB>name<TAB>sha256-of-definition`. Two schemas are the same when their line
// lists are equal. A line list is small enough to commit and a difference names the exact object that differs.
//
// Covered: extensions, tables (row security flags, partitioning, options), columns (position, type, nullability,
// default, generated/identity, collation), constraints, indexes, views, sequences, functions and procedures,
// triggers, row-level-security policies, rules, user types (enums, domains, composites) and comments.
// Not covered on purpose: data, ownership and grants (they depend on the roles of the server), statistics.
import { createHash } from "node:crypto";

const sha = (text) => createHash("sha256").update(String(text)).digest("hex").slice(0, 20);

// `excludeTables` lets the caller leave out tables that belong to the migration runner itself.
export async function snapshotSchema(client, { schema = "public", excludeTables = [] } = {}) {
  const rows = [];
  const add = (kind, name, definition) => rows.push(`${kind}\t${name}\t${sha(definition)}`);
  const q = async (text, params = [schema]) => (await client.query(text, params)).rows;
  const skip = new Set(excludeTables);

  for (const r of await q(`SELECT extname FROM pg_extension WHERE extname <> 'plpgsql' ORDER BY 1`, [])) add("extension", r.extname, r.extname);

  const tables = await q(
    `SELECT c.oid, c.relname, c.relkind, c.relrowsecurity, c.relforcerowsecurity, c.relpersistence,
            coalesce(c.reloptions::text, '') AS options,
            CASE WHEN c.relkind = 'p' THEN pg_get_partkeydef(c.oid) ELSE '' END AS partkey,
            CASE WHEN c.relispartition THEN pg_get_expr(c.relpartbound, c.oid) ELSE '' END AS bound
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relkind IN ('r', 'p', 'v', 'm')
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')
      ORDER BY c.relname`
  );
  for (const t of tables) {
    if (skip.has(t.relname)) continue;
    const kind = { r: "table", p: "table", v: "view", m: "matview" }[t.relkind];
    add(kind, t.relname, [t.relkind, t.relrowsecurity, t.relforcerowsecurity, t.relpersistence, t.options, t.partkey, t.bound].join("|"));
    if (t.relkind === "v" || t.relkind === "m") {
      const def = (await q(`SELECT pg_get_viewdef($1::oid, true) AS d`, [t.oid]))[0].d;
      add(`${kind}-def`, t.relname, def);
    }
    const cols = await q(
      `SELECT a.attname, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull, a.attgenerated, a.attidentity,
              coalesce(pg_get_expr(d.adbin, d.adrelid), '') AS dflt,
              coalesce((SELECT collname FROM pg_collation WHERE oid = a.attcollation AND a.attcollation <> 100), '') AS coll
         FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
        WHERE a.attrelid = $1::oid AND a.attnum > 0 AND NOT a.attisdropped
        ORDER BY a.attnum`,
      [t.oid]
    );
    cols.forEach((c, position) => add("column", `${t.relname}.${c.attname}`, [position, c.type, c.attnotnull, c.attgenerated, c.attidentity, c.dflt, c.coll].join("|")));
  }

  for (const r of await q(
    `SELECT c.relname AS tbl, k.conname, k.contype, k.convalidated, pg_get_constraintdef(k.oid) AS def
       FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relkind IN ('r', 'p') ORDER BY c.relname, k.conname`
  )) if (!skip.has(r.tbl)) add("constraint", `${r.tbl}.${r.conname}`, `${r.contype}|${r.convalidated}|${r.def}`);

  for (const r of await q(`SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname = $1 ORDER BY tablename, indexname`))
    if (!skip.has(r.tablename)) add("index", `${r.tablename}.${r.indexname}`, r.indexdef);

  for (const r of await q(
    `SELECT sequencename, data_type::text AS dt, start_value, min_value, max_value, increment_by, cycle, cache_size
       FROM pg_sequences WHERE schemaname = $1 ORDER BY sequencename`
  )) add("sequence", r.sequencename, [r.dt, r.start_value, r.min_value, r.max_value, r.increment_by, r.cycle, r.cache_size].join("|"));

  for (const r of await q(
    `SELECT p.proname, pg_get_function_identity_arguments(p.oid) AS args, pg_get_functiondef(p.oid) AS def
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = $1 AND p.prokind IN ('f', 'p')
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
      ORDER BY p.proname, args`
  )) add("function", `${r.proname}(${r.args})`, r.def);

  for (const r of await q(
    `SELECT c.relname AS tbl, t.tgname, pg_get_triggerdef(t.oid, true) AS def
       FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND NOT t.tgisinternal ORDER BY c.relname, t.tgname`
  )) if (!skip.has(r.tbl)) add("trigger", `${r.tbl}.${r.tgname}`, r.def);

  for (const r of await q(
    `SELECT schemaname, tablename, policyname, permissive, roles::text AS roles, cmd, coalesce(qual, '') AS qual, coalesce(with_check, '') AS wc
       FROM pg_policies WHERE schemaname = $1 ORDER BY tablename, policyname`
  )) if (!skip.has(r.tablename)) add("policy", `${r.tablename}.${r.policyname}`, [r.permissive, r.roles, r.cmd, r.qual, r.wc].join("|"));

  for (const r of await q(`SELECT tablename, rulename, definition FROM pg_rules WHERE schemaname = $1 ORDER BY tablename, rulename`))
    add("rule", `${r.tablename}.${r.rulename}`, r.definition);

  for (const r of await q(
    `SELECT t.typname, t.typtype::text AS typtype, format_type(t.typbasetype, t.typtypmod) AS base, t.typnotnull,
            coalesce(pg_get_expr(t.typdefaultbin, 0), '') AS dflt,
            coalesce((SELECT string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid = t.oid), '') AS labels,
            coalesce((SELECT string_agg(pg_get_constraintdef(k.oid), ';' ORDER BY k.conname) FROM pg_constraint k WHERE k.contypid = t.oid), '') AS checks
       FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE n.nspname = $1 AND t.typtype IN ('e', 'd')
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = t.oid AND d.deptype = 'e') ORDER BY t.typname`
  )) add("type", r.typname, [r.typtype, r.base, r.typnotnull, r.dflt, r.labels, r.checks].join("|"));

  for (const r of await q(
    `SELECT c.relname, a.attname, d.description
       FROM pg_description d JOIN pg_class c ON c.oid = d.objoid AND d.classoid = 'pg_class'::regclass
       JOIN pg_namespace n ON n.oid = c.relnamespace LEFT JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = d.objsubid AND d.objsubid > 0
      WHERE n.nspname = $1 ORDER BY c.relname, d.objsubid`
  )) if (!skip.has(r.relname)) add("comment", `${r.relname}${r.attname ? `.${r.attname}` : ""}`, r.description);

  return rows.sort();
}

// Counts per kind, for a readable header in the committed baseline file.
export function summarise(lines) {
  const counts = {};
  for (const line of lines) counts[line.split("\t")[0]] = (counts[line.split("\t")[0]] || 0) + 1;
  return counts;
}

// Compares two line lists and returns the objects that are missing, extra or changed (empty array = identical).
export function diffSnapshots(expected, actual) {
  const key = (line) => line.split("\t").slice(0, 2).join("\t");
  const exp = new Map(expected.map((l) => [key(l), l]));
  const act = new Map(actual.map((l) => [key(l), l]));
  const out = [];
  for (const [k, l] of exp) {
    if (!act.has(k)) out.push(`missing: ${k.replace("\t", " ")}`);
    else if (act.get(k) !== l) out.push(`changed: ${k.replace("\t", " ")}`);
  }
  for (const k of act.keys()) if (!exp.has(k)) out.push(`extra:   ${k.replace("\t", " ")}`);
  return out;
}
