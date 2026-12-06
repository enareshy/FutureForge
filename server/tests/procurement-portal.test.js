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
  "iam.procurement.vendor-portal": ALL,
  "iam.procurement.sourcing": ALL,
  "iam.procurement.agreements": ALL,
  "iam.procurement.orders": [...ALL, "execute"],
  "iam.procurement.order-approval": ["execute"],
  "iam.procurement.receipts": ["read", "update", "execute"],
  "iam.procurement.invoices": ALL,
  "iam.mes-core.overview": ["read"],
  "iam.mes-core.factory": ALL,
  "iam.mes-core.inventory": ALL,
  "iam.mes-core.identities": ALL,
  "iam.mes-core.tracking": ["read", "update"],
  "iam.pdm.items": ["read"],
};

describe("Procurement phase 9: the supplier portal", () => {
  let h;
  let LEAD;
  const api = (who, method, path, body) => h.api(who, method, `/api/v1/procurement${path}`, body);
  const portal = (token, method, path, body) => h.raw(method, `/api/v1/portal${path}`, body, token ? { "X-Portal-Token": token } : {});
  const STRONG = "correct-horse-battery";
  const item = (number) => Number(run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, ?, ?, 'PART', 'RELEASED')", [h.tenant, h.DESIGN, number, number]).lastInsertId);
  let T1; let T2; let T1b; // portal tokens: vendor one admin, vendor two admin, vendor one colleague
  let colleague;

  const sentOrder = async (vendor, itemNumber, { quantity = 10, price = 1000, send = true } = {}) => {
    run(h.db, "DELETE FROM proc_approval_rules WHERE tenant_id = ? AND record_kind = 'purchase_order'", [h.tenant]);
    assert.equal((await api("designer", "POST", "/approval-rules", { record_kind: "purchase_order", name: "One", priority: 100, stages: [{ role: LEAD, label: "Lead" }] })).status, 201);
    const made = await api("designer", "POST", "/orders", { vendor, lines: [{ item: itemNumber, quantity, unit_price_minor: price, due_date: "2999-01-01" }] });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal((await api("designer", "POST", `/orders/${made.body.number}/steps/submit`, {})).status, 200);
    assert.equal((await api("englead", "POST", `/orders/${made.body.number}/decide`, { decision: "approve" })).status, 200);
    if (send) assert.equal((await api("englead", "POST", `/orders/${made.body.number}/steps/send`, {})).status, 200);
    return made.body;
  };

  before(async () => {
    h = await startAccessHarness({ prefix: "procpt", grants: GRANTS, supervisorGrants: { "iam.procurement.vendor-approval": ["execute"], "iam.procurement.sourcing-approval": ["execute"] } });
    const lead = roles.createRole(h.db, { code: "procpt.lead", name: "Lead", description: "" }, null, null);
    LEAD = "procpt.lead";
    for (const row of queryAll(h.db, "SELECT p.id FROM permissions p JOIN resources r ON r.id = p.resource_id WHERE r.code IN ('iam.procurement.order-approval', 'iam.procurement.orders') AND p.action = 'execute'")) {
      run(h.db, "INSERT INTO role_permissions (role_id, permission_id, effect, organization_id) VALUES (?, ?, 'allow', 0)", [lead.id, row.id]);
    }
    roles.assignUserRole(h.db, h.people.englead.id, lead.id, h.ENG, null, null);
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/procurement`, { enabled: true, source: "contract" })).status, 200);
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    for (const n of ["PT-A", "PT-B"]) {
      item(n);
      assert.equal((await h.api("designer", "PUT", `/api/v1/mes-core/items/${n}/tracking`, { mode: "LOT", stock_controlled: true })).status, 200);
    }
    assert.equal((await h.api("designer", "POST", "/api/v1/mes-core/stock/locations", { code: "PT-STORES", name: "Stores" })).status, 201);
    for (const code of ["PT-V1", "PT-V2"]) {
      assert.equal((await api("designer", "POST", "/vendors", { code, name: `Vendor ${code}` })).status, 201);
      assert.equal((await api("englead", "POST", `/vendors/${code}/status`, { status: "QUALIFIED" })).status, 200);
    }
  });
  after(() => h?.close());

  test("the buyer invites a vendor administrator, who sets a password and signs in; the link is shown, not mailed", async () => {
    const inv = await api("designer", "POST", "/portal/vendors/PT-V1/users", { email: "Ana@vendor-one.example", display_name: "Ana" });
    assert.equal(inv.status, 201, JSON.stringify(inv.body));
    assert.equal(inv.body.user.role, "ADMIN");
    assert.equal(inv.body.user.status, "INVITED");
    assert.equal(inv.body.user.email, "ana@vendor-one.example");
    assert.match(inv.body.invite_path, /^\/portal\/accept\?token=[0-9a-f]{48}$/);
    assert.equal(queryOne(h.db, "SELECT COUNT(*) AS c FROM proc_vendor_users WHERE invite_hash = ?", [inv.body.invite_token]).c, 0, "only a hash of the link is stored");
    assert.equal((await api("designer", "POST", "/portal/vendors/PT-V1/users", { email: "ana@vendor-one.example", display_name: "Again" })).status, 409);
    assert.equal((await api("designer", "POST", "/portal/vendors/PT-V1/users", { email: h.people.designer.email, display_name: "Staff" })).status, 409, "a staff address cannot become a vendor user");
    assert.equal((await api("designer", "POST", "/portal/vendors/PT-V1/users", { email: "not-an-email", display_name: "X" })).status, 422);
    // the invitation
    assert.equal((await portal(null, "POST", "/accept", { token: "wrong", password: STRONG })).status, 400);
    assert.equal((await portal(null, "POST", "/accept", { token: inv.body.invite_token, password: "short" })).status, 422);
    const ok = await portal(null, "POST", "/accept", { token: inv.body.invite_token, password: STRONG, display_name: "Ana Rao" });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    T1 = ok.body.token;
    assert.equal((await portal(null, "POST", "/accept", { token: inv.body.invite_token, password: STRONG })).status, 400, "an invitation works once");
    const me = (await portal(T1, "GET", "/me")).body;
    assert.deepEqual([me.vendor.code, me.user.role, me.user.display_name], ["PT-V1", "ADMIN", "Ana Rao"]);
    // the second vendor
    const inv2 = await api("designer", "POST", "/portal/vendors/PT-V2/users", { email: "bo@vendor-two.example", display_name: "Bo" });
    T2 = (await portal(null, "POST", "/accept", { token: inv2.body.invite_token, password: STRONG })).body.token;
    assert.ok(T2);
    // sign in again
    assert.equal((await portal(null, "POST", "/login", { email: "ana@vendor-one.example", password: STRONG })).status, 200);
    const unknown = await portal(null, "POST", "/login", { email: "nobody@x.example", password: STRONG });
    const wrong = await portal(null, "POST", "/login", { email: "ana@vendor-one.example", password: "wrong-password-1" });
    assert.deepEqual([unknown.status, wrong.status, unknown.body.error], [401, 401, wrong.body.error], "the answer does not say which part was wrong");
  });

  test("a vendor token is not a staff token and a staff token is not a vendor token", async () => {
    assert.equal((await portal(null, "GET", "/me")).status, 401);
    assert.equal((await portal("not-a-token", "GET", "/me")).status, 401);
    assert.equal((await h.raw("GET", "/api/v1/portal/me", null, { Authorization: `Bearer ${h.staffToken.designer}` })).status, 401, "staff session on the portal");
    assert.equal((await h.raw("GET", "/api/v1/procurement/vendors", null, { Authorization: `Bearer ${T1}` })).status, 401, "portal token as a bearer token");
    assert.equal((await h.raw("GET", "/api/v1/procurement/vendors", null, { "X-Portal-Token": T1 })).status, 401);
    assert.equal((await h.raw("GET", "/api/v1/mes-core/vendors", null, { "X-Session-Token": T1 })).status, 401);
  });

  test("repeated wrong passwords lock the account for a while; disabling a user ends their sessions", async () => {
    const inv = await api("designer", "POST", "/portal/vendors/PT-V2/users", { email: "lock@vendor-two.example", display_name: "Lock", role: "USER" });
    await portal(null, "POST", "/accept", { token: inv.body.invite_token, password: STRONG });
    for (let i = 0; i < 5; i += 1) assert.equal((await portal(null, "POST", "/login", { email: "lock@vendor-two.example", password: "wrong-password-1" })).status, 401);
    assert.equal((await portal(null, "POST", "/login", { email: "lock@vendor-two.example", password: STRONG })).status, 429, "locked even with the right password");
    run(h.db, "UPDATE proc_vendor_users SET locked_until = NULL, failed_attempts = 0 WHERE email = 'lock@vendor-two.example'");
    const session = (await portal(null, "POST", "/login", { email: "lock@vendor-two.example", password: STRONG })).body.token;
    assert.equal((await portal(session, "GET", "/me")).status, 200);
    const users = (await api("designer", "GET", "/portal/vendors/PT-V2/users")).body.items;
    const target = users.find((u) => u.email === "lock@vendor-two.example");
    assert.equal((await api("designer", "POST", `/portal/vendors/PT-V2/users/${target.id}/disable`)).body.user.status, "DISABLED");
    assert.equal((await portal(session, "GET", "/me")).status, 401);
    assert.equal((await portal(null, "POST", "/login", { email: "lock@vendor-two.example", password: STRONG })).status, 401);
    assert.equal((await api("designer", "POST", `/portal/vendors/PT-V2/users/${target.id}/enable`)).body.user.status, "ACTIVE");
    assert.equal((await portal(null, "POST", "/login", { email: "lock@vendor-two.example", password: STRONG })).status, 200);
  });

  test("a vendor administrator invites colleagues of their own company and no one else's", async () => {
    const inv = await portal(T1, "POST", "/users", { email: "cy@vendor-one.example", display_name: "Cy" });
    assert.equal(inv.status, 201, JSON.stringify(inv.body));
    assert.equal(inv.body.user.role, "USER", "colleagues start as ordinary users");
    colleague = (await portal(null, "POST", "/accept", { token: inv.body.invite_token, password: STRONG })).body;
    T1b = colleague.token;
    assert.equal((await portal(T1b, "GET", "/users")).status, 403, "an ordinary user cannot manage users");
    assert.equal((await portal(T1b, "POST", "/users", { email: "x@vendor-one.example", display_name: "X" })).status, 403);
    assert.deepEqual((await portal(T1, "GET", "/users")).body.items.map((u) => u.email), ["ana@vendor-one.example", "cy@vendor-one.example"]);
    assert.deepEqual((await portal(T2, "GET", "/users")).body.items.map((u) => u.email).sort(), ["bo@vendor-two.example", "lock@vendor-two.example"]);
    // the other vendor's user cannot be reached by id
    const other = (await portal(T2, "GET", "/users")).body.items[0];
    assert.equal((await portal(T1, "POST", `/users/${other.id}/disable`)).status, 404);
    assert.equal((await portal(T1, "POST", `/users/${(await portal(T1, "GET", "/users")).body.items[0].id}/disable`)).status, 409, "no one disables themselves");
    assert.equal((await portal(T1, "POST", `/users/${colleague.user.id}/disable`)).body.user.status, "DISABLED");
    assert.equal((await portal(T1b, "GET", "/me")).status, 401);
    await portal(T1, "POST", `/users/${colleague.user.id}/enable`);
    T1b = (await portal(null, "POST", "/login", { email: "cy@vendor-one.example", password: STRONG })).body.token;
  });

  let rfq;
  test("a vendor sees only the requests for quotation it was invited to, asks a question and bids", async () => {
    const created = await api("designer", "POST", "/sourcing", { title: "Bearings", scope: "Supply bearings", lines: [{ item: "PT-A", quantity: 100 }, { item: "PT-B", quantity: 50 }] });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    rfq = created.body.number;
    assert.equal((await api("designer", "POST", `/sourcing/${rfq}/bidders`, { vendor: "PT-V1" })).status, 201);
    assert.equal((await api("designer", "POST", `/sourcing/${rfq}/bidders`, { vendor: "PT-V2" })).status, 201);
    assert.deepEqual((await portal(T1, "GET", "/rfqs")).body.items, [], "a draft is not shown");
    assert.equal((await portal(T1, "GET", `/rfqs/${rfq}`)).status, 404);
    assert.equal((await api("designer", "PATCH", `/sourcing/${rfq}`, { bids_due: "2999-12-31T10:00:00Z" })).status, 200);
    assert.equal((await api("designer", "POST", `/sourcing/${rfq}/issue`)).status, 200);
    assert.equal((await api("designer", "POST", `/sourcing/${rfq}/files`, { title: "Drawing", file_reference: "files/dwg.pdf", share_with_vendors: true })).status, 201);
    assert.equal((await api("designer", "POST", `/sourcing/${rfq}/files`, { title: "Our cost estimate", file_reference: "files/internal-cost.xlsx" })).status, 201);
    // one only for vendor two
    const solo = await api("designer", "POST", "/sourcing", { title: "Only V2", scope: "Secret", lines: [{ item: "PT-A", quantity: 1 }] });
    await api("designer", "POST", `/sourcing/${solo.body.number}/bidders`, { vendor: "PT-V2" });
    await api("designer", "PATCH", `/sourcing/${solo.body.number}`, { bids_due: "2999-12-31T10:00:00Z" });
    await api("designer", "POST", `/sourcing/${solo.body.number}/issue`);

    const list = (await portal(T1, "GET", "/rfqs")).body.items;
    assert.deepEqual(list.map((r) => [r.number, r.open, r.my_status]), [[rfq, true, "INVITED"]]);
    assert.equal((await portal(T1, "GET", `/rfqs/${solo.body.number}`)).status, 404, "not invited");
    assert.equal((await portal(T2, "GET", "/rfqs")).body.items.length, 2);
    const view = (await portal(T1, "GET", `/rfqs/${rfq}`)).body;
    assert.deepEqual(view.lines.map((l) => [l.item, l.quantity]), [["PT-A", 100], ["PT-B", 50]]);
    assert.deepEqual(view.files.map((f) => f.title), ["Drawing"], "a file is internal until the buyer shares it");
    assert.deepEqual((await api("designer", "GET", `/sourcing/${rfq}/files`)).body.items.map((f) => [f.title, f.shared_with_vendors]), [["Drawing", true], ["Our cost estimate", false]]);
    assert.equal(view.my_bid, null);
    for (const hidden of ["recommended_bid_id", "recommendation", "bidders", "bids", "work_order_id"]) assert.equal(hidden in view, false, `${hidden} is not shown to a vendor`);

    // questions: private to the asker until the buyer shares the answer
    assert.equal((await portal(T1, "POST", `/rfqs/${rfq}/questions`, { question: "" })).status, 422);
    assert.equal((await portal(T1, "POST", `/rfqs/${rfq}/questions`, { question: "Is a certificate needed?" })).status, 201);
    assert.equal((await portal(T2, "POST", `/rfqs/${rfq}/questions`, { question: "Can we deliver in two lots?" })).status, 201);
    const asked = (await api("designer", "GET", `/sourcing/${rfq}/questions`)).body.items;
    assert.equal(asked.length, 2);
    assert.equal((await api("designer", "POST", `/sourcing/${rfq}/questions/${asked[0].id}/answer`, { answer: "Yes, a mill certificate.", shared: true })).status, 200);
    assert.equal((await api("designer", "POST", `/sourcing/${rfq}/questions/${asked[1].id}/answer`, { answer: "Yes, two lots.", shared: false })).status, 200);
    const q1 = (await portal(T1, "GET", `/rfqs/${rfq}`)).body.questions;
    assert.deepEqual(q1.map((q) => [q.mine, q.answer]), [[true, "Yes, a mill certificate."]], "vendor one sees its own and the shared one, not vendor two's private answer");
    const q2 = (await portal(T2, "GET", `/rfqs/${rfq}`)).body.questions;
    assert.deepEqual(q2.map((q) => [q.mine, q.answer]), [[false, "Yes, a mill certificate."], [true, "Yes, two lots."]]);

    // bids
    assert.equal((await portal(T1, "POST", `/rfqs/${rfq}/bid`, { lines: [{ item: "PT-A", unit_price: 10 }] })).status, 422, "every item must be priced");
    const bid = await portal(T1, "POST", `/rfqs/${rfq}/bid`, { currency: "INR", lead_time_days: 14, notes: "Ex works", lines: [{ item: "PT-A", unit_price: 10 }, { item: "PT-B", unit_price: 20 }] });
    assert.equal(bid.status, 201, JSON.stringify(bid.body));
    assert.deepEqual([bid.body.my_bid.total, bid.body.my_bid.lead_time_days], [2000, 14]);
    assert.equal((await portal(T1b, "POST", `/rfqs/${rfq}/bid`, { currency: "INR", lines: [{ item: "PT-A", unit_price: 9 }, { item: "PT-B", unit_price: 19 }] })).status, 201, "a colleague can revise the bid");
    assert.equal((await portal(T1, "GET", `/rfqs/${rfq}`)).body.my_bid.total, 1850);
    assert.equal((await portal(T2, "GET", `/rfqs/${rfq}`)).body.my_bid, null, "vendor two sees no bid of vendor one");
    const staff = (await api("designer", "GET", `/sourcing/${rfq}`)).body;
    assert.ok(JSON.stringify(staff).includes("PT-V1"));
    const row = queryOne(h.db, "SELECT received_by FROM mes_sourcing_bids b JOIN mes_sourcing_events e ON e.id = b.event_id WHERE e.number = ?", [rfq]);
    assert.equal(row.received_by, null, "the bid was not entered by a staff user");
    assert.equal((await portal(T2, "POST", `/rfqs/${rfq}/decline`, { reason: "No capacity" })).status, 200);
    assert.equal((await portal(T2, "POST", `/rfqs/${rfq}/bid`, { currency: "INR", lines: [{ item: "PT-A", unit_price: 1 }, { item: "PT-B", unit_price: 1 }] })).status, 409, "a declined request takes no bid");
    // after the bidding closes the vendor can see the result of its own bid but cannot change it
    assert.equal((await api("designer", "POST", `/sourcing/${rfq}/close-bidding`)).status, 200);
    assert.equal((await portal(T1, "POST", `/rfqs/${rfq}/bid`, { currency: "INR", lines: [{ item: "PT-A", unit_price: 1 }, { item: "PT-B", unit_price: 1 }] })).status, 409);
    assert.equal((await portal(T1, "GET", `/rfqs/${rfq}`)).body.open, false);
  });

  let ord;
  test("a vendor sees its sent orders in vendor terms, acknowledges them and sends a shipping notice, and the records say who did it", async () => {
    ord = await sentOrder("PT-V1", "PT-A", { quantity: 10, price: 1000 });
    const hidden = await sentOrder("PT-V1", "PT-B", { send: false });
    const other = await sentOrder("PT-V2", "PT-B");
    const list = (await portal(T1, "GET", "/orders")).body.items;
    assert.deepEqual(list.map((o) => [o.number, o.state]), [[ord.number, "AWAITING_ACKNOWLEDGEMENT"]], "an order not yet sent is not shown, nor another vendor's");
    assert.equal((await portal(T1, "GET", `/orders/${hidden.number}`)).status, 404);
    assert.equal((await portal(T1, "GET", `/orders/${other.number}`)).status, 404);
    assert.equal((await portal(T1, "POST", `/orders/${other.number}/acknowledge`, { confirmations: [{ line_no: 1, confirmed_date: "2999-01-02" }] })).status, 404);
    const view = (await portal(T1, "GET", `/orders/${ord.number}`)).body;
    assert.deepEqual([view.total_minor, view.lines[0].item, view.lines[0].quantity, view.lines[0].schedules[0].due_date], [10000, "PT-A", 10, "2999-01-01"]);
    for (const internal of ["history", "stages", "warnings", "requester_id", "organization_id", "events", "revisions", "source_ref", "erp_reference", "steps"]) assert.equal(internal in view, false, `${internal} is internal`);

    assert.equal((await portal(T1, "POST", `/orders/${ord.number}/acknowledge`, { confirmations: [{ line_no: 9, confirmed_date: "2999-01-02" }] })).status, 422);
    const ack = await portal(T1b, "POST", `/orders/${ord.number}/acknowledge`, { confirmations: [{ line_no: 1, confirmed_date: "2999-01-05" }], note: "One week later" });
    assert.equal(ack.status, 200, JSON.stringify(ack.body));
    assert.equal(ack.body.state, "ACKNOWLEDGED");
    assert.equal(ack.body.lines[0].schedules[0].confirmed_date, "2999-01-05");
    const staff = (await api("designer", "GET", `/orders/${ord.number}`)).body;
    assert.ok(staff.acknowledged_at);
    assert.ok(staff.history.some((e) => e.action === "ACKNOWLEDGED" && e.actor === "vendor:PT-V1/Cy"), "the history names the vendor user");

    const asn = await portal(T1, "POST", `/orders/${ord.number}/shipping-notices`, { asn_number: "SHIP-1", shipped_on: "2999-01-03", expected_on: "2999-01-05", lines: [{ line_no: 1, quantity: 10, lot_number: "LOT-77" }] });
    assert.equal(asn.status, 201, JSON.stringify(asn.body));
    assert.equal(asn.body.shipping_notices.length, 1);
    assert.equal((await api("designer", "GET", `/orders/${ord.number}/asn`)).body.items[0].asn_number, "SHIP-1");
    assert.equal((await portal(T1, "POST", `/orders/${ord.number}/shipping-notices`, { asn_number: "SHIP-2", lines: [] })).status, 422);
    assert.equal((await portal(T2, "POST", `/orders/${ord.number}/shipping-notices`, { asn_number: "X", lines: [{ line_no: 1, quantity: 1 }] })).status, 404);
    // a cancelled order takes nothing more
    assert.equal((await api("englead", "POST", `/orders/${ord.number}/steps/cancel_ack`, { reason: "No longer needed" })).status, 200);
    assert.equal((await portal(T1, "GET", `/orders/${ord.number}`)).body.state, "CANCELLED");
    assert.equal((await portal(T1, "POST", `/orders/${ord.number}/shipping-notices`, { asn_number: "SHIP-3", lines: [{ line_no: 1, quantity: 1 }] })).status, 409);
  });

  test("an order delivered without ever being acknowledged reads as delivered, not as awaiting acknowledgement", async () => {
    const o = await sentOrder("PT-V2", "PT-B", { quantity: 10, price: 1000 });
    const stateOf = async () => (await portal(T2, "GET", `/orders/${o.number}`)).body.state;
    assert.equal(await stateOf(), "AWAITING_ACKNOWLEDGEMENT");
    run(h.db, "UPDATE proc_order_lines SET received_quantity = 4 WHERE order_id = ?", [o.id]);
    assert.equal(await stateOf(), "PARTLY_DELIVERED");
    run(h.db, "UPDATE proc_order_lines SET received_quantity = 10 WHERE order_id = ?", [o.id]);
    assert.equal(await stateOf(), "DELIVERED");
    run(h.db, "UPDATE proc_orders SET status = 'CANCELLED' WHERE id = ?", [o.id]);
    assert.equal(await stateOf(), "CANCELLED", "a cancelled order still reads as cancelled");
  });

  test("a vendor sees its invoices and payments, a held one only as under review", async () => {
    const o = await sentOrder("PT-V1", "PT-A", { quantity: 10, price: 500 });
    assert.equal((await api("englead", "POST", `/orders/${o.number}/receipts`, { line: 1, quantity: 10, lot_number: "PT-L1", location: "PT-STORES" })).status, 201);
    const made = await api("designer", "POST", "/invoices", { vendor: "PT-V1", vendor_invoice_number: "PT-I1", invoice_date: "2026-12-01", lines: [{ order: o.number, line: 1, quantity: 10, unit_price_minor: 900 }] });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const mine = (await portal(T1, "GET", "/invoices")).body.items;
    assert.equal(mine.length, 1);
    assert.equal(mine[0].vendor_invoice_number, "PT-I1");
    const detail = (await portal(T1, "GET", `/invoices/${made.body.number}`)).body;
    assert.equal(detail.status, made.body.hold ? "UNDER_REVIEW" : "RECEIVED");
    for (const internal of ["match", "match_status", "hold_reason", "warnings", "history", "site_status", "tds_minor"]) assert.equal(internal in detail, false, `${internal} is internal`);
    assert.equal((await portal(T2, "GET", `/invoices/${made.body.number}`)).status, 404);
    assert.deepEqual((await portal(T2, "GET", "/invoices")).body.items, []);
    run(h.db, "UPDATE proc_invoices SET status = 'PAID', paid_on = '2026-12-10', payment_reference = 'UTR-1', hold = false WHERE number = ?", [made.body.number]);
    const paid = (await portal(T1, "GET", `/invoices/${made.body.number}`)).body;
    assert.deepEqual([paid.status, paid.paid_on, paid.payment_reference], ["PAID", "2026-12-10", "UTR-1"]);
  });

  test("profile and document changes are requests the buyer decides, and an invalid one cannot be applied", async () => {
    const p = (await portal(T1, "GET", "/profile")).body;
    assert.equal(p.code, "PT-V1");
    assert.equal((await portal(T1b, "POST", "/profile/requests", { phone: "123" })).status, 403, "only an administrator asks for a profile change");
    assert.equal((await portal(T1, "POST", "/profile/requests", {})).status, 422);
    const asked = await portal(T1, "POST", "/profile/requests", { phone: "+91 80 5550 1234", address: "12 Mill Road, Pune" });
    assert.equal(asked.status, 201, JSON.stringify(asked.body));
    assert.equal((await portal(T1, "POST", "/profile/requests", { phone: "1" })).status, 409, "one waiting request at a time");
    assert.equal((await api("designer", "GET", "/vendors/PT-V1/profile")).body.phone, "", "nothing changes until the buyer decides");
    const waiting = (await api("designer", "GET", "/portal/requests")).body.items;
    assert.deepEqual(waiting.map((r) => [r.vendor, r.kind, r.requested_by]), [["PT-V1", "PROFILE", "Ana Rao"]]);
    assert.equal((await api("designer", "POST", `/portal/requests/${asked.body.id}/decide`, { decision: "reject" })).status, 422, "a rejection needs a reason");
    assert.equal((await api("designer", "POST", `/portal/requests/${asked.body.id}/decide`, { decision: "approve" })).body.status, "APPROVED");
    const after = (await api("designer", "GET", "/vendors/PT-V1/profile")).body;
    assert.deepEqual([after.phone, after.address], ["+91 80 5550 1234", "12 Mill Road, Pune"]);
    assert.equal((await api("designer", "POST", `/portal/requests/${asked.body.id}/decide`, { decision: "approve" })).status, 409, "decided once");

    // a malformed tax number is raised by the vendor but cannot be approved
    const badTax = await portal(T1, "POST", "/profile/requests", { country: "IN", tax_id: "NOT-A-GSTIN" });
    assert.equal(badTax.status, 201);
    const refused = await api("designer", "POST", `/portal/requests/${badTax.body.id}/decide`, { decision: "approve" });
    assert.equal(refused.status, 422);
    assert.match(refused.body.error, /GSTIN/);
    const stillPending = (await api("designer", "GET", "/portal/requests")).body.items.find((r) => r.id === badTax.body.id);
    assert.equal(stillPending.status, "PENDING");
    assert.match(stillPending.apply_error, /GSTIN/);
    assert.equal((await portal(T1, "POST", `/requests/${badTax.body.id}/withdraw`)).body.status, "WITHDRAWN");
    assert.equal((await portal(T2, "POST", `/requests/${asked.body.id}/withdraw`)).status, 404);

    // documents
    assert.equal((await portal(T1b, "POST", "/documents/requests", { title: "No kind" })).status, 422);
    const doc = await portal(T1b, "POST", "/documents/requests", { kind: "ISO 9001 certificate", number: "Q-123", expires_on: "2029-01-01", file_reference: "files/iso.pdf" });
    assert.equal(doc.status, 201);
    assert.equal((await api("designer", "GET", "/vendors/PT-V1/documents")).body.items.length, 0);
    assert.equal((await api("designer", "POST", `/portal/requests/${doc.body.id}/decide`, { decision: "approve" })).body.status, "APPROVED");
    assert.deepEqual((await api("designer", "GET", "/vendors/PT-V1/documents")).body.items.map((d) => d.kind), ["ISO 9001 certificate"]);
    assert.equal((await portal(T1, "GET", "/profile")).body.documents.length, 1);
    const rej = await portal(T1, "POST", "/documents/requests", { kind: "Old certificate" });
    assert.equal((await api("designer", "POST", `/portal/requests/${rej.body.id}/decide`, { decision: "reject", note: "Expired" })).body.status, "REJECTED");
    assert.equal((await portal(T1, "GET", "/profile")).body.requests.find((r) => r.id === rej.body.id).decision_note, "Expired");
  });

  test("the buyer sees what vendors did, and portal management needs its own permission", async () => {
    const log = (await api("designer", "GET", "/portal/vendors/PT-V1/activity")).body.items;
    const actions = log.map((l) => l.action);
    for (const wanted of ["QUESTION", "BID", "ACKNOWLEDGE", "SHIPPING_NOTICE", "REQUEST_PROFILE", "REQUEST_DOCUMENT"]) assert.ok(actions.includes(wanted), `${wanted} in ${actions}`);
    assert.ok(log.some((l) => l.user === "Cy" && l.action === "ACKNOWLEDGE"));
    assert.equal((await api("designer", "GET", "/portal/vendors/PT-V2/activity")).body.items.every((l) => l.action !== "BID"), true);
    assert.equal((await api("nobody", "GET", "/portal/requests")).status, 403);
    assert.equal((await api("nobody", "POST", "/portal/vendors/PT-V1/users", { email: "z@z.example", display_name: "Z" })).status, 403);
    const types = queryAll(h.db, "SELECT code FROM event_registry WHERE code LIKE 'ProcPortal%' ORDER BY code").map((r) => r.code);
    assert.deepEqual(types, ["ProcPortalInvited", "ProcPortalRequest"]);
  });

  test("a forgotten password is reset with a new link that also ends every older session", async () => {
    const users = (await api("designer", "GET", "/portal/vendors/PT-V1/users")).body.items;
    const cy = users.find((u) => u.email === "cy@vendor-one.example");
    assert.equal(cy.status, "ACTIVE");
    const reset = await api("designer", "POST", `/portal/vendors/PT-V1/users/${cy.id}/reinvite`);
    assert.equal(reset.status, 200, JSON.stringify(reset.body));
    assert.equal(reset.body.purpose, "PASSWORD_RESET");
    assert.equal(reset.body.user.status, "ACTIVE", "the user is not locked out while the link is waiting");
    assert.equal((await portal(T1b, "GET", "/me")).status, 200);
    assert.equal((await portal(null, "POST", "/accept", { token: reset.body.invite_token, password: "short" })).status, 422);
    const done = await portal(null, "POST", "/accept", { token: reset.body.invite_token, password: "a-brand-new-passphrase" });
    assert.equal(done.status, 201, JSON.stringify(done.body));
    assert.equal((await portal(T1b, "GET", "/me")).status, 401, "the old session ended");
    assert.equal((await portal(null, "POST", "/login", { email: "cy@vendor-one.example", password: STRONG })).status, 401);
    T1b = (await portal(null, "POST", "/login", { email: "cy@vendor-one.example", password: "a-brand-new-passphrase" })).body.token;
    assert.equal((await portal(null, "POST", "/accept", { token: reset.body.invite_token, password: "yet-another-passphrase" })).status, 400, "a link works once");
    const audit = queryAll(h.db, "SELECT action FROM audit_logs WHERE action LIKE 'procurement.portal.%' ORDER BY id").map((r) => r.action);
    for (const wanted of ["procurement.portal.login", "procurement.portal.locked", "procurement.portal.password_reset_link", "procurement.portal.invite"]) assert.ok(audit.includes(wanted), `${wanted} in ${audit}`);
  });

  test("a vendor user cannot flood the buyer: sizes, counts and sign-in attempts are bounded", async () => {
    const many = Array.from({ length: 501 }, (_, i) => ({ item: `X-${i}`, unit_price: 1 }));
    assert.equal((await portal(T1, "POST", `/rfqs/${rfq}/bid`, { lines: many })).status, 422);
    assert.equal((await portal(T1, "POST", `/orders/${ord.number}/shipping-notices`, { asn_number: "BIG", lines: Array.from({ length: 501 }, () => ({ line_no: 1, quantity: 1 })) })).status, 422);
    assert.equal((await portal(T1, "POST", `/rfqs/${rfq}/questions`, { question: "x".repeat(2001) })).status, 422);
    assert.equal((await portal(T1, "POST", "/documents/requests", { kind: "x".repeat(1001) })).status, 422);
    assert.equal((await portal(T1, "POST", "/profile/requests", { address: "y".repeat(1001) })).status, 422);
    for (let i = 0; i < 20; i += 1) assert.equal((await portal(T1, "POST", "/documents/requests", { kind: `Certificate ${i}` })).status, 201);
    assert.equal((await portal(T1, "POST", "/documents/requests", { kind: "One too many" })).status, 409);
    // sign-in attempts from one address for one account are limited as well
    let limited = 0;
    for (let i = 0; i < 14; i += 1) if ((await portal(null, "POST", "/login", { email: "rate@vendor-one.example", password: "whatever-it-is" })).status === 429) limited += 1;
    assert.ok(limited >= 3, `sign-in attempts were limited (${limited})`);
  });

  test("the portal follows the module: when procurement is off for the customer, vendors cannot use it", async () => {
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/procurement`, { enabled: false, source: "contract" })).status, 200);
    const blocked = await portal(T1, "GET", "/orders");
    assert.equal(blocked.status, 403);
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/procurement`, { enabled: true, source: "contract" })).status, 200);
    assert.equal((await portal(T1, "GET", "/orders")).status, 200);
    assert.equal((await portal(T1, "POST", "/logout")).body.signed_out, true);
    assert.equal((await portal(T1, "GET", "/me")).status, 401);
  });
});
