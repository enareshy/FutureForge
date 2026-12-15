// Data model phase 1, step 9: the read-only records API (item screen, searches, where-used, BOM lines) over HTTP.
// REQUIRES the dedicated PostgreSQL test instance (openTestDatabase refuses anything else).
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync } from "node:fs";
import { migrate, openTestDatabase, queryOne, run } from "../db.js";
import { seedDatabase } from "../seed.js";
import { createApp } from "../app.js";
import * as registry from "../services/registry/index.ts";
import * as records from "../services/records/index.ts";
import { searchStatement, SearchError } from "../services/records/search.ts";

function request(port, method, path, { token } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, path, method, headers: token ? { Authorization: `Bearer ${token}` } : {} }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let body = text;
        try { body = text ? JSON.parse(text) : null; } catch { /* keep text */ }
        resolve({ status: res.statusCode, body });
      });
    });
    req.on("error", reject);
    req.end();
  });
}
const login = async (port, username, password) => (await (async () => {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({ username, password });
    const req = http.request({ hostname: "127.0.0.1", port, path: "/api/auth/login", method: "POST", headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))));
    });
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
})()).token;

describe("records API", () => {
  let db, server, port, admin, reader, helix, other;
  const ids = {};

  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    helix = queryOne(db, "SELECT id FROM organizations WHERE code = 'helix'").id;
    run(db, "INSERT INTO organizations (code, name, kind, status) VALUES ('other-co', 'Other', 'tenant', 'active')");
    other = queryOne(db, "SELECT id FROM organizations WHERE code = 'other-co'").id;
    await registry.loadBundle(db, helix, JSON.parse(readFileSync(new URL("../services/registry/examples/customer-a.json", import.meta.url), "utf8")));
    // bolt < sub-assembly < machine, plus a record of another customer
    ids.bolt = await records.createRecord(db, helix, { type_key: "a_part", number: "R-BOLT", name: "Bolt", ext: { unit: "each", a_material_grade: "s355", a_tolerance_class: "IT7" } });
    ids.sub = await records.createRecord(db, helix, { type_key: "a_part", number: "R-SUB", name: "Sub assembly", ext: { unit: "each", a_material_grade: "s355", a_tolerance_class: "IT8" } });
    ids.machine = await records.createRecord(db, helix, { type_key: "a_part", number: "R-MACHINE", name: "Machine", ext: { unit: "each", a_material_grade: "s355" } });
    await records.addBomLine(db, helix, { parent_id: ids.sub.id, child_id: ids.bolt.id, quantity: 4 });
    await records.addBomLine(db, helix, { parent_id: ids.machine.id, child_id: ids.sub.id, quantity: 1 });
    ids.foreign = await records.createRecord(db, other, { type_key: "part", number: "R-FOREIGN", name: "Not yours", ext: { unit: "each" } });
    server = http.createServer(createApp(db));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    port = server.address().port;
    admin = await login(port, "admin", "HelixAdmin!42");
    reader = await login(port, "j.patel", "HelixUser!42");
  });
  after(async () => {
    server?.close();
    await db.close();
  });

  test("it needs a signed-in user with the permission", async () => {
    assert.equal((await request(port, "GET", "/api/v1/records/R-BOLT")).status, 401);
    assert.equal((await request(port, "GET", "/api/v1/records/R-BOLT", { token: reader })).status, 403);
    assert.equal((await request(port, "GET", "/api/v1/records/R-BOLT", { token: admin })).status, 200);
    assert.equal((await request(port, "GET", "/api/records/R-BOLT", { token: admin })).status, 200, "also at the unversioned path");
  });

  test("the item screen carries the item, its revisions, links, BOM lines, where-used and events", async () => {
    const r = await request(port, "GET", "/api/v1/records/R-SUB", { token: admin });
    assert.equal(r.body.record.number, "R-SUB");
    assert.equal(r.body.revisions.length, 1);
    assert.equal(r.body.bom_lines.length, 1);
    assert.equal(r.body.bom_lines[0].child_id, ids.bolt.id);
    assert.equal(r.body.used_by.length, 1);
    assert.equal(r.body.used_by[0].parent_key, "R-MACHINE");
    assert.ok(Array.isArray(r.body.events) && r.body.events.length >= 1);
    assert.deepEqual(Object.keys(r.body.links).sort(), ["in", "out"]);
    assert.equal((await request(port, "GET", "/api/v1/records/NOPE", { token: admin })).status, 404);
  });

  test("another customer's record is not found, in every route", async () => {
    for (const path of ["R-FOREIGN", "R-FOREIGN/bom"]) assert.equal((await request(port, "GET", `/api/v1/records/${path}`, { token: admin })).status, 404, path);
    const wu = await request(port, "GET", "/api/v1/records/R-FOREIGN/where-used", { token: admin });
    assert.equal(wu.body.total, 0);
    const found = await request(port, "GET", "/api/v1/records/search?mode=number&q=R-FOR", { token: admin });
    assert.deepEqual(found.body.items, []);
  });

  test("where-used climbs as far as the depth asks", async () => {
    const one = await request(port, "GET", "/api/v1/records/R-BOLT/where-used?depth=1", { token: admin });
    assert.deepEqual(one.body.lines.map((l) => l.parent_key), ["R-SUB"]);
    const two = await request(port, "GET", "/api/v1/records/R-BOLT/where-used?depth=2", { token: admin });
    assert.deepEqual(two.body.lines.map((l) => l.parent_key), ["R-SUB", "R-MACHINE"]);
    assert.equal(two.body.depth, 2);
    assert.equal((await request(port, "GET", "/api/v1/records/R-BOLT/where-used?depth=999", { token: admin })).body.depth, 20, "the depth is capped");
  });

  test("the BOM lines of a record", async () => {
    const r = await request(port, "GET", "/api/v1/records/R-MACHINE/bom", { token: admin });
    assert.equal(r.body.total, 1);
    assert.equal(r.body.lines[0].child_id, ids.sub.id);
  });

  test("searches by number, name, type and state, and by a defined field", async () => {
    const get = async (qs) => (await request(port, "GET", `/api/v1/records/search?${qs}`, { token: admin }));
    assert.deepEqual((await get("mode=number&q=R-B")).body.items.map((i) => i.number), ["R-BOLT"]);
    assert.deepEqual((await get("q=R-M")).body.items.map((i) => i.number), ["R-MACHINE"], "number is the default mode");
    assert.deepEqual((await get("mode=name&q=sub")).body.items.map((i) => i.number), ["R-SUB"]);
    assert.equal((await get("mode=type_state&type=a_part")).body.items.length, 0, "nothing is released yet");
    assert.deepEqual((await get("mode=ext&key=a_tolerance_class&q=IT8")).body.items.map((i) => i.number), ["R-SUB"]);
    assert.equal((await get("mode=ext&key=a_tolerance_class&q=IT9")).body.items.length, 0);
  });

  test("a bad search is refused: unknown mode, an ext key the registry does not define, an injection attempt", async () => {
    const get = async (qs) => (await request(port, "GET", `/api/v1/records/search?${qs}`, { token: admin }));
    assert.equal((await get("mode=sql&q=x")).status, 400);
    assert.equal((await get("mode=ext&q=x")).status, 400);
    assert.equal((await get("mode=ext&key=not_a_field&q=x")).status, 400);
    assert.equal((await get(`mode=ext&key=${encodeURIComponent("x'); DROP TABLE records;--")}&q=x`)).status, 400);
    assert.equal(Number((queryOne(db, "SELECT count(*) AS n FROM records WHERE tenant_id = ?", [helix])).n), 3, "nothing was dropped");
  });

  test("the statement builder alone refuses a key that is not a plain field key, and caps the limit", () => {
    assert.throws(() => searchStatement("ext", 1, { key: "a' OR '1'='1", q: "x" }), SearchError);
    assert.match(searchStatement("number", 1, { q: "A", limit: 100000 }).sql, /LIMIT 200$/);
    assert.match(searchStatement("number", 1, { q: "A", limit: 0 }).sql, /LIMIT 1$/);
  });
});
