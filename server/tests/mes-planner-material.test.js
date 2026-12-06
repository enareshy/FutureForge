process.env.FILE_STORAGE_PROVIDER = "memory";

// The material outlook: what a work order's material needs, what is on hand, and what purchasing has on the way.
import { describe, test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { queryAll, queryOne, run } from "../db.js";
import { getPlanningSettings, updatePlanningSettings } from "../services/mes-core/planner/settings.js";
import { createAllocationLedger, materialOutlook } from "../services/mes-core/planner/material.js";
import { readinessOf } from "../services/mes-core/scheduling.js";
import { startAccessHarness } from "./access-harness.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = { "iam.mes-core.overview": ["read"], "iam.mes-core.factory": ALL, "iam.mes-core.resources": ALL, "iam.mes-core.plans": ALL, "iam.mes-core.work-orders": ALL, "iam.mes-core.tracking": ["read", "update"], "iam.mes-core.identities": ALL, "iam.mes-core.inventory": ALL, "iam.pdm.items": ["read"], "iam.bom.boms": ["read"], "iam.bom.revisions": ["read"] };
const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

describe("MES planning: material outlook", () => {
  let h; let cell; let nut; let wo; let wo2; let n = 0;
  const base = "/api/v1/mes-core";
  const api = (method, path, body) => h.api("designer", method, `${base}${path}`, body);
  const rowOf = (id) => queryOne(h.db, "SELECT * FROM mes_work_orders WHERE id = ?", [id]);
  const opOf = (id) => queryOne(h.db, "SELECT * FROM mes_work_order_operations WHERE work_order_id = ? ORDER BY sequence LIMIT 1", [id]);
  const outlook = async (id = wo.id, extra = {}) => materialOutlook(h.db, h.tenant, rowOf(id), opOf(id), { asOf: new Date(), ...extra });
  const line = async (id = wo.id, extra = {}) => (await outlook(id, extra)).lines[0];

  const reset = () => {
    run(h.db, "DELETE FROM mes_stock_movements WHERE tenant_id = ?", [h.tenant]);
    run(h.db, "DELETE FROM mes_lots WHERE tenant_id = ?", [h.tenant]);
    run(h.db, "DELETE FROM proc_order_schedules WHERE tenant_id = ?", [h.tenant]);
    run(h.db, "DELETE FROM proc_order_lines WHERE tenant_id = ?", [h.tenant]);
    run(h.db, "DELETE FROM proc_orders WHERE tenant_id = ?", [h.tenant]);
    run(h.db, "DELETE FROM proc_requisition_lines WHERE tenant_id = ?", [h.tenant]);
    run(h.db, "DELETE FROM proc_requisitions WHERE tenant_id = ?", [h.tenant]);
    run(h.db, "DELETE FROM mes_planning_settings WHERE tenant_id = ?", [h.tenant]);
  };
  const stock = (quantity, { status = "AVAILABLE" } = {}) => {
    n += 1;
    const lot = Number(run(h.db, "INSERT INTO mes_lots (tenant_id, organization_id, item_id, lot_number, source, quantity_initial, quantity_remaining, status) VALUES (?, ?, ?, ?, 'RECEIVED', ?, ?, ?)", [h.tenant, h.DESIGN, nut, `OL-${n}`, quantity, quantity, status]).lastInsertId);
    const loc = queryOne(h.db, "SELECT id FROM mes_stock_locations WHERE tenant_id = ? LIMIT 1", [h.tenant]);
    run(h.db, "INSERT INTO mes_stock_movements (tenant_id, organization_id, item_id, lot_id, location_id, kind, quantity) VALUES (?, ?, ?, ?, ?, 'RECEIPT', ?)", [h.tenant, h.DESIGN, nut, lot, loc.id, quantity]);
  };
  const issue = (woId, quantity) => {
    const loc = queryOne(h.db, "SELECT id FROM mes_stock_locations WHERE tenant_id = ? LIMIT 1", [h.tenant]);
    run(h.db, "INSERT INTO mes_stock_movements (tenant_id, organization_id, item_id, location_id, kind, quantity, work_order_id) VALUES (?, ?, ?, ?, 'ISSUE', ?, ?)", [h.tenant, h.DESIGN, nut, loc.id, -quantity, woId]);
  };
  const vendor = (code, status = "QUALIFIED") => queryOne(h.db, "SELECT id FROM mes_vendors WHERE tenant_id = ? AND code = ?", [h.tenant, code])?.id
    ?? Number(run(h.db, "INSERT INTO mes_vendors (tenant_id, organization_id, code, name, status) VALUES (?, ?, ?, ?, ?)", [h.tenant, h.DESIGN, code, code, status]).lastInsertId);
  /** A purchase order for the item: `due` is the requested date, `confirmed` what the vendor confirmed. */
  const po = ({ quantity = 10, received = 0, due, confirmed = null, status = "SENT", sent = true, vendorCode = "OV-1", vendorStatus = "QUALIFIED", opRef = "", item = nut, closed = false }) => {
    n += 1;
    const v = vendor(vendorCode, vendorStatus);
    const order = Number(run(h.db, "INSERT INTO proc_orders (tenant_id, organization_id, number, vendor_id, mode, status, currency, subtotal_minor, tax_minor, total_minor, source_kind, sent_at, closed_at) VALUES (?, ?, ?, ?, 'PLATFORM', ?, 'INR', 0, 0, 0, 'MANUAL', ?, ?)", [h.tenant, h.DESIGN, `PO-OL${n}`, v, status, sent ? "2026-12-01 10:00:00" : null, closed ? "2026-12-02 10:00:00" : null]).lastInsertId);
    const ol = Number(run(h.db, "INSERT INTO proc_order_lines (tenant_id, order_id, line_no, kind, item_id, quantity, uom, unit_price_minor, line_total_minor, received_quantity, operation_ref) VALUES (?, ?, 1, 'ITEM', ?, ?, 'EA', 100, 0, ?, ?)", [h.tenant, order, item, quantity, received, opRef]).lastInsertId);
    run(h.db, "INSERT INTO proc_order_schedules (tenant_id, order_line_id, due_date, quantity, confirmed_date, received_quantity) VALUES (?, ?, ?, ?, ?, ?)", [h.tenant, ol, due, quantity, confirmed, received]);
    return `PO-OL${n}`;
  };

  before(async () => {
    h = await startAccessHarness({ prefix: "mesplm", grants: GRANTS });
    for (const m of ["mes_core", "procurement"]) assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/${m}`, { enabled: true, source: "contract" })).status, 200);
    const site = (await h.api("englead", "POST", `${base}/factory/nodes`, { node_type: "SITE", code: "OL-SITE", name: "Site" })).body;
    const area = (await h.api("englead", "POST", `${base}/factory/nodes`, { node_type: "AREA", code: "OL-HALL", name: "Hall", parent_id: site.id, organization_id: h.DESIGN })).body;
    cell = (await api("POST", "/factory/nodes", { node_type: "CELL", code: "OL-C1", name: "Cell", parent_id: area.id })).body;
    nut = Number(run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, 'OL-NUT', 'Nut', 'PART', 'RELEASED')", [h.tenant, h.DESIGN]).lastInsertId);
    assert.equal((await api("PUT", "/items/OL-NUT/tracking", { mode: "LOT", stock_controlled: true })).status, 200);
    assert.equal((await api("POST", "/stock/locations", { code: "OL-STORES", name: "Stores" })).status, 201);
    const header = Number(run(h.db, "INSERT INTO bom_headers (tenant_id, organization_id, bom_number, name, bom_type, status) VALUES (?, ?, 'OL-MBOM', 'MBOM', 'MBOM', 'RELEASED')", [h.tenant, h.DESIGN]).lastInsertId);
    const rev = Number(run(h.db, "INSERT INTO bom_revisions (tenant_id, organization_id, bom_id, revision_number, status) VALUES (?, ?, ?, 'A', 'RELEASED')", [h.tenant, h.DESIGN, header]).lastInsertId);
    const bomLine = Number(run(h.db, "INSERT INTO bom_lines (tenant_id, organization_id, bom_revision_id, child_object_id, quantity, uom, find_number, sequence, line_status) VALUES (?, ?, ?, 'OL-NUT', 2, 'EA', 10, 10, 'ACTIVE')", [h.tenant, h.DESIGN, rev]).lastInsertId);
    const plan = (await api("POST", "/process-plans", { code: "PP-OL", name: "Plan", mbom_revision_id: rev })).body;
    await api("POST", `/process-plans/${plan.id}/operations`, { name: "Assemble", node_id: cell.id, run_minutes_per_unit: 1 });
    assert.equal((await api("POST", `/process-plans/${plan.id}/operations/OP10/materials`, { bom_line_id: bomLine })).status, 201);
    assert.equal((await api("POST", `/process-plans/${plan.id}/release`)).status, 200);
    wo = (await api("POST", "/work-orders", { plan: "PP-OL", quantity: 5, due_date: day(30) })).body;
    wo2 = (await api("POST", "/work-orders", { plan: "PP-OL", quantity: 5, due_date: day(40) })).body;
    for (const w of [wo, wo2]) assert.equal((await api("POST", `/work-orders/${w.id}/release`)).status, 200);
  });
  after(() => h?.close());
  beforeEach(() => reset());

  test("a line covered by issued stock is ready", async () => {
    issue(wo.id, 10);
    const l = await line();
    assert.deepEqual([l.item, l.required, l.issued, l.status, l.shortfall], ["OL-NUT", 10, 10, "ready", 0]);
    assert.equal((await outlook()).status, "ready");
  });

  test("on-hand stock not yet issued reads ready with allocated stock", async () => {
    stock(40);
    const l = await line();
    assert.deepEqual([l.onHand, l.allocated, l.status], [40, 10, "ready"]);
  });

  test("two work orders share one lot: the one asked first is allocated, the other is short", async () => {
    stock(12);
    const ledger = createAllocationLedger();
    assert.equal((await line(wo.id, { ledger })).status, "ready");
    const second = await line(wo2.id, { ledger });
    assert.equal(second.status, "short");
    assert.deepEqual([second.allocated, second.shortfall], [2, 8]);
  });

  test("lots in quarantine are not on hand, and the line says goods are in inspection", async () => {
    stock(30, { status: "QUARANTINED" });
    const l = await line();
    assert.equal(l.onHand, 0);
    assert.equal(l.status, "short");
    assert.ok(l.risks.includes("in inspection"));
  });

  test("a sent purchase order with a confirmed date is expected on that date", async () => {
    const ref = po({ quantity: 10, due: day(5), confirmed: day(9) });
    const l = await line();
    assert.equal(l.status, "expected");
    assert.equal(l.availableBy, day(9));
    assert.deepEqual(l.supply.map((s) => [s.source, s.ref, s.quantity, s.expectedDate, s.dateBasis]), [["PURCHASE_ORDER", ref, 10, day(9), "confirmed"]]);
    assert.equal((await outlook()).availableBy, day(9));
    assert.equal((await outlook()).status, "expected");
  });

  test("a purchase order with no confirmed date uses its due date plus the customer's buffer", async () => {
    po({ quantity: 10, due: day(10) });
    const l = await line();
    assert.equal(l.supply[0].dateBasis, "buffered");
    assert.equal(l.supply[0].expectedDate, day(13), "the default buffer is 3 days");
    assert.ok(l.supply[0].risks.includes("unconfirmed"));
    assert.equal(l.status, "at_risk");
    await updatePlanningSettings(h.db, h.tenant, { no_date_buffer_days: 0 }, null, null);
    const none = await line();
    assert.deepEqual([none.supply[0].dateBasis, none.supply[0].expectedDate], ["due", day(10)]);
  });

  test("a part-received order counts only the open remainder", async () => {
    po({ quantity: 10, received: 4, due: day(5), confirmed: day(5) });
    const l = await line();
    assert.equal(l.supply[0].quantity, 6);
    assert.deepEqual([l.status, l.shortfall], ["short", 4]);
  });

  test("cancelled, closed and unsent orders and orders for another item count nothing", async () => {
    const other = Number(run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, 'OL-OTHER', 'Other', 'PART', 'RELEASED')", [h.tenant, h.DESIGN]).lastInsertId);
    po({ due: day(5), confirmed: day(5), status: "CANCELLED" });
    po({ due: day(5), confirmed: day(5), closed: true });
    po({ due: day(5), confirmed: day(5), sent: false, status: "DRAFT" });
    po({ due: day(5), confirmed: day(5), item: other });
    const l = await line();
    assert.deepEqual([l.supply, l.status], [[], "short"]);
    assert.ok(l.risks.includes("nothing on order"));
  });

  test("a late order, an unconfirmed order and a vendor not in good standing are risks", async () => {
    po({ quantity: 10, due: day(-3), confirmed: day(-2), vendorCode: "OV-LATE" });
    let l = await line();
    assert.ok(l.supply[0].risks.includes("late"));
    assert.equal(l.status, "at_risk");
    reset();
    po({ quantity: 10, due: day(5), confirmed: day(5), vendorCode: "OV-BAD", vendorStatus: "SUSPENDED" });
    l = await line();
    assert.ok(l.supply[0].risks.includes("vendor on hold"));
    assert.equal(l.status, "at_risk");
  });

  test("outside processing lines count as supply from outside processing", async () => {
    po({ quantity: 10, due: day(6), confirmed: day(6), opRef: "OP20" });
    const l = await line();
    assert.equal(l.supply[0].source, "OUTSIDE_PROCESSING");
    assert.equal(l.status, "expected");
  });

  test("an approved requisition counts only when the customer says so, and has no date", async () => {
    const req = Number(run(h.db, "INSERT INTO proc_requisitions (tenant_id, organization_id, number, status, approved_at, is_template) VALUES (?, ?, 'REQ-OL1', 'APPROVED', '2026-12-01 10:00:00', false)", [h.tenant, h.DESIGN]).lastInsertId);
    run(h.db, "INSERT INTO proc_requisition_lines (tenant_id, requisition_id, line_no, kind, item_id, quantity) VALUES (?, ?, 1, 'ITEM', ?, 10)", [h.tenant, req, nut]);
    assert.deepEqual((await line()).supply, [], "off by default");
    await updatePlanningSettings(h.db, h.tenant, { count_requisitions: true }, null, null);
    const l = await line();
    assert.deepEqual(l.supply.map((s) => [s.source, s.ref, s.dateBasis, s.expectedDate]), [["REQUISITION", "REQ-OL1", "none", null]]);
    assert.equal(l.status, "at_risk");
    assert.equal(l.availableBy, null);
    assert.ok(l.risks.includes("requisition not ordered"));
  });

  test("nothing on order or requested is short", async () => {
    const l = await line();
    assert.deepEqual([l.status, l.availableBy], ["short", null]);
    assert.ok(l.risks.includes("nothing on order"));
    assert.equal((await outlook()).status, "short");
  });

  test("with procurement off for the customer the outlook is stock only", async () => {
    po({ due: day(5), confirmed: day(5) });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/procurement`, { enabled: false, source: "contract" })).status, 200);
    try {
      const o = await outlook();
      assert.equal(o.purchasingAvailable, false);
      assert.deepEqual(o.lines[0].supply, []);
    } finally {
      await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/procurement`, { enabled: true, source: "contract" });
    }
  });

  test("readiness carries the outlook and names the purchase order and date; its existing material lines are unchanged", async () => {
    const ref = po({ due: day(5), confirmed: day(9) });
    const r = await readinessOf(h.db, h.tenant, rowOf(wo.id), opOf(wo.id));
    assert.deepEqual(r.material.lines, [{ item: "OL-NUT", required: 10, issued: 0, uom: "EA", ok: false }]);
    assert.equal(r.material.outlook.status, "expected");
    assert.ok(r.material.outlook.notes.includes(`material OL-NUT: expected ${day(9)} on ${ref}`));
    assert.ok(r.blockers.includes("material OL-NUT: 0 of 10 issued to the work order"), "start enforcement is unchanged");
  });

  test("planning settings have defaults, validate and are audited", async () => {
    assert.deepEqual(await getPlanningSettings(h.db, h.tenant), { no_date_buffer_days: 3, count_requisitions: false });
    await assert.rejects(() => updatePlanningSettings(h.db, h.tenant, { no_date_buffer_days: -1 }, null, null), /buffer/i);
    await assert.rejects(() => updatePlanningSettings(h.db, h.tenant, { count_requisitions: "maybe" }, null, null), /count_requisitions/);
    const saved = await updatePlanningSettings(h.db, h.tenant, { no_date_buffer_days: 5, count_requisitions: true }, { id: h.people.designer.id, username: "designer" }, null);
    assert.deepEqual(saved, { no_date_buffer_days: 5, count_requisitions: true });
    assert.ok(queryAll(h.db, "SELECT action FROM audit_logs WHERE action = 'mes.planning.settings'").length >= 1);
  });

  test("incoming supply is promised once: two work orders cannot both be told the same purchase order covers them", async () => {
    po({ quantity: 10, due: day(5), confirmed: day(9) });
    const ledger = createAllocationLedger();
    const first = await line(wo.id, { ledger });
    assert.deepEqual([first.status, first.availableBy], ["expected", day(9)]);
    const second = await line(wo2.id, { ledger });
    assert.equal(second.status, "short", "the 10 on order went to the first work order");
    assert.equal(second.shortfall, 10);
    const alone = await line(wo2.id);
    assert.equal(alone.status, "expected", "asked on its own, with no other order in the question, it is covered");
  });
});
