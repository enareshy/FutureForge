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
  "iam.procurement.orders": [...ALL, "execute"],
  "iam.procurement.order-approval": ["execute"],
  "iam.procurement.receipts": ["read", "update", "execute"],
  "iam.procurement.inspection": ["read", "execute"],
  "iam.procurement.returns": ALL,
  "iam.mes-core.inventory": ALL,
  "iam.mes-core.identities": ALL,
  "iam.mes-core.tracking": ["read", "update"],
  "iam.pdm.items": ["read"],
  "iam.manufacturing-quality.issues": ["read", "create"],
};

describe("Procurement phase 6: receiving checks, inspection, tolerances and returns", () => {
  let h;
  let LEAD;
  const api = (who, method, path, body) => h.api(who, method, `/api/v1/procurement${path}`, body);
  const item = (number) => Number(run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, ?, ?, 'PART', 'RELEASED')", [h.tenant, h.DESIGN, number, number]).lastInsertId);
  const lotStatus = (lot) => queryOne(h.db, "SELECT status FROM mes_lots WHERE lot_number = ?", [lot]).status;
  const onHand = (lot, loc = "RC-STORES") => Number(queryOne(h.db, "SELECT COALESCE(SUM(m.quantity), 0) AS q FROM mes_stock_movements m JOIN mes_lots l ON l.id = m.lot_id JOIN mes_stock_locations s ON s.id = m.location_id WHERE l.lot_number = ? AND s.code = ?", [lot, loc]).q);
  /** An order for one item, approved and sent. */
  const sent = async (itemNumber, quantity, vendor = "RC-V1") => {
    run(h.db, "DELETE FROM proc_approval_rules WHERE tenant_id = ? AND record_kind = 'purchase_order'", [h.tenant]);
    assert.equal((await api("designer", "POST", "/approval-rules", { record_kind: "purchase_order", name: "One", priority: 100, stages: [{ role: LEAD, label: "Lead" }] })).status, 201);
    const made = await api("designer", "POST", "/orders", { vendor, lines: [{ item: itemNumber, quantity, unit_price_minor: 1000, due_date: "2999-01-01" }] });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal((await api("designer", "POST", `/orders/${made.body.number}/steps/submit`, {})).status, 200);
    assert.equal((await api("englead", "POST", `/orders/${made.body.number}/decide`, { decision: "approve" })).status, 200);
    const s = await api("englead", "POST", `/orders/${made.body.number}/steps/send`, {});
    assert.equal(s.status, 200, JSON.stringify(s.body));
    return s.body;
  };
  const receive = (who, number, body) => api(who, "POST", `/orders/${number}/receipts`, { line: 1, location: "RC-STORES", ...body });

  before(async () => {
    h = await startAccessHarness({ prefix: "procrc", grants: GRANTS, supervisorGrants: { "iam.procurement.vendor-approval": ["execute"] } });
    const lead = roles.createRole(h.db, { code: "procrc.lead", name: "Lead", description: "" }, null, null);
    LEAD = "procrc.lead";
    for (const row of queryAll(h.db, "SELECT p.id FROM permissions p JOIN resources r ON r.id = p.resource_id WHERE r.code IN ('iam.procurement.order-approval', 'iam.procurement.orders') AND p.action = 'execute'")) {
      run(h.db, "INSERT INTO role_permissions (role_id, permission_id, effect, organization_id) VALUES (?, ?, 'allow', 0)", [lead.id, row.id]);
    }
    roles.assignUserRole(h.db, h.people.englead.id, lead.id, h.ENG, null, null);
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/procurement`, { enabled: true, source: "contract" })).status, 200);
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    for (const n of ["RC-A", "RC-B", "RC-C", "RC-D", "RC-E"]) {
      item(n);
      assert.equal((await h.api("designer", "PUT", `/api/v1/mes-core/items/${n}/tracking`, { mode: "LOT", stock_controlled: true })).status, 200);
    }
    assert.equal((await h.api("designer", "POST", "/api/v1/mes-core/stock/locations", { code: "RC-STORES", name: "Stores" })).status, 201);
    for (const code of ["RC-V1", "RC-V2"]) {
      assert.equal((await api("designer", "POST", "/vendors", { code, name: `Vendor ${code}` })).status, 201);
      assert.equal((await api("englead", "POST", `/vendors/${code}/status`, { status: "QUALIFIED" })).status, 200);
    }
  });
  after(() => h?.close());

  test("a delivery note and certificate are kept; over-delivery inside the limit passes, outside it is kept and put on the review list", async () => {
    const o = await sent("RC-A", 10);
    const ok = await receive("englead", o.number, { lot_number: "A-1", quantity: 11, delivery_note: "DN-4471", certificate: "files/coc-a1.pdf" });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.equal(ok.body.outside_tolerance, false, "11 of 10 is 10 percent over: the default limit");
    assert.equal(ok.body.receipt_warnings.some((w) => /over/.test(w)), false);
    const row = queryOne(h.db, "SELECT delivery_note, certificate_ref, review_state FROM mes_purchase_receipts WHERE order_id = ? ORDER BY id DESC LIMIT 1", [ok.body.id]);
    assert.deepEqual([row.delivery_note, row.certificate_ref, row.review_state], ["DN-4471", "files/coc-a1.pdf", ""]);
    const more = await receive("englead", o.number, { lot_number: "A-2", quantity: 2, delivery_note: "DN-4472" });
    assert.equal(more.status, 201, "never refused at the door");
    assert.equal(more.body.outside_tolerance, true);
    assert.match(more.body.receipt_warnings.join(" | "), /13 received against 10 ordered: 30% over, the limit is 10% \(customer default\)/);
    const review = (await api("englead", "GET", "/receiving/review")).body;
    const entry = review.over.find((r) => r.order === o.number);
    assert.ok(entry && entry.item === "RC-A" && entry.delivery_note === "DN-4472", JSON.stringify(review));
    assert.equal((await api("englead", "POST", `/receipts/${entry.receipt_id}/review`, {})).status, 422, "a note is needed");
    const done = await api("englead", "POST", `/receipts/${entry.receipt_id}/review`, { note: "Vendor shipped a full pallet; we keep it" });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.over.some((r) => r.receipt_id === entry.receipt_id), false);
    assert.equal((await api("englead", "POST", `/receipts/${entry.receipt_id}/review`, { note: "again" })).status, 409);
    assert.ok((await api("designer", "GET", `/orders/${o.number}`)).body.history.some((x) => x.action === "RECEIPT_REVIEWED"));
  });

  test("tolerances are per item and vendor, the most specific wins, and the customer's defaults are settings", async () => {
    assert.equal((await api("designer", "POST", "/tolerances", { over_percent: 5 })).status, 422, "name an item or a vendor");
    assert.equal((await api("designer", "POST", "/tolerances", { item: "RC-B", over_percent: -1 })).status, 422);
    assert.equal((await api("designer", "POST", "/tolerances", { item: "RC-B", over_percent: 50 })).status, 201);
    const o = await sent("RC-B", 10);
    const wide = await receive("englead", o.number, { lot_number: "B-1", quantity: 14 });
    assert.equal(wide.body.outside_tolerance, false, "50 percent for this item");
    assert.equal((await api("designer", "POST", "/tolerances", { item: "RC-B", vendor: "RC-V1", over_percent: 0 })).status, 201);
    const o2 = await sent("RC-B", 10);
    const tight = await receive("englead", o2.number, { lot_number: "B-2", quantity: 11 });
    assert.equal(tight.body.outside_tolerance, true, "item and vendor together: no over-delivery");
    assert.match(tight.body.receipt_warnings.join(" "), /\(item and vendor\)/);
    const list = (await api("designer", "GET", "/tolerances")).body;
    assert.equal(list.defaults.over_percent, 10);
    assert.equal(list.items.length, 2);
    assert.equal((await api("designer", "PATCH", "/settings", { default_over_percent: 20, default_under_percent: 5 })).body.default_over_percent, 20);
    assert.equal((await api("designer", "PATCH", "/settings", { default_over_percent: -3 })).status, 422);
    await api("designer", "DELETE", `/tolerances/${list.items[0].id}`);
    assert.equal((await api("designer", "GET", "/tolerances")).body.items.length, 1);
  });

  test("an order closed short by more than the under-delivery limit is on the review list", async () => {
    const o = await sent("RC-C", 10);
    const part = await receive("englead", o.number, { lot_number: "C-1", quantity: 8 });
    assert.equal(part.body.status, "PARTLY_RECEIVED");
    assert.equal((await api("englead", "POST", `/orders/${o.number}/steps/close_short`, { reason: "Vendor cannot make the rest" })).status, 200);
    const under = (await api("englead", "GET", "/receiving/review")).body.under;
    const e = under.find((x) => x.order === o.number);
    assert.ok(e, JSON.stringify(under));
    assert.deepEqual([e.ordered, e.received, e.short_percent, e.limit_percent], [10, 8, 20, 5]);
    await api("designer", "POST", "/tolerances", { item: "RC-C", under_percent: 25 });
    assert.equal((await api("englead", "GET", "/receiving/review")).body.under.some((x) => x.order === o.number), false, "inside the item's own limit");
  });

  test("an advance shipping notice is compared with what arrives", async () => {
    const o = await sent("RC-D", 20);
    assert.equal((await api("designer", "POST", `/orders/${o.number}/asn`, { lines: [] })).status, 422);
    assert.equal((await api("designer", "POST", `/orders/${o.number}/asn`, { lines: [{ line_no: 4, quantity: 5 }] })).status, 422, "a line that is not on the order");
    const made = await api("designer", "POST", `/orders/${o.number}/asn`, { asn_number: "ASN-77", shipped_on: "2026-12-04", expected_on: "2026-12-07", lines: [{ line_no: 1, quantity: 12, lot_number: "D-1" }] });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal(made.body.items[0].status, "OPEN");
    const wrongLot = await receive("englead", o.number, { lot_number: "D-X", quantity: 12 });
    assert.match(wrongLot.body.receipt_warnings.join(" | "), /named lot D-1; lot D-X arrived/);
    assert.equal((await api("designer", "GET", `/orders/${o.number}/asn`)).body.items[0].status, "MATCHED", "everything the notice announced has arrived");
    const o2 = await sent("RC-D", 20);
    await api("designer", "POST", `/orders/${o2.number}/asn`, { asn_number: "ASN-78", lines: [{ line_no: 1, quantity: 5 }] });
    const over = await receive("englead", o2.number, { lot_number: "D-5", quantity: 9 });
    assert.match(over.body.receipt_warnings.join(" | "), /advance shipping notice ASN-78 said 5 for line 1; 9 have arrived/);
  });

  test("an item with an inspection plan arrives in quarantine and is released, accepted with a deviation or rejected by someone with the right", async () => {
    assert.equal((await api("designer", "POST", "/inspection-plans", { item: "RC-E", sample_percent: 0 })).status, 422);
    const plan = await api("designer", "POST", "/inspection-plans", { item: "RC-E", name: "Incoming shaft check", sample_percent: 20, certificate_required: true, characteristics: [{ name: "Diameter", spec: "20.00 +/- 0.02", method: "Micrometer" }] });
    assert.equal(plan.status, 201, JSON.stringify(plan.body));
    assert.equal((await api("designer", "POST", "/inspection-plans", { item: "RC-E" })).status, 409, "one plan per item and vendor");
    const o = await sent("RC-E", 100);
    const got = await receive("englead", o.number, { lot_number: "E-1", quantity: 100 });
    assert.equal(got.status, 201, JSON.stringify(got.body));
    assert.ok(got.body.inspection_id);
    assert.match(got.body.receipt_warnings.join(" | "), /needs a certificate of conformance/);
    assert.match(got.body.receipt_warnings.join(" | "), /held in quarantine until inspection/);
    assert.equal(lotStatus("E-1"), "QUARANTINED");
    assert.equal(onHand("E-1"), 100, "the stock is there, but the lot cannot be issued");
    const pending = (await api("designer", "GET", "/inspections?status=PENDING")).body.items.find((i) => i.id === got.body.inspection_id);
    assert.ok(pending);
    assert.equal(pending.sample_size, 20);
    assert.equal(pending.characteristics[0].name, "Diameter");
    // decide
    const decide = (id, body) => api("englead", "POST", `/inspections/${id}/decide`, body);
    assert.equal((await decide(got.body.inspection_id, { decision: "MAYBE" })).status, 422);
    assert.equal((await decide(got.body.inspection_id, { decision: "REJECT" })).status, 422, "a rejection needs a reason");
    const ok = await decide(got.body.inspection_id, { decision: "ACCEPT", results: [{ name: "Diameter", value: "20.01", ok: true }], note: "20 pieces measured" });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.status, "ACCEPTED");
    assert.equal(lotStatus("E-1"), "AVAILABLE");
    assert.equal((await decide(got.body.inspection_id, { decision: "ACCEPT" })).status, 409, "decided once");
    // a rejection raises a non-conformance and keeps the lot held
    const o2 = await sent("RC-E", 50);
    const bad = await receive("englead", o2.number, { lot_number: "E-2", quantity: 50, certificate: "files/coc.pdf" });
    const rejected = await decide(bad.body.inspection_id, { decision: "REJECT", reason: "Diameter 20.06, out of tolerance on 4 of 10", results: [{ name: "Diameter", value: "20.06", ok: false }], severity: "HIGH" });
    assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
    assert.equal(rejected.body.status, "REJECTED");
    assert.equal(rejected.body.suggest_return, true);
    assert.ok(rejected.body.quality_issue_ref, "a non-conformance was raised");
    const issue = queryOne(h.db, "SELECT issue_type, severity, disposition, source_ref FROM quality_issues WHERE issue_ref = ?", [rejected.body.quality_issue_ref]);
    assert.deepEqual([issue.issue_type, issue.severity, issue.disposition, issue.source_ref], ["NONCONFORMANCE", "HIGH", "RETURN_TO_SUPPLIER", `${o2.number}/E-2`]);
    assert.equal(lotStatus("E-2"), "QUARANTINED");
    // a deviation releases the lot with a reason, and raises a deviation
    const o3 = await sent("RC-E", 10);
    const dev = await receive("englead", o3.number, { lot_number: "E-3", quantity: 10, certificate: "files/coc3.pdf" });
    assert.equal((await decide(dev.body.inspection_id, { decision: "ACCEPT_WITH_DEVIATION" })).status, 422);
    const released = await decide(dev.body.inspection_id, { decision: "ACCEPT_WITH_DEVIATION", reason: "Cosmetic scratch only; customer drawing allows" });
    assert.equal(released.body.status, "ACCEPTED_WITH_DEVIATION");
    assert.equal(lotStatus("E-3"), "AVAILABLE");
    assert.equal(queryOne(h.db, "SELECT issue_type FROM quality_issues WHERE issue_ref = ?", [released.body.quality_issue_ref]).issue_type, "DEVIATION");
    // the one who received it deciding it is recorded, not refused
    const o4 = await sent("RC-E", 10);
    const mine = await receive("englead", o4.number, { lot_number: "E-4", quantity: 10, certificate: "files/c4.pdf" });
    const same = await decide(mine.body.inspection_id, { decision: "ACCEPT" });
    assert.ok(same.body.decision_warnings.some((w) => /person who received/.test(w)));
    // a vendor's own plan replaces the item's plan
    assert.equal((await api("designer", "POST", "/inspection-plans", { item: "RC-E", vendor: "RC-V2", sample_percent: 100 })).status, 201);
    assert.equal((await api("designer", "GET", "/inspection-plans")).body.items.length, 2);
  });

  test("a failed quality-module call never undoes the decision; it is recorded and said", async () => {
    run(h.db, "DELETE FROM role_permissions WHERE permission_id IN (SELECT p.id FROM permissions p JOIN resources r ON r.id = p.resource_id WHERE r.code = 'iam.manufacturing-quality.issues')");
    const o = await sent("RC-E", 10);
    const got = await receive("englead", o.number, { lot_number: "E-5", quantity: 10, certificate: "files/c5.pdf" });
    const rejected = await api("englead", "POST", `/inspections/${got.body.inspection_id}/decide`, { decision: "REJECT", reason: "Wrong material grade on the certificate" });
    assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
    assert.equal(rejected.body.status, "REJECTED");
    assert.equal(rejected.body.quality_issue_ref, null);
    assert.ok(rejected.body.nc_error, "why no non-conformance was raised is kept");
    assert.ok(rejected.body.decision_warnings.some((w) => /No non-conformance could be raised/.test(w)));
    assert.equal(lotStatus("E-5"), "QUARANTINED");
  });

  test("a return sends rejected goods back: stock leaves, a replacement reopens the order line, the credit or replacement closes it", async () => {
    const insp = (await api("designer", "GET", "/inspections?status=REJECTED")).body.items;
    const rejected = insp.find((i) => i.lot_number === "E-2");
    assert.ok(rejected);
    assert.equal((await api("designer", "POST", "/returns", { inspection_id: rejected.id })).status, 422, "where the stock is");
    const made = await api("designer", "POST", "/returns", { inspection_id: rejected.id, location: "RC-STORES", expectation: "REPLACEMENT" });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.match(made.body.number, /^RTV-\d{6}$/);
    assert.equal(made.body.status, "DRAFT");
    assert.deepEqual(made.body.lines.map((l) => [l.line_no, l.item, l.lot_number, l.quantity]), [[1, "RC-E", "E-2", 50]]);
    assert.equal(made.body.reason, "Diameter 20.06, out of tolerance on 4 of 10");
    const order = (await api("designer", "GET", `/orders/${rejected.order}`)).body;
    assert.equal(order.lines[0].received_quantity, 50);
    const shipped = await api("designer", "POST", `/returns/${made.body.number}/ship`, { note: "Truck 12" });
    assert.equal(shipped.status, 200, JSON.stringify(shipped.body));
    assert.equal(shipped.body.status, "SHIPPED");
    assert.equal(onHand("E-2"), 0, "the stock has left");
    const after = (await api("designer", "GET", `/orders/${rejected.order}`)).body;
    assert.equal(after.lines[0].received_quantity, 0, "a replacement is owed: the line is open for it again");
    assert.equal(after.lines[0].schedules[0].received_quantity, 0);
    assert.ok(after.history.some((x) => x.action === "RETURN_SHIPPED"));
    assert.equal((await api("designer", "POST", `/returns/${made.body.number}/ship`, {})).status, 409);
    assert.equal((await api("designer", "POST", `/returns/${made.body.number}/cancel`, { reason: "x y z" })).status, 409, "only a draft can be cancelled");
    assert.equal((await api("designer", "POST", `/returns/${made.body.number}/close`, {})).status, 422, "say what came back");
    const closed = await api("designer", "POST", `/returns/${made.body.number}/close`, { outcome_note: "Replacement lot E-2R received", credit_reference: "CN-889" });
    assert.equal(closed.body.status, "CLOSED");
    assert.equal(closed.body.credit_reference, "CN-889");
    // a credit leaves the order line as received; an over-return only warns; a draft can be cancelled
    const o = await sent("RC-A", 10);
    await receive("englead", o.number, { lot_number: "A-9", quantity: 10 });
    const credit = await api("designer", "POST", "/returns", { order: o.number, reason: "Packaging damaged", lines: [{ line: 1, lot_number: "A-9", quantity: 12, location: "RC-STORES" }] });
    assert.equal(credit.status, 201, JSON.stringify(credit.body));
    assert.match(credit.body.warnings.join(" "), /12 returned, but only 10 were received/);
    assert.equal((await api("designer", "POST", `/returns/${credit.body.number}/ship`, {})).status, 409, "only 10 are in stock: the stock itself is not allowed to go below zero");
    const cancelled = await api("designer", "POST", `/returns/${credit.body.number}/cancel`, { reason: "Vendor will collect and credit" });
    assert.equal(cancelled.body.status, "CANCELLED");
    const small = await api("designer", "POST", "/returns", { order: o.number, reason: "Five damaged", lines: [{ line: 1, lot_number: "A-9", quantity: 5, location: "RC-STORES" }] });
    await api("designer", "POST", `/returns/${small.body.number}/ship`, {});
    assert.equal((await api("designer", "GET", `/orders/${o.number}`)).body.lines[0].received_quantity, 10, "credit expected: the line stays received");
    assert.equal(onHand("A-9"), 5);
    assert.ok((await api("designer", "GET", "/returns?status=SHIPPED")).body.items.some((r) => r.number === small.body.number));
  });

  test("a receiving clerk who may not read product data still receives against an order; a plain stock receipt still needs it", async () => {
    const o = await sent("RC-D", 4);
    // the editor role without product data (the sample company's receiving role has no product data either)
    const pdmRead = queryOne(h.db, "SELECT p.id FROM permissions p JOIN resources r ON r.id = p.resource_id WHERE r.code = 'iam.pdm.items' AND p.action = 'read'").id;
    const editor = queryOne(h.db, "SELECT id FROM roles WHERE code = 'procrc.editor'").id;
    run(h.db, "DELETE FROM role_permissions WHERE role_id = ? AND permission_id = ?", [editor, pdmRead]);
    try {
      const got = await receive("englead", o.number, { lot_number: "D-NOPDM", quantity: 4 });
      assert.equal(got.status, 201, JSON.stringify(got.body));
      assert.equal(onHand("D-NOPDM"), 4, "the stock went up");
      const plain = await h.api("englead", "POST", "/api/v1/mes-core/stock/receipts", { item: "RC-D", lot_number: "D-NOPDM", quantity: 1, location: "RC-STORES" });
      assert.equal(plain.status, 404, "outside an order the item is still checked");
    } finally {
      run(h.db, "INSERT INTO role_permissions (role_id, permission_id, effect, organization_id) VALUES (?, ?, 'allow', 0)", [editor, pdmRead]);
    }
  });

  test("permissions and departments apply, and the module's events are registered", async () => {
    assert.equal((await api("nobody", "GET", "/inspections")).status, 403);
    assert.equal((await api("nobody", "GET", "/returns")).status, 403);
    assert.equal((await api("nobody", "GET", "/receiving/review")).status, 403);
    const types = queryAll(h.db, "SELECT code FROM event_registry WHERE code IN ('ProcReceiptInspected', 'ProcReturnChanged') ORDER BY code").map((r) => r.code);
    assert.deepEqual(types, ["ProcReceiptInspected", "ProcReturnChanged"]);
    assert.equal((await api("mfg", "GET", "/inspections")).body.items.length, 0, "the manufacturing department sees none of engineering's inspections");
  });
});
