process.env.FILE_STORAGE_PROVIDER = "memory";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { queryOne, run } from "../db.js";
import { startAccessHarness } from "./access-harness.js";
import * as search from "../services/search.js";
import { mesSnapshotFor } from "../services/ai-sync/snapshots-mes.js";
import { backfillTenant } from "../services/ai-sync/backfill.js";
import { DRIFT_KINDS, enterpriseCounts } from "../services/ai-sync/drift.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = {
  "iam.mes-core.overview": ["read"],
  "iam.mes-core.factory": ALL,
  "iam.mes-core.resources": ALL,
  "iam.mes-core.plans": ALL,
  "iam.mes-core.work-orders": ALL,
  "iam.mes-core.execution": ["read", "create", "update"],
  "iam.mes-core.tracking": ["read", "update"],
  "iam.mes-core.identities": ALL,
  "iam.mes-core.dispatch": ALL,
  "iam.pdm.items": ["read"],
  "iam.thread.explorer": ["read", "execute"],
  "iam.thread.impact": ["read", "execute"],
  "iam.thread.paths": ["read", "execute"],
  "iam.bom.boms": ["read"],
  "iam.bom.revisions": ["read"],
  "iam.search.global": ["read"],
};

describe("MES core: dispatch lists (finished goods; one order, many lists)", () => {
  let h, cell, asha, unitsA, unitsB, lotWo;
  const base = "/api/v1/mes-core";
  const api = (who, method, path, body) => h.api(who, method, `${base}${path}`, body);
  const item = (n) => Number(run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, ?, ?, 'PART', 'RELEASED')", [h.tenant, h.DESIGN, n, n]).lastInsertId);
  let day = 0;

  // Runs one work order through its only operation, so its output is finished.
  const build = async (planCode, quantity, endBody, header = {}) => {
    const wo = (await api("designer", "POST", "/work-orders", { plan: planCode, quantity, ...header })).body;
    assert.equal((await api("designer", "POST", `/work-orders/${wo.id}/release`)).status, 200);
    day += 1;
    assert.equal((await api("designer", "POST", `/work-orders/${wo.id}/operations/OP10/schedule`, { start: `2027-08-${String(day).padStart(2, "0")}T05:00:00Z`, resource_ids: [asha.id], allow_overlap: true })).status, 200);
    const ex = (await api("designer", "POST", `/work-orders/${wo.id}/operations/OP10/executions`, {})).body.execution;
    const ended = await api("designer", "POST", `/executions/${ex.id}/end`, { accepted: quantity, ...endBody });
    assert.equal(ended.status, 200, JSON.stringify(ended.body));
    return { wo, ...ended.body };
  };
  const dsp = (who, method, path, body) => api(who, method, `/dispatch-lists${path}`, body);

  before(async () => {
    h = await startAccessHarness({ prefix: "mesdsp", grants: GRANTS });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    const site = (await api("englead", "POST", "/factory/nodes", { node_type: "SITE", code: "DS-SITE", name: "Site" })).body;
    const area = (await api("englead", "POST", "/factory/nodes", { node_type: "AREA", code: "DS-HALL", name: "Hall", parent_id: site.id, organization_id: h.DESIGN })).body;
    cell = (await api("designer", "POST", "/factory/nodes", { node_type: "CELL", code: "DS-C1", name: "Cell", parent_id: area.id })).body;
    asha = (await api("designer", "POST", "/resources", { code: "DS-ASHA", name: "Asha", resource_type: "OPERATOR", node_id: cell.id, user_id: h.people.designer.id })).body;
    for (const n of ["DS-PUMP", "DS-GREASE"]) item(n);
    assert.equal((await api("designer", "PUT", "/items/DS-PUMP/tracking", { mode: "SERIAL", serial_pattern: "{item}-{seq:3}" })).status, 200);
    assert.equal((await api("designer", "PUT", "/items/DS-GREASE/tracking", { mode: "LOT" })).status, 200);
    for (const [code, it] of [["PP-DSP", "DS-PUMP"], ["PP-DSG", "DS-GREASE"]]) {
      const plan = (await api("designer", "POST", "/process-plans", { code, name: code, item: it })).body;
      await api("designer", "POST", `/process-plans/${plan.id}/operations`, { name: "Make", node_id: cell.id, run_minutes_per_unit: 1 });
      await api("designer", "POST", `/process-plans/${plan.id}/operations/OP10/resources`, { resource_type: "OPERATOR" });
      assert.equal((await api("designer", "POST", `/process-plans/${plan.id}/release`)).status, 200);
    }
    unitsA = await build("PP-DSP", 5, { generate_serials: true }, { customer: "Acme Rail" });
    unitsB = await build("PP-DSP", 2, { generate_serials: true });
    lotWo = await build("PP-DSG", 100, { lots: [{ lot_number: "GR-1", quantity: 100 }] });
  });
  after(() => h?.close());

  let first, second;

  test("the finished goods of an order are listed as free, with what was ordered and made", async () => {
    const goods = await api("designer", "GET", `/work-orders/${unitsA.wo.id}/finished-goods`);
    assert.equal(goods.status, 200, JSON.stringify(goods.body));
    assert.equal(goods.body.serials.length, 5);
    assert.ok(goods.body.serials.every((s) => s.state === "FREE"));
    assert.deepEqual({ ...goods.body.totals }, { ordered: 5, made: 5, on_open_lists: 0, dispatched: 0, free: 5, still_to_make: 0 });
    assert.equal((await api("designer", "GET", "/work-orders/NOPE/finished-goods")).status, 404);
  });

  test("a list takes finished units; the customer comes from the order when it is not given; a unit is on one list only", async () => {
    const serials = unitsA.serials;
    assert.equal((await dsp("designer", "POST", "", { lines: [] })).status, 422); // no customer, no goods
    const created = await dsp("designer", "POST", "", { customer_ref: "PO-1", ship_to: "Gate 4, Pune", lines: [{ serial_id: serials[0].id }, { serial_id: serials[1].id }] });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    first = created.body;
    assert.equal(first.number, "DSP-000001");
    assert.equal(first.customer, "Acme Rail");
    assert.equal(first.status, "DRAFT");
    assert.equal(first.line_count, 2);
    assert.deepEqual(first.work_orders, [unitsA.wo.number]);
    const again = await dsp("designer", "POST", "", { customer: "Other", lines: [{ serial_id: serials[0].id }] });
    assert.equal(again.status, 409, JSON.stringify(again.body));
    assert.match(again.body.error, /already on dispatch list DSP-000001/);
    // By item and number too.
    const added = await dsp("designer", "POST", `/${first.number}/lines`, { lines: [{ item: "DS-PUMP", serial_number: serials[2].serial_number }] });
    assert.equal(added.status, 201, JSON.stringify(added.body));
    assert.equal(added.body.line_count, 3);
  });

  test("one order can be sent in several lists; the order shows what is where", async () => {
    const serials = unitsA.serials;
    const created = await dsp("designer", "POST", "", { customer: "Acme Rail", lines: [{ serial_id: serials[3].id }] });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    second = created.body;
    assert.equal(second.number, "DSP-000002");
    const goods = (await api("designer", "GET", `/work-orders/${unitsA.wo.id}/finished-goods`)).body;
    assert.equal(goods.dispatch_lists.length, 2);
    assert.equal(goods.totals.on_open_lists, 4);
    assert.equal(goods.totals.free, 1);
    assert.equal(goods.serials.find((s) => s.id === serials[3].id).dispatch_list, "DSP-000002");
    const byOrder = await dsp("designer", "GET", `?work_order=${unitsA.wo.number}`);
    assert.equal(byOrder.body.total, 2);
  });

  test("goods that are not finished, or not made by an order, cannot go on a list", async () => {
    run(h.db, "UPDATE mes_serials SET status = 'SCRAPPED' WHERE id = ?", [unitsB.serials[0].id]);
    assert.equal((await dsp("designer", "POST", "", { customer: "X", lines: [{ serial_id: unitsB.serials[0].id }] })).status, 409);
    run(h.db, "UPDATE mes_serials SET status = 'FINISHED' WHERE id = ?", [unitsB.serials[0].id]);
    assert.equal((await dsp("designer", "POST", "", { customer: "X", lines: [{ serial_id: 999999 }] })).status, 404);
    assert.equal((await dsp("designer", "POST", "", { customer: "X", lines: [{}] })).status, 422);
    // Nothing was kept from the failed attempts.
    assert.equal((await dsp("designer", "GET", "")).body.total, 2);
  });

  test("a lot is shared by quantity: the lists together cannot promise more than the lot holds", async () => {
    const lotLine = (quantity) => ({ item: "DS-GREASE", lot_number: "GR-1", quantity });
    const a = await dsp("designer", "POST", "", { customer: "Acme Rail", lines: [lotLine(60)] });
    assert.equal(a.status, 201, JSON.stringify(a.body));
    const tooMuch = await dsp("designer", "POST", "", { customer: "Acme Rail", lines: [lotLine(50)] });
    assert.equal(tooMuch.status, 409, JSON.stringify(tooMuch.body));
    assert.equal(tooMuch.body.details?.available, 40);
    const b = await dsp("designer", "POST", "", { customer: "Acme Rail", lines: [lotLine(40)] });
    assert.equal(b.status, 201, JSON.stringify(b.body));
    assert.equal((await dsp("designer", "POST", "", { customer: "Acme Rail", lines: [{ item: "DS-GREASE", lot_number: "GR-1" }] })).status, 422); // no quantity
    const goods = (await api("designer", "GET", `/work-orders/${lotWo.wo.id}/finished-goods`)).body;
    assert.equal(goods.totals.on_open_lists, 100);
    assert.equal(goods.totals.free, 0);
    assert.equal(goods.lots[0].free, 0);
    // Cancelling frees the quantity again.
    assert.equal((await dsp("designer", "POST", `/${b.body.number}/cancel`, {})).status, 422); // a reason
    assert.equal((await dsp("designer", "POST", `/${b.body.number}/cancel`, { reason: "Customer cut the order" })).status, 200);
    assert.equal((await api("designer", "GET", `/work-orders/${lotWo.wo.id}/finished-goods`)).body.totals.free, 40);
  });

  test("the life of a list: draft, ready, dispatched (lots drawn down), delivered; goods are fixed once it is ready", async () => {
    assert.equal((await dsp("designer", "POST", `/${first.number}/dispatch`, {})).status, 409); // not ready
    const empty = await dsp("designer", "POST", "", { customer: "Empty Co" });
    assert.equal(empty.status, 201);
    assert.equal((await dsp("designer", "POST", `/${empty.body.number}/release`)).status, 409); // needs a line
    const ready = await dsp("designer", "POST", `/${first.number}/release`);
    assert.equal(ready.status, 200, JSON.stringify(ready.body));
    assert.equal(ready.body.status, "READY");
    assert.equal((await dsp("designer", "POST", `/${first.number}/lines`, { serial_id: unitsA.serials[4].id })).status, 409);
    assert.equal((await dsp("designer", "PATCH", `/${first.number}`, { ship_to: "Elsewhere" })).status, 409);
    assert.equal((await dsp("designer", "PATCH", `/${first.number}`, { tracking_ref: "TRK-1" })).status, 200);
    assert.equal((await dsp("designer", "POST", `/${first.number}/reopen`)).body.status, "DRAFT");
    const removed = await dsp("designer", "DELETE", `/${first.number}/lines/${first.lines[0].id}`);
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    assert.equal(removed.body.line_count, 2); // it had three
    await dsp("designer", "POST", `/${first.number}/lines`, { serial_id: unitsA.serials[0].id });
    assert.equal((await dsp("designer", "POST", `/${first.number}/release`)).status, 200);
    const gone = await dsp("designer", "POST", `/${first.number}/dispatch`, { carrier: "Blue Dart", tracking_ref: "BD-123" });
    assert.equal(gone.status, 200, JSON.stringify(gone.body));
    assert.equal(gone.body.status, "DISPATCHED");
    assert.equal(gone.body.carrier, "Blue Dart");
    assert.ok(gone.body.dispatched_at);
    assert.equal((await dsp("designer", "POST", `/${first.number}/cancel`, { reason: "Changed mind" })).status, 409); // gone out
    // A serial that went out stays FINISHED (service works on it) but is on a dispatched list; the order shows it.
    const goods = (await api("designer", "GET", `/work-orders/${unitsA.wo.id}/finished-goods`)).body;
    assert.equal(goods.totals.dispatched, 3);
    assert.equal(goods.serials.find((s) => s.id === unitsA.serials[0].id).state, "DISPATCHED");
    assert.equal(queryOne(h.db, "SELECT status FROM mes_serials WHERE id = ?", [unitsA.serials[0].id]).status, "FINISHED");
    assert.equal((await dsp("designer", "POST", `/${first.number}/deliver`)).body.status, "DELIVERED");
    // Lots are drawn down on dispatch, and the lot is used up at zero.
    const lotList = (await dsp("designer", "GET", "?status=DRAFT&q=Acme")).body.items.find((l) => l.unit_count === 60);
    assert.ok(lotList);
    assert.equal((await dsp("designer", "POST", `/${lotList.number}/release`)).status, 200);
    assert.equal((await dsp("designer", "POST", `/${lotList.number}/dispatch`, {})).status, 200);
    assert.equal(queryOne(h.db, "SELECT quantity_remaining, status FROM mes_lots WHERE lot_number = 'GR-1'").quantity_remaining, 40);
    const rest = (await dsp("designer", "POST", "", { customer: "Acme Rail", lines: [{ item: "DS-GREASE", lot_number: "GR-1", quantity: 40 }] })).body;
    await dsp("designer", "POST", `/${rest.number}/release`);
    assert.equal((await dsp("designer", "POST", `/${rest.number}/dispatch`, {})).status, 200);
    const lot = queryOne(h.db, "SELECT quantity_remaining, status FROM mes_lots WHERE lot_number = 'GR-1'");
    assert.equal(Number(lot.quantity_remaining), 0);
    assert.equal(lot.status, "CONSUMED");
  });

  test("goods spoiled after a list was made ready stop the dispatch, and nothing is drawn down", async () => {
    const list = (await dsp("designer", "POST", "", { customer: "Acme Rail", lines: [{ serial_id: unitsB.serials[1].id }] })).body;
    assert.equal((await dsp("designer", "POST", `/${list.number}/release`)).status, 200);
    run(h.db, "UPDATE mes_serials SET status = 'SCRAPPED' WHERE id = ?", [unitsB.serials[1].id]);
    const refused = await dsp("designer", "POST", `/${list.number}/dispatch`, {});
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.match(refused.body.error, /scrapped now/);
    assert.equal((await dsp("designer", "GET", `/${list.number}`)).body.status, "READY");
  });

  test("lists are found in search by those who may open them; a user without the permission is refused", async () => {
    await search.reindexTenantAsync(h.db, { tenantId: h.tenant, limit: 5000 }, null, "test");
    const find = (who, q) => h.api(who, "GET", `/api/search?q=${encodeURIComponent(q)}&page_size=50`);
    const hits = (res) => (res.body.items || []).map((r) => `${r.object_type}:${r.code}`);
    assert.ok(hits(await find("designer", "PO-1")).includes("mes_dispatch_list:DSP-000001") || hits(await find("designer", "DSP-000001")).includes("mes_dispatch_list:DSP-000001"));
    assert.ok(!hits(await find("mfg", "DSP-000001")).some((x) => x.startsWith("mes_dispatch_list")));
    assert.equal((await h.api("nobody", "GET", `${base}/dispatch-lists`)).status, 403);
  });

  test("in the digital thread a unit, a lot and an order lead to the dispatch lists that carried them", async () => {
    const traverse = (who, root, depth = 1) => h.api(who, "POST", "/api/v1/digital-thread/traverse", { root, direction: "BOTH", include_inactive: true, max_depth: depth });
    const list = (await dsp("designer", "GET", "?q=DSP-000001")).body.items[0];
    const bySerial = await traverse("designer", `mes_serial:${unitsA.serials[0].id}`);
    assert.equal(bySerial.status, 200, JSON.stringify(bySerial.body));
    assert.ok(bySerial.body.nodes.some((n) => n.node_ref === `mes_dispatch_list:${list.id}`), "the unit leads to its list");
    const node = bySerial.body.nodes.find((n) => n.node_ref === `mes_dispatch_list:${list.id}`);
    assert.equal(node.number, "DSP-000001");
    assert.equal(node.domain, "MANUFACTURING");
    const byOrder = await traverse("designer", `mes_work_order:${unitsA.wo.id}`);
    const types = new Set(byOrder.body.edges.map((e) => e.relationship_type));
    assert.ok(types.has("mes.dispatch.fulfils"), [...types].join(", "));
    const fromList = await traverse("designer", `mes_dispatch_list:${list.id}`);
    assert.ok(new Set(fromList.body.edges.map((e) => e.relationship_type)).has("mes.dispatch.carries"));
    assert.equal((await traverse("mfg", `mes_dispatch_list:${list.id}`)).status, 404);
    // A cancelled list is not on the thread of its goods.
    const cancelled = (await dsp("designer", "GET", "?status=CANCELLED")).body.items[0];
    assert.ok(cancelled);
    const lotThread = await traverse("designer", `mes_lot:${(await api("designer", "GET", "/lots?q=GR-1")).body.items[0].id}`);
    assert.ok(!lotThread.body.nodes.some((n) => n.node_ref === `mes_dispatch_list:${cancelled.id}`));
  });

  test("for the AI sync a dispatch list is an allowlist: customer, status and the goods, not the address, notes or tracking", async () => {
    const list = (await dsp("designer", "GET", "?q=DSP-000001")).body.items[0];
    await dsp("designer", "PATCH", `/${list.number}`, { notes: "Fragile, call before delivery" });
    const event = { event_type_code: "MesDispatchListChanged", tenant_id: h.tenant, source_object_id: String(list.id), source_module: "mes_core" };
    const snap = mesSnapshotFor(h.db, event);
    assert.deepEqual(Object.keys(snap).sort(), ["carrier", "customer", "customer_ref", "delivered_at", "dispatched_at", "id", "lines", "lines_truncated", "number", "organization_id", "planned_date", "status", "updated_at"]);
    assert.deepEqual([snap.number, snap.customer, snap.status], ["DSP-000001", "Acme Rail", "DELIVERED"]);
    assert.equal(snap.lines.length, 3);
    assert.deepEqual(Object.keys(snap.lines[0]).sort(), ["item_number", "lot_number", "quantity", "serial_id", "uom", "work_order"]);
    assert.ok(!JSON.stringify(snap).match(/Pune|Fragile|BD-123|TRK-1/), "no address, notes or tracking reference");
    assert.equal(mesSnapshotFor(h.db, { ...event, tenant_id: h.tenant + 999 }), null);
    const sent = [];
    const summary = await backfillTenant(h.db, h.tenant, { send: async (ev) => (sent.push(ev.event_type_code), { status: "sent" }) });
    assert.ok(summary.mes_dispatch_lists >= 3, JSON.stringify(summary));
    assert.ok(sent.includes("MesDispatchListChanged"));
    assert.ok(DRIFT_KINDS.includes("mes_dispatch_lists"));
    const live = Number(queryOne(h.db, "SELECT COUNT(*) AS c FROM mes_dispatch_lists WHERE tenant_id = ? AND status <> 'CANCELLED'", [h.tenant]).c);
    assert.equal(enterpriseCounts(h.db, h.tenant).mes_dispatch_lists, live);
  });
});
