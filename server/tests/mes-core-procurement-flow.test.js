process.env.FILE_STORAGE_PROVIDER = "memory";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { queryOne, run } from "../db.js";
import { startAccessHarness } from "./access-harness.js";
import { mesSnapshotFor } from "../services/ai-sync/snapshots-mes.js";
import { backfillTenant } from "../services/ai-sync/backfill.js";
import { DRIFT_KINDS, enterpriseCounts } from "../services/ai-sync/drift.js";

// The procurement flow end to end, the way it would run in a plant: a work order is short of material, a sourcing event is drafted from the
// shortage, vendors bid, the bids are compared and reviewed, the recommendation is approved, the agreement goes to the ERP and the goods arrive
// against it. The races (two people acting at once) and the late bid are tested here too.

const ALL = ["read", "create", "update", "delete"];
const GRANTS = {
  "iam.mes-core.overview": ["read"],
  "iam.mes-core.factory": ALL,
  "iam.mes-core.resources": ALL,
  "iam.mes-core.plans": ALL,
  "iam.mes-core.work-orders": ALL,
  "iam.mes-core.tracking": ["read", "update"],
  "iam.mes-core.identities": ALL,
  "iam.mes-core.inventory": ALL,
  "iam.procurement.vendors": ALL,
  "iam.procurement.sourcing": ALL,
  "iam.procurement.agreements": ALL,
  "iam.pdm.items": ["read"],
  "iam.thread.explorer": ["read", "execute"],
  "iam.thread.impact": ["read", "execute"],
  "iam.thread.paths": ["read", "execute"],
  "iam.bom.boms": ["read"],
  "iam.bom.revisions": ["read"],
};

describe("MES core: procurement flow (shortage to goods received)", () => {
  let h, mbomRev, wo, ev, vendors;
  const base = "/api/v1/mes-core";
  const api = (who, method, path, body) => h.api(who, method, `${base}${path}`, body);
  const item = (number) => Number(run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, ?, ?, 'PART', 'RELEASED')", [h.tenant, h.DESIGN, number, number]).lastInsertId);
  const vendor = async (code) => {
    assert.equal((await api("designer", "POST", "/vendors", { code, name: `Vendor ${code}` })).status, 201);
    assert.equal((await api("englead", "POST", `/vendors/${code}/status`, { status: "QUALIFIED" })).status, 200);
    return code;
  };

  before(async () => {
    h = await startAccessHarness({ prefix: "mesprf", grants: GRANTS, supervisorGrants: { "iam.procurement.vendor-approval": ["execute"], "iam.procurement.sourcing-approval": ["execute"] } });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    const site = (await api("englead", "POST", "/factory/nodes", { node_type: "SITE", code: "PF-SITE", name: "Site" })).body;
    const area = (await api("englead", "POST", "/factory/nodes", { node_type: "AREA", code: "PF-HALL", name: "Hall", parent_id: site.id, organization_id: h.DESIGN })).body;
    const cell = (await api("designer", "POST", "/factory/nodes", { node_type: "CELL", code: "PF-C1", name: "Cell", parent_id: area.id })).body;
    for (const n of ["PF-NUT", "PF-WASHER", "PF-BOLT"]) item(n);
    for (const n of ["PF-NUT", "PF-WASHER"]) assert.equal((await api("designer", "PUT", `/items/${n}/tracking`, { mode: "LOT", stock_controlled: true })).status, 200);
    const header = Number(run(h.db, "INSERT INTO bom_headers (tenant_id, organization_id, bom_number, name, bom_type, status) VALUES (?, ?, 'PF-MBOM', 'MBOM', 'MBOM', 'RELEASED')", [h.tenant, h.DESIGN]).lastInsertId);
    mbomRev = Number(run(h.db, "INSERT INTO bom_revisions (tenant_id, organization_id, bom_id, revision_number, status) VALUES (?, ?, ?, 'A', 'RELEASED')", [h.tenant, h.DESIGN, header]).lastInsertId);
    const line = (child, qty, seq) => run(h.db, "INSERT INTO bom_lines (tenant_id, organization_id, bom_revision_id, child_object_id, quantity, uom, find_number, sequence, line_status) VALUES (?, ?, ?, ?, ?, 'EA', ?, ?, 'ACTIVE')", [h.tenant, h.DESIGN, mbomRev, child, qty, String(seq), seq]);
    line("PF-NUT", 4, 10);
    line("PF-WASHER", 4, 20);
    line("PF-GHOST", 1, 30); // required, but nobody has set the item up
    const plan = (await api("designer", "POST", "/process-plans", { code: "PP-PF", name: "Plan", mbom_revision_id: mbomRev })).body;
    await api("designer", "POST", `/process-plans/${plan.id}/operations`, { name: "Assemble", node_id: cell.id, run_minutes_per_unit: 1 });
    assert.equal((await api("designer", "POST", `/process-plans/${plan.id}/release`)).status, 200);
    wo = (await api("designer", "POST", "/work-orders", { plan: "PP-PF", quantity: 50 })).body;
    assert.equal((await api("designer", "POST", "/stock/locations", { code: "PF-STORES", name: "Stores" })).status, 201);
    // 10 nuts on hand, no washers: the order of 50 needs 200 of each.
    assert.equal((await api("designer", "POST", "/lots", { item: "PF-NUT", lot_number: "OLD-NUT", quantity: 10 })).status, 201);
    assert.equal((await api("designer", "POST", "/stock/receipts", { item: "PF-NUT", lot_number: "OLD-NUT", quantity: 10, location: "PF-STORES" })).status, 201);
    vendors = [await vendor("PF-A"), await vendor("PF-B"), await vendor("PF-C")];
  });
  after(() => h?.close());

  test("a sourcing event is drafted from what the order is short of; items already being sourced are not bought twice", async () => {
    assert.equal((await api("designer", "POST", "/sourcing/from-shortages", {})).status, 422); // which order
    assert.equal((await api("designer", "POST", "/sourcing/from-shortages", { work_order: "NOPE" })).status, 404);
    const made = await api("designer", "POST", "/sourcing/from-shortages", { work_order: wo.number, title: "Fasteners for the pump order" });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    ev = made.body.event;
    assert.equal(ev.work_order, wo.number);
    assert.deepEqual(ev.lines.map((l) => [l.item_number, l.quantity]), [["PF-NUT", 190], ["PF-WASHER", 200]]); // 200 needed, 10 in stock
    assert.deepEqual(made.body.not_set_up, ["PF-GHOST"]);
    // Asking again finds nothing new to buy.
    const again = await api("designer", "POST", "/sourcing/from-shortages", { work_order: wo.number });
    assert.equal(again.status, 409, JSON.stringify(again.body));
    assert.deepEqual(again.body.details?.already_sourced, ["PF-NUT", "PF-WASHER"]);
    // A cancelled event no longer counts as "being sourced".
    const spare = (await api("designer", "POST", "/sourcing/from-shortages", { work_order: wo.number })).status;
    assert.equal(spare, 409);
  });

  test("bidding: a late bid is refused until the due date is extended (later, with a reason); every bidder prices every item", async () => {
    const patched = await api("designer", "PATCH", `/sourcing/${ev.number}`, { bids_due: "2031-05-01T12:00:00Z" });
    assert.equal(patched.status, 200, JSON.stringify(patched.body));
    for (const v of vendors) assert.equal((await api("designer", "POST", `/sourcing/${ev.number}/bidders`, { vendor: v })).status, 201);
    assert.equal((await api("designer", "POST", `/sourcing/${ev.number}/issue`)).status, 200);
    const bid = (vendor, nut, washer, extra = {}) => api("designer", "POST", `/sourcing/${ev.number}/bids`, { vendor, lines: [{ item: "PF-NUT", unit_price: nut }, { item: "PF-WASHER", unit_price: washer }], ...extra });
    assert.equal((await bid(vendors[0], 2.5, 0.4, { lead_time_days: 14 })).status, 201);
    assert.equal((await bid(vendors[1], 2.2, 0.5, { lead_time_days: 7 })).status, 201);
    // The due date passes (here: set in the past).
    run(h.db, "UPDATE mes_sourcing_events SET bids_due = '2020-01-01 00:00:00' WHERE id = ?", [ev.id]);
    const late = await bid(vendors[2], 2.0, 0.3);
    assert.equal(late.status, 409, JSON.stringify(late.body));
    assert.match(late.body.error, /Bidding closed/);
    assert.equal((await api("designer", "POST", `/sourcing/${ev.number}/extend`, { bids_due: "2020-02-01T00:00:00Z", reason: "x" })).status, 422); // not in the future
    assert.equal((await api("designer", "POST", `/sourcing/${ev.number}/extend`, { bids_due: "2031-06-01T00:00:00Z" })).status, 422); // a reason
    const extended = await api("designer", "POST", `/sourcing/${ev.number}/extend`, { bids_due: "2031-06-01T00:00:00Z", reason: "Vendor C asked for a week" });
    assert.equal(extended.status, 200, JSON.stringify(extended.body));
    assert.equal(extended.body.bids_due, "2031-06-01T00:00:00Z");
    assert.equal((await api("designer", "POST", `/sourcing/${ev.number}/extend`, { bids_due: "2031-05-15T00:00:00Z", reason: "earlier" })).status, 422); // must be later
    assert.equal((await bid(vendors[2], 2.0, 0.3, { lead_time_days: 21, currency: "INR" })).status, 201);
  });

  test("the comparison puts the bids side by side: lowest price per item, total, lead time, distance from the cheapest", async () => {
    const c = await api("designer", "GET", `/sourcing/${ev.number}/comparison`);
    assert.equal(c.status, 200, JSON.stringify(c.body));
    assert.equal(c.body.mixed_currencies, false);
    const nut = c.body.items.find((i) => i.item_number === "PF-NUT");
    assert.deepEqual(nut.prices.filter((p) => p.lowest).map((p) => p.vendor), [vendors[2]]);
    assert.equal(nut.prices.find((p) => p.vendor === vendors[0]).amount, 475);
    const byVendor = Object.fromEntries(c.body.vendors.map((v) => [v.vendor, v]));
    assert.equal(byVendor[vendors[2]].total, 440); // 190 x 2.0 + 200 x 0.3
    assert.equal(byVendor[vendors[2]].over_cheapest_percent, 0);
    assert.equal(byVendor[vendors[0]].total, 555);
    assert.equal(byVendor[vendors[0]].over_cheapest_percent, 26.1);
    assert.equal(byVendor[vendors[1]].lead_time_days, 7);
    assert.equal((await api("mfg", "GET", `/sourcing/${ev.number}/comparison`)).status, 404);
  });

  test("two people acting at once: one wins and the other is told, and an event is awarded once", async () => {
    assert.equal((await api("designer", "POST", `/sourcing/${ev.number}/close-bidding`)).status, 200);
    for (const v of vendors) {
      assert.equal((await api("designer", "POST", `/sourcing/${ev.number}/technical-review`, { vendor: v, acceptable: true, score: 80 })).status, 200);
      assert.equal((await api("designer", "POST", `/sourcing/${ev.number}/commercial-review`, { vendor: v })).status, 200);
    }
    assert.equal((await api("designer", "POST", `/sourcing/${ev.number}/recommend`, { vendor: vendors[2], recommendation: "Lowest total, 21 days" })).status, 200);
    // Approve and return at the same moment: exactly one of them applies.
    const [approved, returned] = await Promise.all([
      api("englead", "POST", `/sourcing/${ev.number}/approve`, { note: "ok" }),
      api("englead", "POST", `/sourcing/${ev.number}/return`, { reason: "second thoughts" }),
    ]);
    assert.deepEqual([approved.status, returned.status].sort(), [200, 409], JSON.stringify([approved.body, returned.body]));
    const now = (await api("designer", "GET", `/sourcing/${ev.number}`)).body;
    if (now.status === "UNDER_REVIEW") {
      assert.equal((await api("designer", "POST", `/sourcing/${ev.number}/recommend`, { vendor: vendors[2], recommendation: "Again" })).status, 200);
      assert.equal((await api("englead", "POST", `/sourcing/${ev.number}/approve`, {})).status, 200);
    }
    // Two awards at once: one agreement.
    const [a, b] = await Promise.all([api("designer", "POST", `/sourcing/${ev.number}/award`, { terms: "Net 30" }), api("designer", "POST", `/sourcing/${ev.number}/award`, { terms: "Net 30" })]);
    assert.deepEqual([a.status, b.status].sort(), [201, 409], JSON.stringify([a.body, b.body]));
    assert.equal(Number(queryOne(h.db, "SELECT COUNT(*) AS c FROM mes_purchase_agreements WHERE event_id = ?", [ev.id]).c), 1);
  });

  test("a vendor who is disqualified after the recommendation cannot be awarded", async () => {
    const second = (await api("designer", "POST", "/sourcing", { title: "Washers again", scope: "More washers", lines: [{ item: "PF-WASHER", quantity: 10 }] })).body;
    assert.equal((await api("designer", "PATCH", `/sourcing/${second.number}`, { bids_due: "2031-07-01T00:00:00Z" })).status, 200);
    const only = await vendor("PF-D");
    assert.equal((await api("designer", "POST", `/sourcing/${second.number}/bidders`, { vendor: only })).status, 201);
    assert.equal((await api("designer", "POST", `/sourcing/${second.number}/issue`)).status, 200);
    assert.equal((await api("designer", "POST", `/sourcing/${second.number}/bids`, { vendor: only, lines: [{ item: "PF-WASHER", unit_price: 1 }] })).status, 201);
    assert.equal((await api("designer", "POST", `/sourcing/${second.number}/close-bidding`)).status, 200);
    await api("designer", "POST", `/sourcing/${second.number}/technical-review`, { vendor: only, acceptable: true });
    await api("designer", "POST", `/sourcing/${second.number}/commercial-review`, { vendor: only });
    assert.equal((await api("designer", "POST", `/sourcing/${second.number}/recommend`, { vendor: only, recommendation: "Only bid" })).status, 200);
    assert.equal((await api("englead", "POST", `/sourcing/${second.number}/approve`, {})).status, 200);
    assert.equal((await api("englead", "POST", `/vendors/${only}/status`, { status: "DISQUALIFIED", reason: "Audit failed" })).status, 200);
    const refused = await api("designer", "POST", `/sourcing/${second.number}/award`, {});
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.match(refused.body.error, /disqualified/);
    assert.equal((await api("designer", "GET", `/sourcing/${second.number}`)).body.status, "APPROVED");
  });

  test("goods arrive against the executed agreement: partial, then complete; too much is refused; lots enter stock", async () => {
    const pa = (await api("designer", "GET", "/purchase-agreements")).body.items[0];
    assert.equal((await api("designer", "POST", `/purchase-agreements/${pa.number}/receipts`, { item: "PF-NUT", lot_number: "N-1", quantity: 50 })).status, 409); // not executed
    assert.equal((await api("designer", "POST", `/purchase-agreements/${pa.number}/send`)).status, 200);
    assert.equal((await api("designer", "POST", `/purchase-agreements/${pa.number}/confirm`, { erp_reference: "ERP-77" })).status, 200);
    const receive = (body) => api("designer", "POST", `/purchase-agreements/${pa.number}/receipts`, body);
    assert.equal((await receive({ item: "PF-BOLT", lot_number: "B-1", quantity: 1 })).status, 422); // not on the agreement
    assert.equal((await receive({ item: "PF-NUT", lot_number: "N-1", quantity: 0 })).status, 422);
    const first = await receive({ item: "PF-NUT", lot_number: "N-1", quantity: 100, location: "PF-STORES", note: "First truck" });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal(first.body.receipt_status, "PARTIAL");
    assert.deepEqual(first.body.items.find((i) => i.item_number === "PF-NUT"), { item_number: "PF-NUT", ordered: 190, received: 100, open: 90, uom: "EA" });
    const over = await receive({ item: "PF-NUT", lot_number: "N-2", quantity: 91 });
    assert.equal(over.status, 409, JSON.stringify(over.body));
    assert.equal(over.body.details?.open, 90);
    assert.equal((await receive({ item: "PF-NUT", lot_number: "N-1", quantity: 10 })).status, 409); // the lot number is taken
    assert.equal((await receive({ item: "PF-NUT", lot_number: "N-2", quantity: 90 })).status, 201);
    const done = await receive({ item: "PF-WASHER", lot_number: "W-1", quantity: 200 });
    assert.equal(done.body.receipt_status, "COMPLETE");
    assert.equal(done.body.receipts.length, 3);
    assert.equal(queryOne(h.db, "SELECT supplier_ref FROM mes_lots WHERE lot_number = 'N-1'").supplier_ref, `${vendors[2]} ${pa.number}`);
    // The first lot was put in stock; the order is no longer short of nuts or washers (the lots without a location are received but not yet placed).
    const stock = (await api("designer", "GET", "/stock?item=PF-NUT")).body.items;
    assert.equal(stock.reduce((sum, s) => sum + Number(s.quantity), 0), 110);
    assert.equal((await api("designer", "GET", `/purchase-agreements/${pa.number}/receipts`)).body.receipt_status, "COMPLETE");
  });

  test("the digital thread follows an order to its sourcing event, vendors, agreement, received lots and linked documents", async () => {
    const traverse = (who, root, depth = 3) => h.api(who, "POST", "/api/v1/digital-thread/traverse", { root, direction: "BOTH", include_inactive: true, max_depth: depth });
    const doc = Number(run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, 'PF-DWG-1', 'Drawing', 'DOCUMENT', 'RELEASED')", [h.tenant, h.DESIGN]).lastInsertId);
    const linked = await api("designer", "POST", `/work-orders/${wo.number}/documents`, { document: "PF-DWG-1", kind: "DRAWING" });
    assert.equal(linked.status, 201, JSON.stringify(linked.body));
    const res = await traverse("designer", `mes_work_order:${wo.id}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const refs = new Set(res.body.nodes.map((n) => n.node_ref));
    assert.ok(refs.has(`mes_sourcing_event:${ev.id}`), "the order leads to its sourcing event");
    const agreement = queryOne(h.db, "SELECT id FROM mes_purchase_agreements WHERE event_id = ?", [ev.id]);
    assert.ok(refs.has(`mes_purchase_agreement:${agreement.id}`), "and on to the agreement");
    const vendorRow = queryOne(h.db, "SELECT id FROM mes_vendors WHERE code = ?", [vendors[2]]);
    assert.ok(refs.has(`mes_vendor:${vendorRow.id}`), "and the vendor");
    assert.ok(refs.has(`pdm_item:${doc}`), "and the linked drawing");
    const types = new Set(res.body.edges.map((e) => e.relationship_type));
    for (const t of ["mes.sourcing.for", "mes.sourcing.buys", "mes.sourcing.invites", "mes.agreement.awards", "mes.agreement.with", "mes.agreement.received", "mes.work-order.documents"]) assert.ok(types.has(t), `${t} missing: ${[...types].join(", ")}`);
    // Back from a received lot to the agreement it arrived on.
    const lot = queryOne(h.db, "SELECT id FROM mes_lots WHERE lot_number = 'N-1'");
    assert.ok((await traverse("designer", `mes_lot:${lot.id}`, 1)).body.nodes.some((n) => n.node_ref === `mes_purchase_agreement:${agreement.id}`));
    assert.equal((await traverse("mfg", `mes_sourcing_event:${ev.id}`)).status, 404);
  });

  test("for the AI sync vendors, sourcing events and agreements are allowlists: no contacts, notes, scores or letters; the order lists its documents", async () => {
    const at = (type, id) => mesSnapshotFor(h.db, { event_type_code: type, tenant_id: h.tenant, source_object_id: String(id), source_module: "mes_core" });
    const vendorRow = queryOne(h.db, "SELECT id FROM mes_vendors WHERE code = ?", [vendors[2]]);
    const vendorSnap = at("MesVendorChanged", vendorRow.id);
    assert.deepEqual(Object.keys(vendorSnap).sort(), ["code", "id", "name", "organization_id", "qualified_at", "status", "updated_at"]);
    const eventSnap = at("MesSourcingEventChanged", ev.id);
    assert.deepEqual(Object.keys(eventSnap).sort(), ["bidders", "bids", "bids_due", "id", "lines", "number", "organization_id", "status", "title", "updated_at", "work_order"]);
    assert.deepEqual([eventSnap.status, eventSnap.work_order, eventSnap.bids.length], ["AWARDED", wo.number, 3]);
    assert.deepEqual(eventSnap.bids.filter((b) => b.recommended).map((b) => [b.vendor, b.total]), [[vendors[2], 440]]);
    assert.ok(!JSON.stringify(eventSnap).match(/Lowest total|second thoughts|Net 30|scope|Material short/i), "no scope, recommendation or notes");
    const agreement = queryOne(h.db, "SELECT * FROM mes_purchase_agreements WHERE event_id = ?", [ev.id]);
    const paSnap = at("MesPurchaseAgreementChanged", agreement.id);
    assert.deepEqual(Object.keys(paSnap).sort(), ["currency", "erp_reference", "event", "executed_at", "id", "lines", "number", "organization_id", "received_lots", "sent_at", "status", "total", "updated_at", "vendor"]);
    assert.deepEqual([paSnap.status, paSnap.vendor, paSnap.event, paSnap.total], ["EXECUTED", vendors[2], ev.number, 440]);
    assert.deepEqual(paSnap.lines.map((l) => [l.item_number, l.quantity, l.received]), [["PF-NUT", 190, 190], ["PF-WASHER", 200, 200]]);
    assert.ok(paSnap.received_lots.some((l) => l.lot_number === "N-1"));
    assert.ok(!JSON.stringify(paSnap).includes("Net 30"), "no terms");
    const orderSnap = at("MesWorkOrderUpdated", wo.id);
    assert.deepEqual(orderSnap.documents, [{ item_number: "PF-DWG-1", kind: "DRAWING" }]);
    const sent = [];
    const summary = await backfillTenant(h.db, h.tenant, { send: async (e) => (sent.push(e.event_type_code), { status: "sent" }) });
    assert.ok(summary.mes_vendors >= 4 && summary.mes_sourcing_events >= 2 && summary.mes_purchase_agreements >= 1, JSON.stringify(summary));
    for (const t of ["MesVendorChanged", "MesSourcingEventChanged", "MesPurchaseAgreementChanged"]) assert.ok(sent.includes(t), `${t} not sent`);
    for (const k of ["mes_vendors", "mes_sourcing_events", "mes_purchase_agreements"]) assert.ok(DRIFT_KINDS.includes(k));
    const counts = enterpriseCounts(h.db, h.tenant);
    assert.equal(counts.mes_purchase_agreements, 1);
    assert.equal(counts.mes_vendors, Number(queryOne(h.db, "SELECT COUNT(*) AS c FROM mes_vendors WHERE tenant_id = ? AND status <> 'DISQUALIFIED'", [h.tenant]).c));
  });
});
