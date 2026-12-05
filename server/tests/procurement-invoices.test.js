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
  "iam.procurement.invoices": ALL,
  "iam.procurement.invoice-site": ["read", "update"],
  "iam.mes-core.inventory": ALL,
  "iam.mes-core.identities": ALL,
  "iam.mes-core.tracking": ["read", "update"],
  "iam.pdm.items": ["read"],
};

describe("Procurement phase 7: invoices, the plant, the three-way match and payment proposals", () => {
  let h;
  let LEAD;
  let dueDate;
  const api = (who, method, path, body) => h.api(who, method, `/api/v1/procurement${path}`, body);
  const item = (number) => Number(run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, ?, ?, 'PART', 'RELEASED')", [h.tenant, h.DESIGN, number, number]).lastInsertId);
  let lots = 0;
  /** An order for one item, approved, sent and received in full (or the quantity given). */
  const received = async (itemNumber, quantity, { price = 1000, receivedQty = quantity, extra = {}, who = "englead" } = {}) => {
    run(h.db, "DELETE FROM proc_approval_rules WHERE tenant_id = ? AND record_kind = 'purchase_order'", [h.tenant]);
    assert.equal((await api("designer", "POST", "/approval-rules", { record_kind: "purchase_order", name: "One", priority: 100, stages: [{ role: LEAD, label: "Lead" }] })).status, 201);
    const made = await api("designer", "POST", "/orders", { vendor: "IV-V1", lines: [{ item: itemNumber, quantity, unit_price_minor: price, due_date: "2999-01-01", tax_code: "GST18" }], ...extra });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal((await api("designer", "POST", `/orders/${made.body.number}/steps/submit`, {})).status, 200);
    assert.equal((await api("englead", "POST", `/orders/${made.body.number}/decide`, { decision: "approve" })).status, 200);
    assert.equal((await api("englead", "POST", `/orders/${made.body.number}/steps/send`, {})).status, 200);
    if (receivedQty > 0) {
      lots += 1;
      const got = await api(who, "POST", `/orders/${made.body.number}/receipts`, { line: 1, quantity: receivedQty, lot_number: `IV-L${lots}`, location: "IV-STORES" });
      assert.equal(got.status, 201, JSON.stringify(got.body));
    }
    return made.body;
  };
  const lineOf = (order, quantity, extra = {}) => ({ order: order.number, line: 1, quantity, ...extra });
  const capture = (who, body) => api(who, "POST", "/invoices", { vendor: "IV-V1", invoice_date: "2026-12-01", ...body });

  before(async () => {
    h = await startAccessHarness({ prefix: "prociv", grants: GRANTS, supervisorGrants: { "iam.procurement.vendor-approval": ["execute"] } });
    const lead = roles.createRole(h.db, { code: "prociv.lead", name: "Lead", description: "" }, null, null);
    LEAD = "prociv.lead";
    for (const row of queryAll(h.db, "SELECT p.id FROM permissions p JOIN resources r ON r.id = p.resource_id WHERE r.code IN ('iam.procurement.order-approval', 'iam.procurement.orders') AND p.action = 'execute'")) {
      run(h.db, "INSERT INTO role_permissions (role_id, permission_id, effect, organization_id) VALUES (?, ?, 'allow', 0)", [lead.id, row.id]);
    }
    roles.assignUserRole(h.db, h.people.englead.id, lead.id, h.ENG, null, null);
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/procurement`, { enabled: true, source: "contract" })).status, 200);
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    for (const n of ["IV-A", "IV-B", "IV-C", "IV-D", "IV-E", "IV-F", "IV-G", "IV-H"]) {
      item(n);
      assert.equal((await h.api("designer", "PUT", `/api/v1/mes-core/items/${n}/tracking`, { mode: "LOT", stock_controlled: true })).status, 200);
    }
    assert.equal((await h.api("designer", "POST", "/api/v1/mes-core/stock/locations", { code: "IV-STORES", name: "Stores" })).status, 201);
    assert.equal((await api("designer", "POST", "/vendors", { code: "IV-V1", name: "Vendor One" })).status, 201);
    assert.equal((await api("englead", "POST", "/vendors/IV-V1/status", { status: "QUALIFIED" })).status, 200);
    assert.equal((await api("designer", "PATCH", "/vendors/IV-V1/profile", { country: "IN", tax_id: "27ABCDE1234F1Z5", pan: "ABCDE1234F", currency: "INR" })).status, 200);
    const profile = await api("designer", "POST", "/tax-profiles", { code: "GST", name: "India GST", country: "IN" });
    assert.equal((await api("designer", "POST", `/tax-profiles/${profile.body.id}/codes`, { code: "GST18", name: "GST 18%", rate_percent: 18, split: "CGST_SGST", hsn_sac: "8482" })).status, 201);
    dueDate = "2026-12-20";
  });
  after(() => h?.close());

  test("an invoice is captured against received orders, with the GST breakdown, and routed to finance and to the plant", async () => {
    const o = await received("IV-A", 10, { price: 10050 });
    const inv = await capture("designer", { vendor_invoice_number: "VI-1001", due_date: dueDate, stated_total_minor: 118590, e_invoice_ref: "IRN-9f3a", tds_section: "194C", tds_minor: 1005, lines: [lineOf(o, 10)] });
    assert.equal(inv.status, 201, JSON.stringify(inv.body));
    assert.match(inv.body.number, /^INV-\d{6}$/);
    assert.equal(inv.body.status, "ROUTED");
    assert.equal(inv.body.site_status, "PENDING");
    assert.deepEqual([inv.body.subtotal_minor, inv.body.tax_minor, inv.body.total_minor], [100500, 18090, 118590]);
    assert.deepEqual(inv.body.tax.map((t) => [t.code, t.cgst_minor, t.sgst_minor, t.igst_minor]), [["GST18", 9045, 9045, 0]], "the halves add up to the whole");
    assert.equal(inv.body.vendor_tax_id, "27ABCDE1234F1Z5");
    assert.equal(inv.body.e_invoice_ref, "IRN-9f3a");
    assert.deepEqual([inv.body.tds_section, inv.body.tds_minor], ["194C", 1005]);
    assert.equal(inv.body.match_status, "MATCHED");
    assert.equal(inv.body.hold, false);
    assert.equal(inv.body.receiving_site_id, h.DESIGN);
    assert.deepEqual(inv.body.history.map((n) => n.kind), ["ROUTED", "MATCH"]);
    const types = queryAll(h.db, "SELECT code FROM event_registry WHERE code LIKE 'ProcInvoice%' ORDER BY code").map((r) => r.code);
    assert.deepEqual(types, ["ProcInvoiceChanged", "ProcInvoiceHandedOff", "ProcInvoicePaid", "ProcInvoiceRouted"]);
    // integrity
    assert.equal((await capture("designer", { vendor_invoice_number: "VI-1001", lines: [lineOf(o, 10)] })).status, 409, "the same vendor invoice is booked once");
    assert.equal((await capture("designer", { vendor_invoice_number: "VI-1002", lines: [{ order: o.number, line: 9, quantity: 1 }] })).status, 422);
    assert.equal((await capture("designer", { vendor_invoice_number: "VI-1003", lines: [] })).status, 422);
    assert.equal((await capture("designer", { vendor_invoice_number: "", lines: [lineOf(o, 1)] })).status, 422);
    assert.equal((await capture("designer", { vendor_invoice_number: "VI-1004", lines: [{ order: "PO-999999", line: 1, quantity: 1 }] })).status, 422);
    assert.equal((await capture("designer", { vendor_invoice_number: "VI-1005", currency: "rupees", lines: [lineOf(o, 1)] })).status, 422);
    // the vendor's own total differing only warns
    const warned = await capture("designer", { vendor_invoice_number: "VI-1006", stated_total_minor: 100, lines: [lineOf(o, 1)] });
    assert.equal(warned.status, 201);
    assert.ok(warned.body.warnings.some((w) => /The vendor's total 1 differs from the lines'/.test(w)));
    assert.equal((await api("designer", "GET", `/invoices/${inv.body.number}`)).body.lines[0].order, o.number);
  });

  test("the three-way match compares price and quantity with the order and with what was received, and a difference puts the invoice on hold, not out of reach", async () => {
    const o = await received("IV-B", 10, { price: 1000, receivedQty: 6 });
    const dear = await capture("designer", { vendor_invoice_number: "VI-2001", lines: [lineOf(o, 6, { unit_price_minor: 1100 })] });
    assert.equal(dear.status, 201, JSON.stringify(dear.body));
    assert.equal(dear.body.match_status, "MISMATCH");
    assert.match(dear.body.match[0].issue, /price 11 against 10 ordered \(10%, the limit is 2%\)/);
    assert.equal(dear.body.hold, true);
    assert.equal(dear.body.hold_reason, "Three-way match differences");
    const more = await capture("designer", { vendor_invoice_number: "VI-2002", lines: [lineOf(o, 4)] });
    assert.match(more.body.match.map((m) => m.issue).join(" | "), /10 invoiced in all, but only 6 received/, "the first invoice of 6 counts too");
    assert.equal((await api("designer", "GET", "/invoices?view=mismatch")).body.items.filter((i) => [dear.body.number, more.body.number].includes(i.number)).length, 2);
    // the goods arrive; matching again clears the match hold of the second invoice
    assert.equal((await api("englead", "POST", `/orders/${o.number}/receipts`, { line: 1, quantity: 4, lot_number: "IV-LX", location: "IV-STORES" })).status, 201);
    const again = await api("designer", "POST", `/invoices/${more.body.number}/match`, {});
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.match_status, "MATCHED");
    assert.equal(again.body.hold, false, "the hold that the match put on is lifted with it");
    // earlier invoices of the same line count: 10 already invoiced, 3 more is 13 of 10 ordered
    const over = await capture("designer", { vendor_invoice_number: "VI-2003", lines: [lineOf(o, 3)] });
    assert.match(over.body.match.map((m) => m.issue).join(" | "), /13 invoiced in all, more than the 10 ordered/);
    // waiving needs a reason and keeps the invoice clear of the match hold
    assert.equal((await api("designer", "POST", `/invoices/${dear.body.number}/match/waive`, {})).status, 422);
    assert.equal((await api("designer", "POST", `/invoices/${again.body.number}/match/waive`, { reason: "nothing to waive" })).status, 409);
    const waived = await api("designer", "POST", `/invoices/${dear.body.number}/match/waive`, { reason: "Vendor price list changed in November, agreed by phone" });
    assert.equal(waived.body.match_status, "WAIVED");
    assert.equal(waived.body.hold, false);
    assert.equal((await api("designer", "POST", `/invoices/${dear.body.number}/match`, {})).body.match_status, "WAIVED", "matching again keeps the waiver while the differences stand");
    // a price within the limit passes
    const o2 = await received("IV-C", 10, { price: 1000 });
    const near = await capture("designer", { vendor_invoice_number: "VI-2004", lines: [lineOf(o2, 10, { unit_price_minor: 1015 })] });
    assert.equal(near.body.match_status, "MATCHED", "1.5% is inside the 2% limit");
    assert.equal((await api("designer", "PATCH", "/settings", { match_price_percent: 1 })).body.match_price_percent, 1);
    assert.equal((await api("designer", "POST", `/invoices/${near.body.number}/match`, {})).body.match_status, "MISMATCH");
    assert.equal((await api("designer", "PATCH", "/settings", { match_price_percent: 2, match_quantity_percent: -1 })).status, 422);
    await api("designer", "PATCH", "/settings", { match_price_percent: 2 });
  });

  test("the plant sees the invoices of its own receipts, confirms or disputes them, and a dispute holds the invoice until finance resolves it", async () => {
    const o = await received("IV-D", 10, { extra: { ship_to_organization_id: h.MFG } });
    const inv = await capture("designer", { vendor_invoice_number: "VI-3001", lines: [lineOf(o, 10)] });
    assert.equal(inv.status, 201, JSON.stringify(inv.body));
    assert.equal(inv.body.receiving_site_id, h.MFG);
    const mineSite = (await api("mfg", "GET", "/site-invoices")).body.items.map((i) => i.number);
    assert.ok(mineSite.includes(inv.body.number), "the plant that received the goods sees it");
    assert.ok(!(await api("designer", "GET", "/site-invoices")).body.items.some((i) => i.number === inv.body.number), "another department does not see it as its plant's invoice");
    assert.equal((await api("mfg", "GET", `/invoices/${inv.body.number}`)).status, 404, "and the plant is not finance: the finance record is owned by the ordering department");
    assert.equal((await api("mfg", "GET", `/site-invoices/${inv.body.number}`)).status, 200);
    // comments and disputes
    const act = (body) => api("mfg", "POST", `/site-invoices/${inv.body.number}/action`, body);
    assert.equal((await act({ action: "DISPUTE" })).status, 422, "a dispute needs a reason");
    assert.equal((await act({ action: "NOPE" })).status, 422);
    assert.equal((await act({ action: "COMMENT", note: "Pallet 2 was short by two boxes" })).status, 200);
    const disputed = await act({ action: "DISPUTE", note: "Two boxes missing on the delivery note" });
    assert.equal(disputed.status, 200, JSON.stringify(disputed.body));
    assert.equal(disputed.body.site_status, "DISPUTED");
    const fin = (await api("designer", "GET", `/invoices/${inv.body.number}`)).body;
    assert.equal(fin.hold, true);
    assert.match(fin.hold_reason, /^Disputed by the plant: Two boxes missing/);
    assert.deepEqual(fin.history.map((n) => n.kind), ["ROUTED", "MATCH", "COMMENT", "DISPUTE"]);
    assert.equal((await api("designer", "POST", `/invoices/${inv.body.number}/resolve`, {})).status, 422);
    const resolved = await api("designer", "POST", `/invoices/${inv.body.number}/resolve`, { note: "Vendor credited two boxes; invoice corrected by phone" });
    assert.equal(resolved.body.site_status, "RESOLVED");
    assert.equal(resolved.body.hold, false);
    assert.equal((await api("designer", "POST", `/invoices/${inv.body.number}/resolve`, { note: "again" })).status, 409);
    const confirmed = await act({ action: "CONFIRM" });
    assert.equal(confirmed.body.site_status, "CONFIRMED");
    // amounts: shown to the plant unless the customer says otherwise
    assert.equal((await api("mfg", "GET", `/site-invoices/${inv.body.number}`)).body.total_minor, 11800);
    assert.equal((await api("designer", "PATCH", "/settings", { site_sees_amounts: false })).status, 200);
    const hidden = (await api("mfg", "GET", `/site-invoices/${inv.body.number}`)).body;
    assert.equal(hidden.total_minor, null);
    assert.equal(hidden.lines[0].unit_price_minor, null);
    assert.equal(hidden.lines[0].quantity, 10, "quantities stay");
    assert.equal((await api("designer", "GET", `/invoices/${inv.body.number}`)).body.total_minor, 11800, "finance still sees them");
    await api("designer", "PATCH", "/settings", { site_sees_amounts: true });
    assert.equal((await api("nobody", "GET", "/site-invoices")).status, 403);
  });

  test("hold, release, hand-off to finance with the order and receipts, and the finance system's report that it was paid", async () => {
    const o = await received("IV-E", 10);
    const inv = await capture("designer", { vendor_invoice_number: "VI-4001", due_date: dueDate, lines: [lineOf(o, 10)] });
    const n = inv.body.number;
    assert.equal((await api("designer", "POST", `/invoices/${n}/release`, { note: "x" })).status, 409, "not on hold");
    assert.equal((await api("designer", "POST", `/invoices/${n}/hold`, {})).status, 422, "a reason");
    assert.equal((await api("designer", "POST", `/invoices/${n}/hold`, { reason: "Waiting for the certificate" })).body.hold, true);
    const handed = await api("designer", "POST", `/invoices/${n}/hand-off`, {});
    assert.equal(handed.status, 200, JSON.stringify(handed.body));
    assert.equal(handed.body.status, "HANDED_OFF");
    assert.ok(handed.body.hand_off_warnings.some((w) => /On hold: Waiting for the certificate/.test(w)), "finance is told, nothing is refused");
    assert.ok(handed.body.hand_off_warnings.some((w) => /plant has not confirmed/.test(w)));
    assert.equal((await api("designer", "POST", `/invoices/${n}/hand-off`, {})).status, 409);
    const rel = await api("designer", "POST", `/invoices/${n}/release`, { note: "Certificate arrived" });
    assert.equal(rel.status, 200);
    assert.equal(rel.body.hold, false);
    assert.equal((await api("designer", "POST", `/invoices/${n}/paid`, {})).status, 422, "the payment reference");
    const paid = await api("designer", "POST", `/invoices/${n}/paid`, { payment_reference: "UTR-5521", finance_reference: "FI-100045", paid_on: "2026-12-04" });
    assert.equal(paid.status, 200, JSON.stringify(paid.body));
    assert.equal(paid.body.status, "PAID");
    assert.equal(paid.body.finance_reference, "FI-100045");
    assert.equal((await api("designer", "POST", `/invoices/${n}/cancel`, { reason: "x y z" })).status, 409, "paid is final");
    // an invoice still routed cannot be reported paid; a cancelled one frees its vendor number
    const o2 = await received("IV-F", 5);
    const inv2 = await capture("designer", { vendor_invoice_number: "VI-4002", lines: [lineOf(o2, 5)] });
    assert.equal((await api("designer", "POST", `/invoices/${inv2.body.number}/paid`, { payment_reference: "x" })).status, 409);
    assert.equal((await api("designer", "POST", `/invoices/${inv2.body.number}/cancel`, {})).status, 422);
    assert.equal((await api("designer", "POST", `/invoices/${inv2.body.number}/cancel`, { reason: "Entered against the wrong order" })).body.status, "CANCELLED");
    const again = await capture("designer", { vendor_invoice_number: "VI-4002", lines: [lineOf(o2, 5)] });
    assert.equal(again.status, 201, "the cancelled invoice's number can be entered again");
  });

  test("a person who received the goods entering the invoice is recorded, not refused", async () => {
    const o = await received("IV-G", 4, { who: "designer" });
    const inv = await capture("designer", { vendor_invoice_number: "VI-5001", lines: [lineOf(o, 4)] });
    assert.equal(inv.status, 201);
    assert.ok(inv.body.warnings.some((w) => /person who received goods/.test(w)));
    const handed = await api("designer", "POST", `/invoices/${inv.body.number}/hand-off`, {});
    assert.ok(handed.body.hand_off_warnings.some((w) => /person who received goods/.test(w)));
  });

  test("a payment proposal lists what is due and clean, leaves out the rest with the reasons, never repeats an invoice, and exports a file", async () => {
    const make = async (num, qty, extra = {}, lineExtra = {}) => {
      const o = await received("IV-H", qty, { price: 1000 });
      const inv = await capture("designer", { vendor_invoice_number: num, due_date: "2026-12-10", ...extra, lines: [lineOf(o, qty, lineExtra)] });
      assert.equal(inv.status, 201, JSON.stringify(inv.body));
      return inv.body;
    };
    const good = await make("PP-1", 10, { tds_minor: 500 });
    const late = await make("PP-2", 10, { due_date: "2027-03-01" });
    const held = await make("PP-3", 10);
    const bad = await make("PP-4", 10, {}, { unit_price_minor: 2000 });
    const unmatched = await make("PP-5", 10);
    for (const i of [good, late, held, bad]) assert.equal((await api("designer", "POST", `/invoices/${i.number}/hand-off`, {})).status, 200);
    await api("designer", "POST", `/invoices/${held.number}/hold`, { reason: "Disputed with the vendor" });
    assert.equal(good.match_status, "MATCHED");
    assert.equal(bad.match_status, "MISMATCH");
    const made = await api("designer", "POST", "/payment-proposals", { due_by: "2026-12-31" });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.match(made.body.number, /^PAY-\d{6}$/);
    const lines = made.body.lines.map((l) => [l.invoice, l.amount_minor]);
    assert.ok(lines.some(([n, a]) => n === good.number && a === 11800 - 500), "the amount is the total less the tax deducted at source");
    for (const i of [late, held, bad, unmatched]) assert.ok(!made.body.lines.some((l) => l.invoice === i.number), `${i.number} is not proposed`);
    const why = Object.fromEntries(made.body.excluded.map((e) => [e.invoice, e.reasons.join(" | ")]));
    assert.match(why[late.number], /due 2027-03-01, after 2026-12-31/);
    assert.match(why[held.number], /on hold: Disputed with the vendor/);
    assert.match(why[bad.number], /the three-way match found differences/);
    assert.equal(why[unmatched.number], undefined, "an invoice not yet handed to finance is not even considered");
    const exported = await api("designer", "POST", `/payment-proposals/${made.body.number}/export`, {});
    assert.equal(exported.status, 200);
    assert.equal(exported.body.status, "EXPORTED");
    assert.match(exported.body.csv, /^proposal,invoice,vendor,vendor_invoice_number,due_date,currency,amount\n/);
    assert.ok(exported.body.csv.includes(`"${good.number}","IV-V1","PP-1","2026-12-10","INR","113.00"`));
    // the same invoice is never proposed twice, and nothing to propose is said
    const second = await api("designer", "POST", "/payment-proposals", { due_by: "2026-12-31" });
    assert.equal(second.status, 422, JSON.stringify(second.body));
    assert.ok(second.body.details.excluded.some((e) => e.invoice === good.number && /already in a payment proposal/.test(e.reasons.join(" "))));
    // releasing the held one brings it into the next proposal
    await api("designer", "POST", `/invoices/${held.number}/release`, { note: "Settled" });
    const third = await api("designer", "POST", "/payment-proposals", { due_by: "2026-12-31" });
    assert.deepEqual(third.body.lines.map((l) => l.invoice), [held.number]);
    assert.equal((await api("designer", "GET", "/payment-proposals")).body.items.length, 2);
  });

  test("goods received and not yet invoiced are valued at the order price, per vendor", async () => {
    const o = await received("IV-A", 20, { price: 500, receivedQty: 20 });
    const before = (await api("designer", "GET", "/invoices/received-not-invoiced")).body;
    const mine = before.lines.find((l) => l.order === o.number);
    assert.deepEqual([mine.received, mine.invoiced, mine.open, mine.value_minor], [20, 0, 20, 10000]);
    await capture("designer", { vendor_invoice_number: "GR-1", lines: [lineOf(o, 12)] });
    const after = (await api("designer", "GET", "/invoices/received-not-invoiced")).body.lines.find((l) => l.order === o.number);
    assert.deepEqual([after.invoiced, after.open, after.value_minor], [12, 8, 4000]);
    const totals = (await api("designer", "GET", "/invoices/received-not-invoiced")).body.by_vendor.find((t) => t.vendor === "IV-V1");
    assert.ok(totals.value_minor >= 4000);
    assert.equal((await api("designer", "GET", "/invoices/received-not-invoiced?as_of=nonsense")).status, 422);
    assert.equal((await api("nobody", "GET", "/invoices")).status, 403);
    assert.equal((await api("nobody", "GET", "/payment-proposals")).status, 403);
  });

  test("resolving a plant dispute does not lift the hold of a match difference that still stands", async () => {
    const o = await received("IV-A", 10, { price: 1000 });
    const inv = await capture("designer", { vendor_invoice_number: "VI-6001", lines: [lineOf(o, 10, { unit_price_minor: 1500 })] });
    assert.equal(inv.body.match_status, "MISMATCH");
    const n = inv.body.number;
    assert.equal((await api("designer", "POST", `/site-invoices/${n}/action`, { action: "DISPUTE", note: "Price is not what we agreed" })).status, 200);
    assert.match((await api("designer", "GET", `/invoices/${n}`)).body.hold_reason, /^Disputed by the plant/);
    const resolved = await api("designer", "POST", `/invoices/${n}/resolve`, { note: "Vendor will credit the difference" });
    assert.equal(resolved.body.site_status, "RESOLVED");
    assert.equal(resolved.body.hold, true, "the price difference is still there");
    assert.equal(resolved.body.hold_reason, "Three-way match differences");
    const waived = await api("designer", "POST", `/invoices/${n}/match/waive`, { reason: "Credit note agreed" });
    assert.equal(waived.body.hold, false);
  });
});
