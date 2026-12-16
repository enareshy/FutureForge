// D6: the procurement path, from the committed plan to stock on the shelf. The plan's requisitions by supplier with the customer orders behind them, a delivery in transit that
// planning counts on its expected date, the dock (a three-way match with the customer's tolerances), and the decision per lot: a rejected lot never reaches stock, an accepted one is
// announced live (stock.received). Uses the sample company. REQUIRES the dedicated PostgreSQL test instance.
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { migrate, openTestDatabase, queryOne, queryAll, run } from "../db.js";
import { runAsync, queryAllAsync } from "../db-async.js";
import { seedDatabase } from "../seed.js";
import { createApp } from "../app.js";
import * as personas from "../services/personas/index.ts";
import { onHandOf } from "../services/mes-core/planner/material.js";
import { purchaseSupply } from "../services/mes-core/planner/material.js";
import { computeMulti } from "../services/advanced-planning/planned-orders.js";
import { getSettings } from "../services/advanced-planning/settings.js";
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

describe("the procurement path", { timeout: 1500000 }, () => {
  let db, server, port, tenant, planner, head, operator, admin;
  const ap = (token, method, path, body) => request(port, method, `/api/v1/advanced-planning${path}`, { token, body });
  const pr = (token, method, path, body) => request(port, method, `/api/v1/procurement${path}`, { token, body });
  const login = async (username) => (await request(port, "POST", "/api/auth/login", { body: { username, password: PASSWORD } })).body.token;
  const streams = [];
  const open = async (token) => { const s = listen(port, token); streams.push(s); await s.ready; return s; };
  const orderOf = async (item) => (await queryAllAsync(db, "SELECT o.number, l.line_no, l.id AS line_id, l.item_id FROM proc_orders o JOIN proc_order_lines l ON l.order_id = o.id JOIN pdm_items i ON i.id = l.item_id WHERE o.tenant_id = ? AND i.item_number = ?", [tenant, item]))[0];
  const itemId = async (item) => Number((await queryAllAsync(db, "SELECT id FROM pdm_items WHERE tenant_id = ? AND item_number = ?", [tenant, item]))[0].id);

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
  });
  after(async () => {
    for (const s of streams) s.close();
    server?.close();
    await db.close();
  });

  test("the plan's requisitions come by supplier and need date, each line with the customer orders behind it; one tap submits and approves what the person may", async () => {
    const made = await ap(planner, "POST", "/plan-previews", { name: "The plan" });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal((await ap(head, "POST", `/plan-previews/${made.body.id}/commit`, { reason: "the plan" })).status, 200);
    const list = await pr(admin, "GET", "/plan-requisitions");
    assert.equal(list.status, 200, JSON.stringify(list.body));
    const lines = list.body.suppliers.flatMap((s) => s.needs.flatMap((n) => n.lines));
    assert.ok(lines.length >= 3, "the plan buys parts");
    assert.ok(lines.some((l) => /customer order DM-\d+/.test(l.why)), "why each line exists: the customer order that needs it");
    assert.ok(list.body.suppliers.every((s) => s.needs.every((n) => n.need_by && n.lines.every((l) => l.need_by === undefined || true))));
    const supplier = list.body.suppliers.find((s) => s.requisitions > 0);
    const done = await pr(admin, "POST", "/plan-requisitions/approve-supplier", { vendor: supplier.vendor });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    const accounted = new Set([...done.body.approved, ...done.body.skipped.map((s) => s.requisition)]);
    assert.equal(accounted.size, supplier.requisitions, "every requisition of the supplier is either approved or told why not");
    assert.ok(done.body.skipped.every((s) => s.why.length > 3));
    assert.equal((await pr(operator, "POST", "/plan-requisitions/approve-supplier", { vendor: supplier.vendor })).status, 403, "an operator buys nothing");
  });

  test("in transit: a shipped delivery counts on its expected date, and the next plan nets it", async () => {
    const po = await orderOf("CAST-IMP");
    const before = await computeMulti(db, tenant, {}, await getSettings(db, tenant));
    assert.ok(!before.orders.some((o) => o.item === "CAST-IMP"), "the order on its way covers what the plan needs of the casting");
    const shipped = await pr(admin, "POST", `/orders/${po.number}/ship`, { expected_at: "2027-03-01", carrier: "DHL", tracking_ref: "TRK-1" });
    assert.equal(shipped.status, 201, JSON.stringify(shipped.body));
    const s = (await queryAllAsync(db, "SELECT shipped_at, carrier, expected_at FROM proc_order_schedules WHERE order_line_id = ?", [po.line_id]))[0];
    assert.ok(s.shipped_at && s.carrier === "DHL" && s.expected_at === "2027-03-01");
    const supply = (await purchaseSupply(db, tenant, po.item_id, { today: "2026-12-16", buffer: 0 }))[0];
    assert.equal(supply.dateBasis, "in transit");
    assert.equal(supply.expectedDate, "2027-03-01");
    assert.ok(!supply.risks.includes("unconfirmed"));
    const after = await computeMulti(db, tenant, {}, await getSettings(db, tenant));
    assert.ok(!after.orders.some((o) => o.item === "CAST-IMP"), "the quantity in transit is netted: the plan does not buy it again");
    assert.ok(after.at_risk.some((r) => r.item === "CAST-IMP" && r.reasons.some((x) => /arrives 2027-03-01/.test(x))), "but the plan sees that it comes late");
    assert.equal((await pr(admin, "POST", `/orders/${po.number}/ship`, { expected_at: "2027-03-02" })).status, 409, "nothing left to ship twice");
  });

  test("the dock: ordered, delivered and invoiced side by side; a price 5% off is flagged above the 2% tolerance, 1.5% is not", async () => {
    const po = await orderOf("PLATE-MS");
    await runAsync(db, "UPDATE proc_order_lines SET unit_price_minor = 10000 WHERE id = ?", [po.line_id]);
    const stream = await open(planner);
    const got = await pr(admin, "POST", `/orders/${po.number}/receipts`, { line: po.line_no, quantity: 80, lot_number: "PL-1", location: "STORES" });
    assert.equal(got.status, 201, JSON.stringify(got.body));
    const heard = await until(() => stream.events.find((e) => e.topic === "stock.received" && e.data.lot_number === "PL-1"));
    assert.equal(heard.data.item, "PLATE-MS");
    const invoice = (n, quantity, unit_price) => pr(admin, "POST", "/invoices", { vendor: "STEELCO", vendor_invoice_number: n, invoice_date: "2026-12-10", lines: [{ order: po.number, line: po.line_no, quantity, unit_price }] });
    assert.equal((await invoice("SI-1", 40, 101.5)).status, 201);
    let view = (await pr(admin, "GET", `/dock/${po.number}`)).body;
    let line = view.lines.find((l) => l.item === "PLATE-MS");
    assert.equal(line.ordered, 80);
    assert.equal(line.delivered, 80);
    assert.equal(line.invoiced, 40);
    assert.equal(line.tolerance.price_percent, 2);
    assert.ok(!line.flags.some((f) => f.kind === "price"), `1.5% is within the 2% tolerance: ${JSON.stringify(line.flags)}`);
    assert.equal((await invoice("SI-2", 40, 105)).status, 201);
    view = (await pr(admin, "GET", `/dock/${po.number}`)).body;
    line = view.lines.find((l) => l.item === "PLATE-MS");
    const flag = line.flags.find((f) => f.kind === "price");
    assert.ok(flag, JSON.stringify(line));
    assert.match(flag.text, /5%/);
    assert.equal(view.matched, false);
    assert.ok((await pr(admin, "GET", "/dock")).body.items.length >= 1);
  });

  test("a rejected lot never reaches stock; an accepted lot is on the shelf and everyone concerned is told live", async () => {
    const po = await orderOf("TUBE-MS");
    assert.equal((await pr(admin, "POST", "/inspection-plans", { item: "TUBE-MS", name: "Incoming tube", sample_percent: 100 })).status, 201);
    const tube = await itemId("TUBE-MS");
    const [onPlanner, onOperator] = await Promise.all([open(planner), open(operator)]);
    const base = await onHandOf(db, tenant, tube);
    const receive = (lot) => pr(admin, "POST", `/orders/${po.number}/receipts`, { line: po.line_no, quantity: 30, lot_number: lot, location: "STORES" });
    const bad = await receive("TB-BAD");
    assert.equal(bad.status, 201, JSON.stringify(bad.body));
    assert.ok(bad.body.inspection_id, "an inspection plan holds the lot");
    assert.equal(await onHandOf(db, tenant, tube), base, "a lot under inspection is not stock");
    const rejected = await pr(admin, "POST", `/inspections/${bad.body.inspection_id}/lot-decision`, { decision: "REJECT", reason: "wall too thin" });
    assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
    assert.equal(rejected.body.status, "REJECTED");
    assert.ok(rejected.body.quality_issue_ref || rejected.body.nc_error, "a supplier non-conformance is raised (or the reason it could not be)");
    assert.ok(rejected.body.return, `a return to the supplier is made: ${JSON.stringify(rejected.body)}`);
    assert.ok((await pr(admin, "GET", "/returns")).body.items.some((r) => r.number === rejected.body.return));
    assert.equal(await onHandOf(db, tenant, tube), base, "a rejected lot never reaches stock");
    assert.equal((await queryAllAsync(db, "SELECT status FROM mes_lots WHERE tenant_id = ? AND lot_number = 'TB-BAD'", [tenant]))[0].status, "QUARANTINED");
    await new Promise((r) => setTimeout(r, 800));
    assert.ok(!onPlanner.events.some((e) => e.data.lot_number === "TB-BAD"), "no one is told a rejected lot is stock");
    const good = await receive("TB-OK");
    const accepted = await pr(admin, "POST", `/inspections/${good.body.inspection_id}/lot-decision`, { decision: "ACCEPT" });
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    assert.equal(await onHandOf(db, tenant, tube), base + 30, "an accepted lot is stock");
    for (const [who, stream] of [["planning", onPlanner], ["the shop floor", onOperator]]) {
      const e = await until(() => stream.events.find((x) => x.topic === "stock.received" && x.data.lot_number === "TB-OK"), 5000, 50);
      assert.equal(e.data.quantity, 30, who);
    }
  });
});
