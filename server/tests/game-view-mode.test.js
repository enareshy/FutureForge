// The view each person chose (factory or classic) is kept on the server: the shell response carries it (factory until the person chooses), the person
// changes only their own, an unknown view is refused, and each write leaves an outbox event.
// REQUIRES the dedicated PostgreSQL test instance.
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { migrate, openTestDatabase, queryOne } from "../db.js";
import { seedDatabase } from "../seed.js";
import { createApp } from "../app.js";
import { seedSampleCompany } from "../../scripts/sample/seed-sample-company.ts";

const PASSWORD = "Sample!Pass42";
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

describe("the view each person chose", { timeout: 1500000 }, () => {
  let db, server, port, tokens;
  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    await seedSampleCompany(db, { password: PASSWORD, adminUser: "admin", adminPassword: "HelixAdmin!42" });
    server = http.createServer(createApp(db));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    port = server.address().port;
    tokens = {};
    for (const u of ["planner", "sales"]) tokens[u] = (await request(port, "POST", "/api/auth/login", { body: { username: `sample.${u}`, password: PASSWORD } })).body.token;
  });
  after(async () => {
    server?.closeAllConnections?.();
    server?.close();
    await db.close();
    setTimeout(() => process.exit(process.exitCode ?? 0), 3000).unref();
  });

  test("factory until the person chooses; their choice is theirs alone and is kept", async () => {
    assert.equal((await request(port, "GET", "/api/personas/shell", { token: tokens.planner })).body.view_mode, "factory");
    const chosen = await request(port, "PUT", "/api/personas/view-mode", { token: tokens.planner, body: { mode: "classic" } });
    assert.equal(chosen.status, 200, JSON.stringify(chosen.body));
    assert.equal(chosen.body.view_mode, "classic");
    assert.equal((await request(port, "GET", "/api/personas/shell", { token: tokens.planner })).body.view_mode, "classic");
    assert.equal((await request(port, "GET", "/api/personas/shell", { token: tokens.sales })).body.view_mode, "factory", "another person's view is unchanged");
    const back = await request(port, "PUT", "/api/personas/view-mode", { token: tokens.planner, body: { mode: "factory" } });
    assert.equal(back.body.view_mode, "factory");
    assert.equal((await request(port, "GET", "/api/personas/shell", { token: tokens.planner })).body.view_mode, "factory");
    const events = queryOne(db, "SELECT count(*) AS n FROM event_outbox WHERE event_type_code = 'GameViewModeChosen'");
    assert.equal(Number(events.n), 2, "one outbox event per choice");
  });

  test("an unknown view, or no sign-in, is refused", async () => {
    assert.equal((await request(port, "PUT", "/api/personas/view-mode", { token: tokens.planner, body: { mode: "3d" } })).status, 422);
    assert.equal((await request(port, "PUT", "/api/personas/view-mode", { body: { mode: "classic" } })).status, 401);
  });
});
