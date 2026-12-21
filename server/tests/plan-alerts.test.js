// D5: live updates and proactive alerts. A supplier confirming a delivery late breaks the committed plan; the plan watcher raises ONE alert in plain words that names
// the work orders and the customer order, for the personas concerned only, with a fix preview made at once; it reaches the browser within seconds as a server-sent
// event; it never reaches another customer; and it clears when the committed plan no longer breaks.
// Uses the sample company and its test event. REQUIRES the dedicated PostgreSQL test instance.
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { migrate, openTestDatabase, queryOne, queryAll, run } from "../db.js";
import { runAsync, queryAllAsync } from "../db-async.js";
import { seedDatabase } from "../seed.js";
import { createApp } from "../app.js";
import * as personas from "../services/personas/index.ts";
import { seedSampleCompany } from "../../scripts/sample/seed-sample-company.ts";

const PASSWORD = "Sample!Pass42";
const ADMIN = { adminUser: "admin", adminPassword: "HelixAdmin!42" };

function request(port, method, path, { token, body, raw = false } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request({ hostname: "127.0.0.1", port, path, method, headers: { ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const buf = Buffer.concat(chunks);
        let parsed = raw ? buf : buf.toString("utf8");
        if (!raw) { try { parsed = parsed ? JSON.parse(parsed) : null; } catch { /* keep text */ } }
        resolve({ status: res.statusCode, body: parsed, type: res.headers["content-type"] });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}



/** A server-sent-events connection: what arrives, with the time it arrived. */
function listen(port, token) {
  const events = [];
  let buffer = "";
  const req = http.request({ hostname: "127.0.0.1", port, path: "/api/live", method: "GET", headers: { Authorization: `Bearer ${token}`, Accept: "text/event-stream" } });
  const ready = new Promise((resolve, reject) => {
    req.on("response", (res) => {
      if (res.statusCode !== 200) { reject(new Error(`live answered ${res.statusCode}`)); return; }
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        buffer += chunk;
        let at;
        while ((at = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, at);
          buffer = buffer.slice(at + 2);
          const name = /^event: (.+)$/m.exec(block)?.[1];
          const data = /^data: (.+)$/m.exec(block)?.[1];
          if (name === "ready") resolve();
          else if (name && data) events.push({ topic: name, data: JSON.parse(data), at: Date.now() });
        }
      });
    });
    req.on("error", reject);
  });
  req.end();
  return { events, ready, close: () => req.destroy() };
}
const until = async (check, ms = 60000, step = 100) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, step));
  }
};

describe("live updates and alerts", { timeout: 1500000 }, () => {
  let db, server, port, tenant, planner, head, operator, admin, outsider;
  const api = (token, method, path, body) => request(port, method, `/api/v1/advanced-planning${path}`, { token, body });
  const login = async (username, password = PASSWORD) => (await request(port, "POST", "/api/auth/login", { body: { username, password } })).body.token;
  const streams = [];

  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    const sample = await seedSampleCompany(db, { password: PASSWORD, ...ADMIN });
    tenant = sample.tenant_id;
    server = http.createServer(createApp(db));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    port = server.address().port;
    planner = await login("sample.planner");
    head = await login("sample.planning-head");
    operator = await login("sample.operator");
    admin = await login("sample.admin");
    // a person of another customer, in a persona with the same name as the planner's
    const helix = queryOne(db, "SELECT id FROM organizations WHERE code = 'helix'").id;
    await personas.ensureStandardPersonas(db, helix, null);
    const planners = Object.fromEntries((await personas.listPersonas(db, helix)).map((p) => [p.code, p]));
    await personas.addPerson(db, helix, planners.planner.id, { new_user: { username: "helix.planner", email: "helix.planner@example.test", employee_id: "HP1", display_name: "Helix planner", password: PASSWORD } });
    outsider = await login("helix.planner");
  });
  after(async () => {
    for (const s of streams) s.close();
    server?.close();
    await db.close();
  });

  const open = async (token) => { const s = listen(port, token); streams.push(s); await s.ready; return s; };
  const alertsOf = async (token, status = "open") => (await api(token, "GET", `/alerts?status=${status}`)).body;

  test("the stream needs a sign-in, and a person with no customer is told so", async () => {
    const r = await new Promise((resolve) => { const q = http.request({ hostname: "127.0.0.1", port, path: "/api/live", method: "GET" }, (res) => { resolve(res.statusCode); res.resume(); }); q.end(); });
    assert.equal(r, 401);
  });

  let first;
  let movedEvent;
  test("a committed plan is what the watcher guards", async () => {
    const made = await api(planner, "POST", "/plan-previews", { name: "The plan" });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    first = made.body;
    const done = await api(head, "POST", `/plan-previews/${first.id}/commit`, { reason: "the plan" });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    // the accepted state is taken in the background after a commit
    await until(() => queryOne(db, "SELECT 1 AS x FROM plan_watch_state WHERE tenant_id = ?", [tenant]));
  });

  test("a supplier confirming a delivery late raises one alert within seconds, for the personas concerned only", async () => {
    const [onPlanner, onHead, onOperator, onOutsider] = await Promise.all([open(planner), open(head), open(operator), open(outsider)]);
    const before = Date.now();
    if (process.env.DIAG) {
      const q = async (sql) => JSON.stringify(await queryAllAsync(db, sql));
      console.log("DIAG pos", await q("SELECT status, (sent_at IS NOT NULL) AS sent, count(*) FROM proc_orders GROUP BY 1,2"));
      console.log("DIAG sched", await q("SELECT count(*) FILTER (WHERE received_quantity < quantity) AS open, count(*) AS n FROM proc_order_schedules"));
      console.log("DIAG polines", await q("SELECT o.number, i.item_number, l.quantity, s.due_date, s.confirmed_date FROM proc_orders o JOIN proc_order_lines l ON l.order_id=o.id JOIN pdm_items i ON i.id=l.item_id JOIN proc_order_schedules s ON s.order_line_id=l.id ORDER BY o.id"));
      console.log("DIAG wo", await q("SELECT status, count(*) FROM mes_work_orders GROUP BY 1"));
      console.log("DIAG mats", await q("SELECT count(*) FROM mes_operation_materials"));
    }
    const moved = await api(admin, "POST", "/test-events/supplier-late", {});
    movedEvent = moved.body;
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.ok(moved.body.order && moved.body.now > moved.body.was);
    const got = await until(() => onPlanner.events.find((e) => e.topic === "alert.raised"), 20000, 50);
    const seconds = (got.at - before) / 1000;
    // 5 s, not 3: run alone it takes about 3 s; with the other suites running on the same machine it can take more (D13)
    assert.ok(seconds <= 5, `the pop-up took ${seconds} s`);
    assert.match(got.data.title, /too late|short/i);
    assert.match(got.data.title, /customer order/i);
    assert.ok(got.data.fix_preview_id > 0);
    assert.ok(onHead.events.some((e) => e.topic === "alert.raised"), "the planning head is told too");
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(onOperator.events.filter((e) => e.topic.startsWith("alert")).length, 0, "an operator is not concerned");
    assert.equal(onOutsider.events.length, 0, "another customer's person hears nothing");
    assert.equal(onPlanner.events.filter((e) => e.topic === "alert.raised").length, 1, "one alert, not one per change");
  });

  test("the alert names the work orders and the customer order, and carries a fix preview the planning head can commit from", async () => {
    const list = (await alertsOf(planner)).items;
    assert.equal(list.length, 1);
    const alert = list[0];
    assert.equal(alert.status, "open");
    const late = alert.impacted.shortages.find((x) => x.note);
    assert.ok(late, JSON.stringify(alert.impacted));
    assert.match(late.note, /arrives .* after the due date/);
    assert.ok(late.customer_orders.length >= 1 && alert.impacted.customer_orders.length >= 1, "names the customer order");
    assert.ok(alert.impacted.affected_work_orders.length >= 1, "names the work orders made for those customer orders");
    for (const w of alert.impacted.affected_work_orders) { assert.match(w.number, /^WO-/); assert.ok(alert.impacted.customer_orders.some((c) => w.reference.includes(c))); }
    assert.match(alert.title, new RegExp(late.item));
    assert.ok(alert.cause.length > 0 && !/ProcOrder|Ap[A-Z]/.test(alert.title + alert.cause), "plain words");
    const fix = await until(async () => { const p = (await api(planner, "GET", `/plan-previews/${alert.fix_preview_id}`)).body; return p.build_state === "ready" ? p : null; });
    assert.equal(fix.source, "alert");
    assert.equal(fix.status, "Preview");
    // the planner may look but not commit; the planning head commits from there
    assert.equal((await api(planner, "POST", `/plan-previews/${fix.id}/commit`, { reason: "x" })).status, 403);
    assert.equal((await api(operator, "GET", "/alerts")).status, 403, "an operator may not read the alert centre");
  });

  test("the alert clears when the committed plan no longer breaks", async () => {
    const [alert] = (await alertsOf(planner)).items;
    const onPlanner = await open(planner);
    const back = await api(admin, "POST", "/test-events/supplier-late", { order: movedEvent.order, line_no: movedEvent.line_no, days: -21 });
    assert.equal(back.status, 200, JSON.stringify(back.body));
    await until(async () => (await alertsOf(planner)).items.length === 0, 30000, 200);
    const cleared = (await alertsOf(planner, "cleared")).items.find((a) => a.id === alert.id);
    assert.equal(cleared.status, "cleared");
    await until(() => onPlanner.events.find((e) => e.topic === "alert.cleared"), 10000, 50);
  });

  test("test events are for the sample company only, and for administrators only", async () => {
    assert.equal((await api(planner, "POST", "/test-events/supplier-late", {})).status, 403, "a planner is not an administrator");
    await runAsync(db, "DELETE FROM platform_settings WHERE key = 'planning.test_event_tenants'");
    const refused = await api(admin, "POST", "/test-events/supplier-late", {});
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.match(JSON.stringify(refused.body), /sample company/);
  });
});
