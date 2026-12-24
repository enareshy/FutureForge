// D19: the order road. On the sample company, after a plan is committed and a supplier confirms late: a customer order hit by the late delivery has
// seven stops in order with Buy stuck (the late-order cause), the parts it collected include the late part, its story holds the alert and the plan commit,
// and a person who may not read purchase orders sees the Buy stop without purchase order numbers. The Orders list puts late orders first.
// Uses the sample company. REQUIRES the dedicated PostgreSQL test instance.
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { migrate, openTestDatabase, queryOne } from "../db.js";
import { seedDatabase } from "../seed.js";
import { createApp } from "../app.js";
import { hasAnyAccess } from "../services/access-control/engine.js";
import { seedSampleCompany } from "../../scripts/sample/seed-sample-company.ts";
import { roadOf, orderList, STOPS, stopOfCause } from "../services/orderroad/index.ts";

const PASSWORD = "Sample!Pass42";
const ADMIN = { adminUser: "admin", adminPassword: "HelixAdmin!42" };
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
const until = async (check, ms = 90000) => { const end = Date.now() + ms; for (;;) { const v = await check(); if (v) return v; if (Date.now() > end) throw new Error("timed out waiting"); await new Promise((r) => setTimeout(r, 300)); } };

describe("D19: the order road", { timeout: 1500000 }, () => {
  let db, server, port, tenant, tokens, hit, planner;
  const call = (who, method, path, body) => request(port, method, path, { token: tokens[who], body });
  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    const sample = await seedSampleCompany(db, { password: PASSWORD, ...ADMIN });
    tenant = sample.tenant_id;
    server = http.createServer(createApp(db));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    port = server.address().port;
    tokens = {};
    for (const u of ["planner", "planning-head", "admin", "sales", "executive", "buyer", "receiving", "dispatcher", "finance"]) tokens[u] = (await request(port, "POST", "/api/auth/login", { body: { username: `sample.${u}`, password: PASSWORD } })).body.token;
    const made = await call("planner", "POST", "/api/v1/advanced-planning/plan-previews", { name: "Road plan" });
    await until(async () => (await call("planner", "GET", `/api/v1/advanced-planning/plan-previews/${made.body.id}`)).body.build_state === "ready");
    assert.equal((await call("planning-head", "POST", `/api/v1/advanced-planning/plan-previews/${made.body.id}/commit`, { reason: "Road" })).status, 200);
    await until(() => queryOne(db, "SELECT 1 AS x FROM plan_watch_state WHERE tenant_id = ?", [tenant]));
    assert.equal((await call("admin", "POST", "/api/v1/advanced-planning/test-events/supplier-late", {})).status, 200);
    const alert = await until(async () => { const r = (await call("planner", "GET", "/api/v1/advanced-planning/alerts?status=open")).body; return (r.items ?? [])[0] ?? null; });
    hit = alert.impacted.customer_orders[0];
    planner = { id: Number(queryOne(db, "SELECT id FROM users WHERE username = 'sample.planner'").id) };
  });
  after(async () => {
    server?.closeAllConnections?.();
    server?.close();
    await db.close();
    setTimeout(() => process.exit(process.exitCode ?? 0), 3000).unref();
  });

  test("seven stops in order, with Buy stuck after the supplier confirmed late", async () => {
    const road = await roadOf(db, tenant, planner, hit);
    assert.deepEqual(road.stops.map((s) => s.key), STOPS.map((s) => s.key));
    assert.deepEqual(road.stops.map((s) => s.name), ["Quote", "Plan", "Buy", "Receive", "Make", "Test", "Ship"]);
    const buy = road.stops.find((s) => s.key === "buy");
    assert.equal(buy.state, "stuck");
    assert.equal(buy.state_word, "Stuck");
    assert.equal(road.here, "buy", "the order is at its first stuck stop");
    assert.equal(road.stops.find((s) => s.key === "plan").state, "done");
    assert.ok(road.fix?.to.startsWith("/events/"), "the main fix is the event");
    assert.equal(stopOfCause("/production", "Work order WO-1 will finish late"), "make");
    assert.equal(stopOfCause("/planning/alerts", "A supplier changed a delivery date."), "buy", "the alert's own cause is read by its words");
    assert.equal(stopOfCause("/planning/alerts", "A new customer order came in."), "plan");
  });

  test("the parts collected include the late part, and the story holds the alert and the plan commit", async () => {
    const road = await roadOf(db, tenant, planner, hit);
    const late = road.parts.find((p) => p.status === "late");
    assert.ok(late, JSON.stringify(road.parts));
    assert.ok(road.story.some((l) => /Supplier storm/.test(l.text)), JSON.stringify(road.story));
    assert.ok(road.story.some((l) => /The plan was committed/.test(l.text)));
    assert.ok(road.story.every((l, i, all) => i === 0 || String(all[i - 1].at ?? "") >= String(l.at ?? "")), "newest first");
  });

  test("a person who may not read purchase orders sees the Buy stop without purchase order numbers", async () => {
    let other = null;
    for (const u of ["sales", "executive", "receiving", "dispatcher", "finance"]) {
      const row = queryOne(db, "SELECT id FROM users WHERE username = ?", [`sample.${u}`]);
      const actor = { id: Number(row.id) };
      const readsOrders = await hasAnyAccess(db, actor, { tenantId: tenant, resource: "iam.advanced-planning.demand", action: "read" });
      const readsPOs = await hasAnyAccess(db, actor, { tenantId: tenant, resource: "iam.procurement.orders", action: "read" });
      if (readsOrders && !readsPOs) { other = actor; break; }
    }
    assert.ok(other, "a sample person reads customer orders but not purchase orders");
    const road = await roadOf(db, tenant, other, hit);
    const buy = road.stops.find((s) => s.key === "buy");
    assert.equal(buy.state, "stuck", "the state is still shown");
    assert.equal(buy.restricted, true);
    assert.ok(buy.records.every((r) => r.ref === null && r.link === null));
    assert.ok(road.parts.every((p) => p.covered_by !== "a purchase order" || p.ref === null));
  });

  test("the Orders list puts late and at-risk orders first; the HTTP road answers", async () => {
    const list = await orderList(db, tenant, planner);
    assert.ok(list.items.length >= 1);
    const firstOnTime = list.items.findIndex((o) => o.state === "on_time");
    const lastRisk = list.items.map((o) => o.state !== "on_time").lastIndexOf(true);
    assert.ok(firstOnTime === -1 || lastRisk < firstOnTime || lastRisk === -1);
    const r = await call("planner", "GET", `/api/orders/${encodeURIComponent(hit)}/road`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await call("planner", "GET", "/api/orders/NOPE-1/road")).status, 404);
  });
});
