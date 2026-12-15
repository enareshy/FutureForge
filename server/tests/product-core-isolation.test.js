// Data model phase 1, step 7: every new table hides one customer's rows from another, in direct SQL under an ordinary
// (non-superuser) database role, with the tenant on the session as the server puts it (docs/PRODUCT_CORE.md).
// REQUIRES the dedicated PostgreSQL test instance (openTestDatabase refuses anything else).
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { migrate, openTestDatabase, queryOne, run } from "../db.js";
import * as registry from "../services/registry/index.ts";
import * as records from "../services/records/index.ts";
import { dispatchAfterHooks, registerHook } from "../services/records/hooks.ts";

// Tables of steps 5 to 7 that carry a tenant_id, and a filter for the rows we created.
const TABLES = ["records", "record_relations", "record_bom_lines", "record_outbox", "record_counters", "record_legacy_map", "record_hook_cursors", "registry_definitions", "registry_versions", "registry_tenant_state", "registry_licences"];

describe("isolation on the new tables (direct SQL, ordinary role)", () => {
  let db;
  let a;
  let b;
  let probe;
  const role = `core_probe_${process.pid}`;
  const schema = () => db.__schema || "public";

  before(async () => {
    db = openTestDatabase();
    migrate(db);
    for (const code of ["iso-a", "iso-b"]) run(db, "INSERT INTO organizations (code, name, kind, status) VALUES (?, ?, 'tenant', 'active')", [code, code]);
    a = queryOne(db, "SELECT id FROM organizations WHERE code = 'iso-a'").id;
    b = queryOne(db, "SELECT id FROM organizations WHERE code = 'iso-b'").id;
    for (const [t, key] of [[a, "iso-customer-a"], [b, "iso-customer-b"]]) {
      await registry.loadBundle(db, t, { namespace: { key, name: key }, licences: ["mod-pdm"], definitions: [{ kind: "numbering", key: "plain4", name: "Plain", body: { pattern: "{seq:4}" } }, { kind: "type", key: "plain_part", parent_key: "part", name: "Plain part", body: { numbering: "plain4" } }] });
      const p = await records.createRecord(db, t, { type_key: "plain_part", name: `P ${t}`, ext: { unit: "each" } });
      const c = await records.createRecord(db, t, { type_key: "plain_part", name: `C ${t}`, ext: { unit: "each" } });
      await records.relate(db, t, { type_key: "bom_usage", source_id: p.id, target_id: c.id });
      await records.addBomLine(db, t, { parent_id: p.id, child_id: c.id, quantity: 2 });
      run(db, "INSERT INTO record_legacy_map (tenant_id, legacy_kind, legacy_id, record_id) VALUES (?, 'pdm_item', ?, ?)", [t, t * 1000, p.id]);
      await dispatchAfterHooks(db, t);
    }

    const config = db.__config;
    const admin = new pg.Client({ host: config.host, port: config.port, user: config.user, password: config.password, database: config.database });
    await admin.connect();
    await admin.query(`SET search_path TO "${schema()}"`);
    await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD 'probe' NOSUPERUSER NOBYPASSRLS`);
    await admin.query(`GRANT CONNECT ON DATABASE "${config.database}" TO ${role}`);
    await admin.query(`GRANT USAGE ON SCHEMA "${schema()}" TO ${role}`);
    await admin.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA "${schema()}" TO ${role}`);
    await admin.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA "${schema()}" TO ${role}`);
    await admin.end();
    probe = new pg.Client({ host: config.host, port: config.port, user: role, password: "probe", database: config.database, options: `-c search_path="${schema()}"` });
    await probe.connect();
  });

  after(async () => {
    await probe?.end();
    try {
      const config = db.__config;
      const admin = new pg.Client({ host: config.host, port: config.port, user: config.user, password: config.password, database: config.database });
      await admin.connect();
      await admin.query(`DROP OWNED BY ${role}`);
      await admin.query(`DROP ROLE ${role}`);
      await admin.end();
    } catch {
      /* a leftover role in a throwaway server is harmless */
    }
    await db.close();
  });

  const as = (tenant) => probe.query("SELECT set_config('app.tenant_id', $1, false)", [tenant === null ? "" : String(tenant)]);

  test("every new table has row-level security forced, with the wall policy", async () => {
    const rows = (await probe.query(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity,
              EXISTS (SELECT 1 FROM pg_policies p WHERE p.tablename = c.relname AND p.policyname = 'tenant_wall') AS has_policy
         FROM pg_class c WHERE c.relnamespace = current_schema()::regnamespace AND c.relname = ANY($1::text[])`,
      [TABLES]
    )).rows;
    assert.equal(rows.length, TABLES.length);
    for (const r of rows) assert.deepEqual([r.relname, r.relrowsecurity, r.relforcerowsecurity, r.has_policy], [r.relname, true, true, true]);
    // and on every hash partition
    const parts = (await probe.query(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity FROM pg_class c
        WHERE c.relnamespace = current_schema()::regnamespace AND c.relname ~ '^(records|record_relations|record_outbox)_p[0-7]$'`
    )).rows;
    assert.equal(parts.length, 24);
    assert.ok(parts.every((p) => p.relrowsecurity && p.relforcerowsecurity));
  });

  for (const table of TABLES.filter((t) => !t.startsWith("registry_") || t !== "registry_definitions")) {
    test(`${table}: a session sees only its own customer's rows`, async () => {
      await as(a);
      const mine = (await probe.query(`SELECT DISTINCT tenant_id FROM ${table}`)).rows.map((r) => Number(r.tenant_id));
      assert.deepEqual(mine, [a]);
      await as(b);
      assert.deepEqual((await probe.query(`SELECT DISTINCT tenant_id FROM ${table}`)).rows.map((r) => Number(r.tenant_id)), [b]);
      await as(null);
      assert.deepEqual((await probe.query(`SELECT DISTINCT tenant_id FROM ${table} ORDER BY 1`)).rows.map((r) => Number(r.tenant_id)).filter((t) => t === a || t === b), [a, b], "no tenant on the session (jobs, scripts) sees all");
    });
  }

  test("through the service API: one customer cannot read, change, move or fire hooks on another's records", async () => {
    const bRec = await records.createRecord(db, b, { type_key: "plain_part", name: "B only", ext: { unit: "each" } });
    assert.equal(await records.getRecord(db, a, bRec.id), null);
    assert.equal(await records.findByNumber(db, a, bRec.number).then((r) => (r && r.id === bRec.id ? r : null)), null);
    await assert.rejects(() => records.updateRecord(db, a, bRec.id, { name: "stolen" }), (e) => e.code === "NOT_FOUND");
    await assert.rejects(() => records.changeState(db, a, bRec.id, "in_review"), (e) => e.code === "NOT_FOUND");
    await assert.rejects(() => records.deleteRecord(db, a, bRec.id), (e) => e.code === "NOT_FOUND");
    assert.deepEqual(await records.related(db, a, bRec.id, "out"), []);
    const seen = [];
    const off = registerHook("after_create", "iso", (ctx) => void seen.push(ctx.tenant_id));
    await dispatchAfterHooks(db, a);
    off();
    assert.ok(!seen.includes(b));
    assert.equal((await records.getRecord(db, b, bRec.id)).name, "B only");
  });

  test("registry_definitions: shared core rows plus only the session's own customer definitions", async () => {
    await as(a);
    const keys = (await probe.query("SELECT key, tenant_id FROM registry_definitions WHERE stage = 'live' AND (tenant_id IS NOT NULL OR key = 'part')")).rows;
    assert.ok(keys.some((r) => r.tenant_id === null && r.key === "part"), "core definitions are shared");
    assert.ok(keys.every((r) => r.tenant_id === null || Number(r.tenant_id) === a));
  });

  test("direct SQL cannot read, change or add another customer's rows", async () => {
    await as(a);
    const foreign = (await probe.query("SELECT id FROM records WHERE tenant_id = $1", [b])).rows;
    assert.deepEqual(foreign, []);
    assert.equal((await probe.query("UPDATE records SET name = 'hijack' WHERE tenant_id = $1", [b])).rowCount, 0);
    assert.equal((await probe.query("DELETE FROM records WHERE tenant_id = $1", [b])).rowCount, 0);
    await assert.rejects(probe.query("INSERT INTO record_counters (tenant_id, numbering_key, last_value) VALUES ($1, 'evil', 1)", [b]), /row-level security/);
    await assert.rejects(probe.query("INSERT INTO record_outbox (tenant_id, event_id, event_type, type_key, record_id, row_version, committed_at) VALUES ($1, gen_random_uuid(), 'record.created', 'x', gen_random_uuid(), 1, now())", [b]), /row-level security/);
    // looking a record up by its id or number through the other customer finds nothing
    const bRecord = await queryOneAsyncRecord(b);
    assert.equal((await probe.query("SELECT 1 FROM records WHERE id = $1", [bRecord.id])).rowCount, 0);
    assert.equal((await probe.query("SELECT 1 FROM records WHERE number = $1 AND tenant_id = $2", [bRecord.number, b])).rowCount, 0);
  });

  async function queryOneAsyncRecord(tenant) {
    return records.findByNumber(db, tenant, "0001");
  }
});
