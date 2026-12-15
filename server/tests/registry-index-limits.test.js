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
import { effectiveIndexLimit, indexLimitWarnings } from "../services/registry/limits.ts";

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

const cls = (class_key, limit) => ({ class_key, name: class_key, expression_index_limit: limit, sort_order: 0, is_default: false });

describe("limits by size class (pure)", () => {
  test("the limit is the class's number, or the customer's own number when set", () => {
    assert.deepEqual(effectiveIndexLimit(cls("K", 7), null), { size_class: "K", size_class_name: "K", limit: 7, source: "size_class" });
    assert.deepEqual(effectiveIndexLimit(cls("K", 7), 2), { size_class: "K", size_class_name: "K", limit: 2, source: "plan" }, "an own number wins over the class");
    assert.equal(effectiveIndexLimit(cls("K", 7), 0).limit, 0, "0 is a valid own limit");
  });
  test("a warning only when over, naming every flagged field", () => {
    const three = effectiveIndexLimit(cls("S", 3), null);
    assert.deepEqual(indexLimitWarnings(["a", "b", "c"], three), []);
    const w = indexLimitWarnings(["d", "c", "b", "a"], three);
    assert.equal(w.length, 1);
    assert.equal(w[0].code, "INDEX_LIMIT_EXCEEDED");
    assert.equal(w[0].key, "a, b, c, d");
    assert.match(w[0].message, /limit is 3 \(size class S\)/);
    assert.match(indexLimitWarnings(["a", "b"], effectiveIndexLimit(cls("S", 3), 1))[0].message, /this customer's plan/);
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

  test("the classes are data: the starting rows, an operator edits them, and the customer's limit follows", async () => {
    const start = await registry.listSizeClasses(db);
    assert.deepEqual(start.map((c) => [c.class_key, c.expression_index_limit, c.is_default]), [["S", 3, true], ["M", 5, false], ["L", 8, false], ["XL", 12, false]]);
    assert.deepEqual(await registry.indexLimit(db, helix), { size_class: "S", size_class_name: "Small", limit: 3, source: "size_class" }, "no class set: the default class");
    assert.deepEqual(await registry.setTenantLimits(db, helix, "L"), { size_class: "L", size_class_name: "Large", limit: 8, source: "size_class" });
    await registry.saveSizeClass(db, { class_key: "L", name: "Large", expression_index_limit: 9 }, "op");
    assert.equal((await registry.indexLimit(db, helix)).limit, 9, "changing the class's number changes every customer in it");
    assert.deepEqual(await registry.setTenantLimits(db, helix, "L", 6), { size_class: "L", size_class_name: "Large", limit: 6, source: "plan" });
    await registry.saveSizeClass(db, { class_key: "L", name: "Large", expression_index_limit: 8 }, "op");
    await assert.rejects(() => registry.setTenantLimits(db, helix, "NOPE"), /no size class/);
    await assert.rejects(() => registry.setTenantLimits(db, helix, "M", -1), /whole number/);
    await assert.rejects(() => registry.setTenantLimits(db, helix, "M", 2.5), /whole number/);
    await assert.rejects(() => registry.setTenantLimits(db, 999999, "M"), /no registry namespace/);
    await registry.setTenantLimits(db, helix, null);
    assert.equal((await registry.indexLimit(db, helix)).size_class, "S", "back to the default class");
  });

  test("an operator adds a class, moves the default, and cannot remove the default or a class in use", async () => {
    await registry.saveSizeClass(db, { class_key: "XXL", name: "Giant", expression_index_limit: 20, sort_order: 50 }, "op");
    await assert.rejects(() => registry.saveSizeClass(db, { class_key: "bad key", name: "x", expression_index_limit: 1 }), /class key/);
    await assert.rejects(() => registry.saveSizeClass(db, { class_key: "Q", name: " ", expression_index_limit: 1 }), /needs a name/);
    await assert.rejects(() => registry.saveSizeClass(db, { class_key: "Q", name: "q", expression_index_limit: 1.5 }), /whole number/);
    await assert.rejects(() => registry.deleteSizeClass(db, "S"), /default class/);
    await assert.rejects(() => registry.saveSizeClass(db, { class_key: "S", name: "Small", expression_index_limit: 3, is_default: false }), /default class/);
    await registry.setTenantLimits(db, helix, "XXL");
    await assert.rejects(() => registry.deleteSizeClass(db, "XXL"), /1 customer/);
    await registry.setTenantLimits(db, helix, null);
    await registry.saveSizeClass(db, { class_key: "M", name: "Medium", expression_index_limit: 5, is_default: true }, "op");
    assert.deepEqual((await registry.listSizeClasses(db)).filter((c) => c.is_default).map((c) => c.class_key), ["M"], "exactly one default");
    assert.equal((await registry.indexLimit(db, helix)).size_class, "M", "a customer without a class follows the default");
    await registry.saveSizeClass(db, { class_key: "S", name: "Small", expression_index_limit: 3, is_default: true }, "op");
    await registry.deleteSizeClass(db, "XXL");
    assert.equal((await registry.listSizeClasses(db)).some((c) => c.class_key === "XXL"), false);
  });

  test("a customer admin cannot change the limit: there is no route for it", async () => {
    const r = await request(port, "PUT", "/api/v1/registry/limits", { token: admin, body: { size_class: "XL" } });
    assert.ok([404, 405].includes(r.status));
    assert.equal((await registry.indexLimit(db, helix)).size_class, "S");
    const own = await request(port, "GET", "/api/v1/registry-limits/classes", { token: admin });
    assert.equal(own.status, 200, "the platform administrator may read the classes");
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
    assert.deepEqual(ov.index_limit, { size_class: "S", size_class_name: "Small", limit: 3, source: "size_class" });
    assert.equal(ov.versions[0].warnings[0].code, "INDEX_LIMIT_EXCEEDED", "recorded with the version");
  });

  test("the same four fields are fine for size class M; the next version records no warning", async () => {
    await registry.setTenantLimits(db, helix, "M");
    await request(port, "POST", "/api/v1/registry/sandbox", { token: admin });
    const v = await request(port, "POST", "/api/v1/registry/validate", { token: admin });
    assert.deepEqual(v.body.warnings, []);
    const p = await request(port, "POST", "/api/v1/registry/publish", { token: admin, body: {} });
    assert.deepEqual(p.body.warnings, []);
    const ov = (await request(port, "GET", "/api/v1/registry/overview", { token: admin })).body;
    assert.deepEqual(ov.versions.map((x) => x.warnings.length), [0, 1], "newest first; the old version keeps its warning");
  });

  test("the Super Admin API: only a platform administrator; classes and one customer's class and own limit", async () => {
    const reader = (await request(port, "POST", "/api/auth/login", { body: { username: "j.patel", password: "HelixUser!42" } })).body.token;
    assert.equal((await request(port, "GET", "/api/v1/registry-limits/classes", { token: reader })).status, 403);
    assert.equal((await request(port, "PUT", `/api/v1/registry-limits/tenants/${helix}`, { token: reader, body: { size_class: "XL" } })).status, 403);
    assert.equal((await request(port, "GET", "/api/v1/registry-limits/classes")).status, 401);

    const classes = (await request(port, "GET", "/api/v1/registry-limits/classes", { token: admin })).body.items;
    assert.deepEqual(classes.map((c) => c.class_key), ["S", "M", "L", "XL"]);
    const saved = await request(port, "PUT", "/api/v1/registry-limits/classes/XL", { token: admin, body: { name: "Extra large", expression_index_limit: 14 } });
    assert.equal(saved.body.items.find((c) => c.class_key === "XL").expression_index_limit, 14);
    assert.equal((await request(port, "PUT", "/api/v1/registry-limits/classes/XL", { token: admin, body: { name: "", expression_index_limit: 14 } })).status, 400);
    assert.equal((await request(port, "DELETE", "/api/v1/registry-limits/classes/S", { token: admin })).status, 409, "the default cannot be removed");

    const t = await request(port, "PUT", `/api/v1/registry-limits/tenants/${helix}`, { token: admin, body: { size_class: "XL" } });
    assert.equal(t.status, 200);
    assert.equal(t.body.index_limit.limit, 14);
    const own = await request(port, "PUT", `/api/v1/registry-limits/tenants/${helix}`, { token: admin, body: { size_class: "XL", expression_index_limit: 4 } });
    assert.deepEqual([own.body.index_limit.limit, own.body.index_limit.source], [4, "plan"]);
    assert.equal((await request(port, "DELETE", "/api/v1/registry-limits/classes/XL", { token: admin })).status, 409, "a class in use cannot be removed");
    assert.equal((await request(port, "PUT", `/api/v1/registry-limits/tenants/${helix}`, { token: admin, body: { size_class: "NOPE" } })).status, 404);
    assert.equal((await request(port, "GET", "/api/v1/registry-limits/tenants/999999", { token: admin })).status, 404);
    const audit = queryOne(db, "SELECT count(*) AS n FROM audit_logs WHERE action LIKE 'registry.%'");
    assert.ok(Number(audit.n) >= 3, "operator changes are audited");
    // put it back for the other tests
    await request(port, "PUT", `/api/v1/registry-limits/tenants/${helix}`, { token: admin, body: { size_class: null } });
    await request(port, "PUT", "/api/v1/registry-limits/classes/XL", { token: admin, body: { name: "Extra large", expression_index_limit: 12 } });
  });

  test("only the customer's own heavy fields count, not core or module ones", async () => {
    const other = newTenant(db, "limits-other");
    await registry.ensureCustomerNamespace(db, other, "limits-other", "Other");
    await registry.openSandbox(db, other);
    assert.deepEqual(await registry.sandboxWarnings(db, other), []);
  });
});
