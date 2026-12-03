process.env.FILE_STORAGE_PROVIDER = "memory";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { queryAll, queryOne, run } from "../db.js";
import { startAccessHarness } from "./access-harness.js";
import { mesSnapshotFor } from "../services/ai-sync/snapshots-mes.js";
import { backfillTenant } from "../services/ai-sync/backfill.js";
import { DRIFT_KINDS, enterpriseCounts } from "../services/ai-sync/drift.js";
import { drainIndexQueueAsync } from "../services/search/indexing.js";

const ALL = ["read", "create", "update", "delete"];
const READ_EXEC = ["read", "execute"];
const GRANTS = {
  "iam.mes-core.overview": ["read"],
  "iam.mes-core.factory": ALL,
  "iam.mes-core.resources": ALL,
  "iam.mes-core.plans": ALL,
  "iam.mes-core.work-orders": ALL,
  "iam.mes-core.execution": ["read", "create", "update"],
  "iam.mes-core.tracking": ["read", "update"],
  "iam.mes-core.identities": ALL,
  "iam.pdm.items": ["read"],
  "iam.bom.boms": ["read"],
  "iam.bom.revisions": ["read"],
  "iam.thread.explorer": READ_EXEC,
  "iam.thread.impact": READ_EXEC,
  "iam.thread.paths": READ_EXEC,
  "iam.search.global": ["read"],
};

describe("AI sync of MES lots, serials and executions (enterprise side)", () => {
  let h;
  const base = "/api/v1/mes-core";
  const api = (who, method, path, body) => h.api(who, method, `${base}${path}`, body);
  let cell, asha, wo, execution, serials, nutLot, subItem, nutItem;

  const event = (type, id) => ({ event_type_code: type, tenant_id: h.tenant, source_object_id: id, source_module: "mes_core" });
  const queued = (type, id) => queryOne(h.db, "SELECT operation, status FROM search_index_status WHERE tenant_id = ? AND object_type = ? AND object_id = ?", [h.tenant, type, String(id)]);

  before(async () => {
    h = await startAccessHarness({ prefix: "aisyncgen", grants: GRANTS });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    const site = (await api("englead", "POST", "/factory/nodes", { node_type: "SITE", code: "RC-SITE", name: "Site" })).body;
    const area = (await api("englead", "POST", "/factory/nodes", { node_type: "AREA", code: "RC-HALL", name: "Hall", parent_id: site.id, organization_id: h.DESIGN })).body;
    cell = (await api("designer", "POST", "/factory/nodes", { node_type: "CELL", code: "RC-C1", name: "Cell", parent_id: area.id })).body;
    asha = (await api("designer", "POST", "/resources", { code: "RC-ASHA", name: "Asha", resource_type: "OPERATOR", node_id: cell.id, user_id: h.people.designer.id })).body;
    const item = (n) => Number(run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, ?, ?, 'PART', 'RELEASED')", [h.tenant, h.DESIGN, n, n]).lastInsertId);
    nutItem = item("RC-NUT");
    subItem = item("RC-SUB");
    assert.equal((await api("designer", "PUT", "/items/RC-NUT/tracking", { mode: "LOT" })).status, 200);
    assert.equal((await api("designer", "PUT", "/items/RC-SUB/tracking", { mode: "SERIAL", serial_pattern: "{item}-{seq:3}" })).status, 200);
    const plan = (await api("designer", "POST", "/process-plans", { code: "RC-PP", name: "Plan", item: "RC-SUB" })).body;
    assert.ok(plan.id, JSON.stringify(plan));
    await api("designer", "POST", `/process-plans/${plan.id}/operations`, { name: "Make", node_id: cell.id, run_minutes_per_unit: 1 });
    await api("designer", "POST", `/process-plans/${plan.id}/operations/OP10/resources`, { resource_type: "OPERATOR" });
    assert.equal((await api("designer", "POST", `/process-plans/${plan.id}/release`)).status, 200);
    nutLot = (await api("designer", "POST", "/lots", { item: "RC-NUT", lot_number: "RCV-THREAD-1", quantity: 100, supplier_ref: "PO-widgetco" })).body;
    assert.ok(nutLot.id, JSON.stringify(nutLot));
    wo = (await api("designer", "POST", "/work-orders", { plan: "RC-PP", quantity: 2 })).body;
    assert.equal((await api("designer", "POST", `/work-orders/${wo.id}/release`)).status, 200);
    assert.equal((await api("designer", "POST", `/work-orders/${wo.id}/operations/OP10/schedule`, { start: "2027-06-01T05:00:00Z", resource_ids: [asha.id], allow_overlap: true })).status, 200);
    const started = await api("designer", "POST", `/work-orders/${wo.id}/operations/OP10/executions`, {});
    assert.equal(started.status, 201, JSON.stringify(started.body));
    execution = started.body.execution;
    await drainIndexQueueAsync(h.db, { limit: 2000, tenantId: h.tenant });
    assert.equal((await api("designer", "POST", `/executions/${execution.id}/consume`, { item: "RC-NUT", lot_number: "RCV-THREAD-1", quantity: 4 })).status, 201);
    assert.equal(queued("mes_lot", nutLot.id)?.operation, "upsert", "drawing down a lot queues its index entry");
    const ended = await api("designer", "POST", `/executions/${execution.id}/end`, { accepted: 2, generate_serials: true });
    assert.equal(ended.status, 200, JSON.stringify(ended.body));
    serials = ended.body.serials;
    assert.equal(serials.length, 2);
  });
  after(() => h?.close());

  test("a lot snapshot is an allowlist with the item, the work order and the lot it was split from", async () => {
    const lot = mesSnapshotFor(h.db, event("MesLotUpdated", String(nutLot.id)));
    assert.deepEqual(Object.keys(lot).sort(), ["expires_on", "id", "item_number", "lot_number", "organization_id", "quantity_initial", "quantity_remaining", "source", "split_from", "status", "supplier_ref", "uom", "updated_at", "work_order"]);
    assert.equal(lot.item_number, "RC-NUT");
    assert.equal(lot.quantity_remaining, 96);
    assert.equal(lot.split_from, null);
    const split = await api("designer", "POST", `/lots/${nutLot.id}/split`, { quantity: 10, lot_number: "RCV-THREAD-1-B" });
    assert.equal(split.status, 201, JSON.stringify(split.body));
    assert.equal(mesSnapshotFor(h.db, event("MesLotCreated", String(split.body.created.id))).split_from, "RCV-THREAD-1");
    assert.equal(mesSnapshotFor(h.db, event("MesLotSplit", String(nutLot.id))).quantity_remaining, 86);
  });

  test("a serial snapshot names its item and work order, and its status follows the work order", () => {
    const serial = mesSnapshotFor(h.db, event("MesSerialCreated", String(serials[0].id)));
    assert.deepEqual(Object.keys(serial).sort(), ["id", "item_number", "organization_id", "serial_number", "status", "updated_at", "work_order"]);
    assert.equal(serial.status, "FINISHED");
    assert.equal(serial.work_order, wo.number);
  });

  test("an execution snapshot carries quantities, times and what it used, but not who did it", () => {
    const e = mesSnapshotFor(h.db, event("MesExecutionEnded", String(execution.id)));
    assert.equal(e.work_order, wo.number);
    assert.equal(e.operation, "OP10");
    assert.equal(e.status, "ENDED");
    assert.equal(e.qty_accepted, 2);
    assert.match(e.started_at, /Z$/);
    assert.deepEqual(e.consumed.map((c) => [c.item_number, c.lot_number, c.quantity]), [["RC-NUT", "RCV-THREAD-1", 4]]);
    assert.ok(!JSON.stringify(e).match(/operator|notes|reason|user/i), JSON.stringify(e));
    assert.equal(mesSnapshotFor(h.db, event("MesMaterialConsumed", String(execution.id))).id, e.id);
  });

  test("using a lot or finishing a serial publishes an update, so the copies follow", async () => {
    const events = (type, id) => h.db && queryAll(h.db, "SELECT 1 FROM event_records WHERE tenant_id = ? AND event_type_code = ? AND source_object_id = ?", [h.tenant, type, String(id)]);
    assert.ok(events("MesLotUpdated", nutLot.id).length >= 1, "drawing down a lot publishes MesLotUpdated");
    assert.ok(events("MesSerialUpdated", serials[0].id).length >= 1, "finishing a serial publishes MesSerialUpdated");
  });

  test("an unknown or foreign-tenant id gives no snapshot", () => {
    assert.equal(mesSnapshotFor(h.db, event("MesLotUpdated", "999999999")), null);
    assert.equal(mesSnapshotFor(h.db, { ...event("MesSerialUpdated", String(serials[0].id)), tenant_id: h.tenant + 999 }), null);
  });

  test("the backfill sends lots, serials and executions after the work orders", async () => {
    const sent = [];
    const summary = await backfillTenant(h.db, h.tenant, { send: async (ev, snap) => (sent.push([ev.event_type_code, snap]), { status: "sent" }) });
    assert.ok(summary.mes_lots >= 2 && summary.mes_serials === 2 && summary.mes_executions >= 1, JSON.stringify(summary));
    const order = sent.map(([t]) => t);
    assert.ok(order.lastIndexOf("MesWorkOrderUpdated") < order.indexOf("MesLotUpdated"));
    assert.ok(order.lastIndexOf("MesSerialUpdated") < order.indexOf("MesExecutionEnded"));
  });

  test("the drift check counts MES records the way the AI side does", () => {
    for (const kind of ["mes_nodes", "mes_resources", "mes_plans", "mes_work_orders", "mes_lots", "mes_serials", "mes_executions"]) assert.ok(DRIFT_KINDS.includes(kind), kind);
    const counts = enterpriseCounts(h.db, h.tenant);
    assert.equal(counts.mes_serials, 2);
    assert.ok(counts.mes_lots >= 2 && counts.mes_executions === 1 && counts.mes_work_orders === 1 && counts.mes_nodes === 3, JSON.stringify(counts));
    run(h.db, "UPDATE mes_lots SET status = 'SCRAPPED' WHERE id = ?", [nutLot.id]);
    assert.equal(enterpriseCounts(h.db, h.tenant).mes_lots, counts.mes_lots - 1, "a scrapped lot is archived on the AI side, so it is not counted");
  });
});
