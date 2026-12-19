process.env.FILE_STORAGE_PROVIDER = "memory";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { run } from "../db.js";
import { startAccessHarness } from "./access-harness.js";
import { AI_SYNC_EVENT_TYPES, aiForwardHandler, ensureAiSyncSubscriptions } from "../services/ai-sync/index.js";
import { backfillTenant } from "../services/ai-sync/backfill.js";
import { mesSnapshotFor } from "../services/ai-sync/snapshots-mes.js";
import { snapshotFor } from "../services/ai-sync/snapshots.js";
import { MAX_PAYLOAD_BYTES } from "../services/ai-sync/forward.js";
import { MES_CORE_EVENT_TYPES } from "../services/mes-core/constants.js";
import { getEventTypeRow } from "../services/events/registry.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = {
  "iam.mes-core.overview": ["read"],
  "iam.mes-core.factory": ALL,
  "iam.mes-core.resources": ALL,
  "iam.mes-core.plans": ALL,
  "iam.mes-core.work-orders": ALL,
  "iam.bom.boms": ["read"],
  "iam.bom.revisions": ["read"],
};

describe("AI sync of MES objects (enterprise side)", () => {
  let h;
  const base = "/api/v1/mes-core";
  const api = (who, method, path, body) => h.api(who, method, `${base}${path}`, body);
  let site, area, line, cell, cnc, plan, wo, mbomRev, bopId;
  const event = (type, id) => ({ event_type_code: type, tenant_id: h.tenant, source_object_id: id, source_module: "mes_core" });
  const keys = (object) => Object.keys(object).sort();

  before(async () => {
    h = await startAccessHarness({ prefix: "aisyncmes", grants: GRANTS });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    site = (await api("englead", "POST", "/factory/nodes", { node_type: "SITE", code: "SY-SITE", name: "Sync site", time_zone: "Asia/Kolkata", metadata: { secret: "do-not-send" } })).body;
    area = (await api("englead", "POST", "/factory/nodes", { node_type: "AREA", code: "SY-HALL", name: "Hall", parent_id: site.id, organization_id: h.DESIGN })).body;
    line = (await api("designer", "POST", "/factory/nodes", { node_type: "LINE", code: "SY-L1", name: "Line", parent_id: area.id })).body;
    cell = (await api("designer", "POST", "/factory/nodes", { node_type: "CELL", code: "SY-C1", name: "Cell", parent_id: line.id })).body;
    cnc = (await api("designer", "POST", "/resources", { code: "SY-CNC", name: "CNC", resource_type: "MACHINE", node_id: cell.id, manufacturer: "Okuma", metadata: { secret: "do-not-send" } })).body;
    const header = (number, type) => Number(run(h.db, "INSERT INTO bom_headers (tenant_id, organization_id, bom_number, name, bom_type, status) VALUES (?, ?, ?, ?, ?, 'RELEASED')", [h.tenant, h.DESIGN, number, number, type]).lastInsertId);
    const mbomId = header("SY-MBOM", "MBOM");
    bopId = header("SY-BOP", "BOP");
    mbomRev = Number(run(h.db, "INSERT INTO bom_revisions (tenant_id, organization_id, bom_id, revision_number, status) VALUES (?, ?, ?, 'A', 'RELEASED')", [h.tenant, h.DESIGN, mbomId]).lastInsertId);
    plan = (await api("designer", "POST", "/process-plans", { code: "SY-PP", name: "Sync plan", mbom_revision_id: mbomRev, bop_bom_id: bopId })).body;
    assert.ok(plan.id, JSON.stringify(plan));
    await api("designer", "POST", `/process-plans/${plan.id}/operations`, { name: "Turn", node_id: cell.id, setup_minutes: 30, run_minutes_per_unit: 4, instructions: "Confidential routing note" });
    await api("designer", "POST", `/process-plans/${plan.id}/operations/OP10/resources`, { resource_id: cnc.id });
    assert.equal((await api("designer", "POST", `/process-plans/${plan.id}/release`)).status, 200);
    wo = (await api("designer", "POST", "/work-orders", { plan: "SY-PP", quantity: 10, reference: "SO-1", due_date: "2027-03-15" })).body;
    assert.ok(wo.id, JSON.stringify(wo));
    await api("designer", "POST", `/work-orders/${wo.id}/release`);
    assert.equal((await api("designer", "POST", `/work-orders/${wo.id}/operations/OP10/schedule`, { start: "2027-03-15T05:00:00Z" })).status, 200);
  });
  after(() => h?.close());

  test("the MES events the AI consumes are registered event types, and calendars, bookings, pauses, stock and quality records are left out on purpose", () => {
    const mes = AI_SYNC_EVENT_TYPES.filter((t) => t.startsWith("Mes"));
    assert.equal(mes.length, 43);
    for (const type of mes) assert.ok(getEventTypeRow(h.db, type), `${type} is not a registered event type`);
    const left = MES_CORE_EVENT_TYPES.map((t) => t.code).filter((c) => !mes.includes(c)).sort();
    // Calendars and bookings are planning detail; lots, serials and the executions that made and used them are synced (genealogy). A work order's own status
    // changes (started, completed, an operation completed) are synced, so the AI copy does not show a stale status.
    // The shop floor's live progress events (started, done, blocked: D7) tell the screens; the AI copy follows the work order's own status events.
    // Tracking, lots and serials follow the same way: they enter the thread, search and the AI copy with genealogy.
    // Factory layouts (D8) are drawing geometry for the 3D views and the simulation, not records the AI reasons about.
    assert.deepEqual(left, ["MesActivityKindChanged", "MesCalendarChanged", "MesExecutionPaused", "MesExecutionResumed", "MesFactoryLayoutPublished", "MesFactoryLayoutSaved", "MesItemTrackingChanged", "MesLayoutLibraryChanged", "MesMaterialIssued", "MesMaterialRequestDecided", "MesMaterialRequested", "MesMaterialReturned", "MesMeasurementRecorded", "MesNonConformanceRaised", "MesOperationBlocked", "MesOperationDone", "MesOperationStarted", "MesQualityBookCreated", "MesResourceBooked", "MesResourceBookingRemoved", "MesScheduleRunApplied", "MesStockMoved"]);
  });

  test("a tenant is subscribed to every MES event type", () => {
    const result = ensureAiSyncSubscriptions(h.db, { tenantId: h.tenant });
    assert.deepEqual(result.skipped, [], JSON.stringify(result.skipped));
    const all = [...result.created, ...result.existing];
    for (const type of AI_SYNC_EVENT_TYPES.filter((t) => t.startsWith("Mes"))) {
      assert.ok(all.some((code) => code.endsWith(type.toLowerCase())), `no subscription for ${type}`);
    }
    // Idempotent.
    assert.equal(ensureAiSyncSubscriptions(h.db, { tenantId: h.tenant }).created.length, 0);
  });

  test("a factory node and a resource snapshot carry an allowlist, with owner and references by code", () => {
    const node = mesSnapshotFor(h.db, event("MesFactoryNodeUpdated", cell.id));
    assert.deepEqual(keys(node), ["code", "description", "id", "name", "node_type", "organization_id", "parent_code", "status", "time_zone", "updated_at"]);
    assert.equal(node.parent_code, "SY-L1");
    assert.equal(node.organization_id, h.DESIGN);
    const root = mesSnapshotFor(h.db, event("MesFactoryNodeCreated", site.id));
    assert.equal(root.parent_code, null);
    assert.equal(root.time_zone, "Asia/Kolkata");
    assert.ok(!JSON.stringify(root).includes("do-not-send"), "free-form metadata never leaves");

    const resource = mesSnapshotFor(h.db, event("MesResourceStatusChanged", cnc.id));
    assert.deepEqual(keys(resource), ["calibration_due_on", "capacity_per_hour", "code", "description", "id", "manufacturer", "model", "name", "node_code", "organization_id", "resource_type", "serial_number", "skills", "status", "updated_at"]);
    assert.equal(resource.node_code, "SY-C1");
    assert.equal(resource.manufacturer, "Okuma");
    assert.ok(!JSON.stringify(resource).includes("do-not-send"));
  });

  test("a plan snapshot names its MBOM revision, BOP, work centres, resources and operations, without instructions", () => {
    const snapshot = mesSnapshotFor(h.db, event("MesProcessPlanReleased", plan.id));
    assert.equal(snapshot.code, "SY-PP");
    assert.equal(snapshot.revision, 1);
    assert.equal(snapshot.status, "RELEASED");
    assert.deepEqual(snapshot.mbom, { bom_number: "SY-MBOM", bom_type: "MBOM", revision_number: "A", status: "RELEASED" });
    assert.deepEqual(snapshot.bop, { bom_number: "SY-BOP", bom_type: "BOP" });
    assert.deepEqual(snapshot.work_centres, ["SY-C1"]);
    assert.deepEqual(snapshot.resources, ["SY-CNC"]);
    assert.deepEqual(snapshot.operations, [{ sequence: 10, code: "OP10", name: "Turn", work_centre: "SY-C1", setup_minutes: 30, run_minutes_per_unit: 4, inspection_required: false }]);
    assert.equal(snapshot.operations_truncated, false);
    assert.ok(snapshot.released_at.endsWith("Z"));
    assert.ok(!JSON.stringify(snapshot).includes("Confidential"), "operation instructions stay in the enterprise");
    // Changing an operation re-sends the plan.
    assert.equal(mesSnapshotFor(h.db, event("MesOperationChanged", plan.id)).code, "SY-PP");
  });

  test("a work order snapshot names its plan revision, what is booked and when its operations are planned", () => {
    const snapshot = mesSnapshotFor(h.db, event("MesOperationScheduled", wo.id));
    assert.equal(snapshot.number, wo.number);
    assert.deepEqual(snapshot.plan, { code: "SY-PP", revision: 1 });
    assert.equal(snapshot.quantity, 10);
    assert.equal(snapshot.reference, "SO-1");
    assert.equal(snapshot.status, "RELEASED");
    assert.deepEqual(snapshot.resources, ["SY-CNC"]);
    assert.equal(snapshot.planned_minutes, 70);
    assert.deepEqual(snapshot.operations.map((o) => [o.code, o.status, o.work_centre, o.planned_start, o.planned_end]), [["OP10", "PENDING", "SY-C1", "2027-03-15T05:00:00Z", "2027-03-15T06:10:00Z"]]);
    assert.ok(!("cancel_reason" in snapshot) && !("created_by" in snapshot));
  });

  test("the snapshot of an event is found through the shared entry point, and deletions carry what the AI needs", () => {
    assert.equal(snapshotFor(h.db, event("MesWorkOrderReleased", wo.id), {}).number, wo.number);
    assert.equal(snapshotFor(h.db, event("PdmItemCreated", 999999), {}), null); // other modules are unaffected
    assert.deepEqual(mesSnapshotFor(h.db, event("MesFactoryNodeDeleted", 5), { code: "GONE" }), { deleted: true, id: 5, code: "GONE" });
    assert.deepEqual(mesSnapshotFor(h.db, event("MesProcessPlanDeleted", 6), { code: "P", revision: 3 }), { deleted: true, id: 6, code: "P", revision: 3 });
    assert.deepEqual(mesSnapshotFor(h.db, event("MesWorkOrderDeleted", 7), { number: "WO-7" }), { deleted: true, id: 7, number: "WO-7" });
    assert.equal(mesSnapshotFor(h.db, event("MesResourceDeleted", 8), {}), null); // no identity, nothing to archive
    assert.equal(mesSnapshotFor(h.db, event("MesWorkOrderUpdated", 999999)), null); // the record has gone
    assert.equal(mesSnapshotFor(h.db, event("MesCalendarChanged", cell.id)), null);
    // A work order that has started or completed is re-sent with its new status.
    run(h.db, "UPDATE mes_work_orders SET status = 'IN_PROGRESS' WHERE id = ?", [wo.id]);
    assert.equal(mesSnapshotFor(h.db, event("MesWorkOrderStarted", wo.id)).status, "IN_PROGRESS");
    assert.equal(mesSnapshotFor(h.db, event("MesOperationCompleted", wo.id)).number, wo.number);
    run(h.db, "UPDATE mes_work_orders SET status = 'RELEASED' WHERE id = ?", [wo.id]);
  });

  test("a snapshot never reaches across customers", () => {
    assert.equal(mesSnapshotFor(h.db, { ...event("MesWorkOrderUpdated", wo.id), tenant_id: h.tenant + 1000 }), null);
  });

  test("the handler forwards the snapshot of a MES event when sync is on", async () => {
    const sent = [];
    const result = await aiForwardHandler(
      { db: h.db, event: event("MesWorkOrderReleased", wo.id), payload: { number: wo.number } },
      { config: { enabled: true, url: "http://ai", secret: "s" }, forward: async (ev, payload, config, { snapshot }) => (sent.push(snapshot), { forwarded: true }) }
    );
    assert.equal(result.forwarded, true);
    assert.equal(sent[0].number, wo.number);
    const off = await aiForwardHandler({ db: h.db, event: event("MesWorkOrderReleased", wo.id), payload: {} }, { config: { enabled: false } });
    assert.equal(off.skipped, true);
  });

  test("a snapshot is bounded: a very long plan is cut and says so, and stays under the wire limit", () => {
    const long = Number(run(h.db, "INSERT INTO mes_process_plans (tenant_id, organization_id, code, revision, name, status) VALUES (?, ?, 'SY-LONG', 1, 'Long', 'DRAFT')", [h.tenant, h.DESIGN]).lastInsertId);
    for (let i = 1; i <= 130; i += 1) {
      run(h.db, "INSERT INTO mes_operations (tenant_id, plan_id, sequence, code, name, node_id) VALUES (?, ?, ?, ?, ?, ?)", [h.tenant, long, i, `OP${i}`, `Operation ${i} ${"x".repeat(100)}`, cell.id]);
    }
    const snapshot = mesSnapshotFor(h.db, event("MesProcessPlanUpdated", long));
    assert.equal(snapshot.operations.length, 100);
    assert.equal(snapshot.operations_truncated, true);
    assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) < MAX_PAYLOAD_BYTES);
  });

  test("the backfill sends every MES record, parents first, and a re-run sends the same references", async () => {
    const sent = [];
    const summary = await backfillTenant(h.db, h.tenant, { config: {}, send: async (ev, snapshot) => (sent.push({ ev, snapshot }), { duplicate: false }) });
    assert.equal(summary.mes_nodes, 4);
    assert.ok(summary.mes_resources >= 1 && summary.mes_plans >= 2 && summary.mes_work_orders >= 1, JSON.stringify(summary));
    assert.equal(summary.failed, 0);
    const mes = sent.filter((s) => s.ev.source_module === "mes_core");
    const firstOf = (type) => mes.findIndex((s) => s.ev.source_object_type === type);
    const lastOf = (type) => mes.map((s) => s.ev.source_object_type).lastIndexOf(type);
    assert.ok(lastOf("mes_factory_node") < firstOf("mes_resource"), "nodes before resources");
    assert.ok(lastOf("mes_resource") < firstOf("mes_process_plan"), "resources before plans");
    assert.ok(lastOf("mes_process_plan") < firstOf("mes_work_order"), "plans before work orders");
    assert.ok(mes.every((s) => s.snapshot && s.snapshot.id != null && s.snapshot.organization_id != null));
    // The MES events come after the BOM headers they point at.
    assert.ok(sent.findIndex((s) => s.ev.source_object_type === "bom") < sent.findIndex((s) => s.ev.source_module === "mes_core"));
    // A second run sends the same event references (the AI inbox then treats unchanged records as duplicates).
    const second = [];
    await backfillTenant(h.db, h.tenant, { config: {}, send: async (ev) => (second.push(ev.event_ref), { duplicate: true }) });
    const refs = sent.map((s) => s.ev.event_ref);
    assert.equal(new Set(refs).size, refs.length, "one reference per record version");
    assert.deepEqual(second, refs, "the references are stable between runs");
  });
});
