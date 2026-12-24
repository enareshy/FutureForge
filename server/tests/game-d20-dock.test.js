// D20: the dock challenge's "Not sure: ask Iris". On the sample company, after a truck arrives with a bad pallet: a receiving clerk asks the Quality lab
// about the held lot; the lot stays held (nothing decided), the quality people get a message, and it is a quest at the Quality lab in their quest log.
// A lot already decided cannot be asked about, and a note is needed.
// Uses the sample company. REQUIRES the dedicated PostgreSQL test instance.
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { migrate, openTestDatabase, queryOne } from "../db.js";
import { seedDatabase } from "../seed.js";
import { createApp } from "../app.js";
import { seedSampleCompany } from "../../scripts/sample/seed-sample-company.ts";
import { questsFor } from "../services/quests/index.ts";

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

describe("D20: ask the Quality lab from the dock", { timeout: 1500000 }, () => {
  let db, server, port, tenant, tokens, inspection;
  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    const sample = await seedSampleCompany(db, { password: PASSWORD, adminUser: "admin", adminPassword: "HelixAdmin!42" });
    tenant = sample.tenant_id;
    server = http.createServer(createApp(db));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    port = server.address().port;
    tokens = {};
    for (const u of ["admin", "receiving", "quality-inspector"]) tokens[u] = (await request(port, "POST", "/api/auth/login", { body: { username: `sample.${u}`, password: PASSWORD } })).body.token;
    const fired = await request(port, "POST", "/api/v1/advanced-planning/test-events/bad-pallet", { token: tokens.admin, body: {} });
    assert.equal(fired.status, 200, JSON.stringify(fired.body));
    inspection = queryOne(db, "SELECT id, lot_number FROM proc_receipt_inspections WHERE tenant_id = ? AND status = 'PENDING' ORDER BY id DESC LIMIT 1", [tenant]);
    assert.ok(inspection, "the bad pallet waits for inspection");
  });
  after(async () => {
    server?.closeAllConnections?.();
    server?.close();
    await db.close();
    setTimeout(() => process.exit(process.exitCode ?? 0), 3000).unref();
  });

  test("asking keeps the lot held and gives the Quality lab a quest", async () => {
    const r = await request(port, "POST", "/api/game/dock/ask-quality", { token: tokens.receiving, body: { inspection_id: inspection.id, note: "dents on two cartons" } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.held, true);
    assert.ok(r.body.asked >= 1);
    assert.equal(queryOne(db, "SELECT status FROM proc_receipt_inspections WHERE id = ?", [inspection.id]).status, "PENDING", "nothing decided");
    const inspector = { id: Number(queryOne(db, "SELECT id FROM users WHERE username = 'sample.quality-inspector'").id) };
    const feed = await questsFor(db, tenant, inspector);
    const quest = feed.items.find((q) => q.key.startsWith("notification:") && q.title.includes(`lot ${inspection.lot_number}`));
    assert.ok(quest, JSON.stringify(feed.items.map((q) => q.title)));
    assert.equal(quest.place, "quality");
  });

  test("a note is needed, and a decided lot cannot be asked about", async () => {
    assert.equal((await request(port, "POST", "/api/game/dock/ask-quality", { token: tokens.receiving, body: { inspection_id: inspection.id, note: "" } })).status, 422);
    const decided = await request(port, "POST", `/api/v1/procurement/inspections/${inspection.id}/lot-decision`, { token: tokens.receiving, body: { decision: "REJECT", reason: "pallet damaged" } });
    assert.equal(decided.status, 200, JSON.stringify(decided.body));
    assert.equal((await request(port, "POST", "/api/game/dock/ask-quality", { token: tokens.receiving, body: { inspection_id: inspection.id, note: "still not sure" } })).status, 409);
  });
});
