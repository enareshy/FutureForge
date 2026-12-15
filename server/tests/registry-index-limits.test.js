// Data model phase 1, step 9 follow-up: the expression-index limit varies by size class or plan; going over is a warning that is
// shown on validate and publish and recorded with the version, never a block.
// REQUIRES the dedicated PostgreSQL test instance (openTestDatabase refuses anything else).
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { migrate, openTestDatabase, queryOne, run } from "../db.js";
import { seedDatabase } from "../seed.js";
import { createApp } from "../app.js";
import * as registry from "../services/registry/index.ts";
import { effectiveIndexLimit, indexLimitWarnings, DEFAULT_INDEX_LIMITS, SIZE_CLASSES } from "../services/registry/limits.ts";

function request(port, method, path, { token, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request({ hostname: "127.0.0.1", port, path, method, headers: { ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let parsed = text;
        try { parsed = text ? JSON.parse(text) : null; } catch { /* keep text */ }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const heavyAttr = (i) => ({ kind: "attribute", key: `f_heavy_${i}`, name: `Heavy ${i}`, body: { data_type: "string", heavy: true } });
const newTenant = (db, code) => {
  run(db, "INSERT INTO organizations (code, name, kind, status) VALUES (?, ?, 'tenant', 'active')", [code, code]);
  return queryOne(db, "SELECT id FROM organizations WHERE code = ?", [code]).id;
};

describe("limits by size class (pure)", () => {
  test("the defaults grow with the size class", () => {
    assert.deepEqual(DEFAULT_INDEX_LIMITS, { S: 3, M: 5, L: 8, XL: 12 });
    assert.deepEqual([...SIZE_CLASSES], ["S", "M", "L", "XL"]);
    assert.deepEqual(effectiveIndexLimit("M", null), { size_class: "M", limit: 5, source: "size_class" });
    assert.deepEqual(effectiveIndexLimit("M", 2), { size_class: "M", limit: 2, source: "plan" }, "an own number wins over the class");
    assert.equal(effectiveIndexLimit("S", 0).limit, 0, "0 is a valid own limit");
  });
  test("a warning only when over, naming every flagged field", () => {
    assert.deepEqual(indexLimitWarnings(["a", "b", "c"], effectiveIndexLimit("S", null)), []);
    const w = indexLimitWarnings(["d", "c", "b", "a"], effectiveIndexLimit("S", null));
    assert.equal(w.length, 1);
    assert.equal(w[0].code, "INDEX_LIMIT_EXCEEDED");
    assert.equal(w[0].key, "a, b, c, d");
    assert.match(w[0].message, /limit is 3 \(size class S\)/);
    assert.match(indexLimitWarnings(["a", "b"], effectiveIndexLimit("S", 1))[0].message, /this customer's plan/);
  });
});

describe("the limit in the registry and over the API", () => {
  let db, server, port, admin, helix;

  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    helix = queryOne(db, "SELECT id FROM organizations WHERE code = 'helix'").id;
    server = http.createServer(createApp(db));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    port = server.address().port;
    admin = (await request(port, "POST", "/api/auth/login", { body: { username: "admin", password: "HelixAdmin!42" } })).body.token;
    await registry.ensureCustomerNamespace(db, helix, "helix-customer", "Helix");
  });
  after(async () => {
    server?.close();
    await db.close();
  });

  test("a customer starts as size class S; an operator sets class or an own number; bad values are refused", async () => {
    assert.deepEqual(await registry.indexLimit(db, helix), { size_class: "S", limit: 3, source: "size_class" });
    assert.deepEqual(await registry.setSizeClass(db, helix, "L"), { size_class: "L", limit: 8, source: "size_class" });
    assert.deepEqual(await registry.setSizeClass(db, helix, "L", 6), { size_class: "L", limit: 6, source: "plan" });
    await assert.rejects(() => registry.setSizeClass(db, helix, "XXL"), /size class must be one of/);
    await assert.rejects(() => registry.setSizeClass(db, helix, "M", -1), /whole number/);
    await assert.rejects(() => registry.setSizeClass(db, helix, "M", 2.5), /whole number/);
    await assert.rejects(() => registry.setSizeClass(db, 999999, "M"), /no registry namespace/);
    await registry.setSizeClass(db, helix, "S");
    assert.equal((await registry.indexLimit(db, helix)).limit, 3, "back to the class default");
  });

  test("a customer admin cannot change the limit: there is no route for it", async () => {
    const r = await request(port, "PUT", "/api/v1/registry/limits", { token: admin, body: { size_class: "XL" } });
    assert.ok([404, 405].includes(r.status));
    assert.equal((await registry.indexLimit(db, helix)).size_class, "S");
  });

  test("over the limit: validate warns, the draft stays valid, publish succeeds and records the warning", async () => {
    await request(port, "POST", "/api/v1/registry/sandbox", { token: admin });
    for (let i = 1; i <= 4; i += 1) await request(port, "PUT", `/api/v1/registry/definitions/attribute/f_heavy_${i}`, { token: admin, body: { name: heavyAttr(i).name, body: heavyAttr(i).body } });
    const v = await request(port, "POST", "/api/v1/registry/validate", { token: admin });
    assert.equal(v.body.ok, true, "a warning does not make the draft invalid");
    assert.equal(v.body.warnings.length, 1);
    assert.equal(v.body.warnings[0].code, "INDEX_LIMIT_EXCEEDED");
    const p = await request(port, "POST", "/api/v1/registry/publish", { token: admin, body: { notes: "four heavy fields" } });
    assert.equal(p.status, 200, "a warning never stops a publish");
    assert.equal(p.body.warnings.length, 1);
    const ov = (await request(port, "GET", "/api/v1/registry/overview", { token: admin })).body;
    assert.deepEqual(ov.index_limit, { size_class: "S", limit: 3, source: "size_class" });
    assert.equal(ov.versions[0].warnings[0].code, "INDEX_LIMIT_EXCEEDED", "recorded with the version");
  });

  test("the same four fields are fine for size class M; the next version records no warning", async () => {
    await registry.setSizeClass(db, helix, "M");
    await request(port, "POST", "/api/v1/registry/sandbox", { token: admin });
    const v = await request(port, "POST", "/api/v1/registry/validate", { token: admin });
    assert.deepEqual(v.body.warnings, []);
    const p = await request(port, "POST", "/api/v1/registry/publish", { token: admin, body: {} });
    assert.deepEqual(p.body.warnings, []);
    const ov = (await request(port, "GET", "/api/v1/registry/overview", { token: admin })).body;
    assert.deepEqual(ov.versions.map((x) => x.warnings.length), [0, 1], "newest first; the old version keeps its warning");
  });

  test("only the customer's own heavy fields count, not core or module ones", async () => {
    const other = newTenant(db, "limits-other");
    await registry.ensureCustomerNamespace(db, other, "limits-other", "Other");
    await registry.openSandbox(db, other);
    assert.deepEqual(await registry.sandboxWarnings(db, other), []);
  });
});
