process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { migrate, openTestDatabase, queryOne, queryAll, run } from "../db.js";
import { seedDatabase } from "../seed.js";
import { queryOneAsync } from "../db-async.js";
import { runWithRequestContext, setRequestValue } from "../request-context.js";
import { enableTenantWall, disableTenantWall, tenantWallStatus } from "../services/tenant-wall.js";
import { backfillOwners } from "../services/access-control/backfill.js";

// The tenant wall: database row-level security that hides other customers' rows from a session that names its tenant.
describe("tenant wall", () => {
  let db;
  let tenantA;
  let tenantB;
  let probe;
  const role = `wall_probe_${process.pid}`;

  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    tenantA = queryOne(db, "SELECT id FROM organizations WHERE code = 'helix'").id;
    run(db, "INSERT INTO organizations (code, name, kind, tenant_id, status) VALUES ('wall-b', 'Customer B', 'company', NULL, 'active')");
    tenantB = queryOne(db, "SELECT id FROM organizations WHERE code = 'wall-b'").id;
    run(db, "INSERT INTO organizations (code, name, kind, parent_id, tenant_id, status) VALUES ('wall-b-eng', 'B engineering', 'department', ?, ?, 'active')", [tenantB, tenantB]);
    run(db, "INSERT INTO organizations (code, name, kind, parent_id, tenant_id, status) VALUES ('wall-a-eng', 'A engineering', 'department', ?, ?, 'active')", [tenantA, tenantA]);

    // An ordinary application role: row-level security does not apply to superusers.
    const config = db.__config;
    const admin = new pg.Client({ host: config.host, port: config.port, user: config.user, password: config.password, database: config.database });
    await admin.connect();
    await admin.query(`SET search_path TO "${db.__schema || "public"}"`);
    await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD 'probe' NOSUPERUSER NOBYPASSRLS`);
    await admin.query(`GRANT CONNECT ON DATABASE "${config.database}" TO ${role}`);
    await admin.query(`GRANT USAGE ON SCHEMA "${db.__schema || "public"}" TO ${role}`);
    await admin.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA "${db.__schema || "public"}" TO ${role}`);
    await admin.end();
    probe = new pg.Client({ host: config.host, port: config.port, user: role, password: "probe", database: config.database, options: `-c search_path="${db.__schema || "public"}"` });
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
    db?.close();
  });

  const orgCodes = async (tenant) => {
    await probe.query("SELECT set_config('app.tenant_id', $1, false)", [tenant === null ? "" : String(tenant)]);
    return (await probe.query("SELECT code FROM organizations WHERE code LIKE 'wall-%' OR id IN ($1, $2) ORDER BY code", [tenantA, tenantB])).rows.map((r) => r.code);
  };

  test("installs a policy on every tenant table", async () => {
    const covered = await enableTenantWall(db);
    assert.ok(covered.length > 100, `expected many tenant tables, got ${covered.length}`);
    const status = await tenantWallStatus(db);
    assert.equal(status.missing.length, 0);
  });

  test("a session without a tenant (jobs, scripts) sees everything", async () => {
    const codes = await orgCodes(null);
    assert.ok(codes.includes("wall-a-eng") && codes.includes("wall-b-eng") && codes.includes("wall-b"));
  });

  test("a session that names its tenant sees only that customer", async () => {
    const a = await orgCodes(tenantA);
    assert.ok(a.includes("wall-a-eng") && a.includes("helix"));
    assert.ok(!a.includes("wall-b") && !a.includes("wall-b-eng"), "customer B is hidden from customer A");
    const b = await orgCodes(tenantB);
    assert.deepEqual(b, ["wall-b", "wall-b-eng"]);
  });

  test("a session cannot write into another customer", async () => {
    await probe.query("SELECT set_config('app.tenant_id', $1, false)", [String(tenantA)]);
    await assert.rejects(
      probe.query("INSERT INTO organizations (code, name, kind, parent_id, tenant_id, status) VALUES ('wall-evil', 'Evil', 'department', $1, $1, 'active')", [tenantB]),
      /row-level security/
    );
  });

  test("the request hook puts the request's tenant on the database session", async () => {
    process.env.DB_TENANT_RLS = "on";
    try {
      const inside = await runWithRequestContext(async () => {
        setRequestValue("tenant_wall", tenantA);
        return queryOneAsync(db, "SELECT current_setting('app.tenant_id', true) AS t");
      });
      assert.equal(String(inside.t), String(tenantA));
      const outside = await queryOneAsync(db, "SELECT current_setting('app.tenant_id', true) AS t");
      assert.equal(outside.t || "", "", "a later query outside any request carries no tenant");
    } finally {
      delete process.env.DB_TENANT_RLS;
    }
  });

  test("the policies can be removed again", async () => {
    await disableTenantWall(db);
    assert.equal((await tenantWallStatus(db)).covered, 0);
  });
});

describe("owner backfill", () => {
  let db;
  before(() => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
  });
  after(() => db?.close());

  test("reports ownerless protected records, and fixes them only when asked", async () => {
    const tenant = queryOne(db, "SELECT id FROM organizations WHERE code = 'helix'").id;
    run(db, "INSERT INTO pdm_items (item_ref, tenant_id, item_number, name, item_type, status, created_at, updated_at) VALUES ('ITM-WALL', ?, 'WALL-1', 'ownerless', 'PART', 'DRAFT', now()::text, now()::text)", [tenant]);
    const before = (await backfillOwners(db)).find((r) => r.table === "pdm_items");
    assert.ok(before && before.without_owner >= 1 && before.fixed === 0);
    assert.equal(queryOne(db, "SELECT organization_id FROM pdm_items WHERE item_number = 'WALL-1'").organization_id, null);
    const applied = (await backfillOwners(db, { apply: true })).find((r) => r.table === "pdm_items");
    assert.ok(applied.fixed >= 1);
    assert.equal(Number(queryOne(db, "SELECT organization_id FROM pdm_items WHERE item_number = 'WALL-1'").organization_id), Number(tenant));
    assert.equal((await backfillOwners(db)).find((r) => r.table === "pdm_items"), undefined);
  });
});
