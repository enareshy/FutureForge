// Data model phase 1, step 8: the registry admin API behind the admin screen (sandbox, validate, publish, rollback).
// REQUIRES the dedicated PostgreSQL test instance (openTestDatabase refuses anything else).
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { migrate, openTestDatabase } from "../db.js";
import { seedDatabase } from "../seed.js";
import { createApp } from "../app.js";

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

describe("registry admin API", () => {
  let db, server, port, admin, reader;
  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    server = http.createServer(createApp(db));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    port = server.address().port;
    admin = (await request(port, "POST", "/api/auth/login", { body: { username: "admin", password: "HelixAdmin!42" } })).body.token;
    reader = (await request(port, "POST", "/api/auth/login", { body: { username: "j.patel", password: "HelixUser!42" } })).body.token;
  });
  after(async () => {
    server?.close();
    await db.close();
  });

  test("only an administrator may use it", async () => {
    assert.equal((await request(port, "GET", "/api/v1/registry/overview")).status, 401);
    assert.equal((await request(port, "GET", "/api/v1/registry/overview", { token: reader })).status, 403);
    assert.equal((await request(port, "POST", "/api/v1/registry/sandbox", { token: reader })).status, 403);
    assert.equal((await request(port, "GET", "/api/v1/registry/overview", { token: admin })).status, 200);
  });

  test("namespace, sandbox, save, validate, publish, view the result, roll back", async () => {
    const start = (await request(port, "GET", "/api/v1/registry/overview", { token: admin })).body;
    assert.equal(start.has_namespace, false);
    const ns = await request(port, "POST", "/api/v1/registry/namespace", { token: admin, body: { key: "helix-customer", name: "Helix" } });
    assert.equal(ns.status, 201);
    assert.equal(ns.body.current_version, 0);

    assert.equal((await request(port, "POST", "/api/v1/registry/sandbox", { token: admin })).body.sandbox_open, true);
    // a core definition cannot be altered
    const core = await request(port, "PUT", "/api/v1/registry/definitions/type/part", { token: admin, body: { name: "Mine", body: {} } });
    assert.equal(core.status, 403);
    assert.equal(core.body.details?.code ?? core.body.code, "CORE_DEFINITION_PROTECTED");
    // an invalid draft is listed, not published
    await request(port, "PUT", "/api/v1/registry/definitions/overlay/bad_overlay", { token: admin, body: { name: "Bad", body: { target_type: "no_such_type" } } });
    const check = await request(port, "POST", "/api/v1/registry/validate", { token: admin });
    assert.equal(check.body.ok, false);
    assert.ok(check.body.problems.length >= 1);
    assert.equal((await request(port, "POST", "/api/v1/registry/publish", { token: admin, body: {} })).status, 422);
    await request(port, "DELETE", "/api/v1/registry/definitions/overlay/bad_overlay", { token: admin });

    await request(port, "PUT", "/api/v1/registry/definitions/overlay/helix_names", { token: admin, body: { name: "What Helix calls Item", body: { target_type: "item", type_label: "Article", add_attributes: [], hide: ["description"], rename: {} } } });
    assert.equal((await request(port, "POST", "/api/v1/registry/validate", { token: admin })).body.ok, true);
    const live = (await request(port, "GET", "/api/v1/registry/types", { token: admin })).body.items.find((t) => t.key === "item");
    assert.equal(live.label, "Item", "nothing live until publish");

    const published = await request(port, "POST", "/api/v1/registry/publish", { token: admin, body: { notes: "call Item an Article" } });
    assert.equal(published.status, 200);
    assert.equal(published.body.version, 1);
    assert.equal(published.body.sandbox_open, false);
    const after = (await request(port, "GET", "/api/v1/registry/types", { token: admin })).body.items.find((t) => t.key === "part");
    assert.equal(after.label, "Article");
    assert.equal(after.attributes.find((x) => x.key === "description").hidden, true);

    const defs = (await request(port, "GET", "/api/v1/registry/definitions", { token: admin })).body.items;
    assert.deepEqual(defs.map((d) => d.key), ["helix_names"]);

    // a second version, then roll back to the first
    await request(port, "POST", "/api/v1/registry/sandbox", { token: admin });
    await request(port, "PUT", "/api/v1/registry/definitions/overlay/helix_names", { token: admin, body: { name: "What Helix calls Item", body: { target_type: "item", type_label: "Product", add_attributes: [], hide: [], rename: {} } } });
    assert.equal((await request(port, "POST", "/api/v1/registry/publish", { token: admin, body: {} })).body.version, 2);
    assert.equal((await request(port, "GET", "/api/v1/registry/types", { token: admin })).body.items.find((t) => t.key === "part").label, "Product");
    assert.equal((await request(port, "POST", "/api/v1/registry/rollback", { token: admin })).body.version, 1);
    assert.equal((await request(port, "GET", "/api/v1/registry/types", { token: admin })).body.items.find((t) => t.key === "part").label, "Article");
    const ov = (await request(port, "GET", "/api/v1/registry/overview", { token: admin })).body;
    assert.deepEqual(ov.versions.map((v) => v.version), [2, 1]);
  });

  test("rollback with a sandbox open, and publish with none, are refused", async () => {
    await request(port, "POST", "/api/v1/registry/sandbox", { token: admin });
    assert.equal((await request(port, "POST", "/api/v1/registry/rollback", { token: admin })).status, 409);
    await request(port, "DELETE", "/api/v1/registry/sandbox", { token: admin });
    assert.equal((await request(port, "POST", "/api/v1/registry/publish", { token: admin, body: {} })).status, 409);
  });
});
