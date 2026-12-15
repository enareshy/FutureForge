// Bulk loader for synthetic data at the test sizes (data model phase 1, step 9).
//
// Writes the new core tables directly in batches (INSERT ... SELECT FROM unnest(arrays)): records, their outbox events,
// relations and typed BOM lines. It does NOT go through the services (that is what the load test measures); the rows are
// what the services would have written. Idempotent per customer: a customer that already has records is refused, never
// topped up, so a profile always means one exact size.
import { readFileSync } from "node:fs";
import { poolFor } from "../../server/db-async.js";
import { uuidv7 } from "../../server/services/ids/uuidv7.ts";
import * as registry from "../../server/services/registry/index.ts";
import { customerRowCounts, ASSEMBLY_EVERY, chainFan } from "./profiles.js";
import { prng, nameOf, itemNumber, chainNumber, BIG_ASSEMBLY, BIG_BOM, COMMON_PART, extOf, pickState, childrenOf, relationTargets, isAssembly } from "./generate.js";

export const BATCH = 5000;

const example = (name) => JSON.parse(readFileSync(new URL(`../../server/services/registry/examples/${name}.json`, import.meta.url), "utf8"));

async function ensureTenant(pool, code) {
  const found = await pool.query("SELECT id FROM organizations WHERE code = $1", [code]);
  if (found.rows[0]) return Number(found.rows[0].id);
  const made = await pool.query("INSERT INTO organizations (code, name, kind, status) VALUES ($1, $1, 'tenant', 'active') RETURNING id", [code]);
  return Number(made.rows[0].id);
}

async function insertRecords(pool, tenant, rows) {
  const col = (k) => rows.map((r) => r[k]);
  await pool.query(
    `INSERT INTO records (tenant_id, id, type_key, number, name, master_id, revision, revision_seq, lifecycle_key, state, state_category, ext, created_by, updated_by)
     SELECT $1::bigint, u.id, u.type_key, u.number, u.name, u.id, 'A', 1, u.lifecycle_key, u.state, u.state_category, u.ext::jsonb, 'loader', 'loader'
       FROM unnest($2::uuid[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[])
         AS u(id, type_key, number, name, lifecycle_key, state, state_category, ext)`,
    [tenant, col("id"), col("type_key"), col("number"), col("name"), col("lifecycle_key"), col("state"), col("state_category"), col("ext")]
  );
  await pool.query(
    `INSERT INTO record_outbox (tenant_id, event_id, event_type, type_key, record_id, row_version, committed_at, payload)
     SELECT $1::bigint, gen_random_uuid(), 'record.created', u.type_key, u.id, 1, clock_timestamp(),
            jsonb_build_object('number', u.number, 'name', u.name, 'revision', 'A', 'state', u.state, 'state_category', u.state_category, 'lifecycle_key', u.lifecycle_key)
       FROM unnest($2::uuid[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[])
         AS u(id, type_key, number, name, lifecycle_key, state, state_category)`,
    [tenant, col("id"), col("type_key"), col("number"), col("name"), col("lifecycle_key"), col("state"), col("state_category")]
  );
}

async function insertRelations(pool, tenant, rel) {
  await pool.query(
    `INSERT INTO record_relations (tenant_id, id, type_key, source_id, target_id, created_by)
     SELECT $1::bigint, gen_random_uuid(), 'bom_usage', u.s, u.t, 'loader' FROM unnest($2::uuid[], $3::uuid[]) AS u(s, t)`,
    [tenant, rel.map((r) => r[0]), rel.map((r) => r[1])]
  );
}

async function insertLines(pool, tenant, lines) {
  const col = (k) => lines.map((l) => l[k]);
  await pool.query(
    `INSERT INTO record_bom_lines (tenant_id, id, bom_id, parent_id, child_id, parent_key, child_key, find_number, quantity, uom, position, created_by)
     SELECT $1::bigint, gen_random_uuid(), u.bom_id, u.parent_id, u.child_id, u.parent_key, u.child_key, u.find_number, 1, 'each', u.position, 'loader'
       FROM unnest($2::uuid[], $3::uuid[], $4::uuid[], $5::text[], $6::text[], $7::text[], $8::int[])
         AS u(bom_id, parent_id, child_id, parent_key, child_key, find_number, position)`,
    [tenant, col("bom_id"), col("parent_id"), col("child_id"), col("parent_key"), col("child_key"), col("find_number"), col("position")]
  );
}

const chunks = (list, n) => {
  const out = [];
  for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n));
  return out;
};

/**
 * Load one customer. Returns { tenant_id, rows, ms, numbers }: numbers names the structures the load test uses.
 */
export async function loadCustomer(db, customer, profile, { seed = 1, log = () => {} } = {}) {
  const pool = poolFor(db);
  const tenant = await ensureTenant(pool, customer.org ?? customer.code); // `org`: load into an existing organisation (the HTTP pass signs in to it)
  const existing = Number((await pool.query("SELECT count(*) AS n FROM records WHERE tenant_id = $1", [tenant])).rows[0].n);
  if (existing > 0) throw new Error(`customer ${customer.code} already has ${existing} records; load into an empty database (or reset it)`);
  if (customer.bundle) await registry.loadBundle(db, tenant, example(customer.bundle));
  else await registry.ensureCustomerNamespace(db, tenant, customer.code, customer.code);
  const indexLimit = await registry.setTenantLimits(db, tenant, customer.size_class ?? null); // the limit comes from the class row an operator edits (null = the default class)

  const typeKey = customer.bundle === "customer-a" ? "a_part" : customer.bundle === "customer-b" ? "b_part" : "part";
  const lifecycleKey = customer.bundle === "customer-a" ? "a_part_flow" : customer.bundle === "customer-b" ? "b_item_flow" : "basic";
  const states = (await registry.getDefinition(db, tenant, "lifecycle", lifecycleKey)).body.states;
  const basicInitial = (await registry.getDefinition(db, tenant, "lifecycle", "basic")).body.states.find((s) => s.category === "in_work");
  const rnd = prng(seed * 7919 + tenant);

  const started = performance.now();
  let rows = 0;
  const ids = new Array(customer.items + 1); // 1-based
  const keyOf = (i) => itemNumber(customer.code, i);

  // items
  for (let from = 1; from <= customer.items; from += BATCH) {
    const batch = [];
    for (let i = from; i < Math.min(from + BATCH, customer.items + 1); i += 1) {
      const id = uuidv7();
      ids[i] = id;
      const st = pickState(states, rnd);
      batch.push({ id, type_key: typeKey, number: keyOf(i), name: nameOf(i), lifecycle_key: lifecycleKey, state: st.key, state_category: st.category, ext: JSON.stringify(extOf(customer.bundle, i, rnd)) });
    }
    await insertRecords(pool, tenant, batch);
    rows += batch.length * 2;
  }

  // the deep structure, the big assembly and its BOM record (core part / bom types, core lifecycle)
  const core = (id, type_key, number, name) => ({ id, type_key, number, name, lifecycle_key: "basic", state: basicInitial.key, state_category: basicInitial.category, ext: type_key === "part" ? '{"unit":"each"}' : "{}" });
  const chain = [];
  const chainIds = [];
  for (let level = 0; level < profile.chain_depth; level += 1) {
    chainIds.push([]);
    for (let k = 0; k < profile.chain_width; k += 1) {
      const id = uuidv7();
      chainIds[level].push(id);
      chain.push(core(id, "part", chainNumber(customer.code, level, k), `Chain ${level}.${k}`));
    }
  }
  const bigId = uuidv7();
  const bomId = uuidv7();
  const commonId = uuidv7();
  const extra = [...chain, core(bigId, "part", BIG_ASSEMBLY(customer.code), "Big assembly"), core(bomId, "bom", BIG_BOM(customer.code), "Big BOM"), core(commonId, "part", COMMON_PART(customer.code), "Common part used everywhere")];
  await insertRecords(pool, tenant, extra);
  rows += extra.length * 2;

  // relations: each item to a later one
  let relBatch = [];
  for (let i = 1; i <= customer.items; i += 1) {
    for (const t of relationTargets(i, customer.items, rnd)) relBatch.push([ids[i], ids[t]]);
    if (relBatch.length >= BATCH) {
      await insertRelations(pool, tenant, relBatch);
      rows += relBatch.length;
      relBatch = [];
    }
  }
  if (relBatch.length) {
    await insertRelations(pool, tenant, relBatch);
    rows += relBatch.length;
  }

  // BOM lines: every Nth item is an assembly of later items
  let lineBatch = [];
  const flush = async () => {
    if (!lineBatch.length) return;
    await insertLines(pool, tenant, lineBatch);
    rows += lineBatch.length;
    lineBatch = [];
  };
  for (let i = 1; i <= customer.items; i += 1) {
    if (!isAssembly(i)) continue;
    childrenOf(i, customer.items, rnd).forEach((c, pos) => lineBatch.push({ bom_id: null, parent_id: ids[i], child_id: ids[c], parent_key: keyOf(i), child_key: keyOf(c), find_number: String(pos + 1), position: pos + 1 }));
    if (lineBatch.length >= BATCH) await flush();
  }
  // the deep structure: a node of level k is used by `fan` nodes of level k+1
  const fan = chainFan(profile);
  for (let level = 0; level < profile.chain_depth - 1; level += 1) {
    for (let k = 0; k < profile.chain_width; k += 1) {
      for (let j = 0; j < fan; j += 1) {
        const up = (k + j) % profile.chain_width;
        lineBatch.push({ bom_id: null, parent_id: chainIds[level + 1][up], child_id: chainIds[level][k], parent_key: chainNumber(customer.code, level + 1, up), child_key: chainNumber(customer.code, level, k), find_number: String(k + 1), position: k + 1 });
      }
    }
  }
  await flush();
  // the common part: used by the first `common_uses` assemblies, which are themselves used further up
  let usedBy = 0;
  for (let i = ASSEMBLY_EVERY; i <= customer.items && usedBy < profile.common_uses; i += ASSEMBLY_EVERY) {
    lineBatch.push({ bom_id: null, parent_id: ids[i], child_id: commonId, parent_key: keyOf(i), child_key: COMMON_PART(customer.code), find_number: "99", position: 99 });
    usedBy += 1;
    if (lineBatch.length >= BATCH) await flush();
  }
  await flush();
  // the big BOM
  const bigLines = Math.min(profile.big_bom_lines, customer.items);
  for (let n = 1; n <= bigLines; n += 1) {
    lineBatch.push({ bom_id: bomId, parent_id: bigId, child_id: ids[n], parent_key: BIG_ASSEMBLY(customer.code), child_key: keyOf(n), find_number: String(n), position: n });
    if (lineBatch.length >= BATCH) await flush();
  }
  await flush();

  const ms = performance.now() - started;
  const expected = customerRowCounts(customer, profile);
  log(`${customer.code}: ${rows} rows in ${(ms / 1000).toFixed(1)}s (${Math.round((rows / ms) * 60000)} rows/min)`);
  return {
    tenant_id: tenant,
    code: customer.code,
    org: customer.org ?? null,
    size_class: indexLimit.size_class,
    index_limit: indexLimit.limit,
    type_key: typeKey,
    rows,
    expected_rows: expected.total,
    ms,
    numbers: {
      first_item: keyOf(1),
      last_item: keyOf(customer.items),
      leaf: chainNumber(customer.code, 0, 0),
      top: chainNumber(customer.code, profile.chain_depth - 1, 0),
      common: COMMON_PART(customer.code),
      big_assembly: BIG_ASSEMBLY(customer.code),
      big_bom: BIG_BOM(customer.code),
      big_bom_lines: bigLines,
      assembly_every: ASSEMBLY_EVERY,
      items: customer.items,
    },
  };
}

/** Load a whole profile; returns the per-customer results and the overall throughput. */
export async function loadProfile(db, profile, opts = {}) {
  await poolFor(db).query("ANALYZE").catch(() => {});
  const results = [];
  const started = performance.now();
  for (const customer of profile.customers) results.push(await loadCustomer(db, customer, profile, opts));
  const ms = performance.now() - started;
  const rows = results.reduce((s, r) => s + r.rows, 0);
  await poolFor(db).query("ANALYZE");
  return { profile: profile.name, customers: results, rows, ms, rows_per_min: Math.round((rows / ms) * 60000) };
}
