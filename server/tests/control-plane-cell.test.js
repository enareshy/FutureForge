// The control plane against a REAL cell API (the access harness serves the real app on a local port), using the real cell
// client: tenant creation, module licences, suspend/resume and usage go through the cell's own endpoints.
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import pg from "pg";
import { startAccessHarness } from "./access-harness.js";
import { createCellClient } from "../../control-plane/cell-client.js";
import { createControlPlane } from "../../control-plane/service.js";
import { migrate } from "../../control-plane/db.js";

describe("control plane against a real cell", () => {
  let h;
  let admin;
  let pool;
  let dbName;
  let cp;

  before(async () => {
    h = await startAccessHarness({ prefix: "cpcell", grants: {} });
    dbName = `helix_test_cp_${randomBytes(4).toString("hex")}`;
    admin = new pg.Pool({ database: process.env.PGDATABASE || "postgres", max: 1 });
    await admin.query(`CREATE DATABASE ${dbName}`);
    pool = new pg.Pool({ database: dbName, max: 4 });
    await migrate(pool);
    const client = createCellClient({
      cell: { code: "real", api_url: `http://127.0.0.1:${h.port}` },
      credentials: { username: "admin", password: "HelixAdmin!42" },
    });
    cp = createControlPlane({ pool, cellClientFor: () => client });
    await cp.addCell({ code: "real", kind: "shared", region: "local", api_url: `http://127.0.0.1:${h.port}`, capacity_tenants: 5 });
  });

  after(async () => {
    await pool?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin?.end();
    h?.close();
  });

  test("provisioning creates the tenant in the cell and entitlements become real licences", async () => {
    const out = await cp.createTenant({ slug: "cp-acme", name: "CP Acme", modules: [{ module_code: "bom", source: "trial", valid_to: "2099-12-31" }] });
    assert.equal(out.status, "active", out.last_error);
    assert.equal(out.entitlements[0].sync_state, "synced");

    const tenants = (await h.api("platform", "GET", "/api/tenants?q=cp-acme")).body.items;
    assert.equal(tenants.length, 1);
    assert.equal(tenants[0].name, "CP Acme");
    const licences = (await h.api("platform", "GET", `/api/v1/deployment/tenants/${tenants[0].id}/modules`)).body.licenses;
    const bom = licences.find((l) => l.module_code === "bom");
    assert.equal(bom.source, "trial");
    assert.equal(String(bom.valid_to).slice(0, 10), "2099-12-31");

    // Provisioning again finds the tenant instead of creating a second one.
    await cp.provision((await cp.getTenant("cp-acme")).id);
    assert.equal((await h.api("platform", "GET", "/api/tenants?q=cp-acme")).body.items.length, 1);
  });

  test("an unknown module is refused by the cell and stays failed (not silently dropped)", async () => {
    const out = await cp.setEntitlement("cp-acme", "no-such-module", {});
    assert.equal(out.entitlements.find((e) => e.module_code === "no-such-module").sync_state, "failed");
    await cp.removeEntitlement("cp-acme", "no-such-module"); // the cell has nothing to remove (404): the row is cleared
    assert.equal((await cp.getTenant("cp-acme")).entitlements.some((e) => e.module_code === "no-such-module"), false);
  });

  test("suspend and resume change the tenant in the cell; usage comes back from the cell", async () => {
    const remote = () => h.api("platform", "GET", "/api/tenants?q=cp-acme").then((r) => r.body.items[0]);
    assert.equal((await cp.setSuspended("cp-acme", true)).status, "suspended");
    assert.equal((await remote()).status, "inactive");
    assert.equal((await cp.setSuspended("cp-acme", false)).status, "active");
    assert.equal((await remote()).status, "active");

    const pulled = await cp.pullUsage("cp-acme");
    assert.ok(Number.isInteger(pulled.stored));
    const report = await cp.usageReport("cp-acme");
    assert.equal(report.slug, "cp-acme");
  });
});
