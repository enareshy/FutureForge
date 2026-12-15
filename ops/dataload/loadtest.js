// Load tests of the pilot flows against a loaded database (data model phase 1, step 9).
//
// Measures, with the real services where one exists: the item screen (everything one item screen reads), the searches, a
// 10-level where-used and the read of a 5,000-line BOM. Every SQL statement the services send is captured, so the report can
// name the slowest queries and show their plans. Two passes are possible: as the database owner (row-level security
// bypassed), and as a plain application role with the tenant wall on, which is what production does.
import { performance } from "node:perf_hooks";
import { poolFor } from "../../server/db-async.js";
import { runWithRequestContext, setRequestValue } from "../../server/request-context.js";
import * as records from "../../server/services/records/index.ts";
import { whereUsedTree, usesOfBom } from "../../server/services/records/where-used.ts";
import { readEvents } from "../../server/services/outbox/index.ts";
import { queryAllAsync } from "../../server/db-async.js";
import { percentile } from "../loadtest/lib.js";
import { prng, itemNumber } from "./generate.js";

export const APP_ROLE = "loadtest_app";

/** Capture every statement sent through a pool (and its checked-out clients) with its duration. */
export function instrument(pool, sink) {
  const record = (text, values, ms) => {
    const sql = typeof text === "string" ? text : text?.text;
    if (sql) sink.push({ sql: sql.replace(/\s+/g, " ").trim(), values: values ?? text?.values ?? [], ms });
  };
  const wrap = (target) => {
    const original = target.query.bind(target);
    target.query = (text, values, cb) => {
      if (typeof values === "function" || cb) return original(text, values, cb);
      const t = performance.now();
      const p = original(text, values);
      return Promise.resolve(p).then((r) => (record(text, values, performance.now() - t), r), (e) => (record(text, values, performance.now() - t), Promise.reject(e)));
    };
    return () => {
      target.query = original;
    };
  };
  const restorePool = wrap(pool);
  const originalConnect = pool.connect.bind(pool);
  pool.connect = async (...args) => {
    if (typeof args[0] === "function") return originalConnect(...args); // the pool's own callback form
    const client = await originalConnect(...args);
    if (!client.__instrumented) {
      client.__instrumented = true;
      wrap(client);
    }
    return client;
  };
  return () => {
    restorePool();
    pool.connect = originalConnect;
  };
}

/** A database handle that connects as the plain application role (no superuser, no bypass of row-level security). */
export async function appRoleHandle(db) {
  const owner = poolFor(db);
  const password = "loadtest";
  await owner.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${APP_ROLE}') THEN CREATE ROLE ${APP_ROLE} LOGIN PASSWORD '${password}' NOSUPERUSER NOBYPASSRLS; END IF; END $$`);
  const schema = db.__schema || "public";
  await owner.query(`GRANT CONNECT ON DATABASE "${db.__config.database}" TO ${APP_ROLE}`);
  await owner.query(`GRANT USAGE ON SCHEMA "${schema}" TO ${APP_ROLE}`);
  await owner.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA "${schema}" TO ${APP_ROLE}`);
  await owner.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA "${schema}" TO ${APP_ROLE}`);
  return { __config: { ...db.__config, user: APP_ROLE, password }, __schema: schema };
}

const inTenant = (tenant, fn) =>
  runWithRequestContext(async () => {
    setRequestValue("tenant_wall", tenant);
    return fn();
  });

/** Time `fn` `n` times; returns the sorted durations. */
async function sample(n, fn) {
  const times = [];
  for (let i = 0; i < n; i += 1) {
    const t = performance.now();
    await fn(i);
    times.push(performance.now() - t);
  }
  return times.sort((a, b) => a - b);
}

const stats = (times) => ({ n: times.length, p50_ms: round(percentile(times, 50)), p95_ms: round(percentile(times, 95)), max_ms: round(times[times.length - 1] ?? 0) });
const round = (x) => (x == null ? null : Math.round(x * 10) / 10);

/** What one item screen reads: the item, its revisions, links both ways, its BOM, where it is used, its history. */
export async function itemScreen(db, tenant, number) {
  const rec = await records.findByNumber(db, tenant, number);
  if (!rec) throw new Error(`item ${number} not found`);
  await records.listRevisions(db, tenant, rec.master_id);
  await records.related(db, tenant, rec.id, "out");
  await records.related(db, tenant, rec.id, "in");
  await records.bomLines(db, tenant, rec.id);
  await whereUsedTree(db, tenant, rec.number, { maxDepth: 1 });
  await readEvents(db, tenant, { recordId: rec.id, limit: 20 });
  return rec;
}

/** The search statements of the pilot flows, per customer. `heavy` = ext keys worth an expression index. */
export function searchQueries(customer, rnd) {
  const items = customer.numbers.items;
  const number = () => itemNumber(customer.code, 1 + Math.floor(rnd() * items));
  const prefix = () => number().slice(0, -2) + "%";
  const q = [
    { name: "search.number_prefix", sql: "SELECT id, number, name, state_category FROM records WHERE tenant_id = $1 AND number LIKE $2 ORDER BY number LIMIT 50", params: () => [prefix()] },
    { name: "search.name_contains", sql: "SELECT id, number, name, state_category FROM records WHERE tenant_id = $1 AND name ILIKE $2 ORDER BY number LIMIT 50", params: () => [`%${["bracket", "shaft", "gasket", "flange"][Math.floor(rnd() * 4)]} ${1 + Math.floor(rnd() * items)}%`] },
    { name: "search.type_state", sql: "SELECT id, number, name FROM records WHERE tenant_id = $1 AND type_key = $2 AND state_category = 'released' ORDER BY updated_at DESC LIMIT 50", params: () => [customer.type_key] },
  ];
  if (customer.type_key === "b_part") {
    q.push({ name: "search.ext_brand", sql: "SELECT id, number, name FROM records WHERE tenant_id = $1 AND ext->>'b_brand' = $2 ORDER BY number LIMIT 50", params: () => [`Brand-${Math.floor(rnd() * 2000)}`], ext_key: "b_brand" });
    q.push({ name: "search.ext_cost_centre", sql: "SELECT id, number, name FROM records WHERE tenant_id = $1 AND ext->>'b_cost_centre' = $2 ORDER BY number LIMIT 50", params: () => ["cc100"], ext_key: "b_cost_centre" });
  } else if (customer.type_key === "a_part") {
    q.push({ name: "search.ext_tolerance", sql: "SELECT id, number, name FROM records WHERE tenant_id = $1 AND ext->>'a_tolerance_class' = $2 ORDER BY number LIMIT 50", params: () => [`IT${6 + Math.floor(rnd() * 5)}`], ext_key: "a_tolerance_class" });
  }
  return q;
}

/**
 * Run the pilot flows for every loaded customer. `handle` is the database handle the services use (the owner's, or the
 * application role's with `rls: true`). Returns the measurements and every captured statement.
 */
export async function measureFlows(handle, loaded, profile, { rls = false, seed = 7 } = {}) {
  const sink = [];
  const pool = poolFor(handle);
  const restore = instrument(pool, sink);
  const prevWall = process.env.DB_TENANT_RLS;
  if (rls) process.env.DB_TENANT_RLS = "on";
  const out = { rls, customers: [] };
  try {
    for (const customer of loaded.customers) {
      const tenant = customer.tenant_id;
      const rnd = prng(seed + tenant);
      const n = profile.samples;
      const pickNumber = () => itemNumber(customer.code, 1 + Math.floor(rnd() * customer.numbers.items));
      const run = (fn) => inTenant(tenant, fn);
      const m = { code: customer.code, tenant_id: tenant, flows: {} };

      // the item screen: random items, then assemblies (more lines, more links)
      m.flows.item_screen = stats(await sample(n, () => run(() => itemScreen(handle, tenant, pickNumber()))));
      const asm = (i) => itemNumber(customer.code, (1 + Math.floor(rnd() * Math.floor(customer.numbers.items / customer.numbers.assembly_every))) * customer.numbers.assembly_every);
      m.flows.item_screen_assembly = stats(await sample(n, (i) => run(() => itemScreen(handle, tenant, asm(i)))));

      // searches
      const searches = searchQueries(customer, rnd);
      for (const s of searches) {
        m.flows[s.name] = { ...stats(await sample(n, () => run(() => queryAllAsync(handle, s.sql, [tenant, ...s.params()])))), ext_key: s.ext_key ?? null };
      }

      // 10-level where-used: the deep structure's leaf, and random items
      m.flows.where_used_10_chain = stats(await sample(Math.max(5, Math.floor(n / 2)), () => run(() => whereUsedTree(handle, tenant, customer.numbers.leaf, { maxDepth: 10 }))));
      m.where_used_chain_lines = (await run(() => whereUsedTree(handle, tenant, customer.numbers.leaf, { maxDepth: 10 }))).length;
      m.flows.where_used_10_random = stats(await sample(n, () => run(() => whereUsedTree(handle, tenant, pickNumber(), { maxDepth: 10 }))));

      // 5,000-line BOM
      const big = await run(() => records.findByNumber(handle, tenant, customer.numbers.big_assembly));
      const bomRec = await run(() => records.findByNumber(handle, tenant, customer.numbers.big_bom));
      let lines = 0;
      m.flows.bom_read = stats(await sample(Math.max(5, Math.floor(n / 2)), async () => {
        lines = (await run(() => records.bomLines(handle, tenant, big.id))).length;
      }));
      m.flows.bom_uses = stats(await sample(Math.max(5, Math.floor(n / 2)), () => run(() => usesOfBom(handle, tenant, bomRec.id))));
      m.bom_lines = lines;
      out.customers.push(m);
    }
  } finally {
    restore();
    if (prevWall === undefined) delete process.env.DB_TENANT_RLS;
    else process.env.DB_TENANT_RLS = prevWall;
  }
  out.statements = sink;
  return out;
}

/** The slowest statements by p95, grouped by SQL text (tenant-specific values aside), with a plan for each. */
export async function slowestStatements(ownerDb, statements, top = 8) {
  const groups = new Map();
  for (const s of statements) {
    if (!/^(SELECT|WITH)/i.test(s.sql)) continue;
    if (/set_config/i.test(s.sql)) continue;
    const g = groups.get(s.sql) ?? { sql: s.sql, times: [], worst: s };
    g.times.push(s.ms);
    if (s.ms > g.worst.ms) g.worst = s;
    groups.set(s.sql, g);
  }
  const ranked = [...groups.values()].map((g) => ({ ...g, times: g.times.sort((a, b) => a - b) })).sort((a, b) => percentile(b.times, 95) - percentile(a.times, 95)).slice(0, top);
  const pool = poolFor(ownerDb);
  const out = [];
  for (const g of ranked) {
    let plan = null;
    try {
      const r = await pool.query(`EXPLAIN (ANALYZE, BUFFERS) ${g.sql}`, g.worst.values);
      plan = r.rows.map((x) => x["QUERY PLAN"]).join("\n");
    } catch (err) {
      plan = `(no plan: ${err.message})`;
    }
    out.push({ sql: g.sql, calls: g.times.length, p50_ms: round(percentile(g.times, 50)), p95_ms: round(percentile(g.times, 95)), max_ms: round(g.times[g.times.length - 1]), plan });
  }
  return out;
}
