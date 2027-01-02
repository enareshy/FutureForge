// The project page's graph, progress and alerts (docs/superpowers/specs/2026-12-30-projects-design.md, "The project page"): the project in the
// middle of its requirements, quotes and orders, products, work orders, purchases, invoices and expenses, by stage; shared purchases drawn with
// the project's share; records a person may not open counted, not shown; plan alerts on its orders reach its manager and team; the digital thread
// starts from a project.
// Uses the sample company. REQUIRES the dedicated PostgreSQL test instance.
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { migrate, openTestDatabase, queryOne, queryAll, run } from "../db.js";
import { seedDatabase } from "../seed.js";
import { createApp } from "../app.js";
import { seedSampleCompany } from "../../scripts/sample/seed-sample-company.ts";
import { deliverPlanAlertToProjects } from "../services/projects/progress.js";

const PASSWORD = "Sample!Pass42";
const ADMIN = { adminUser: "admin", adminPassword: "HelixAdmin!42" };
const J = "/api/v1/projects", M = "/api/v1/mes-core", P = "/api/v1/procurement", AP = "/api/advanced-planning";
const today = (d = 0) => new Date(Date.now() + d * 86400000).toISOString().slice(0, 10);
const L300 = () => ({ model: "PX-300", quantity: 1, options: { motor: "M110", seal: "MECH", casing: "SS" } });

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

describe("the project graph, progress and alerts", { timeout: 900000 }, () => {
  let db, server, port, tenant, p, wo, demand, order, invoice;
  const tokens = {};
  const as = (user) => async (method, path, body) => request(port, method, path, { token: tokens[user] ??= (await request(port, "POST", "/api/auth/login", { body: { username: user, password: PASSWORD } })).body.token, body });
  const userId = (name) => Number(queryOne(db, "SELECT id FROM users WHERE username = ?", [name]).id);

  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    await seedSampleCompany(db, { password: PASSWORD, ...ADMIN, log: (l) => process.env.SEED_LOG && console.log(`[seed] ${l}`) });
    tenant = Number(queryOne(db, "SELECT id FROM organizations WHERE code = 'sample-pumps' AND kind = 'tenant'").id);
    server = http.createServer(createApp(db));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    port = server.address().port;
    p = (await as("sample.sales")("POST", J, { name: "Graph project", customer: "Graph Co", manager_user_id: userId("sample.planner"), members: [userId("sample.buyer")] })).body;
    await as("sample.product-engineer")("POST", "/api/v1/requirements/requirements", { title: "Graph requirement", requirement_type: "functional_requirement", priority: "HIGH", project_id: p.id });
    await as("sample.sales")("POST", "/api/v1/sales/quotes", { project_id: p.id, customer: p.customer, lines: [L300()] });
    demand = (await as("sample.sales")("POST", `${AP}/demand`, { customer: p.customer, item: "SHF-100", quantity: 2, due_date: today(-3), project_id: p.id })).body;
    run(db, "UPDATE pdm_items SET project_id = ? WHERE tenant_id = ? AND item_number = 'SHF-100'", [p.id, tenant]);
    wo = (await as("sample.supervisor")("POST", `${M}/work-orders`, { plan: "MP-SHF-100", quantity: 2, due_date: today(-3), project_id: p.id })).body;
    await as("sample.supervisor")("POST", `${M}/work-orders/${wo.number}/release`, {});
    // a shared purchase: 10 bolts, 4 used by the project's work order
    order = (await as("sample.buyer")("POST", `${P}/orders`, { vendor: "STEELCO", currency: "USD", lines: [{ item: "BOLT-M12", quantity: 10, unit_price: 2, schedules: [{ due_date: today(5), quantity: 10 }] }] })).body;
    run(db, "UPDATE proc_orders SET status = 'SENT', submitted_at = now(), approved_at = now(), sent_at = now() WHERE id = ?", [order.id]);
    await as("sample.receiving")("POST", `${P}/orders/${order.number}/receipts`, { line: 1, quantity: 10, lot_number: "GRAPH-BOLT", location: "STORES" });
    invoice = (await as("sample.finance")("POST", `${P}/invoices`, { vendor: "STEELCO", vendor_invoice_number: "GRAPH-INV", invoice_date: today(0), lines: [{ order: order.number, line: 1, quantity: 10, unit_price: 2 }] })).body;
    const op = queryOne(db, "SELECT id FROM mes_work_order_operations WHERE work_order_id = ? ORDER BY sequence LIMIT 1", [wo.id]);
    run(db, "INSERT INTO mes_operation_executions (tenant_id, work_order_id, work_order_operation_id, operator_user_id, status, started_at, ended_at) VALUES (?, ?, ?, ?, 'ENDED', '2027-01-04 08:00:00', '2027-01-04 08:30:00')", [tenant, wo.id, op.id, userId("sample.operator")]);
    const ex = queryOne(db, "SELECT max(id) AS id FROM mes_operation_executions WHERE work_order_id = ?", [wo.id]);
    const lot = queryOne(db, "SELECT id, item_id FROM mes_lots WHERE tenant_id = ? AND lot_number = 'GRAPH-BOLT'", [tenant]);
    run(db, "INSERT INTO mes_consumptions (tenant_id, execution_id, work_order_id, item_id, lot_id, quantity) VALUES (?, ?, ?, ?, ?, 4)", [tenant, ex.id, wo.id, lot.item_id, lot.id]);
    await as("sample.finance")("POST", `${J}/${p.number}/expenses`, { spent_on: today(0), kind: "FREIGHT", description: "Truck", amount: 80 });
  });
  after(async () => { server?.close(); await db.close(); });

  test("the graph has the project, its requirement, quote and order, product, work order, purchase, invoice and expense in their stages", async () => {
    const g = await as("sample.admin")("GET", `${J}/${p.number}/graph`);
    assert.equal(g.status, 200, JSON.stringify(g.body));
    const stageOf = (type) => g.body.nodes.filter((n) => n.type === type).map((n) => n.stage);
    assert.deepEqual(stageOf("project"), ["project"]);
    assert.deepEqual(stageOf("requirement"), ["requirements"]);
    assert.ok(stageOf("sales_quote").length === 1 && stageOf("ap_demand").every((s) => s === "sales"));
    assert.ok(stageOf("pdm_item").includes("products"));
    assert.deepEqual(stageOf("mes_work_order"), ["production"]);
    assert.deepEqual(stageOf("proc_order"), ["purchasing"]);
    assert.deepEqual(stageOf("proc_invoice"), ["costs"]);
    assert.deepEqual(stageOf("project_expense"), ["costs"]);
    assert.deepEqual(g.body.stages.map((s) => s.key), ["project", "requirements", "sales", "products", "production", "purchasing", "costs", "dispatch"]);
    const ids = new Set(g.body.nodes.map((n) => n.id));
    assert.ok(g.body.edges.every((e) => ids.has(e.from) && ids.has(e.to)), "every edge joins two nodes");
    assert.ok(g.body.nodes.every((n) => n.href && n.number), "every node opens something");
  });

  test("a shared purchase order and its invoice carry the project's share", async () => {
    const g = (await as("sample.admin")("GET", `${J}/${p.number}/graph`)).body;
    const po = g.nodes.find((n) => n.type === "proc_order");
    assert.equal(po.shared, true);
    const edge = g.edges.find((e) => e.to === po.id);
    assert.equal(Number(edge.share.quantity), 4);
    assert.equal(Math.round(edge.share.amount * 100), 800);
    const inv = g.nodes.find((n) => n.type === "proc_invoice");
    assert.equal(Math.round(g.edges.find((e) => e.to === inv.id).share.amount * 100), 800);
  });

  test("records a person may not open are counted, not shown", async () => {
    const g = (await as("sample.operator")("GET", `${J}/${p.number}/graph`)).body;
    assert.ok(!g.nodes.some((n) => n.type === "proc_order" || n.type === "proc_invoice"), "the operator sees no purchasing");
    const purchasing = g.stages.find((s) => s.key === "purchasing");
    assert.ok(purchasing.hidden > 0, JSON.stringify(purchasing));
  });

  test("progress counts the project's work orders, late ones and its orders", async () => {
    const r = await as("sample.planner")("GET", `${J}/${p.number}/progress`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.work_orders.total, 1);
    assert.equal(r.body.work_orders.late, 1, "due three days ago and not done");
    assert.ok(r.body.orders.by_status.OPEN >= 1);
    assert.ok(Array.isArray(r.body.dispatches) && Array.isArray(r.body.shortages));
  });

  test("a plan alert on a project's order reaches its manager and team and is on its alerts", async () => {
    const made = queryOne(db, "INSERT INTO plan_alerts (tenant_id, severity, title, cause, impacted_json, personas_json, keys_json, dedupe_key) VALUES (?, 'critical', 'Order late: SHF-100', 'Steelco is late.', ?::jsonb, '[]'::jsonb, '[]'::jsonb, 'graph-test') RETURNING id",
      [tenant, JSON.stringify({ customer_orders: [demand.number], work_orders: [], shortages: [] })]);
    const sent = await deliverPlanAlertToProjects(db, tenant, { alertId: Number(made.id), title: "Order late: SHF-100", cause: "Steelco is late.", severity: "critical", orders: [demand.number] });
    assert.deepEqual(sent.projects, [p.number]);
    const to = new Set(queryAll(db, "SELECT recipient_id FROM notifications WHERE object_type = 'plan_alert' AND object_id = ?", [String(made.id)]).map((n) => Number(n.recipient_id)));
    assert.ok(to.has(userId("sample.planner")) && to.has(userId("sample.buyer")), "manager and team");
    const alerts = (await as("sample.planner")("GET", `${J}/${p.number}/alerts`)).body.items;
    assert.ok(alerts.some((a) => a.kind === "plan_alert" && a.title === "Order late: SHF-100" && a.href === `/events/${made.id}`));
  });

  test("the digital thread starts from a project", async () => {
    const r = await as("sample.admin")("POST", "/api/v1/digital-thread/traverse", { root: `project:${p.id}`, direction: "BOTH", include_inactive: true, max_depth: 1 });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(r.body.nodes.some((n) => n.node_ref === `mes_work_order:${wo.id}`), "the project leads to its work order");
    assert.ok(r.body.edges.some((e) => e.relationship_type === "project.owns"));
  });
});
