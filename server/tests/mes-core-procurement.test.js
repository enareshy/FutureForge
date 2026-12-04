process.env.FILE_STORAGE_PROVIDER = "memory";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { queryAll, run } from "../db.js";
import { startAccessHarness } from "./access-harness.js";
import * as search from "../services/search.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = {
  "iam.mes-core.overview": ["read"],
  "iam.mes-core.factory": ALL,
  "iam.procurement.vendors": ALL,
  "iam.procurement.sourcing": ALL,
  "iam.procurement.agreements": ALL,
  "iam.pdm.items": ["read"],
  "iam.search.global": ["read"],
};

describe("MES core: procurement (vendor approval and purchase agreements)", () => {
  let h, ev, vendors;
  const api = (who, method, path, body) => h.api(who, method, `/api/v1/mes-core${path}`, body);
  const code = (n) => `PV-${n}`;

  const qualify = async (n) => {
    const created = await api("designer", "POST", "/vendors", { code: code(n), name: `Vendor ${n} widgetsup`, contact: `sales@vendor${n}.example` });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.status, "CANDIDATE");
    const done = await api("englead", "POST", `/vendors/${code(n)}/status`, { status: "QUALIFIED" });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    return code(n);
  };
  const prices = (a, b) => [{ item: "PV-BEARING", unit_price: a }, { item: "PV-SHAFT", unit_price: b }];

  before(async () => {
    h = await startAccessHarness({ prefix: "mesproc", grants: GRANTS, supervisorGrants: { "iam.procurement.vendor-approval": ["execute"], "iam.procurement.sourcing-approval": ["execute"] } });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    for (const n of ["PV-BEARING", "PV-SHAFT"]) run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, ?, ?, 'PART', 'RELEASED')", [h.tenant, h.DESIGN, n, n]);
    vendors = [await qualify("A"), await qualify("B"), await qualify("C")];
  });
  after(() => h?.close());

  test("vendors: a candidate is not yet biddable; qualifying needs the approval permission; the harsher changes need a reason", async () => {
    const created = await api("designer", "POST", "/vendors", { code: "PV-NEW", name: "New vendor" });
    assert.equal((await api("designer", "POST", "/vendors", { code: "PV-NEW", name: "Again" })).status, 409);
    const refused = await api("designer", "POST", "/vendors/PV-NEW/status", { status: "QUALIFIED" });
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.match(refused.body.error, /approval permission/);
    assert.equal((await api("englead", "POST", "/vendors/PV-NEW/status", { status: "SUSPENDED" })).status, 422); // a reason
    assert.equal((await api("englead", "POST", "/vendors/PV-NEW/status", { status: "DISQUALIFIED", reason: "Failed audit" })).status, 200);
    assert.equal((await api("englead", "POST", "/vendors/PV-NEW/status", { status: "QUALIFIED" })).status, 409); // only back to candidate first
    assert.equal((await api("englead", "POST", "/vendors/PV-NEW/status", { status: "CANDIDATE" })).status, 200);
    assert.equal((await api("designer", "PATCH", `/vendors/${created.body.id}`, { contact: "new@example.com" })).body.contact, "new@example.com");
    assert.equal((await api("designer", "GET", "/vendors?status=QUALIFIED")).body.total, 3);
  });

  test("a sourcing event needs its scope, items, qualified bidders and a due date before the RFP is issued", async () => {
    const created = await api("designer", "POST", "/sourcing", { title: "Bearings and shafts", scope: "Supply 200 bearings and 50 shafts, delivered to the plant", lines: [{ item: "PV-BEARING", quantity: 200 }, { item: "PV-SHAFT", quantity: 50 }] });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    ev = created.body;
    assert.equal(ev.number, "SRC-000001");
    assert.equal(ev.status, "DRAFT");
    assert.equal((await api("designer", "POST", "/sourcing", { title: "x", lines: [] })).status, 422);
    assert.equal((await api("designer", "POST", `/sourcing/${ev.number}/issue`)).status, 422); // no bidders
    assert.equal((await api("designer", "POST", `/sourcing/${ev.number}/bidders`, { vendor: "PV-NEW" })).status, 409); // only a qualified vendor
    for (const v of vendors) assert.equal((await api("designer", "POST", `/sourcing/${ev.number}/bidders`, { vendor: v })).status, 201);
    assert.equal((await api("designer", "POST", `/sourcing/${ev.number}/bidders`, { vendor: vendors[0] })).status, 409); // twice
    assert.equal((await api("designer", "POST", `/sourcing/${ev.number}/issue`)).status, 422); // no due date
    assert.equal((await api("designer", "DELETE", `/sourcing/${ev.number}/bidders/${vendors[2]}`)).status, 200);
    const patched = await api("designer", "PATCH", `/sourcing/${ev.number}`, { bids_due: "2031-04-01T12:00:00Z" });
    assert.equal(patched.status, 200, JSON.stringify(patched.body));
    assert.equal((await api("designer", "POST", `/sourcing/${ev.number}/issue`)).body.status, "RFP_ISSUED");
    assert.equal((await api("designer", "PATCH", `/sourcing/${ev.number}`, { title: "late" })).status, 409); // no longer a draft
  });

  test("bids: every item is priced, only invited vendors bid, the total is worked out, a bid can be replaced", async () => {
    const bid = (vendor, body) => api("designer", "POST", `/sourcing/${ev.number}/bids`, { vendor, ...body });
    assert.equal((await bid(vendors[2], { lines: prices(1, 1) })).status, 409); // removed from the list
    assert.equal((await bid(vendors[0], { lines: [{ item: "PV-BEARING", unit_price: 10 }] })).status, 422); // the shaft is missing
    assert.equal((await bid(vendors[0], { lines: [...prices(10, 20), { item: "NOPE", unit_price: 1 }] })).status, 422);
    assert.equal((await bid(vendors[0], { lines: prices(-1, 20) })).status, 422);
    assert.equal((await bid(vendors[0], { lines: prices(10, 20), currency: "RUPEE" })).status, 422);
    const first = await bid(vendors[0], { lines: prices(10, 30), lead_time_days: 21, notes: "Ex works" });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal(first.body.bids[0].total, 3500); // 200 x 10 + 50 x 30
    const again = await bid(vendors[0], { lines: prices(9, 30), lead_time_days: 28 });
    assert.equal(again.body.bids.length, 1);
    assert.equal(again.body.bids[0].total, 3300);
    assert.equal((await bid(vendors[1], { lines: prices(8, 40), lead_time_days: 14 })).body.bids.length, 2);
    assert.equal((await api("designer", "POST", `/sourcing/${ev.number}/decline`, { vendor: vendors[0] })).status, 409); // has bid
    assert.equal((await api("designer", "POST", `/sourcing/${ev.number}/technical-review`, { vendor: vendors[0], acceptable: true })).status, 409); // not yet closed
    assert.equal((await api("designer", "POST", `/sourcing/${ev.number}/close-bidding`)).body.status, "UNDER_REVIEW");
    assert.equal((await bid(vendors[1], { lines: prices(1, 1) })).status, 409); // closed
  });

  test("review: every bid is reviewed technically and commercially before a recommendation; ranking is by price among the acceptable", async () => {
    const tech = (vendor, body) => api("designer", "POST", `/sourcing/${ev.number}/technical-review`, { vendor, ...body });
    const comm = (vendor, body = {}) => api("designer", "POST", `/sourcing/${ev.number}/commercial-review`, { vendor, ...body });
    const recommend = (vendor, text = "Best value and delivery") => api("designer", "POST", `/sourcing/${ev.number}/recommend`, { vendor, recommendation: text });
    assert.equal((await recommend(vendors[0])).status, 409); // nothing reviewed yet
    assert.equal((await tech(vendors[0], { acceptable: "yes" })).status, 422);
    assert.equal((await tech(vendors[1], { acceptable: false })).status, 422); // a reason
    assert.equal((await tech(vendors[1], { acceptable: false, score: 40, note: "Bearing grade too low" })).status, 200);
    assert.equal((await tech(vendors[0], { acceptable: true, score: 88, note: "Meets the drawing" })).status, 200);
    await comm(vendors[0], { note: "Price within budget" });
    const after = (await comm(vendors[1])).body;
    const byVendor = Object.fromEntries(after.bids.map((b) => [b.vendor.code, b]));
    assert.equal(byVendor[vendors[0]].commercial.rank, 1, "the only acceptable bid is ranked 1");
    assert.equal(byVendor[vendors[1]].commercial.rank, null, "an unacceptable bid is not ranked");
    assert.equal((await recommend(vendors[1])).status, 409); // not technically acceptable
    assert.equal((await recommend(vendors[0], "")).status, 422); // the letter is required
    const recommended = await recommend(vendors[0], "Meets the drawing at the best price; 28 days");
    assert.equal(recommended.status, 200, JSON.stringify(recommended.body));
    assert.equal(recommended.body.status, "RECOMMENDED");
    assert.equal(recommended.body.bids.find((b) => b.recommended).vendor.code, vendors[0]);
  });

  test("approval: only someone with the permission, and never the person who recommended", async () => {
    assert.equal((await api("designer", "POST", `/sourcing/${ev.number}/approve`, {})).status, 409); // no permission
    assert.equal((await api("englead", "POST", `/sourcing/${ev.number}/return`, {})).status, 422); // a reason
    const returned = await api("englead", "POST", `/sourcing/${ev.number}/return`, { reason: "Ask vendor B to re-bid with a better grade" });
    assert.equal(returned.status, 200, JSON.stringify(returned.body));
    assert.equal(returned.body.status, "UNDER_REVIEW");
    assert.equal(returned.body.recommendation, null);
    assert.equal(returned.body.decision_note, "Ask vendor B to re-bid with a better grade");
    // The approver recommends this time; the same person cannot then approve.
    const own = await api("englead", "POST", `/sourcing/${ev.number}/recommend`, { vendor: vendors[0], recommendation: "Same conclusion" });
    assert.equal(own.status, 200, JSON.stringify(own.body));
    const self = await api("englead", "POST", `/sourcing/${ev.number}/approve`, {});
    assert.equal(self.status, 409);
    assert.match(self.body.error, /cannot approve/);
    // Back to review, recommended by the designer, approved by the lead.
    await api("englead", "POST", `/sourcing/${ev.number}/return`, { reason: "Recommendation should come from procurement" });
    assert.equal((await api("designer", "POST", `/sourcing/${ev.number}/recommend`, { vendor: vendors[0], recommendation: "Meets the drawing at the best price" })).status, 200);
    const approved = await api("englead", "POST", `/sourcing/${ev.number}/approve`, { note: "Approved within budget" });
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal(approved.body.status, "APPROVED");
    assert.equal(approved.body.decision_note, "Approved within budget");
  });

  test("award makes the purchase agreement at the prices of the recommended bid; it goes to the ERP and is confirmed with the ERP's reference", async () => {
    const awarded = await api("designer", "POST", `/sourcing/${ev.number}/award`, { terms: "Net 30; delivery to plant" });
    assert.equal(awarded.status, 201, JSON.stringify(awarded.body));
    assert.equal(awarded.body.event.status, "AWARDED");
    const pa = awarded.body.agreement;
    assert.equal(pa.number, "PA-000001");
    assert.equal(pa.status, "DRAFT");
    assert.equal(pa.total, 3300);
    assert.deepEqual(pa.lines.map((l) => [l.item_number, l.quantity, l.unit_price, l.amount]), [["PV-BEARING", 200, 9, 1800], ["PV-SHAFT", 50, 30, 1500]]);
    assert.equal((await api("designer", "POST", `/sourcing/${ev.number}/award`, {})).status, 409); // once
    assert.equal((await api("designer", "POST", `/sourcing/${ev.number}/cancel`, { reason: "x" })).status, 409); // awarded
    assert.equal((await api("designer", "POST", `/purchase-agreements/${pa.number}/confirm`, { erp_reference: "PO-1" })).status, 409); // not sent yet
    const sent = await api("designer", "POST", `/purchase-agreements/${pa.number}/send`);
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    assert.equal(sent.body.status, "SENT");
    const published = queryAll(h.db, "SELECT payload_json FROM event_records WHERE tenant_id = ? AND event_type_code = 'MesPurchaseAgreementChanged' ORDER BY id DESC LIMIT 1", [h.tenant]);
    const payload = JSON.parse(published[0].payload_json);
    assert.deepEqual([payload.action, payload.status, payload.vendor, payload.total, payload.currency, payload.lines.length], ["send", "SENT", vendors[0], 3300, "INR", 2]);
    assert.equal((await api("designer", "POST", `/purchase-agreements/${pa.number}/send`)).status, 409);
    assert.equal((await api("designer", "POST", `/purchase-agreements/${pa.number}/confirm`, {})).status, 422); // the ERP's reference is needed
    const done = await api("designer", "POST", `/purchase-agreements/${pa.number}/confirm`, { erp_reference: "ERP-PO-45001234" });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.deepEqual([done.body.status, done.body.erp_reference], ["EXECUTED", "ERP-PO-45001234"]);
    assert.equal((await api("designer", "POST", `/purchase-agreements/${pa.number}/cancel`, { reason: "x" })).status, 409);
    assert.equal((await api("designer", "GET", "/purchase-agreements?status=EXECUTED")).body.total, 1);
    assert.equal((await api("designer", "GET", "/purchase-agreements?q=ERP-PO-4500")).body.total, 1);
  });

  test("a cancelled event stops; an agreement not yet executed can be cancelled with a reason", async () => {
    const second = (await api("designer", "POST", "/sourcing", { title: "Spare seals", scope: "A few seals", lines: [{ item: "PV-BEARING", quantity: 5 }] })).body;
    assert.equal((await api("designer", "POST", `/sourcing/${second.number}/cancel`, {})).status, 422);
    assert.equal((await api("designer", "POST", `/sourcing/${second.number}/cancel`, { reason: "No longer needed" })).body.status, "CANCELLED");
    assert.equal((await api("designer", "POST", `/sourcing/${second.number}/issue`)).status, 409);
    assert.equal((await api("designer", "GET", "/sourcing?status=CANCELLED")).body.total, 1);
    assert.equal((await api("designer", "GET", "/sourcing?status=NOPE")).status, 422);
  });

  test("records are found in search, and another department sees none of it", async () => {
    await search.reindexTenantAsync(h.db, { tenantId: h.tenant, limit: 5000 }, null, "test");
    const find = (who, q) => h.api(who, "GET", `/api/search?q=${encodeURIComponent(q)}&page_size=50`);
    const hits = (res) => (res.body.items || []).map((r) => `${r.object_type}:${r.code}`);
    assert.ok(hits(await find("designer", "widgetsup")).includes("mes_vendor:PV-A"));
    assert.ok(hits(await find("designer", "bearings")).includes("mes_sourcing_event:SRC-000001"));
    assert.ok(hits(await find("designer", "ERP-PO-45001234")).includes("mes_purchase_agreement:PA-000001"));
    assert.deepEqual(hits(await find("mfg", "widgetsup")).filter((x) => x.startsWith("mes_")), []);
    assert.equal((await api("mfg", "GET", `/sourcing/${ev.number}`)).status, 404);
    assert.equal((await api("mfg", "GET", "/vendors/PV-A")).status, 404);
    assert.equal((await api("nobody", "GET", "/vendors")).status, 403);
  });
});
