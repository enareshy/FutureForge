// Data model phase 1, step 7d: the PDM extension of Item as a module (docs/PRODUCT_CORE.md).
//   With PDM switched off for Customer B: B's PDM data is read-only, PDM jobs stop for B, core links still open, and
//   Customer A is unchanged. Switching back on restores editing.
// REQUIRES the dedicated PostgreSQL test instance (openTestDatabase refuses anything else).
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { migrate, openTestDatabase, queryOne, run } from "../db.js";
import { seedDatabase } from "../seed.js";
import { createApp } from "../app.js";
import * as registry from "../services/registry/index.ts";
import * as records from "../services/records/index.ts";
import { getHandler } from "../services/job-execution/handlers.js";
import { registerPdmHandlers } from "../services/pdm/jobs.js";
import { PDM_HANDLER_CODES } from "../services/pdm/constants.js";

function request(port, method, path, { token, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(
      { hostname: "127.0.0.1", port, path, method, headers: { ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) } },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed = text;
          try { parsed = text ? JSON.parse(text) : null; } catch { /* keep text */ }
          resolve({ status: res.statusCode, body: parsed });
        });
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const readOnly = (fn) => assert.rejects(fn, (e) => e.code === "MODULE_READ_ONLY");

describe("PDM module switch", () => {
  let db, server, port, token;
  let b; // Customer B: the seeded customer (its admin signs in over HTTP)
  let a; // Customer A
  let bPart, bCore, aPart;

  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    b = queryOne(db, "SELECT id FROM organizations WHERE code = 'helix'").id;
    run(db, "INSERT INTO organizations (code, name, kind, status) VALUES ('mod-a', 'mod-a', 'tenant', 'active')");
    a = queryOne(db, "SELECT id FROM organizations WHERE code = 'mod-a'").id;
    server = http.createServer(createApp(db));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    port = server.address().port;
    token = (await request(port, "POST", "/api/auth/login", { body: { username: "admin", password: "HelixAdmin!42" } })).body.token;
    await registry.setLicence(db, a, "mod-pdm", true);
    await registry.setLicence(db, b, "mod-pdm", true);
    bPart = await records.createRecord(db, b, { type_key: "pdm_part", name: "B pdm part", ext: { unit: "each", material: "steel" } });
    bCore = await records.createRecord(db, b, { type_key: "part", name: "B core part", ext: { unit: "each" } });
    aPart = await records.createRecord(db, a, { type_key: "pdm_part", name: "A pdm part", ext: { unit: "each", material: "alu" } });
    registerPdmHandlers();
  });
  after(async () => {
    server?.close();
    await db.close();
  });

  test("the PDM extension of Item lives in the module namespace and adds material and a CAD reference", async () => {
    const t = await registry.effectiveType(db, b, "pdm_part");
    assert.ok(t.ancestors.includes("part"));
    assert.ok(t.attributes.some((x) => x.key === "material") && t.attributes.some((x) => x.key === "cad_model_ref"));
    const core = await registry.effectiveType(db, b, "part");
    assert.ok(!core.attributes.some((x) => x.key === "material"), "core part stays clean");
    assert.equal(bPart.ext.material, "steel");
  });

  test("switched off for B: B's PDM records are read-only, reads and core links still work", async () => {
    await registry.setLicence(db, b, "mod-pdm", false);
    await readOnly(() => records.createRecord(db, b, { type_key: "pdm_part", name: "new", ext: { unit: "each" } }));
    await readOnly(() => records.updateRecord(db, b, bPart.id, { name: "renamed" }));
    await readOnly(() => records.changeState(db, b, bPart.id, "in_review"));
    await readOnly(() => records.deleteRecord(db, b, bPart.id));
    const read = await records.getRecord(db, b, bPart.id);
    assert.equal(read.name, "B pdm part");
    assert.equal(read.ext.material, "steel");
    // core records and core links are unaffected
    await records.updateRecord(db, b, bCore.id, { name: "core renamed" });
    await records.relate(db, b, { type_key: "bom_usage", source_id: bCore.id, target_id: bPart.id });
    assert.equal((await records.findByNumber(db, b, bPart.number)).id, bPart.id);
  });

  test("a core link to a PDM record still opens", async () => {
    const rels = await records.related(db, b, bCore.id, "out");
    assert.deepEqual(rels.map((r) => r.record_id), [bPart.id]);
    assert.equal((await records.getRecord(db, b, rels[0].record_id)).number, bPart.number);
  });

  test("Customer A is unchanged", async () => {
    const r = await records.updateRecord(db, a, aPart.id, { name: "A renamed", ext: { material: "ti" } });
    assert.equal(r.ext.material, "ti");
    await records.changeState(db, a, aPart.id, "in_review");
    assert.ok(await records.createRecord(db, a, { type_key: "pdm_part", name: "A second", ext: { unit: "each" } }));
  });

  test("PDM jobs stop for B and still run for A", async () => {
    const handler = getHandler(PDM_HANDLER_CODES.VALIDATE).handler;
    const ctx = (tenant) => ({ db, tenant_id: tenant, actor: null, ip: null, input: { tenant_id: tenant, scope: "TENANT" }, step() {}, reportProgress() {} });
    const stopped = await handler(ctx(b));
    assert.equal(stopped.result.skipped, true);
    assert.equal(stopped.result.reason, "module_off");
    const ran = await handler(ctx(a));
    assert.ok(!ran.result?.skipped);
  });

  test("the old PDM API: writes are refused for B, reads stay open", async () => {
    const write = await request(port, "POST", "/api/v1/pdm/items", { token, body: { item_number: "SWITCH-OFF-1", name: "x", item_type: "PART" } });
    assert.equal(write.status, 403);
    assert.equal(write.body.code, "MODULE_READ_ONLY");
    const read = await request(port, "GET", "/api/v1/pdm/items", { token });
    assert.equal(read.status, 200);
    assert.ok(read.body.items.some((i) => i.item_number === "DEMO-PUMP-ASSY"));
  });

  test("switched back on, B can edit again", async () => {
    await registry.setLicence(db, b, "mod-pdm", true);
    const r = await records.updateRecord(db, b, bPart.id, { name: "B renamed" });
    assert.equal(r.name, "B renamed");
    const write = await request(port, "POST", "/api/v1/pdm/items", { token, body: { item_number: "SWITCH-ON-1", name: "x", item_type: "PART" } });
    assert.equal(write.status, 201);
  });
});
