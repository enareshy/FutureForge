process.env.FILE_STORAGE_PROVIDER = "memory";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { queryAll, queryOne, run } from "../db.js";
import * as roles from "../services/roles.js";
import { startAccessHarness } from "./access-harness.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = {
  "iam.procurement.overview": ["read"],
  "iam.procurement.admin": ALL,
  "iam.procurement.vendors": ALL,
  "iam.procurement.agreements": ALL,
  "iam.procurement.orders": [...ALL, "execute"],
  "iam.procurement.order-approval": ["execute"],
  "iam.procurement.receipts": ["read", "update", "execute"],
  "iam.procurement.inspection": ["read", "execute"],
  "iam.procurement.invoices": ALL,
  "iam.procurement.requisitions": [...ALL, "execute"],
  "iam.procurement.analytics": ["read"],
  "iam.mes-core.overview": ["read"],
  "iam.mes-core.factory": ALL,
  "iam.mes-core.resources": ALL,
  "iam.mes-core.plans": ALL,
  "iam.mes-core.work-orders": ALL,
  "iam.mes-core.inventory": ALL,
  "iam.mes-core.identities": ALL,
  "iam.mes-core.tracking": ["read", "update"],
  "iam.pdm.items": ["read"],
  "iam.manufacturing-quality.issues": ["read", "create"],
};

describe("Procurement phase 8: spend, commitments, savings, cycle times, vendor scorecards and lookups", () => {
  let h;
  let LEAD;
  const api = (who, method, path, body) => h.api(who, method, `/api/v1/procurement${path}`, body);
  const mes = (who, method, path, body) => h.api(who, method, `/api/v1/mes-core${path}`, body);
  const item = (number) => Number(run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, ?, ?, 'PART', 'RELEASED')", [h.tenant, h.DESIGN, number, number]).lastInsertId);
  let lots = 0;
  const approval = async () => {
    run(h.db, "DELETE FROM proc_approval_rules WHERE tenant_id = ? AND record_kind = 'purchase_order'", [h.tenant]);
    assert.equal((await api("designer", "POST", "/approval-rules", { record_kind: "purchase_order", name: "One", priority: 100, stages: [{ role: LEAD, label: "Lead" }] })).status, 201);
  };
  /** A sent order for one item, received as far as `got`, with its dates set to a known timeline. */
  const order = async ({ vendor, item: itemNumber, quantity = 10, price = 1000, due = "2999-01-01", got = quantity, approved, ack = true }) => {
    await approval();
    const made = await api("designer", "POST", "/orders", { vendor, lines: [{ item: itemNumber, quantity, unit_price_minor: price, due_date: due }] });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal((await api("designer", "POST", `/orders/${made.body.number}/steps/submit`, {})).status, 200);
    assert.equal((await api("englead", "POST", `/orders/${made.body.number}/decide`, { decision: "approve" })).status, 200);
    assert.equal((await api("englead", "POST", `/orders/${made.body.number}/steps/send`, {})).status, 200);
    if (ack) assert.equal((await api("designer", "POST", `/orders/${made.body.number}/acknowledge`, { confirmations: [{ line_no: 1, confirmed_date: due }] })).status, 200);
    let receipt = null;
    if (got > 0) {
      lots += 1;
      const r = await api("englead", "POST", `/orders/${made.body.number}/receipts`, { line: 1, quantity: got, lot_number: `AN-L${lots}`, location: "AN-STORES" });
      assert.equal(r.status, 201, JSON.stringify(r.body));
      receipt = r.body;
    }
    const day = approved.slice(0, 10);
    run(h.db, "UPDATE proc_orders SET created_at = ?, submitted_at = ?, approved_at = ?, sent_at = ?, acknowledged_at = ? WHERE number = ?", [`${day} 08:00:00`, `${day} 09:00:00`, `${new Date(Date.parse(`${day}T00:00:00Z`) + 2 * 86400000).toISOString().slice(0, 10)} 09:00:00`, `${new Date(Date.parse(`${day}T00:00:00Z`) + 3 * 86400000).toISOString().slice(0, 10)} 09:00:00`, ack ? `${new Date(Date.parse(`${day}T00:00:00Z`) + 4 * 86400000).toISOString().slice(0, 10)} 09:00:00` : null, made.body.number]);
    run(h.db, "UPDATE mes_purchase_receipts SET received_at = ? WHERE order_id = ?", [`${new Date(Date.parse(`${day}T00:00:00Z`) + 10 * 86400000).toISOString().slice(0, 10)} 10:00:00`, made.body.id]);
    return { ...made.body, receipt };
  };
  const period = "from=2026-11-01&to=2026-11-30";

  before(async () => {
    h = await startAccessHarness({ prefix: "procan", grants: GRANTS, supervisorGrants: { "iam.procurement.vendor-approval": ["execute"] } });
    const lead = roles.createRole(h.db, { code: "procan.lead", name: "Lead", description: "" }, null, null);
    LEAD = "procan.lead";
    for (const row of queryAll(h.db, "SELECT p.id FROM permissions p JOIN resources r ON r.id = p.resource_id WHERE r.code IN ('iam.procurement.order-approval', 'iam.procurement.orders') AND p.action = 'execute'")) {
      run(h.db, "INSERT INTO role_permissions (role_id, permission_id, effect, organization_id) VALUES (?, ?, 'allow', 0)", [lead.id, row.id]);
    }
    roles.assignUserRole(h.db, h.people.englead.id, lead.id, h.ENG, null, null);
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/procurement`, { enabled: true, source: "contract" })).status, 200);
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    for (const n of ["AN-A", "AN-B", "AN-C"]) {
      item(n);
      assert.equal((await mes("designer", "PUT", `/items/${n}/tracking`, { mode: "LOT", stock_controlled: true })).status, 200);
    }
    assert.equal((await mes("designer", "POST", "/stock/locations", { code: "AN-STORES", name: "Stores" })).status, 201);
    for (const code of ["AN-V1", "AN-V2"]) {
      assert.equal((await api("designer", "POST", "/vendors", { code, name: `Vendor ${code}` })).status, 201);
      assert.equal((await api("englead", "POST", `/vendors/${code}/status`, { status: "QUALIFIED" })).status, 200);
    }
    // item B is inspected on arrival
    assert.equal((await api("designer", "POST", "/inspection-plans", { item: "AN-B", sample_percent: 100 })).status, 201);
  });
  after(() => h?.close());

  let o1; let o2; let o3; let o4;
  test("the data the figures come from", async () => {
    o1 = await order({ vendor: "AN-V1", item: "AN-A", price: 1000, approved: "2026-11-03" });
    o2 = await order({ vendor: "AN-V1", item: "AN-A", price: 900, approved: "2026-11-20" });
    o3 = await order({ vendor: "AN-V2", item: "AN-B", quantity: 10, price: 500, due: "2020-01-01", approved: "2026-11-10", ack: false });
    o4 = await order({ vendor: "AN-V1", item: "AN-C", quantity: 10, price: 1000, got: 4, approved: "2026-11-25" });
    const bad = await api("englead", "POST", `/inspections/${o3.receipt.inspection_id}/decide`, { decision: "REJECT", reason: "Wrong material grade" });
    assert.equal(bad.status, 200, JSON.stringify(bad.body));
    run(h.db, "UPDATE proc_receipt_inspections SET decided_at = '2026-11-14 10:00:00' WHERE id = ?", [o3.receipt.inspection_id]);
    const ok = await api("designer", "POST", "/invoices", { vendor: "AN-V1", vendor_invoice_number: "AN-I1", invoice_date: "2026-11-15", lines: [{ order: o1.number, line: 1, quantity: 10 }] });
    assert.equal(ok.body.match_status, "MATCHED", JSON.stringify(ok.body));
    const dear = await api("designer", "POST", "/invoices", { vendor: "AN-V2", vendor_invoice_number: "AN-I2", invoice_date: "2026-11-16", lines: [{ order: o3.number, line: 1, quantity: 10, unit_price_minor: 600 }] });
    assert.equal(dear.body.match_status, "MISMATCH");
  });

  test("spend is grouped as asked, with ordered, received and invoiced side by side and shares of the whole", async () => {
    const byVendor = (await api("designer", "GET", `/analytics/spend?${period}&group=vendor`)).body;
    const row = (k) => byVendor.items.find((i) => i.key === k);
    assert.deepEqual([row("AN-V1").ordered_minor, row("AN-V1").received_minor, row("AN-V1").invoiced_minor, row("AN-V1").orders], [10000 + 9000 + 10000, 10000 + 9000, 10000, 3]);
    assert.deepEqual([row("AN-V2").ordered_minor, row("AN-V2").invoiced_minor], [5000, 6000]);
    assert.equal(byVendor.total.ordered_minor, 34000);
    assert.equal(row("AN-V1").share_percent, 85.3);
    assert.equal(byVendor.items[0].key, "AN-V1", "largest first");
    const byItem = (await api("designer", "GET", `/analytics/spend?${period}&group=item`)).body;
    assert.deepEqual(byItem.items.map((i) => [i.key, i.ordered_minor]), [["AN-A", 19000], ["AN-C", 10000], ["AN-B", 5000]]);
    const byMonth = (await api("designer", "GET", `/analytics/spend?${period}&group=month`)).body;
    assert.deepEqual(byMonth.items.map((i) => i.key), ["2026-11"]);
    const byDept = (await api("designer", "GET", `/analytics/spend?${period}&group=department`)).body;
    assert.equal(byDept.total.ordered_minor, 34000);
    assert.equal((await api("designer", "GET", `/analytics/spend?${period}&group=colour`)).status, 422);
    assert.equal((await api("designer", "GET", "/analytics/spend?from=2026-12-01&to=2026-11-01")).status, 422);
    assert.equal((await api("designer", "GET", `/analytics/spend?from=2025-01-01&to=2025-12-31`)).body.total.ordered_minor, 0, "an empty period is empty");
    const one = (await api("designer", "GET", `/analytics/spend?${period}&group=item&vendor=AN-V2`)).body;
    assert.deepEqual(one.items.map((i) => i.key), ["AN-B"]);
  });

  test("amounts in another currency are converted with the rate used and shown, and without a rate they are listed, not counted", async () => {
    await approval();
    const usd = await api("designer", "POST", "/orders", { vendor: "AN-V2", currency: "USD", lines: [{ item: "AN-A", quantity: 10, unit_price_minor: 100, due_date: "2999-01-01" }] });
    assert.equal(usd.status, 201, JSON.stringify(usd.body));
    await api("designer", "POST", `/orders/${usd.body.number}/steps/submit`, {});
    await api("englead", "POST", `/orders/${usd.body.number}/decide`, { decision: "approve" });
    run(h.db, "UPDATE proc_orders SET approved_at = '2026-11-28 09:00:00' WHERE number = ?", [usd.body.number]);
    const before = (await api("designer", "GET", `/analytics/spend?${period}&group=vendor`)).body;
    assert.deepEqual(before.missing_rates, ["USD/INR"]);
    assert.match(before.note, /USD\/INR have no exchange rate/);
    assert.equal(before.items.find((i) => i.key === "AN-V2").ordered_minor, 5000, "not counted");
    assert.equal((await api("designer", "POST", "/exchange-rates", { from_currency: "USD", to_currency: "INR", rate: 80, effective_on: "2020-01-01" })).status, 201);
    const after = (await api("designer", "GET", `/analytics/spend?${period}&group=vendor`)).body;
    assert.deepEqual(after.missing_rates, []);
    assert.equal(after.items.find((i) => i.key === "AN-V2").ordered_minor, 5000 + 10 * 100 * 80);
    assert.deepEqual(after.rates_used["USD/INR"], { rate: 80, effective_on: "2020-01-01" });
    run(h.db, "UPDATE proc_orders SET status = 'CANCELLED' WHERE number = ?", [usd.body.number]);
    assert.equal((await api("designer", "GET", `/analytics/spend?${period}&group=vendor`)).body.items.find((i) => i.key === "AN-V2").ordered_minor, 5000, "a cancelled order is not spend");
  });

  test("open commitments are the value still to arrive on sent orders, by vendor and by month due", async () => {
    const c = (await api("designer", "GET", "/analytics/commitments")).body;
    assert.ok(c.total_minor >= 6000, JSON.stringify(c));
    const v1 = c.by_vendor.find((x) => x.key === "AN-V1");
    assert.equal(v1.value_minor, 6000, "6 of 10 still to come at 1000");
    assert.ok(c.by_month_due.some((m) => m.key === "2999-01" && m.value_minor >= 6000));
    assert.equal((await api("designer", "GET", "/analytics/commitments?vendor=AN-V2")).body.by_vendor.every((x) => x.key === "AN-V2"), true);
  });

  test("savings against the last price paid and against the contract price", async () => {
    const s = (await api("designer", "GET", `/analytics/savings?${period}`)).body;
    assert.equal(s.vs_last.saved_minor, 1000, "10 pieces bought at 900 after 1000");
    assert.equal(s.vs_last.overspent_minor, 0);
    assert.equal(s.vs_last.lines, 1);
    assert.equal(s.net_vs_last_minor, 1000);
    assert.deepEqual(s.biggest.map((b) => [b.order, b.difference_minor, b.basis]), [[o2.number, 1000, "vs_last"]]);
    // a contract-priced line that cost more than the contract is overspend
    run(h.db, "UPDATE proc_order_lines SET contract_price_minor = 800 WHERE order_id = ?", [o1.id]);
    const c = (await api("designer", "GET", `/analytics/savings?${period}`)).body;
    assert.equal(c.vs_contract.overspent_minor, 2000);
    assert.equal(c.net_vs_contract_minor, -2000);
    run(h.db, "UPDATE proc_order_lines SET contract_price_minor = NULL WHERE order_id = ?", [o1.id]);
  });

  test("cycle times: how long each step takes, and where open orders wait", async () => {
    const c = (await api("designer", "GET", `/analytics/cycle-times?${period}`)).body;
    assert.equal(c.orders, 4);
    assert.deepEqual([c.steps.order_approval.n, c.steps.order_approval.average_days], [4, 2]);
    assert.deepEqual([c.steps.approval_to_dispatch.n, c.steps.approval_to_dispatch.average_days], [4, 1]);
    assert.deepEqual([c.steps.dispatch_to_acknowledgement.n, c.steps.dispatch_to_acknowledgement.average_days], [3, 1], "o3 was never acknowledged");
    assert.deepEqual([c.steps.dispatch_to_first_receipt.n, c.steps.dispatch_to_first_receipt.average_days, c.steps.dispatch_to_first_receipt.median_days], [4, 7, 7]);
    assert.equal(c.steps.requisition_to_order.n, 0);
    assert.ok(c.waiting_now.some((w) => w.orders >= 1 && /Sent|Partly|Acknowledged|Received/.test(w.status)), JSON.stringify(c.waiting_now));
  });

  test("a vendor scorecard weighs delivery, quality, price, invoices and acknowledgement; the customer sets the weights", async () => {
    const card = (await api("designer", "GET", `/analytics/vendors?${period}`)).body;
    const v1 = card.items.find((i) => i.vendor === "AN-V1");
    const v2 = card.items.find((i) => i.vendor === "AN-V2");
    assert.equal(v1.metrics.delivery.score, 100, "received before the dates asked");
    assert.equal(v2.metrics.delivery.score, 0);
    assert.ok(v2.metrics.delivery.average_days_late > 1000, "the date asked was in 2020");
    assert.equal(v1.metrics.quality.score, 100);
    assert.equal(v2.metrics.quality.score, 0, "its whole lot was rejected");
    assert.equal(v2.metrics.quality.rejected, 10);
    assert.equal(v1.metrics.price.score, 100, "cheaper than last time");
    assert.equal(v2.metrics.price.score, null, "no price to compare with: left out, not guessed");
    assert.equal(v1.metrics.invoices.score, 100);
    assert.equal(v2.metrics.invoices.score, 0);
    assert.equal(v2.metrics.invoices.mismatched, 1);
    assert.equal(v1.metrics.acknowledgement.score, 100);
    assert.equal(v2.metrics.acknowledgement.score, 0);
    assert.equal(v1.score, 100);
    assert.equal(v2.score, 0);
    assert.deepEqual([v1.rank, v2.rank], [1, 2]);
    // weights
    assert.equal((await api("designer", "PATCH", "/settings", { scorecard_weights: { delivery: 150 } })).status, 422);
    assert.equal((await api("designer", "PATCH", "/settings", { scorecard_weights: { delivery: 0, quality: 0, price: 0, invoices: 0, acknowledgement: 0 } })).status, 422);
    const set = await api("designer", "PATCH", "/settings", { scorecard_weights: { delivery: 100, quality: 0, price: 0, invoices: 0, acknowledgement: 0 } });
    assert.deepEqual(set.body.scorecard_weights, { delivery: 100, quality: 0, price: 0, invoices: 0, acknowledgement: 0 });
    const only = (await api("designer", "GET", `/analytics/vendors?${period}&vendor=AN-V1`)).body;
    assert.equal(only.items.length, 1);
    assert.equal(only.items[0].score, 100);
    await api("designer", "PATCH", "/settings", { scorecard_weights: { delivery: 40, quality: 30, price: 15, invoices: 10, acknowledgement: 5 } });
    // the same vendor over the months
    const trend = (await api("designer", "GET", "/analytics/vendors/AN-V1/trend?months=3")).body;
    assert.equal(trend.months.length, 3);
    assert.equal((await api("designer", "GET", "/analytics/vendors/NOPE/trend")).status, 404);
    assert.equal((await api("designer", "GET", "/analytics/vendors/AN-V1/trend?months=99")).status, 422);
  });

  test("who is cheapest for an item: contract, else last order, and a blocked vendor is shown but not chosen", async () => {
    const made = await api("designer", "POST", "/contracts", { vendor: "AN-V2", title: "A at 8", valid_from: "2020-01-01", valid_to: "2999-12-31", currency: "INR", lines: [{ item: "AN-A", unit_price: 8 }] });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    await api("designer", "POST", `/purchase-agreements/${made.body.number}/send`);
    await api("designer", "POST", `/purchase-agreements/${made.body.number}/confirm`, { erp_reference: "BPA-8" });
    const r = (await api("designer", "GET", "/analytics/items/AN-A/cheapest-vendors")).body;
    assert.equal(r.cheapest, "AN-V2");
    assert.deepEqual(r.vendors.map((x) => [x.vendor, x.price_source, x.unit_price_default_minor]), [["AN-V2", "contract", 800], ["AN-V1", "last order", 900]]);
    assert.equal((await api("designer", "POST", "/vendors/AN-V2/approved", { item: "AN-A", status: "BLOCKED", reason: "Failed audit" })).status, 201);
    const blocked = (await api("designer", "GET", "/analytics/items/AN-A/cheapest-vendors")).body;
    assert.equal(blocked.cheapest, "AN-V1");
    const v2 = blocked.vendors.find((x) => x.vendor === "AN-V2");
    assert.equal(v2.usable, false);
    assert.ok(v2.holds.some((x) => /blocked on the approved vendor list/.test(x)));
    assert.equal(blocked.vendors[0].vendor, "AN-V1", "the usable one comes first");
    assert.equal((await api("designer", "GET", "/analytics/items/NOPE/cheapest-vendors")).status, 404);
  });

  test("what is on order for a work order, and the trace of an order across its linked records", async () => {
    const site = (await mes("englead", "POST", "/factory/nodes", { node_type: "SITE", code: "AN-SITE", name: "Site" })).body;
    const area = (await mes("englead", "POST", "/factory/nodes", { node_type: "AREA", code: "AN-HALL", name: "Hall", parent_id: site.id, organization_id: h.DESIGN })).body;
    const cell = (await mes("designer", "POST", "/factory/nodes", { node_type: "CELL", code: "AN-C1", name: "Cell", parent_id: area.id })).body;
    const plan = (await mes("designer", "POST", "/process-plans", { code: "PP-AN", name: "Plan" })).body;
    for (const name of ["Machine", "Heat treat"]) await mes("designer", "POST", `/process-plans/${plan.id}/operations`, { name, node_id: cell.id, run_minutes_per_unit: 1 });
    await mes("designer", "POST", `/process-plans/${plan.id}/release`);
    const wo = (await mes("designer", "POST", "/work-orders", { plan: "PP-AN", quantity: 20 })).body;
    await mes("designer", "POST", `/work-orders/${wo.id}/release`);
    const ops = queryAll(h.db, "SELECT id, code FROM mes_work_order_operations WHERE work_order_id = ? ORDER BY sequence", [wo.id]);
    run(h.db, "INSERT INTO mes_operation_executions (tenant_id, organization_id, work_order_id, work_order_operation_id, operator_user_id, kind, status, started_at, ended_at, ended_by, qty_accepted, qty_rejected, time_source) VALUES (?, ?, ?, ?, ?, 'NORMAL', 'ENDED', '2026-01-01 08:00:00', '2026-01-01 09:00:00', ?, 20, 0, 'SERVER')", [h.tenant, h.DESIGN, wo.id, ops[0].id, h.people.designer.id, h.people.designer.id]);
    run(h.db, "UPDATE mes_work_order_operations SET status = 'COMPLETED' WHERE id = ?", [ops[0].id]);
    const outside = await api("designer", "POST", "/orders", { vendor: "AN-V1", lines: [{ item: "AN-C", quantity: 20, unit_price_minor: 300, due_date: "2999-02-01", outside: { work_order: wo.number, operation: ops[1].code } }] });
    assert.equal(outside.status, 201, JSON.stringify(outside.body));
    const req = await api("designer", "POST", "/requisitions", { title: "Material for the order", source_kind: "SHORTAGE", source_ref: wo.number, work_order_id: wo.id, lines: [{ kind: "ITEM", item: "AN-A", quantity: 5, price_minor: 100 }] });
    assert.equal(req.status, 201, JSON.stringify(req.body));
    const r = (await api("designer", "GET", `/analytics/work-orders/${wo.number}/on-order`)).body;
    assert.equal(r.work_order, wo.number);
    assert.deepEqual(r.requisitions.map((x) => x.number), [req.body.number]);
    assert.deepEqual(r.orders.map((x) => x.number), [outside.body.number]);
    assert.deepEqual(r.outside_processing.map((x) => [x.operation, x.item, x.sent, x.at_vendor]), [[ops[1].code, "AN-C", 0, 0]]);
    assert.equal(r.open_lines[0].ordered, 20);
    assert.equal((await api("designer", "GET", "/analytics/work-orders/WO-NOPE/on-order")).status, 404);
    // the trace of the first order
    const t = (await api("designer", "GET", `/analytics/trace/orders/${o3.number}`)).body;
    const kinds = t.nodes.map((n) => n.type);
    for (const wanted of ["purchase_order", "receipt", "lot", "inspection", "quality_issue", "invoice"]) assert.ok(kinds.includes(wanted), `${wanted} in ${kinds}`);
    assert.ok(t.links.some((l) => l.kind === "created lot" && l.from.type === "receipt" && l.to.type === "lot"));
    assert.ok(t.links.some((l) => l.kind === "raised" && l.to.type === "quality_issue"));
    const out = (await api("designer", "GET", `/analytics/trace/orders/${outside.body.number}`)).body;
    assert.ok(out.links.some((l) => l.to.type === "work_order" && l.to.ref === wo.number && /operation/.test(l.kind)));
    assert.equal((await api("designer", "GET", "/analytics/trace/orders/PO-999999")).status, 404);
  });

  test("everything stays inside the caller's departments and permissions", async () => {
    const mfg = (await api("mfg", "GET", `/analytics/spend?${period}&group=vendor`)).body;
    assert.equal(mfg.total.ordered_minor, 0, "the manufacturing department sees none of engineering's orders");
    assert.deepEqual((await api("mfg", "GET", `/analytics/vendors?${period}`)).body.items, []);
    assert.equal((await api("mfg", "GET", `/analytics/trace/orders/${o1.number}`)).status, 404);
    assert.equal((await api("nobody", "GET", `/analytics/spend?${period}`)).status, 403);
    assert.equal((await api("nobody", "GET", "/analytics/vendors")).status, 403);
    assert.equal((await api("englead", "GET", `/analytics/spend?${period}&group=vendor`)).body.items.length, 2, "the engineering lead reaches the design department");
  });
});
