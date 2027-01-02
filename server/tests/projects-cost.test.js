// Project cost and margin (docs/superpowers/specs/2026-12-30-projects-design.md, "Cost"): material at what each project actually used (the planned
// share until then), labour at the executions' minutes and the work centre's rate, other direct costs from project expenses, against the
// contract value. A supplier invoice shows each project's share, plus what is still in stock, adding up to the line.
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
const J = "/api/v1/projects", M = "/api/v1/mes-core", P = "/api/v1/procurement";
const today = (d = 0) => new Date(Date.now() + d * 86400000).toISOString().slice(0, 10);
const cents = (x) => Math.round(Number(x) * 100);

function request(port, method, path, { token, body, raw = false } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request({ hostname: "127.0.0.1", port, path, method, headers: { ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) } }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => { let parsed = text; if (!raw) { try { parsed = text ? JSON.parse(text) : null; } catch { /* text */ } } resolve({ status: res.statusCode, body: parsed, type: res.headers["content-type"] }); });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe("project cost, margin and invoice shares", { timeout: 900000 }, () => {
  let db, server, port, tenant, A, B, woA, woB, order, invoice, item;
  const tokens = {};
  const login = async (user) => (tokens[user] ??= (await request(port, "POST", "/api/auth/login", { body: { username: user, password: PASSWORD } })).body.token);
  const as = (user) => async (method, path, body) => request(port, method, path, { token: await login(user), body });
  const userId = (name) => Number(queryOne(db, "SELECT id FROM users WHERE username = ?", [name]).id);

  /** One ended execution of a work order's first operation, `minutes` long, that consumed `quantity` of the lot. */
  const consume = (wo, lotId, quantity, minutes = 30) => {
    const op = queryOne(db, "SELECT id FROM mes_work_order_operations WHERE work_order_id = ? ORDER BY sequence LIMIT 1", [wo.id]);
    const start = "2027-01-04 08:00:00";
    const end = new Date(Date.parse("2027-01-04T08:00:00Z") + minutes * 60000).toISOString().replace("T", " ").slice(0, 19);
    run(db, "INSERT INTO mes_operation_executions (tenant_id, work_order_id, work_order_operation_id, operator_user_id, status, started_at, ended_at) VALUES (?, ?, ?, ?, 'ENDED', ?, ?)", [tenant, wo.id, op.id, userId("sample.operator"), start, end]);
    const ex = queryOne(db, "SELECT max(id) AS id FROM mes_operation_executions WHERE work_order_id = ?", [wo.id]);
    if (quantity > 0) run(db, "INSERT INTO mes_consumptions (tenant_id, execution_id, work_order_id, item_id, lot_id, quantity) VALUES (?, ?, ?, ?, ?, ?)", [tenant, ex.id, wo.id, item.id, lotId, quantity]);
    return op;
  };

  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    await seedSampleCompany(db, { password: PASSWORD, ...ADMIN, log: (l) => process.env.SEED_LOG && console.log(`[seed] ${l}`) });
    tenant = Number(queryOne(db, "SELECT id FROM organizations WHERE code = 'sample-pumps' AND kind = 'tenant'").id);
    server = http.createServer(createApp(db));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    port = server.address().port;
    const sales = as("sample.sales");
    A = (await sales("POST", J, { name: "Cost A", customer: "Alpha", manager_user_id: userId("sample.planner") })).body;
    B = (await sales("POST", J, { name: "Cost B", customer: "Beta" })).body;
    woA = (await as("sample.supervisor")("POST", `${M}/work-orders`, { plan: "MP-SHF-100", quantity: 2, due_date: "2999-01-01", project_id: A.id })).body;
    woB = (await as("sample.supervisor")("POST", `${M}/work-orders`, { plan: "MP-SHF-100", quantity: 2, due_date: "2999-01-01", project_id: B.id })).body;
    item = queryOne(db, "SELECT id, item_number FROM pdm_items WHERE tenant_id = ? AND item_number = 'BOLT-M12'", [tenant]);
    // 100 bolts at 10 from Steelco, sent, received as one lot and invoiced in full
    order = (await as("sample.buyer")("POST", `${P}/orders`, { vendor: "STEELCO", currency: "USD", lines: [{ item: "BOLT-M12", quantity: 100, unit_price: 10, schedules: [{ due_date: today(5), quantity: 100 }] }] })).body;
    run(db, "UPDATE proc_orders SET status = 'SENT', submitted_at = now(), approved_at = now(), sent_at = now() WHERE id = ?", [order.id]);
    const got = await as("sample.receiving")("POST", `${P}/orders/${order.number}/receipts`, { line: 1, quantity: 100, lot_number: "PRJ-BOLT-1", location: "STORES" });
    assert.equal(got.status, 201, JSON.stringify(got.body));
    invoice = (await as("sample.finance")("POST", `${P}/invoices`, { vendor: "STEELCO", vendor_invoice_number: "PRJ-INV-1", invoice_date: today(0), lines: [{ order: order.number, line: 1, quantity: 100, unit_price: 10 }] })).body;
    assert.ok(invoice?.number, JSON.stringify(invoice));
  });
  after(async () => { server?.close(); await db.close(); });

  const lotId = () => Number(queryOne(db, "SELECT id FROM mes_lots WHERE tenant_id = ? AND lot_number = 'PRJ-BOLT-1'", [tenant]).id);

  test("before the bolts are used, the invoice shows them in stock", async () => {
    const r = await as("sample.finance")("GET", `${P}/invoices/${invoice.number}`);
    assert.equal(r.status, 200);
    const line = r.body.projects.lines[0];
    assert.deepEqual(line.shares, []);
    assert.equal(cents(line.in_stock.amount), 100000);
    assert.equal(Number(line.in_stock.quantity), 100);
  });

  test("an invoice for 100 bolts used 60 by A and 25 by B shows 60/25 and 15 in stock, adding up to the line", async () => {
    consume(woA, lotId(), 60);
    consume(woB, lotId(), 25);
    const line = (await as("sample.finance")("GET", `${P}/invoices/${invoice.number}`)).body.projects.lines[0];
    const share = (p) => line.shares.find((s) => s.project.number === p.number);
    assert.equal(cents(share(A).actual.amount), 60000);
    assert.equal(Number(share(A).actual.quantity), 60);
    assert.equal(cents(share(B).actual.amount), 25000);
    assert.equal(cents(line.in_stock.amount), 15000);
    assert.equal(cents(share(A).actual.amount) + cents(share(B).actual.amount) + cents(line.in_stock.amount) + cents(line.without_project.amount), cents(line.total));
    const po = (await as("sample.buyer")("GET", `${P}/orders/${order.number}`)).body;
    assert.deepEqual(po.projects.map((x) => x.project.number).sort(), [A.number, B.number].sort(), "the order says which projects it served");
  });

  test("labour is the executions' minutes at the work centre's rate", async () => {
    const op = queryOne(db, "SELECT node_id FROM mes_work_order_operations WHERE work_order_id = ? ORDER BY sequence LIMIT 1", [woA.id]);
    run(db, "INSERT INTO sales_centre_rates (tenant_id, node_id, rate_per_hour) VALUES (?, ?, 40) ON CONFLICT (tenant_id, node_id) DO UPDATE SET rate_per_hour = 40", [tenant, op.node_id]);
    const before = (await as("sample.planner")("GET", `${J}/${A.number}/cost`)).body.labour.actual;
    consume(woA, lotId(), 0, 90);
    const cost = (await as("sample.planner")("GET", `${J}/${A.number}/cost`)).body;
    assert.equal(cents(cost.labour.actual - before), 6000, "90 minutes at 40 an hour");
    assert.ok(cost.labour.lines.some((l) => l.basis === "execution" && cents(l.amount) === 6000));
  });

  test("finance records other direct costs on a project; the manager may too; a closed project takes none", async () => {
    const fin = as("sample.finance");
    const add = await fin("POST", `${J}/${A.number}/expenses`, { spent_on: today(0), kind: "FREIGHT", description: "Truck to site", amount: 350, supplier: "Haulers" });
    assert.equal(add.status, 201, JSON.stringify(add.body));
    assert.equal(add.body.kind, "FREIGHT");
    assert.equal((await as("sample.planner")("POST", `${J}/${A.number}/expenses`, { spent_on: today(0), kind: "TRAVEL", description: "Site visit", amount: 120.5 })).status, 201, "the project's manager");
    assert.equal((await as("sample.operator")("POST", `${J}/${A.number}/expenses`, { spent_on: today(0), kind: "OTHER", description: "x", amount: 1 })).status, 403);
    assert.equal((await fin("POST", `${J}/${A.number}/expenses`, { spent_on: today(0), kind: "LUNCH", description: "x", amount: 1 })).status, 422);
    assert.equal((await fin("POST", `${J}/${A.number}/expenses`, { spent_on: today(0), kind: "OTHER", description: "x", amount: 1.234 })).status, 422, "two decimals at most");
    assert.equal((await fin("GET", `${J}/${A.number}/expenses`)).body.items.length, 2);
    const cost = (await as("sample.planner")("GET", `${J}/${A.number}/cost`)).body;
    assert.equal(cents(cost.other.actual), 47050);
    const closed = (await as("sample.sales")("POST", J, { name: "Closed cost", customer: "Shut" })).body;
    await as("sample.sales-head")("POST", `${J}/${closed.number}/close`, { reason: "done" });
    assert.equal((await fin("POST", `${J}/${closed.number}/expenses`, { spent_on: today(0), kind: "OTHER", description: "late", amount: 5 })).status, 409);
  });

  test("margin: contract value against material, labour and other, planned and actual", async () => {
    const cost = (await as("sample.planner")("GET", `${J}/${A.number}/cost`)).body;
    assert.equal(cost.currency, "USD");
    assert.equal(cents(cost.material.actual), 60000);
    assert.ok(cost.material.lines.some((l) => l.basis === "invoice" && cents(l.amount) === 60000));
    assert.equal(cents(cost.total.actual), cents(cost.material.actual) + cents(cost.labour.actual) + cents(cost.other.actual));
    assert.equal(cents(cost.margin.actual), cents(cost.contract.won) - cents(cost.total.actual));
    assert.ok(cost.total.planned >= 0 && "planned_percent" in cost.margin);
  });

  test("an invoice arriving after the project closed is shown, marked after close", async () => {
    run(db, "UPDATE projects SET status = 'CLOSED', closed_at = now() - interval '2 days' WHERE id = ?", [B.id]);
    run(db, "UPDATE proc_invoices SET invoice_date = ? WHERE number = ? AND tenant_id = ?", [today(0), invoice.number, tenant]);
    const line = (await as("sample.finance")("GET", `${P}/invoices/${invoice.number}`)).body.projects.lines[0];
    assert.equal(line.shares.find((s) => s.project.number === B.number).after_close, true);
    assert.equal(line.shares.find((s) => s.project.number === A.number).after_close, false);
  });

  test("the cost CSV has a row per cost line", async () => {
    const csv = await request(port, "GET", `${J}/${A.number}/cost.csv`, { token: await login("sample.planner"), raw: true });
    assert.equal(csv.status, 200);
    assert.match(csv.type, /text\/csv/);
    const rows = String(csv.body).trim().split(/\r?\n/);
    assert.equal(rows[0], "kind,basis,source,label,quantity,unit_cost,amount,planned_or_actual");
    const cost = (await as("sample.planner")("GET", `${J}/${A.number}/cost`)).body;
    const lines = ["material", "labour", "other"].reduce((n, k) => n + cost[k].lines.length, 0);
    assert.equal(rows.length - 1, lines);
  });
});
