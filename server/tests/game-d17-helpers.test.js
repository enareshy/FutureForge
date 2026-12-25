// D17: helpers. GET /api/places/helpers gives each place's helper (the customer's names and colours, defaults otherwise) and how they are shown;
// renaming is off by default (helpers.renaming) and refused while off; when on, only names of 1 to 40 characters and colours from the game palette are
// taken, and the change is the customer's setting (read back by every helper card). Applying an AI action needs an approved action: that rule lives in the
// AI service and is tested there (ai-platform/apps/ai-api/tests/test_copilot_tools_actions.py, test_action_requires_decision_before_execution).
// REQUIRES the dedicated PostgreSQL test instance.
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { migrate, openTestDatabase, queryOne, run } from "../db.js";
import { seedDatabase } from "../seed.js";
import { createApp } from "../app.js";
import { helperPatch, HELPER_PALETTE } from "../services/game/places.ts";

function request(port, method, path, { token, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request({ hostname: "127.0.0.1", port, path, method, headers: { ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => { const t = Buffer.concat(chunks).toString("utf8"); let b = t; try { b = t ? JSON.parse(t) : null; } catch { /* text */ } resolve({ status: res.statusCode, body: b }); });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe("D17: helpers", () => {
  let db, server, port, admin, helix;
  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    server = http.createServer(createApp(db));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    port = server.address().port;
    admin = (await request(port, "POST", "/api/auth/login", { body: { username: "admin", password: "HelixAdmin!42" } })).body.token;
    helix = queryOne(db, "SELECT id FROM organizations WHERE code = 'helix'").id;
  });
  after(async () => { server?.close(); await db.close(); });

  test("each place has its helper; renaming is off by default and refused while off", async () => {
    const r = await request(port, "GET", "/api/places/helpers", { token: admin });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.places.length, 10);
    assert.equal(r.body.enabled, true);
    assert.equal(r.body.style, "characters");
    assert.equal(r.body.renaming, false);
    assert.equal(r.body.places.find((p) => p.key === "buying").helper_name, "Nova");
    const refused = await request(port, "PUT", "/api/places/helpers", { token: admin, body: { helpers: [{ key: "buying", helper_name: "Max" }] } });
    assert.equal(refused.status, 409);
  });

  test("with renaming on, a new name and a palette colour are saved; anything else is refused", async () => {
    run(db, "INSERT INTO config_values (key, scope, scope_id, value) VALUES ('helpers.renaming', 'tenant', ?, '1')", [helix]);
    const ok = await request(port, "PUT", "/api/places/helpers", { token: admin, body: { helpers: [{ key: "buying", helper_name: "Max", helper_color: HELPER_PALETTE[0] }] } });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const buying = ok.body.places.find((p) => p.key === "buying");
    assert.deepEqual([buying.helper_name, buying.helper_color.toUpperCase()], ["Max", HELPER_PALETTE[0].toUpperCase()]);
    assert.equal((await request(port, "PUT", "/api/places/helpers", { token: admin, body: { helpers: [{ key: "buying", helper_color: "#123456" }] } })).status, 422);
    assert.equal((await request(port, "PUT", "/api/places/helpers", { token: admin, body: { helpers: [{ key: "moon", helper_name: "X" }] } })).status, 422);
    assert.equal((await request(port, "PUT", "/api/places/helpers", { token: admin, body: { helpers: [{ key: "buying", helper_name: "x".repeat(41) }] } })).status, 422);
    assert.throws(() => helperPatch({ helpers: [] }, true), /Nothing to change/);
  });

  test("style plain and helpers off are the customer's settings", async () => {
    run(db, "INSERT INTO config_values (key, scope, scope_id, value) VALUES ('helpers.style', 'tenant', ?, 'plain'), ('helpers.enabled', 'tenant', ?, '0')", [helix, helix]);
    const r = await request(port, "GET", "/api/places/helpers", { token: admin });
    assert.equal(r.body.style, "plain");
    assert.equal(r.body.enabled, false);
  });

  test("without a login there are no helpers", async () => {
    assert.equal((await request(port, "GET", "/api/places/helpers")).status, 401);
  });
});
