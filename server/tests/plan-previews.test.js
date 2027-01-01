// D4: plan previews and commit. The planner builds previews and compares them; only the planning head (a persona with plan_owner) turns one into the plan.
//   - a planner cannot commit (403); the planning head's commit firms the orders and releases them as requisitions and work orders, once, even when pressed twice;
//   - changing a lead time builds a new preview in the background, with a different scorecard;
//   - committing a second preview supersedes the first; every commit writes an audit entry, a plan_commits row and a plan.committed event.
// Uses the sample company. REQUIRES the dedicated PostgreSQL test instance.
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { migrate, openTestDatabase, queryOne, queryAll, run } from "../db.js";
import { seedDatabase } from "../seed.js";
import { createApp } from "../app.js";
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


describe("plan previews", { timeout: 1500000 }, () => {
  let db, server, port, tenant, planner, planningHead, admin;
  const api = (token, method, path, body) => request(port, method, `/api/v1/advanced-planning${path}`, { token, body });
  const login = async (username) => (await request(port, "POST", "/api/auth/login", { body: { username, password: PASSWORD } })).body.token;
  const settled = async (token, id) => {
    for (let i = 0; i < 600; i += 1) {
      const r = await api(token, "GET", `/plan-previews/${id}`);
      if (r.body.build_state !== "running") return r.body;
      await new Promise((ok) => setTimeout(ok, 100));
    }
    throw new Error(`preview ${id} never finished building`);
  };
  const count = (sql) => queryOne(db, sql, [tenant]).n;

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
    planningHead = await login("sample.planning-head");
    admin = (await request(port, "POST", "/api/auth/login", { body: { username: ADMIN.adminUser, password: ADMIN.adminPassword } })).body.token;
    run(db, "UPDATE users SET tenant_id = ? WHERE username = 'admin' AND tenant_id IS NULL", [tenant]);
  });
  after(async () => {
    server?.close();
    await db.close();
  });

  let first, second, third;

  test("the planner builds a preview and sees its scorecard", async () => {
    const r = await api(planner, "POST", "/plan-previews", { name: "Baseline" });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    first = r.body;
    assert.equal(first.status, "Preview");
    assert.equal(first.build_state, "ready", first.build_error);
    const card = first.scorecard;
    assert.ok(card.orders_total > 0, "the sample company has open customer orders to plan");
    assert.equal(card.orders_on_time + card.orders_late, card.orders_total);
    assert.equal(card.new_purchase_orders + card.new_work_orders, card.orders_total);
    assert.ok(card.new_work_orders > 0 && card.new_purchase_orders > 0, "both made and bought items are planned");
    assert.ok(Array.isArray(card.utilisation) && card.utilisation.length > 0, "a figure per work centre");
    assert.ok(card.stock_value >= 0);
    assert.equal(first.created_by_name.length > 0, true);
  });

  test("changing a lead time builds a new preview in the background, with a different scorecard", async () => {
    const buy = first.orders.find((o) => o.kind === "BUY");
    const params = await api(planner, "GET", `/item-params/${buy.item}`);
    const r = await api(planner, "PUT", `/plan-inputs/items/${buy.item}`, { lead_time_days: params.body.lead_time_days + 90 });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.params.lead_time_days, params.body.lead_time_days + 90);
    assert.equal(r.body.preview.source, "input");
    assert.match(r.body.preview.change_note, /lead time/);
    second = await settled(planner, r.body.preview.id);
    assert.equal(second.build_state, "ready", second.build_error);
    assert.notDeepEqual(
      [second.scorecard.orders_late, second.scorecard.late_days_total],
      [first.scorecard.orders_late, first.scorecard.late_days_total],
      "orders now start earlier than today: more late orders and late days"
    );
    assert.ok(second.scorecard.late_days_total > first.scorecard.late_days_total);
    // both previews still hold their orders, side by side
    const again = await api(planner, "GET", `/plan-previews/${first.id}`);
    assert.equal(again.body.orders.length, first.orders.length, "the first preview kept its proposals when the second was built");
    const cmp = await api(planner, "GET", `/plan-previews/compare?ids=${first.id},${second.id}`);
    assert.equal(cmp.status, 200, JSON.stringify(cmp.body));
    assert.equal(cmp.body.metrics.find((m) => m.key === "late_days_total").values.length, 2);
    assert.equal(cmp.body.previews.length, 2);
  });

  test("suggested values sit beside the typed ones and nothing is written until the planner saves", async () => {
    const r = await api(planner, "GET", "/plan-inputs?page_size=200");
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(r.body.items.length > 0 && r.body.work_centres.length > 0);
    const withDemand = r.body.items.filter((i) => i.suggested.annual_demand > 0);
    assert.ok(withDemand.length > 0, "some items have customer demand to learn from");
    assert.ok(withDemand.every((i) => ["A", "B", "C"].includes(i.suggested.abc_class)));
    const before = JSON.stringify(r.body.items.map((i) => [i.item, i.lead_time_days, i.min_lot, i.safety_stock]));
    const again = await api(planner, "GET", "/plan-inputs?page_size=200");
    assert.equal(JSON.stringify(again.body.items.map((i) => [i.item, i.lead_time_days, i.min_lot, i.safety_stock])), before);
  });

  test("a planner cannot commit; neither can anyone outside the plan owner's persona", async () => {
    const r = await api(planner, "POST", `/plan-previews/${first.id}/commit`, { reason: "try" });
    assert.equal(r.status, 403, JSON.stringify(r.body));
    const other = await api(admin, "POST", `/plan-previews/${first.id}/commit`, { reason: "try" });
    assert.equal(other.status, 403, JSON.stringify(other.body));
    assert.equal(count("SELECT count(*)::int AS n FROM plan_commits WHERE tenant_id = ?"), 0);
    assert.equal((await api(planner, "GET", `/plan-previews/${first.id}`)).body.status, "Preview");
  });

  test("the planning head's commit releases work orders and requisitions once, even pressed twice at once", async () => {
    const orders = (await api(planningHead, "GET", `/plan-previews/${first.id}`)).body.orders;
    const reqBefore = count("SELECT count(*)::int AS n FROM proc_requisitions WHERE tenant_id = ? AND source_kind = 'PLANNING'");
    const woBefore = count("SELECT count(*)::int AS n FROM mes_work_orders WHERE tenant_id = ?");
    const both = await Promise.all([1, 2].map(() => api(planningHead, "POST", `/plan-previews/${first.id}/commit`, { reason: "Month plan agreed" })));
    for (const r of both) assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(both.map((r) => r.body.already_committed).sort(), [false, true]);
    const done = both.find((r) => !r.body.already_committed).body;
    assert.equal(done.preview.status, "Committed");
    assert.equal(done.preview.commit.reason, "Month plan agreed");
    assert.ok(done.requisitions.length > 0 && done.work_orders.length > 0, JSON.stringify({ r: done.requisitions, w: done.work_orders, skipped: done.skipped.slice(0, 5) }));
    assert.equal(done.requisitions.length + done.work_orders.length + done.skipped.length, orders.length, "every order is released or named as skipped");
    assert.equal(count("SELECT count(*)::int AS n FROM proc_requisitions WHERE tenant_id = ? AND source_kind = 'PLANNING'") - reqBefore, done.requisitions.length);
    assert.equal(count("SELECT count(*)::int AS n FROM mes_work_orders WHERE tenant_id = ?") - woBefore, done.work_orders.length);
    // pressed once more later: nothing new
    const late = await api(planningHead, "POST", `/plan-previews/${first.id}/commit`, { reason: "again" });
    assert.equal(late.status, 200);
    assert.equal(late.body.already_committed, true);
    assert.equal(count("SELECT count(*)::int AS n FROM proc_requisitions WHERE tenant_id = ? AND source_kind = 'PLANNING'") - reqBefore, done.requisitions.length);
    assert.equal(count("SELECT count(*)::int AS n FROM plan_commits WHERE tenant_id = ?"), 1);
    // the other preview was an alternative to the plan as it was: it is superseded and its proposals no longer count
    assert.equal((await api(planner, "GET", `/plan-previews/${second.id}`)).body.status, "Superseded");
    assert.equal(count(`SELECT count(*)::int AS n FROM ap_planned_orders WHERE tenant_id = ? AND run_id = ${second.run_id} AND status = 'PROPOSED'`), 0);
    assert.equal(queryOne(db, "SELECT count(*)::int AS n FROM audit_logs WHERE action = 'advanced_planning.plan.commit'").n, 1);
    const event = queryAll(db, "SELECT payload_json FROM event_outbox WHERE event_type_code = 'PlanCommitted' AND tenant_id = ?", [tenant]);
    assert.equal(event.length, 1);
    assert.equal(JSON.parse(event[0].payload_json).event ?? JSON.parse(event[0].payload_json).payload?.event, "plan.committed");
  });

  test("a committed or superseded preview cannot be committed again as a new plan", async () => {
    const r = await api(planningHead, "POST", `/plan-previews/${second.id}/commit`, { reason: "late" });
    assert.equal(r.status, 409, JSON.stringify(r.body));
  });

  test("the next commit supersedes the previous committed preview", async () => {
    const made = await api(planner, "POST", "/plan-previews", { name: "Next month" });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    third = made.body;
    await settled(planner, third.id);
    // the earlier plan's drafts, as the first commit released them
    const earlier = (kind) => queryAll(db, "SELECT released_ref AS ref FROM ap_planned_orders WHERE tenant_id = ? AND run_id = ? AND status = 'RELEASED' AND kind = ?", [tenant, first.run_id, kind]).map((x) => x.ref);
    const oldReqs = earlier("BUY"), oldWos = earlier("MAKE");
    assert.ok(oldReqs.length > 0 && oldWos.length > 0);
    // the reason is kept with the plan, so it is asked for
    const silent = await api(planningHead, "POST", `/plan-previews/${third.id}/commit`, { reason: " " });
    assert.equal(silent.status, 422, JSON.stringify(silent.body));
    const r = await api(planningHead, "POST", `/plan-previews/${third.id}/commit`, { reason: "Next month" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    // it replaces the plan committed before: that plan's untouched drafts are cancelled, so nothing is ordered twice
    assert.deepEqual([...r.body.replaced.requisitions].sort(), [...oldReqs].sort(), JSON.stringify(r.body.replaced.kept));
    assert.deepEqual([...r.body.replaced.work_orders].sort(), [...oldWos].sort());
    const statusOf = (table, ref) => queryOne(db, `SELECT status FROM ${table} WHERE tenant_id = ? AND number = ?`, [tenant, ref]).status;
    assert.ok(oldReqs.every((ref) => statusOf("proc_requisitions", ref) === "CANCELLED"));
    assert.ok(oldWos.every((ref) => statusOf("mes_work_orders", ref) === "CANCELLED"));
    assert.equal(count("SELECT count(*)::int AS n FROM proc_requisitions WHERE tenant_id = ? AND source_kind = 'PLANNING' AND status = 'DRAFT'"), r.body.requisitions.length, "only the new plan's drafts are open");
    const list = (await api(planner, "GET", "/plan-previews")).body.items;
    assert.equal(list.find((p) => p.id === first.id).status, "Superseded");
    assert.equal(list.find((p) => p.id === third.id).status, "Committed");
    assert.equal(list.filter((p) => p.status === "Committed").length, 1);
  });

  test("a discarded preview cancels its own proposals and is gone from the working list", async () => {
    const made = await api(planner, "POST", "/plan-previews", { name: "Scratch" });
    const id = made.body.id;
    const r = await api(planner, "POST", `/plan-previews/${id}/discard`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.status, "Discarded");
    assert.equal(count(`SELECT count(*)::int AS n FROM ap_planned_orders WHERE tenant_id = ? AND run_id = ${made.body.run_id} AND status = 'PROPOSED'`), 0);
    assert.equal((await api(planner, "POST", `/plan-previews/${id}/discard`)).status, 409);
  });

  test("searching the planning inputs finds a new item that has no values yet; saving gives it its values", async () => {
    const engineer = await login("sample.product-engineer");
    const made = await request(port, "POST", "/api/v1/pdm/items", { token: engineer, body: { item_number: "TST-INPUT-1", name: "New bracket for inputs", item_type: "PART" } });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const found = (await api(planner, "GET", "/plan-inputs?q=TST-INPUT")).body.items;
    const row = found.find((x) => x.item === "TST-INPUT-1");
    assert.ok(row, JSON.stringify(found));
    assert.equal(row.configured, false, "no values saved yet");
    assert.equal(row.supply, "STOCK", "no released plan makes it, so it comes from stock until told");
    const saved = await api(planner, "PUT", "/plan-inputs/items/TST-INPUT-1", { lead_time_days: 2, min_lot: 1, safety_stock: 0 });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const again = (await api(planner, "GET", "/plan-inputs?q=TST-INPUT-1")).body.items[0];
    assert.equal(again.configured, true);
    assert.equal(again.lead_time_days, 2);
    // without a search the list stays the items that have values
    assert.ok(!(await api(planner, "GET", "/plan-inputs?page_size=200")).body.items.some((x) => x.configured === false));
  });

  test("shifts per work centre are a plain number; changing it plans again", async () => {
    // the sample company keeps its shifts on the site; give the first work centre two shifts of its own, as a customer would in the factory calendar
    const first = (await api(planningHead, "GET", "/plan-inputs")).body.work_centres[0];
    for (const [code, from, to] of [["EARLY", "06:00", "14:00"], ["LATE", "14:00", "22:00"]]) {
      const made = await request(port, "POST", `/api/v1/mes-core/factory/nodes/${first.node_id}/shifts`, { token: planningHead, body: { code, name: `${code} shift`, weekdays: [1, 2, 3, 4, 5], start_time: from, end_time: to } });
      assert.equal(made.status, 201, JSON.stringify(made.body));
    }
    const centres = (await api(planningHead, "GET", "/plan-inputs")).body.work_centres.filter((c) => c.own_calendar);
    assert.ok(centres.length > 0, "the sample company defines shifts");
    const c = centres[0];
    const target = c.shifts_running > 0 ? c.shifts_running - 1 : 1;
    const denied = await api(planner, "PUT", `/plan-inputs/work-centres/${c.code}`, { shifts_running: target });
    assert.equal(denied.status, 403, "the planner may not change the factory calendar");
    const r = await api(planningHead, "PUT", `/plan-inputs/work-centres/${c.code}`, { shifts_running: target });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.work_centre.shifts_running, target);
    const built = await settled(planningHead, r.body.preview.id);
    assert.equal(built.build_state, "ready", built.build_error);
    const bad = await api(planningHead, "PUT", `/plan-inputs/work-centres/${c.code}`, { shifts_running: c.shifts_defined + 5 });
    assert.equal(bad.status, 422);
  });
});
