// Planning keeps projects apart (docs/superpowers/specs/2026-12-30-projects-design.md, "Production per project"): a planned make order pegged to
// two projects' customer orders is released as one work order per project, the quantities adding up; one for forecast only makes stock (no
// project); a planned buy order stays one requisition whose line remembers each project's planned share.
// Uses the sample company. REQUIRES the dedicated PostgreSQL test instance.
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { migrate, openTestDatabase, queryOne, queryAll, run } from "../db.js";
import { seedDatabase } from "../seed.js";
import { createApp } from "../app.js";
import { seedSampleCompany } from "../../scripts/sample/seed-sample-company.ts";
import { splitByProject } from "../services/advanced-planning/release.js";

const PASSWORD = "Sample!Pass42";
const ADMIN = { adminUser: "admin", adminPassword: "HelixAdmin!42" };
const AP = "/api/advanced-planning";
const items = (b) => b?.items ?? (Array.isArray(b) ? b : []);

function request(port, method, path, { token, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request({ hostname: "127.0.0.1", port, path, method, headers: { ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) } }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => { let parsed = text; try { parsed = text ? JSON.parse(text) : null; } catch { /* text */ } resolve({ status: res.statusCode, body: parsed }); });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test("splitByProject rounds whole units and keeps the total", () => {
  const parts = splitByProject([{ demand_id: 1, project_id: 7, quantity: 1 }, { demand_id: 2, project_id: 8, quantity: 1 }, { demand_id: 3, project_id: 9, quantity: 1 }], 10);
  assert.equal(parts.length, 3);
  assert.equal(parts.reduce((s, p) => s + p.quantity, 0), 10);
  assert.ok(parts.every((p) => Number.isInteger(p.quantity)));
  assert.deepEqual(parts.map((p) => p.project_id).sort(), [7, 8, 9]);
});

test("splitByProject: two orders of one project are one share; forecast only makes stock (no project)", () => {
  assert.deepEqual(splitByProject([{ demand_id: 1, project_id: 7, quantity: 3 }, { demand_id: 2, project_id: 7, quantity: 2 }], 5), [{ project_id: 7, quantity: 5 }]);
  assert.deepEqual(splitByProject([{ forecast_id: 4, quantity: 6 }], 6), [{ project_id: null, quantity: 6 }]);
  assert.deepEqual(splitByProject([], 4), [{ project_id: null, quantity: 4 }]);
  const fraction = splitByProject([{ demand_id: 1, project_id: 7, quantity: 1 }, { demand_id: 2, project_id: 8, quantity: 2 }], 2.5);
  assert.equal(Math.round(fraction.reduce((s, p) => s + p.quantity, 0) * 1e4) / 1e4, 2.5, "a part quantity keeps four decimals and the total");
});

describe("releasing planned orders per project", { timeout: 900000 }, () => {
  let db, server, port, tenant, A, B, demands;
  const tokens = {};
  const as = (user) => async (method, path, body) => request(port, method, path, { token: tokens[user] ??= (await request(port, "POST", "/api/auth/login", { body: { username: user, password: PASSWORD } })).body.token, body });

  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    await seedSampleCompany(db, { password: PASSWORD, ...ADMIN, log: (l) => process.env.SEED_LOG && console.log(`[seed] ${l}`) });
    tenant = Number(queryOne(db, "SELECT id FROM organizations WHERE code = 'sample-pumps' AND kind = 'tenant'").id);
    server = http.createServer(createApp(db));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    port = server.address().port;
    // only this test's customer orders are planned
    run(db, "UPDATE ap_demand SET status = 'CANCELLED' WHERE tenant_id = ?", [tenant]);
    const sales = as("sample.sales");
    A = (await sales("POST", "/api/v1/projects", { name: "Plan A", customer: "Alpha" })).body;
    B = (await sales("POST", "/api/v1/projects", { name: "Plan B", customer: "Beta" })).body;
    const due = new Date(Date.now() + 40 * 86400000).toISOString().slice(0, 10);
    demands = [
      (await sales("POST", `${AP}/demand`, { customer: "Alpha", item: "PX-100", quantity: 3, due_date: due, project_id: A.id })).body,
      (await sales("POST", `${AP}/demand`, { customer: "Beta", item: "PX-100", quantity: 2, due_date: due, project_id: B.id })).body,
    ];
    const ran = await as("sample.planner")("POST", `${AP}/plan-runs`, {});
    assert.equal(ran.status, 201, JSON.stringify(ran.body));
  });
  after(async () => { server?.close(); await db.close(); });

  const peggedToBoth = (o) => {
    const ids = (o.pegging ?? []).map((p) => Number(p.demand_id ?? p.demandId));
    return demands.every((d) => ids.includes(d.id));
  };

  test("a make order pegged to two projects' orders is released as two work orders that add up", async () => {
    const make = items((await as("sample.planner")("GET", `${AP}/planned-orders?kind=MAKE&item=PX-100&status=PROPOSED`)).body).find(peggedToBoth);
    assert.ok(make, "a planned make order for both orders");
    const released = await as("sample.planning-head")("POST", `${AP}/planned-orders/${make.number}/release`, {});
    assert.equal(released.status, 200, JSON.stringify(released.body));
    assert.equal(released.body.created.kind, "WORK_ORDER");
    assert.equal(released.body.created.numbers.length, 2);
    const wos = queryAll(db, `SELECT number, quantity, project_id FROM mes_work_orders WHERE tenant_id = ? AND number IN (${released.body.created.numbers.map(() => "?").join(",")})`, [tenant, ...released.body.created.numbers]);
    assert.deepEqual(wos.map((w) => Number(w.project_id)).sort(), [A.id, B.id].sort());
    assert.equal(wos.reduce((s, w) => s + Number(w.quantity), 0), Number(make.quantity));
    if (Number(make.quantity) === 5) assert.deepEqual(Object.fromEntries(wos.map((w) => [Number(w.project_id), Number(w.quantity)])), { [A.id]: 3, [B.id]: 2 });
  });

  test("a buy order stays one requisition; its line remembers each project's planned share", async () => {
    const buy = items((await as("sample.planner")("GET", `${AP}/planned-orders?kind=BUY&status=PROPOSED&page_size=200`)).body).find(peggedToBoth);
    assert.ok(buy, "a planned buy order for both orders' parts");
    const released = await as("sample.planning-head")("POST", `${AP}/planned-orders/${buy.number}/release`, {});
    assert.equal(released.status, 200, JSON.stringify(released.body));
    assert.equal(released.body.created.kind, "REQUISITION");
    const line = queryOne(db, "SELECT l.id, l.quantity FROM proc_requisition_lines l JOIN proc_requisitions r ON r.id = l.requisition_id WHERE r.number = ?", [released.body.created.number]);
    const shares = queryAll(db, "SELECT project_id, quantity FROM project_allocations WHERE requisition_line_id = ? ORDER BY project_id", [line.id]);
    assert.deepEqual(shares.map((s) => Number(s.project_id)).sort(), [A.id, B.id].sort());
    assert.equal(Math.round(shares.reduce((s, x) => s + Number(x.quantity), 0) * 1e4) / 1e4, Number(line.quantity));
  });
});
