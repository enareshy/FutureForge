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
  "iam.procurement.sourcing": ALL,
  "iam.procurement.agreements": ALL,
  "iam.procurement.requisitions": [...ALL, "execute"],
  "iam.procurement.requisition-approval": ["execute"],
  "iam.procurement.orders": [...ALL, "execute"],
  "iam.procurement.order-approval": ["execute"],
  "iam.procurement.receipts": ["read", "update"],
  "iam.mes-core.inventory": ALL,
  "iam.mes-core.identities": ALL,
  "iam.mes-core.tracking": ["read", "update"],
  "iam.pdm.items": ["read"],
};

describe("Procurement phase 4: purchase orders", () => {
  let h;
  let LEAD; // held by englead
  let ADM; // held by custadmin
  const api = (who, method, path, body) => h.api(who, method, `/api/v1/procurement${path}`, body);
  const item = (number) => Number(run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, ?, ?, 'PART', 'RELEASED')", [h.tenant, h.DESIGN, number, number]).lastInsertId);
  const vendor = async (code) => {
    assert.equal((await api("designer", "POST", "/vendors", { code, name: `Vendor ${code}` })).status, 201);
    assert.equal((await api("englead", "POST", `/vendors/${code}/status`, { status: "QUALIFIED" })).status, 200);
  };
  const clearRules = () => run(h.db, "DELETE FROM proc_approval_rules WHERE tenant_id = ? AND record_kind = 'purchase_order'", [h.tenant]);
  const rule = async (name, priority, stages, extra = {}) => {
    const r = await api("designer", "POST", "/approval-rules", { record_kind: "purchase_order", name, priority, stages: stages.map((role) => ({ role, label: role.split(".").pop() })), ...extra });
    assert.equal(r.status, 201, JSON.stringify(r.body));
  };
  const line = (extra = {}) => ({ item: "PO-A", quantity: 10, unit_price_minor: 10000, due_date: "2999-01-01", ...extra });
  const make = async (body = {}, who = "designer") => {
    const r = await api(who, "POST", "/orders", { vendor: "PO-V1", lines: [line()], ...body });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body;
  };
  const step = (who, ref, code, reason) => api(who, "POST", `/orders/${ref}/steps/${code}`, { reason });
  const decide = (who, ref, decision, reason) => api(who, "POST", `/orders/${ref}/decide`, { decision, reason });
  /** An order submitted, approved by englead and sent. */
  const sent = async (body = {}, who = "designer") => {
    clearRules();
    await rule("One stage", 100, [LEAD]);
    const o = await make(body, who);
    assert.equal((await step(who, o.number, "submit")).status, 200);
    assert.equal((await decide("englead", o.number, "approve")).status, 200);
    const s = await step("englead", o.number, "send");
    assert.equal(s.status, 200, JSON.stringify(s.body));
    return s.body;
  };

  before(async () => {
    h = await startAccessHarness({ prefix: "procp", grants: GRANTS, supervisorGrants: { "iam.procurement.vendor-approval": ["execute"], "iam.procurement.sourcing-approval": ["execute"] } });
    ADM = "procp.admin";
    const lead = roles.createRole(h.db, { code: "procp.buyer-lead", name: "Buyer lead", description: "" }, null, null);
    LEAD = "procp.buyer-lead";
    for (const row of queryAll(h.db, "SELECT p.id FROM permissions p JOIN resources r ON r.id = p.resource_id WHERE r.code IN ('iam.procurement.order-approval', 'iam.procurement.orders') AND p.action = 'execute'")) {
      run(h.db, "INSERT INTO role_permissions (role_id, permission_id, effect, organization_id) VALUES (?, ?, 'allow', 0)", [lead.id, row.id]);
    }
    roles.assignUserRole(h.db, h.people.englead.id, lead.id, h.ENG, null, null);
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/procurement`, { enabled: true, source: "contract" })).status, 200);
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    for (const n of ["PO-A", "PO-B", "PO-C"]) {
      item(n);
      assert.equal((await h.api("designer", "PUT", `/api/v1/mes-core/items/${n}/tracking`, { mode: "LOT", stock_controlled: true })).status, 200);
    }
    for (const code of ["PO-V1", "PO-V2"]) await vendor(code);
    const profile = await api("designer", "POST", "/tax-profiles", { code: "GST", name: "India GST", country: "IN" });
    assert.equal(profile.status, 201, JSON.stringify(profile.body));
    assert.equal((await api("designer", "POST", `/tax-profiles/${profile.body.id}/codes`, { code: "GST18", name: "GST 18%", rate_percent: 18, split: "CGST_SGST", hsn_sac: "8482" })).status, 201);
    assert.equal((await api("designer", "POST", `/tax-profiles/${profile.body.id}/codes`, { code: "IGST18", name: "IGST 18%", rate_percent: 18, split: "IGST" })).status, 201);
  });
  after(() => h?.close());

  test("an order has lines with tax and delivery dates, a number, and totals that add up with the tax split", async () => {
    const o = await make({ incoterms: "FOB", ship_to: "Plant 1 stores", notes: "Deliver to gate 2", lines: [line({ tax_code: "GST18", quantity: 10, unit_price_minor: 10050 }), { kind: "SERVICE", description: "Heat treatment", quantity: 1, unit_price_minor: 250000, tax_code: "IGST18", schedules: [{ due_date: "2999-02-01", quantity: 1 }] }] });
    assert.match(o.number, /^PO-\d{6}$/);
    assert.equal(o.status, "DRAFT");
    assert.equal(o.lines[0].line_total_minor, 100500);
    assert.equal(o.lines[0].tax_minor, 18090);
    assert.equal(o.lines[1].tax_minor, 45000);
    assert.equal(o.subtotal_minor, 350500);
    assert.equal(o.tax_minor, 63090);
    assert.equal(o.total_minor, 413590);
    assert.equal(o.currency, "INR");
    const print = (await api("designer", "GET", `/orders/${o.number}/print`)).body;
    assert.deepEqual([print.tax_split.cgst, print.tax_split.sgst, print.tax_split.igst], [9045, 9045, 45000], "the halves add up to the whole");
    assert.equal(print.vendor.code, "PO-V1");
    // integrity is refused
    assert.equal((await api("designer", "POST", "/orders", { vendor: "PO-V1", lines: [] })).status, 422);
    assert.equal((await api("designer", "POST", "/orders", { vendor: "PO-V1", lines: [line({ item: "NOPE" })] })).status, 422);
    assert.equal((await api("designer", "POST", "/orders", { vendor: "PO-V1", lines: [line({ tax_code: "NOPE" })] })).status, 422);
    assert.equal((await api("designer", "POST", "/orders", { vendor: "NO-SUCH", lines: [line()] })).status, 422);
    assert.equal((await api("designer", "POST", "/orders", { vendor: "PO-V1", currency: "rupees", lines: [line()] })).status, 422);
    // a draft can be edited, and a version clash is refused
    const edited = await api("designer", "PATCH", `/orders/${o.number}`, { notes: "Changed", lines: [line({ quantity: 20 })], expected_version: o.version });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    assert.equal(edited.body.subtotal_minor, 200000);
    assert.equal((await api("designer", "PATCH", `/orders/${o.number}`, { notes: "Stale", expected_version: o.version })).status, 409);
  });

  test("a contract release takes the contract price for the quantity; limits and an own price only warn", async () => {
    assert.equal((await api("designer", "POST", "/vendors", { code: "PO-V3", name: "V3" })).status, 201);
    assert.equal((await api("englead", "POST", "/vendors/PO-V3/status", { status: "QUALIFIED" })).status, 200);
    const c = await api("designer", "POST", "/contracts", { vendor: "PO-V3", title: "Frame", valid_from: "2020-01-01", valid_to: "2999-12-31", currency: "INR", lines: [{ item: "PO-B", unit_price: 100, min_quantity: 5, max_quantity: 100, breaks: [{ from_quantity: 50, unit_price: 90 }] }] });
    assert.equal(c.status, 201, JSON.stringify(c.body));
    const n = c.body.number;
    // not executed yet: still allowed, with a warning
    const early = await api("designer", "POST", "/orders/from-agreement", { agreement: n, lines: [{ item: "PO-B", quantity: 60, due_date: "2999-03-01" }] });
    assert.equal(early.status, 201, JSON.stringify(early.body));
    assert.equal(early.body.source_kind, "RELEASE");
    assert.equal(early.body.lines[0].unit_price_minor, 9000, "the 50+ break");
    assert.equal(early.body.lines[0].price_source, "CONTRACT");
    assert.ok(early.body.warnings.some((w) => /not executed/.test(w)), JSON.stringify(early.body.warnings));
    await api("designer", "POST", `/purchase-agreements/${n}/send`);
    await api("designer", "POST", `/purchase-agreements/${n}/confirm`, { erp_reference: "BPA-1" });
    const over = await api("designer", "POST", "/orders/from-agreement", { agreement: n, lines: [{ item: "PO-B", quantity: 60, due_date: "2999-03-01", unit_price_minor: 9500, price_reason: "" }] });
    assert.equal(over.status, 201, "a limit is a warning, not a block");
    const text = over.body.warnings.join(" | ");
    assert.match(text, /allows 100 in total; with this order 120 are released/);
    assert.match(text, /price 95 is above the contract price 90 and no reason is given/);
    const small = await api("designer", "POST", "/orders/from-agreement", { agreement: n, lines: [{ item: "PO-B", quantity: 2, due_date: "2999-03-01" }] });
    assert.ok(small.body.warnings.some((w) => /below the contract minimum quantity 5/.test(w)));
    const reasoned = await api("designer", "POST", "/orders/from-agreement", { agreement: n, lines: [{ item: "PO-B", quantity: 10, due_date: "2999-03-01", unit_price_minor: 10500, price_reason: "Urgent grade" }] });
    assert.ok(reasoned.body.warnings.some((w) => /above the contract price 100 \(Urgent grade\)/.test(w)));
    assert.equal((await api("designer", "POST", "/orders/from-agreement", { agreement: n, lines: [{ item: "PO-A", quantity: 1 }] })).status, 422, "an item not on the contract");
    assert.equal((await api("designer", "POST", "/orders/from-agreement", { agreement: n })).status, 422, "a release names its lines");
  });

  test("an order goes through the approval stages like a requisition: not by its requester, not by the step, and the last stage approves it", async () => {
    clearRules();
    await rule("Two stages", 100, [LEAD, ADM]);
    const o = await make();
    assert.equal((await decide("englead", o.number, "approve")).status, 409, "not submitted");
    assert.equal((await step("designer", o.number, "submit")).status, 200);
    assert.equal((await decide("designer", o.number, "approve")).status, 409, "not the requester");
    for (const code of ["approve", "reject", "return"]) assert.equal((await step("englead", o.number, code, "go on then")).status, 409, code);
    assert.equal((await decide("englead", o.number, "reject")).status, 422, "a rejection needs a reason");
    assert.equal((await decide("custadmin", o.number, "approve")).status, 409, "stage 1 belongs to the buyer lead");
    assert.equal((await decide("englead", o.number, "approve")).status, 200);
    const done = await decide("custadmin", o.number, "approve");
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.status, "APPROVED");
    assert.ok(done.body.approved_at);
    assert.equal((await api("designer", "PATCH", `/orders/${o.number}`, { notes: "late edit" })).status, 409, "an approved order is amended, not edited");
    // return and resubmit
    const r2 = await make();
    await step("designer", r2.number, "submit");
    assert.equal((await decide("englead", r2.number, "return", "Fix the dates")).body.status, "RETURNED");
    assert.equal((await step("designer", r2.number, "resubmit")).body.submit_round, 2);
    // a rule for requisitions is not used for orders
    clearRules();
    const r3 = await make();
    const refused = await step("designer", r3.number, "submit");
    assert.equal(refused.status, 422);
    assert.match(refused.body.error, /No approval rule matches this purchase order/);
  });

  test("sending dispatches the order (with what the ERP needs) and the vendor's acknowledgement records confirmed dates", async () => {
    const o = await sent({ lines: [line({ quantity: 10, due_date: "2999-01-10" })] });
    assert.equal(o.status, "SENT");
    assert.ok(o.sent_at);
    assert.deepEqual(o.events.map((e) => e.kind), ["DISPATCHED"]);
    assert.equal((await api("designer", "POST", `/orders/${o.number}/acknowledge`, { confirmations: [{ line_no: 9, confirmed_date: "2999-01-12" }] })).status, 422);
    const ack = await api("designer", "POST", `/orders/${o.number}/acknowledge`, { confirmations: [{ line_no: 1, confirmed_date: "2999-01-12" }], note: "Vendor mail 4 Dec" });
    assert.equal(ack.status, 200, JSON.stringify(ack.body));
    assert.equal(ack.body.status, "ACKNOWLEDGED");
    assert.equal(ack.body.lines[0].schedules[0].confirmed_date, "2999-01-12");
    assert.deepEqual(ack.body.events.map((e) => e.kind), ["DISPATCHED", "ACKNOWLEDGED"]);
    assert.equal(ack.body.events[1].details.confirmations[0].late, true, "confirmed after the requested date");
    const notSent = await make();
    assert.equal((await api("designer", "POST", `/orders/${notSent.number}/acknowledge`, { confirmations: [] })).status, 409);
    assert.equal((await api("designer", "POST", `/orders/${notSent.number}/remind`, {})).status, 409);
  });

  test("goods are received against lines: part then all moves the order; over-delivery and the raiser receiving only warn", async () => {
    const o = await sent({ lines: [line({ quantity: 10 }), { kind: "SERVICE", description: "Inspection", quantity: 1, unit_price_minor: 5000, due_date: "2999-01-01" }] });
    const recv = (who, body) => api(who, "POST", `/orders/${o.number}/receipts`, body);
    assert.equal((await recv("englead", { line: 1, lot_number: "L-NO", quantity: 0 })).status, 422);
    assert.equal((await recv("englead", { line: 7, lot_number: "L-NO", quantity: 1 })).status, 422);
    assert.equal((await recv("englead", { line: 2, lot_number: "L-SVC", quantity: 1 })).status, 422, "a service is not received into stock");
    const part = await recv("englead", { line: 1, lot_number: "L-1", quantity: 4 });
    assert.equal(part.status, 201, JSON.stringify(part.body));
    assert.equal(part.body.status, "PARTLY_RECEIVED");
    assert.equal(part.body.lines[0].received_quantity, 4);
    assert.equal(part.body.lines[0].schedules[0].received_quantity, 4);
    assert.ok(part.body.receipt_warnings.some((w) => /approved this order/.test(w)), "englead approved it");
    const own = await recv("designer", { line: 1, lot_number: "L-2", quantity: 8 });
    assert.equal(own.status, 201, "ten ordered, twelve received: allowed");
    assert.equal(own.body.status, "RECEIVED");
    assert.ok(own.body.receipt_warnings.some((w) => /12 received against 10 ordered/.test(w)));
    assert.ok(own.body.receipt_warnings.some((w) => /raised this order/.test(w)));
    const list = (await api("designer", "GET", `/orders/${o.number}/receipts`)).body.items;
    assert.deepEqual(list.map((r) => [r.line_no, r.quantity]), [[1, 4], [1, 8]]);
    const closed = await step("englead", o.number, "close");
    assert.equal(closed.status, 200, JSON.stringify(closed.body));
    assert.equal(closed.body.status, "CLOSED");
    assert.ok(closed.body.closed_at);
    assert.equal((await recv("englead", { line: 1, lot_number: "L-3", quantity: 1 })).status, 409, "a closed order takes nothing");
  });

  test("an order with no delivery date (made from a requisition) takes the date the vendor confirms as its delivery date", async () => {
    const o = await sent({ lines: [{ item: "PO-A", quantity: 10, unit_price_minor: 10000 }] });
    assert.deepEqual(o.lines[0].schedules, [], "no date was asked for");
    const ack = await api("designer", "POST", `/orders/${o.number}/acknowledge`, { confirmations: [{ line_no: 1, confirmed_date: "2999-03-03" }] });
    assert.equal(ack.status, 200, JSON.stringify(ack.body));
    assert.equal(ack.body.status, "ACKNOWLEDGED");
    assert.deepEqual(ack.body.lines[0].schedules.map((s) => [s.due_date, s.confirmed_date, s.quantity]), [["2999-03-03", "2999-03-03", 10]]);
    assert.equal(ack.body.events[1].details.confirmations[0].late, false);
    assert.equal((await api("designer", "POST", `/orders/${o.number}/acknowledge`, { confirmations: [{ line_no: 9, confirmed_date: "2999-03-03" }] })).status, 422, "an unknown line is still refused");
  });

  test("late, due this week, unacknowledged and open orders each have a view; a reminder is recorded", async () => {
    const lateOne = await sent({ lines: [line({ due_date: "2020-01-01" })] });
    const week = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
    const soon = await sent({ lines: [line({ due_date: week })] });
    const far = await sent({ lines: [line({ due_date: "2999-06-01" })] });
    await api("designer", "POST", `/orders/${far.number}/acknowledge`, { confirmations: [{ line_no: 1, confirmed_date: "2999-06-02" }] });
    const view = async (name) => (await api("designer", "GET", `/orders?view=${name}`)).body.items.map((i) => i.number);
    const late = await view("late");
    assert.ok(late.includes(lateOne.number) && !late.includes(soon.number) && !late.includes(far.number), String(late));
    const dueWeek = await view("due_week");
    assert.ok(dueWeek.includes(soon.number) && !dueWeek.includes(lateOne.number));
    const unack = await view("unacknowledged");
    assert.ok(unack.includes(lateOne.number) && unack.includes(soon.number) && !unack.includes(far.number));
    assert.ok((await view("open")).includes(far.number));
    assert.equal((await api("designer", "GET", "/orders?view=nonsense")).status, 422);
    assert.equal((await api("designer", "GET", `/orders?view=late`)).body.items.find((i) => i.number === lateOne.number).next_due, "2020-01-01");
    // a confirmed date that is in the future takes a late line out of the late view
    await api("designer", "POST", `/orders/${lateOne.number}/acknowledge`, { confirmations: [{ line_no: 1, confirmed_date: "2999-02-01" }] });
    assert.ok(!(await view("late")).includes(lateOne.number));
    const reminded = await api("designer", "POST", `/orders/${soon.number}/remind`, { note: "Please confirm" });
    assert.equal(reminded.status, 200, JSON.stringify(reminded.body));
    assert.equal(reminded.body.events.at(-1).kind, "REMINDER");
  });

  test("an amendment is a numbered revision: a small change applies at once, a large one waits for approval by someone else", async () => {
    const o = await sent({ lines: [line({ quantity: 100, unit_price_minor: 1000, due_date: "2999-01-10" })] });
    assert.equal(o.total_minor, 100000);
    assert.equal((await api("designer", "POST", `/orders/${o.number}/amend`, { reason: "x", lines: [{ line_no: 1, quantity: 105 }] })).status, 201, "5% is under the 10% threshold");
    const small = (await api("designer", "GET", `/orders/${o.number}`)).body;
    assert.equal(small.revision, 1);
    assert.equal(small.lines[0].quantity, 105);
    assert.equal(small.total_minor, 105000);
    assert.equal(small.revisions[0].state, "APPLIED");
    assert.equal((await api("designer", "POST", `/orders/${o.number}/amend`, { lines: [{ line_no: 1, quantity: 10 }] })).status, 422, "a reason is needed");
    assert.equal((await api("designer", "POST", `/orders/${o.number}/amend`, { reason: "Nothing", lines: [] })).status, 422);
    assert.equal((await api("designer", "POST", `/orders/${o.number}/amend`, { reason: "Bad line", lines: [{ line_no: 9, quantity: 1 }] })).status, 422);
    clearRules();
    await rule("Amendments", 100, [LEAD]);
    const big = await api("designer", "POST", `/orders/${o.number}/amend`, { reason: "Customer doubled the order", lines: [{ line_no: 1, quantity: 200, schedules: [{ due_date: "2999-02-01", quantity: 200 }] }] });
    assert.equal(big.status, 201, JSON.stringify(big.body));
    assert.equal(big.body.amendment.state, "PENDING");
    assert.equal(big.body.amendment.change_percent, 90.48);
    assert.equal(big.body.total_minor, 105000, "still the old total until approved");
    assert.equal((await api("designer", "POST", `/orders/${o.number}/amend`, { reason: "Again", lines: [{ line_no: 1, quantity: 3 }] })).status, 409, "one at a time");
    const own = await api("designer", "POST", `/orders/${o.number}/revisions/2/decide`, { decision: "approve" });
    assert.equal(own.status, 409, JSON.stringify(own.body));
    assert.match(own.body.error, /asked for/);
    assert.equal((await api("custadmin", "POST", `/orders/${o.number}/revisions/2/decide`, { decision: "approve" })).status, 409, "wrong role");
    const inbox = (await api("englead", "GET", "/orders/approvals")).body.items;
    assert.ok(inbox.some((i) => i.number === o.number && i.revision_no === 2));
    const applied = await api("englead", "POST", `/orders/${o.number}/revisions/2/decide`, { decision: "approve" });
    assert.equal(applied.status, 200, JSON.stringify(applied.body));
    assert.equal(applied.body.revision, 2);
    assert.equal(applied.body.total_minor, 200000);
    assert.deepEqual(applied.body.lines[0].schedules.map((s) => [s.due_date, s.quantity]), [["2999-02-01", 200]]);
    assert.deepEqual(applied.body.revisions.map((r) => [r.revision_no, r.state]), [[1, "APPLIED"], [2, "APPLIED"]]);
    assert.equal(applied.body.revisions[1].before["1"].quantity, 105, "the earlier values stay readable");
    // a rejected amendment changes nothing
    const nope = await api("designer", "POST", `/orders/${o.number}/amend`, { reason: "Halve it", lines: [{ line_no: 1, quantity: 100 }] });
    assert.equal(nope.body.amendment.state, "PENDING");
    assert.equal((await api("englead", "POST", `/orders/${o.number}/revisions/3/decide`, { decision: "reject" })).status, 422, "a reason is needed");
    const rejected = await api("englead", "POST", `/orders/${o.number}/revisions/3/decide`, { decision: "reject", reason: "Not agreed with the vendor" });
    assert.equal(rejected.status, 200);
    assert.equal(rejected.body.total_minor, 200000);
    assert.equal(rejected.body.revisions[2].state, "REJECTED");
    // a draft is edited, not amended
    const draft = await make();
    assert.equal((await api("designer", "POST", `/orders/${draft.number}/amend`, { reason: "x", lines: [{ line_no: 1, quantity: 2 }] })).status, 409);
  });

  test("an approved requisition becomes an order and is marked ordered; an unapproved one is refused", async () => {
    clearRules();
    await api("designer", "POST", "/approval-rules", { name: "Req", priority: 100, stages: [{ role: LEAD, label: "Lead" }] });
    const r = await api("designer", "POST", "/requisitions", { title: "Parts", lines: [{ kind: "ITEM", item: "PO-C", quantity: 6, price_minor: 2500, suggested_vendor: "PO-V1" }, { kind: "SERVICE", description: "Plating", quantity: 1, price_minor: 40000, suggested_vendor: "PO-V1" }], need_by: "2999-05-01" });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal((await api("designer", "POST", "/orders/from-requisition", { requisition: r.body.number })).status, 409, "not approved");
    assert.equal((await api("designer", "POST", `/requisitions/${r.body.number}/steps/submit`, {})).status, 200);
    assert.equal((await api("englead", "POST", `/requisitions/${r.body.number}/decide`, { decision: "approve" })).status, 200);
    const o = await api("designer", "POST", "/orders/from-requisition", { requisition: r.body.number });
    assert.equal(o.status, 201, JSON.stringify(o.body));
    assert.equal(o.body.source_kind, "REQUISITION");
    assert.equal(o.body.source_ref, r.body.number);
    assert.deepEqual(o.body.lines.map((l) => [l.item_number, l.quantity, l.unit_price_minor, l.kind]), [["PO-C", 6, 2500, "ITEM"], [null, 1, 40000, "SERVICE"]]);
    assert.equal(o.body.lines[0].schedules[0].due_date, "2999-05-01", "the need-by date becomes the delivery date");
    assert.equal(o.body.lines[0].requisition_line_id, r.body.lines[0].id);
    const after = (await api("designer", "GET", `/requisitions/${r.body.number}`)).body;
    assert.equal(after.status_kind, "done");
    assert.equal(after.consolidated_into, o.body.number);
  });

  test("an award's agreement becomes an order at the awarded prices", async () => {
    const created = await api("designer", "POST", "/sourcing", { title: "Award to PO", scope: "Parts", lines: [{ item: "PO-A", quantity: 30 }, { item: "PO-B", quantity: 5 }] });
    const n = created.body.number;
    for (const code of ["PO-V1", "PO-V2"]) await api("designer", "POST", `/sourcing/${n}/bidders`, { vendor: code });
    await api("designer", "PATCH", `/sourcing/${n}`, { bids_due: "2999-12-31T10:00:00Z" });
    await api("designer", "POST", `/sourcing/${n}/issue`);
    await api("designer", "POST", `/sourcing/${n}/bids`, { vendor: "PO-V1", lines: [{ item: "PO-A", unit_price: 12.5 }, { item: "PO-B", unit_price: 40 }] });
    await api("designer", "POST", `/sourcing/${n}/bids`, { vendor: "PO-V2", lines: [{ item: "PO-A", unit_price: 14 }, { item: "PO-B", unit_price: 45 }] });
    await api("designer", "POST", `/sourcing/${n}/close-bidding`);
    for (const code of ["PO-V1", "PO-V2"]) {
      await api("designer", "POST", `/sourcing/${n}/technical-review`, { vendor: code, acceptable: true, score: 80 });
      await api("designer", "POST", `/sourcing/${n}/commercial-review`, { vendor: code, note: "ok" });
    }
    await api("designer", "POST", `/sourcing/${n}/recommend`, { vendor: "PO-V1", recommendation: "Cheapest" });
    assert.equal((await api("englead", "POST", `/sourcing/${n}/approve`, { note: "ok" })).status, 200);
    const award = await api("designer", "POST", `/sourcing/${n}/award`, { terms: "Net 30" });
    assert.equal(award.status, 201, JSON.stringify(award.body));
    const o = await api("designer", "POST", "/orders/from-agreement", { agreement: award.body.agreement.number, due_date: "2999-07-01" });
    assert.equal(o.status, 201, JSON.stringify(o.body));
    assert.equal(o.body.source_kind, "AWARD");
    assert.equal(o.body.vendor_code, "PO-V1");
    assert.deepEqual(o.body.lines.map((l) => [l.item_number, l.quantity, l.unit_price_minor, l.price_source]), [["PO-A", 30, 1250, "AWARD"], ["PO-B", 5, 4000, "AWARD"]]);
    assert.equal(o.body.subtotal_minor, 57500);
    await api("designer", "POST", `/purchase-agreements/${award.body.agreement.number}/send`);
    await api("designer", "POST", `/purchase-agreements/${award.body.agreement.number}/cancel`, { reason: "Changed our mind" });
    assert.equal((await api("designer", "POST", "/orders/from-agreement", { agreement: award.body.agreement.number })).status, 409, "a cancelled agreement is not ordered");
  });

  test("the ERP's orders are imported once per reference, are read-only here, and are received like any other", async () => {
    const body = (extra = {}) => ({ erp_reference: "4500012345", vendor: "PO-V2", currency: "INR", ship_to: "Plant 1", lines: [{ item: "PO-A", quantity: 10, unit_price_minor: 5000, due_date: "2999-04-01" }, { item: "PO-B", quantity: 4, unit_price_minor: 7000, due_date: "2999-04-05", tax_code: "GST18" }], ...extra });
    const first = await api("designer", "POST", "/orders/import", body());
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal(first.body.mode, "ERP");
    assert.equal(first.body.source_kind, "ERP");
    assert.equal(first.body.erp_reference, "4500012345");
    assert.equal(first.body.status, "SENT");
    assert.equal(first.body.total_minor, 50000 + 28000 + 5040);
    const again = await api("designer", "POST", "/orders/import", body({ lines: [{ item: "PO-A", quantity: 12, unit_price_minor: 5000, due_date: "2999-04-02" }, { item: "PO-B", quantity: 4, unit_price_minor: 7000, due_date: "2999-04-05" }] }));
    assert.equal(again.status, 201);
    assert.equal(again.body.number, first.body.number, "the same ERP reference is the same order");
    assert.equal(again.body.revision, 1);
    assert.equal(again.body.lines[0].quantity, 12);
    assert.equal(queryAll(h.db, "SELECT id FROM proc_orders WHERE erp_reference = '4500012345'").length, 1);
    // read-only here
    assert.equal((await api("designer", "PATCH", `/orders/${first.body.number}`, { notes: "mine" })).status, 409);
    assert.equal((await api("designer", "POST", `/orders/${first.body.number}/amend`, { reason: "x", lines: [{ line_no: 1, quantity: 1 }] })).status, 409);
    assert.equal((await step("designer", first.body.number, "submit")).status, 409);
    // received here, and the ERP's later update keeps the receipt
    const got = await api("englead", "POST", `/orders/${first.body.number}/receipts`, { line: 1, lot_number: "ERP-1", quantity: 12 });
    assert.equal(got.status, 201, JSON.stringify(got.body));
    assert.equal(got.body.lines[0].received_quantity, 12);
    const moved = await api("designer", "POST", "/orders/import", body({ lines: [{ item: "PO-A", quantity: 12, unit_price_minor: 5100, due_date: "2999-04-09" }] }));
    assert.equal(moved.status, 201, JSON.stringify(moved.body));
    assert.equal(moved.body.lines[0].received_quantity, 12);
    assert.equal(moved.body.lines.length, 1, "line 2 had no receipts, so the ERP could drop it");
    const lessThanReceived = await api("designer", "POST", "/orders/import", body({ lines: [{ item: "PO-A", quantity: 5, unit_price_minor: 5100, due_date: "2999-04-09" }] }));
    assert.equal(lessThanReceived.status, 409, "the ERP cannot say 5 when 12 have arrived");
    assert.equal((await api("designer", "POST", "/orders/import", { vendor: "PO-V2", lines: [{ item: "PO-A", quantity: 1 }] })).status, 422, "a reference is needed");
    // in ERP mode a PO made here only warns that it may be a duplicate
    assert.equal((await api("designer", "PATCH", "/settings", { order_mode: "ERP" })).status, 200);
    const dup = await make();
    assert.ok(dup.warnings.some((w) => /ERP is set to issue purchase orders/.test(w)));
    assert.equal((await api("designer", "PATCH", "/settings", { order_mode: "PLATFORM" })).status, 200);
  });

  test("warnings are shown for a vendor that is not in good standing, and settings and workflows are the customer's", async () => {
    assert.equal((await api("designer", "POST", "/vendors", { code: "PO-NEW", name: "Candidate" })).status, 201);
    const o = await make({ vendor: "PO-NEW" });
    assert.ok(o.warnings.some((w) => /PO-NEW is candidate, not qualified/.test(w)), "ordering from an unqualified vendor is allowed, with a warning");
    assert.equal((await api("designer", "PATCH", "/settings", { order_revision_threshold_percent: -1 })).status, 422);
    assert.equal((await api("designer", "PATCH", "/settings", { order_revision_threshold_percent: 25 })).body.order_revision_threshold_percent, 25);
    await api("designer", "PATCH", "/settings", { order_revision_threshold_percent: 10 });
    const vocab = (await api("designer", "GET", "/workflows/vocabulary")).body.record_kinds;
    assert.deepEqual([...vocab].sort(), ["purchase_order", "requisition"]);
    const wf = (await api("designer", "GET", "/workflows/purchase_order")).body;
    assert.ok(wf.published.statuses.some((s) => s.code === "PARTLY_RECEIVED"));
    assert.equal((await api("designer", "GET", "/workflows/nonsense")).status, 404);
    const bad = { ...wf.template, steps: wf.template.steps.filter((t) => t.verb !== "approve") };
    await api("designer", "PUT", "/workflows/purchase_order", bad);
    assert.equal((await api("designer", "POST", "/workflows/purchase_order/publish", {})).status, 400, "an order workflow needs its approve step");
    assert.equal((await api("designer", "PUT", "/workflows/purchase_order", wf.template)).status, 200);
    assert.equal((await api("designer", "POST", "/workflows/purchase_order/publish", {})).status, 200);
  });

  test("department rules and permissions apply to orders", async () => {
    const o = await make();
    assert.equal((await api("mfg", "GET", `/orders/${o.number}`)).status, 404, "the manufacturing department does not see engineering's order");
    assert.equal((await api("nobody", "GET", "/orders")).status, 403);
    assert.equal((await api("englead", "GET", `/orders/${o.number}`)).status, 200, "the engineering lead reaches the design department");
    const mine = (await api("designer", "GET", "/orders?mine=1")).body.items.map((i) => i.number);
    assert.ok(mine.includes(o.number));
    assert.ok((await api("designer", "GET", `/orders?q=${o.number}`)).body.items.length === 1);
    const types = queryAll(h.db, "SELECT code FROM event_registry WHERE code LIKE 'ProcOrder%' ORDER BY code").map((r) => r.code);
    assert.deepEqual(types, ["ProcOrderAcknowledged", "ProcOrderApproved", "ProcOrderChanged", "ProcOrderImported", "ProcOrderReceived", "ProcOrderStepTaken"]);
    assert.ok(queryOne(h.db, "SELECT COUNT(*) AS c FROM proc_approvals WHERE record_kind = 'purchase_order'").c > 0, "every step is in the history");
  });
});
