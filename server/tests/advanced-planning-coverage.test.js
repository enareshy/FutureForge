process.env.FILE_STORAGE_PROVIDER = "memory";

// Coverage over the real records: demand, stock, work orders of the item's make route, and purchase orders.
import { describe, test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { queryOne, run } from "../db.js";
import { runCoverage } from "../services/advanced-planning/coverage-data.js";
import { createDemand } from "../services/advanced-planning/demand.js";
import { saveParams } from "../services/advanced-planning/params.js";
import { startAccessHarness } from "./access-harness.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = { "iam.advanced-planning.overview": ["read"], "iam.advanced-planning.demand": ALL, "iam.advanced-planning.parameters": ALL, "iam.pdm.items": ["read"] };
const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

describe("Advanced Planning: coverage over records", () => {
  let h; let fg; let raw; let plan; let otherPlan; let n = 0;
  const actor = () => ({ id: h.people.designer.id, username: "designer" });
  const demand = (body) => createDemand(h.db, h.tenant, { item: "CV-FG", quantity: 10, due_date: day(20), ...body }, actor(), null);
  const cov = async (scope = {}) => runCoverage(h.db, h.tenant, scope);
  const lineOf = (r, number) => r.lines.find((l) => l.number === number);
  const wo = (planId, quantity, due, status = "RELEASED") => {
    n += 1;
    return Number(run(h.db, "INSERT INTO mes_work_orders (tenant_id, organization_id, seq, number, plan_id, quantity, priority, due_date, status) VALUES (?, ?, ?, ?, ?, ?, 3, ?, ?)", [h.tenant, h.DESIGN, 5000 + n, `WO-CV${n}`, planId, quantity, due, status]).lastInsertId);
  };
  const produced = (woId, quantity) => run(h.db, "INSERT INTO mes_lots (tenant_id, organization_id, item_id, lot_number, source, quantity_initial, quantity_remaining, status, work_order_id) VALUES (?, ?, ?, ?, 'PRODUCED', ?, ?, 'AVAILABLE', ?)", [h.tenant, h.DESIGN, fg, `PL-${++n}`, quantity, quantity, woId]);
  const stock = (itemId, quantity, status = "AVAILABLE") => {
    const lot = Number(run(h.db, "INSERT INTO mes_lots (tenant_id, organization_id, item_id, lot_number, source, quantity_initial, quantity_remaining, status) VALUES (?, ?, ?, ?, 'RECEIVED', ?, ?, ?)", [h.tenant, h.DESIGN, itemId, `SL-${++n}`, quantity, quantity, status]).lastInsertId);
    const loc = queryOne(h.db, "SELECT id FROM mes_stock_locations WHERE tenant_id = ? LIMIT 1", [h.tenant]);
    run(h.db, "INSERT INTO mes_stock_movements (tenant_id, organization_id, item_id, lot_id, location_id, kind, quantity) VALUES (?, ?, ?, ?, ?, 'RECEIPT', ?)", [h.tenant, h.DESIGN, itemId, lot, loc.id, quantity]);
  };
  const po = (itemId, quantity, due, confirmed = null) => {
    n += 1;
    const v = queryOne(h.db, "SELECT id FROM mes_vendors WHERE tenant_id = ? LIMIT 1", [h.tenant]).id;
    const order = Number(run(h.db, "INSERT INTO proc_orders (tenant_id, organization_id, number, vendor_id, mode, status, currency, subtotal_minor, tax_minor, total_minor, source_kind, sent_at) VALUES (?, ?, ?, ?, 'PLATFORM', 'SENT', 'INR', 0, 0, 0, 'MANUAL', '2026-12-01 10:00:00')", [h.tenant, h.DESIGN, `PO-CV${n}`, v]).lastInsertId);
    const ol = Number(run(h.db, "INSERT INTO proc_order_lines (tenant_id, order_id, line_no, kind, item_id, quantity, uom, unit_price_minor, line_total_minor, received_quantity) VALUES (?, ?, 1, 'ITEM', ?, ?, 'EA', 100, 0, 0)", [h.tenant, order, itemId, quantity]).lastInsertId);
    run(h.db, "INSERT INTO proc_order_schedules (tenant_id, order_line_id, due_date, quantity, confirmed_date, received_quantity) VALUES (?, ?, ?, ?, ?, 0)", [h.tenant, ol, due, quantity, confirmed]);
    return `PO-CV${n}`;
  };
  const reset = () => {
    for (const t of ["mes_stock_movements", "mes_lots", "proc_order_schedules", "proc_order_lines", "proc_orders", "mes_work_orders", "ap_demand"]) run(h.db, `DELETE FROM ${t} WHERE tenant_id = ?`, [h.tenant]);
    run(h.db, "DELETE FROM ap_counters WHERE tenant_id = ?", [h.tenant]);
  };

  before(async () => {
    h = await startAccessHarness({ prefix: "apcov", grants: GRANTS });
    for (const m of ["mes_core", "procurement"]) assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/${m}`, { enabled: true, source: "contract" })).status, 200);
    fg = Number(run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, 'CV-FG', 'Finished good', 'PART', 'RELEASED')", [h.tenant, h.DESIGN]).lastInsertId);
    raw = Number(run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, 'CV-RAW', 'Raw', 'PART', 'RELEASED')", [h.tenant, h.DESIGN]).lastInsertId);
    plan = Number(run(h.db, "INSERT INTO mes_process_plans (tenant_id, organization_id, code, revision, name, status) VALUES (?, ?, 'PP-CV', 1, 'FG route', 'RELEASED')", [h.tenant, h.DESIGN]).lastInsertId);
    otherPlan = Number(run(h.db, "INSERT INTO mes_process_plans (tenant_id, organization_id, code, revision, name, status) VALUES (?, ?, 'PP-OTHER', 1, 'Other route', 'RELEASED')", [h.tenant, h.DESIGN]).lastInsertId);
    run(h.db, "INSERT INTO mes_vendors (tenant_id, organization_id, code, name, status) VALUES (?, ?, 'CV-V', 'Vendor', 'QUALIFIED')", [h.tenant, h.DESIGN]);
    run(h.db, "INSERT INTO mes_stock_locations (tenant_id, code, name) VALUES (?, 'CV-ST', 'Stores')", [h.tenant]);
    await saveParams(h.db, h.tenant, "CV-FG", { supply: "MAKE", make_plan_code: "PP-CV" }, actor(), null);
  });
  after(() => h?.close());
  beforeEach(() => reset());

  test("open demand is covered by stock, then the work orders of the make route, then purchase orders for the item", async () => {
    const d = await demand({ quantity: 20, due_date: day(30) });
    stock(fg, 5);
    wo(plan, 8, day(10));
    const ref = po(fg, 10, day(15), day(18));
    const r = await cov();
    const l = lineOf(r, d.number);
    assert.deepEqual(l.covered.map((c) => [c.source, c.quantity]), [["STOCK", 5], ["WORK_ORDER", 8], ["PURCHASE_ORDER", 7]]);
    assert.equal(l.covered[2].ref, ref);
    assert.deepEqual([l.status, l.shortfall, l.available_by], ["COVERED", 0, day(18)]);
    assert.equal(r.purchasing_available, true);
  });

  test("a partly produced work order counts only its open remainder; a cancelled one and one of another plan count nothing", async () => {
    const d = await demand({ quantity: 20 });
    const part = wo(plan, 10, day(10), "IN_PROGRESS");
    produced(part, 4);
    wo(plan, 7, day(10), "CANCELLED");
    wo(otherPlan, 9, day(10));
    wo(plan, 5, day(10), "DRAFT");
    const l = lineOf(await cov(), d.number);
    assert.deepEqual(l.covered.map((c) => [c.source, c.quantity]), [["WORK_ORDER", 6]]);
    assert.equal(l.shortfall, 14);
  });

  test("quarantined lots are not stock", async () => {
    const d = await demand({ quantity: 10 });
    stock(fg, 6, "QUARANTINED");
    stock(fg, 3);
    assert.deepEqual(lineOf(await cov(), d.number).covered.map((c) => [c.source, c.quantity]), [["STOCK", 3]]);
  });

  test("with Procurement off the purchase supply is absent and the result says so", async () => {
    const d = await demand({ quantity: 10 });
    po(fg, 10, day(5), day(5));
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/procurement`, { enabled: false, source: "contract" })).status, 200);
    try {
      const r = await cov();
      assert.equal(r.purchasing_available, false);
      assert.deepEqual([lineOf(r, d.number).status, lineOf(r, d.number).covered], ["SHORT", []]);
    } finally {
      await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/procurement`, { enabled: true, source: "contract" });
    }
  });

  test("an item with no parameters is SHORT with the reason, not an error; nothing on order reads as such", async () => {
    const d = await demand({ item: "CV-RAW", quantity: 3 });
    const l = lineOf(await cov(), d.number);
    assert.deepEqual([l.status, l.reasons], ["SHORT", ["nothing in stock or on order", "no planning parameters"]]);
    stock(raw, 3);
    assert.equal(lineOf(await cov(), d.number).status, "COVERED", "stock alone covers an item that has no parameters");
  });

  test("the scope filters by item, customer and date range, cancelled and done lines are left out", async () => {
    const a = await demand({ customer: "Acme", due_date: day(5) });
    const b = await demand({ customer: "Beta", due_date: day(50), item: "CV-RAW" });
    const c = await demand({ customer: "Acme", due_date: day(6) });
    run(h.db, "UPDATE ap_demand SET status = 'CANCELLED' WHERE id = ?", [c.id]);
    assert.deepEqual((await cov({ customer: "acme" })).lines.map((l) => l.number), [a.number]);
    assert.deepEqual((await cov({ item: "CV-RAW" })).lines.map((l) => l.number), [b.number]);
    assert.deepEqual((await cov({ from: day(40), to: day(60) })).lines.map((l) => l.number), [b.number]);
    assert.equal((await cov()).lines.length, 2, "the cancelled line is not planned");
  });

  test("filtering the view never changes who gets the supply: stock goes to the earlier line first", async () => {
    const a = await demand({ customer: "Acme", quantity: 10, due_date: day(5) });
    const b = await demand({ customer: "Beta", quantity: 10, due_date: day(10) });
    stock(fg, 10);
    for (const scope of [{ customer: "beta" }, { from: day(8) }]) {
      const r = await cov(scope);
      assert.deepEqual(r.lines.map((l) => [l.number, l.status]), [[b.number, "SHORT"]], JSON.stringify(scope));
      assert.deepEqual(r.kpis, { lines: 1, covered: 0, at_risk: 0, short: 1 });
    }
    assert.equal(lineOf(await cov(), a.number).status, "COVERED");
  });

  test("a purchase line for outside processing is not supply: the parts go out for a work order's operation and come back to that work order, not to stock", async () => {
    const d = await demand({ quantity: 6, due_date: day(30) });
    const processed = po(fg, 6, day(15), day(18));
    run(h.db, "UPDATE proc_order_lines SET operation_ref = 'OP20' WHERE order_id IN (SELECT id FROM proc_orders WHERE tenant_id = ? AND number = ?)", [h.tenant, processed]);
    const l = lineOf(await cov(), d.number);
    assert.deepEqual([l.status, l.covered.length, l.shortfall], ["SHORT", 0, 6]);
    po(fg, 6, day(15), day(18)); // an ordinary order for the same item still covers it
    assert.equal(lineOf(await cov(), d.number).status, "COVERED");
  });

  test("an approved requisition counts as supply when the customer says so, but not one for outside processing", async () => {
    run(h.db, "DELETE FROM ap_settings WHERE tenant_id = ?", [h.tenant]);
    run(h.db, "INSERT INTO ap_settings (tenant_id, count_requisitions) VALUES (?, true)", [h.tenant]);
    const d = await demand({ quantity: 4, due_date: day(30) });
    const req = (operationRef) => {
      n += 1;
      const id = Number(run(h.db, "INSERT INTO proc_requisitions (tenant_id, number, status, approved_at) VALUES (?, ?, 'APPROVED', ?)", [h.tenant, `REQ-CV${n}`, "2026-12-01 00:00:00"]).lastInsertId);
      run(h.db, "INSERT INTO proc_requisition_lines (tenant_id, requisition_id, line_no, kind, item_id, quantity, operation_ref) VALUES (?, ?, 1, 'ITEM', ?, 4, ?)", [h.tenant, id, fg, operationRef]);
      return id;
    };
    const outside = req("OP20");
    assert.equal(lineOf(await cov(), d.number).status, "SHORT", "parts sent out for an operation are not supply");
    req("");
    const l = lineOf(await cov(), d.number);
    assert.deepEqual([l.covered.map((c) => c.source), l.status], [["REQUISITION"], "AT_RISK"], "an ordinary approved requisition counts, at risk because it is not ordered");
    run(h.db, "DELETE FROM proc_requisition_lines WHERE tenant_id = ?", [h.tenant]);
    run(h.db, "DELETE FROM proc_requisitions WHERE tenant_id = ?", [h.tenant]);
    run(h.db, "DELETE FROM ap_settings WHERE tenant_id = ?", [h.tenant]);
    assert.ok(outside > 0);
  });

  test("two items that share one make route: its work orders count for the first item by number only, and the other says so", async () => {
    const twin = Number(run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, 'CV-FG2', 'Twin', 'PART', 'RELEASED')", [h.tenant, h.DESIGN]).lastInsertId);
    await saveParams(h.db, h.tenant, "CV-FG2", { supply: "MAKE", make_plan_code: "PP-CV" }, actor(), null);
    wo(plan, 10, day(10));
    const a = await demand({ quantity: 10, due_date: day(30) });
    const b = await demand({ quantity: 10, due_date: day(30), item: "CV-FG2" });
    const r = await cov();
    assert.equal(lineOf(r, a.number).status, "COVERED", "CV-FG comes first");
    assert.deepEqual([lineOf(r, b.number).status, lineOf(r, b.number).reasons.some((x) => /shares the route PP-CV with CV-FG/.test(x))], ["SHORT", true], JSON.stringify(lineOf(r, b.number).reasons));
    assert.equal(lineOf(await cov({ item: "CV-FG2" }), b.number).status, "SHORT", "a view filtered to the second item agrees with the full plan");
    run(h.db, "DELETE FROM ap_demand WHERE item_id = ?", [twin]);
    run(h.db, "DELETE FROM ap_item_params WHERE item_id = ?", [twin]);
  });

  test("the result carries the kpis and the line's demand details", async () => {
    const d = await demand({ quantity: 10, customer: "Acme", external_ref: "SO-5", line_ref: "2" });
    stock(fg, 10);
    const r = await cov();
    assert.deepEqual(r.kpis, { lines: 1, covered: 1, at_risk: 0, short: 0 });
    assert.deepEqual([lineOf(r, d.number).customer, lineOf(r, d.number).external_ref, lineOf(r, d.number).item_name], ["Acme", "SO-5", "Finished good"]);
  });
});
