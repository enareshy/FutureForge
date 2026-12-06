process.env.FILE_STORAGE_PROVIDER = "memory";

// The scheduling problem builder: what the solver is given, read from the database.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { queryOne, run } from "../db.js";
import { buildProblem, fingerprintOf } from "../services/mes-core/planner/problem.js";
import { startAccessHarness } from "./access-harness.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = { "iam.mes-core.overview": ["read"], "iam.mes-core.factory": ALL, "iam.mes-core.resources": ALL, "iam.mes-core.plans": ALL, "iam.mes-core.work-orders": ALL, "iam.mes-core.tracking": ["read", "update"], "iam.mes-core.identities": ALL, "iam.mes-core.inventory": ALL, "iam.pdm.items": ["read"], "iam.bom.boms": ["read"], "iam.bom.revisions": ["read"] };
const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

describe("MES planning: problem builder", () => {
  let h; let cell; let cell2; let cnc1; let cnc2; let woA; let woB; let woC;
  const base = "/api/v1/mes-core";
  const api = (method, path, body) => h.api("designer", method, `${base}${path}`, body);
  const build = (extra = {}) => buildProblem(h.db, h.tenant, { scope: {}, profile: { rule: "EDD", direction: "FORWARD", mode: "KEEP", material: "WARN", horizon_days: 30 }, ...extra });
  const opRow = (wo, code) => queryOne(h.db, "SELECT * FROM mes_work_order_operations WHERE work_order_id = ? AND code = ?", [wo.id, code]);

  before(async () => {
    h = await startAccessHarness({ prefix: "mesplp", grants: GRANTS });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    const site = (await h.api("englead", "POST", `${base}/factory/nodes`, { node_type: "SITE", code: "PB-SITE", name: "Site" })).body;
    const area = (await h.api("englead", "POST", `${base}/factory/nodes`, { node_type: "AREA", code: "PB-HALL", name: "Hall", parent_id: site.id, organization_id: h.DESIGN })).body;
    cell = (await api("POST", "/factory/nodes", { node_type: "CELL", code: "PB-C1", name: "Cell one", parent_id: area.id })).body;
    cell2 = (await api("POST", "/factory/nodes", { node_type: "CELL", code: "PB-C2", name: "Cell two", parent_id: area.id })).body;
    assert.equal((await api("POST", `/factory/nodes/${cell.id}/shifts`, { code: "DAY", name: "Day", weekdays: "1,2,3,4,5", start_time: "08:00", end_time: "16:00" })).status, 201);
    assert.equal((await api("POST", `/factory/nodes/${cell.id}/calendar-exceptions`, { date: day(3), reason: "Holiday" })).status, 201);
    cnc1 = (await api("POST", "/resources", { code: "PB-CNC1", name: "CNC 1", resource_type: "MACHINE", node_id: cell.id, skills: ["milling"] })).body;
    cnc2 = (await api("POST", "/resources", { code: "PB-CNC2", name: "CNC 2", resource_type: "MACHINE", node_id: cell.id })).body;
    const down = (await api("POST", "/resources", { code: "PB-CNC3", name: "CNC 3", resource_type: "MACHINE", node_id: cell.id })).body;
    assert.equal((await api("PATCH", `/resources/${down.id}`, { status: "MAINTENANCE" })).status, 200);
    assert.equal((await api("POST", "/resources", { code: "PB-OTHER", name: "Other cell machine", resource_type: "MACHINE", node_id: cell2.id })).status, 201);
    const nut = Number(run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, 'PB-NUT', 'Nut', 'PART', 'RELEASED')", [h.tenant, h.DESIGN]).lastInsertId);
    assert.equal((await api("PUT", "/items/PB-NUT/tracking", { mode: "LOT", stock_controlled: true })).status, 200);
    const header = Number(run(h.db, "INSERT INTO bom_headers (tenant_id, organization_id, bom_number, name, bom_type, status) VALUES (?, ?, 'PB-MBOM', 'MBOM', 'MBOM', 'RELEASED')", [h.tenant, h.DESIGN]).lastInsertId);
    const rev = Number(run(h.db, "INSERT INTO bom_revisions (tenant_id, organization_id, bom_id, revision_number, status) VALUES (?, ?, ?, 'A', 'RELEASED')", [h.tenant, h.DESIGN, header]).lastInsertId);
    const bomLine = Number(run(h.db, "INSERT INTO bom_lines (tenant_id, organization_id, bom_revision_id, child_object_id, quantity, uom, find_number, sequence, line_status) VALUES (?, ?, ?, 'PB-NUT', 2, 'EA', 10, 10, 'ACTIVE')", [h.tenant, h.DESIGN, rev]).lastInsertId);
    const plan = (await api("POST", "/process-plans", { code: "PP-PB", name: "Plan", mbom_revision_id: rev })).body;
    await api("POST", `/process-plans/${plan.id}/operations`, { name: "Mill", node_id: cell.id, setup_minutes: 30, run_minutes_per_unit: 6 });
    await api("POST", `/process-plans/${plan.id}/operations`, { name: "Finish", node_id: cell.id, run_minutes_per_unit: 2 });
    assert.equal((await api("POST", `/process-plans/${plan.id}/operations/OP10/resources`, { resource_id: cnc1.id, resource_type: "MACHINE" })).status, 201);
    assert.equal((await api("POST", `/process-plans/${plan.id}/operations/OP20/resources`, { resource_type: "MACHINE" })).status, 201);
    assert.equal((await api("POST", `/process-plans/${plan.id}/operations/OP10/materials`, { bom_line_id: bomLine })).status, 201);
    assert.equal((await api("POST", `/process-plans/${plan.id}/release`)).status, 200);
    woA = (await api("POST", "/work-orders", { plan: "PP-PB", quantity: 5, priority: 2, due_date: day(10) })).body;
    woB = (await api("POST", "/work-orders", { plan: "PP-PB", quantity: 3, priority: 4, due_date: day(20) })).body;
    woC = (await api("POST", "/work-orders", { plan: "PP-PB", quantity: 1, priority: 3 })).body; // left as a draft
    for (const w of [woA, woB]) assert.equal((await api("POST", `/work-orders/${w.id}/release`)).status, 200);
  });
  after(() => h?.close());

  test("released work orders become operations, by work order then sequence; a draft is left out", async () => {
    const p = await build();
    assert.deepEqual(p.operations.map((o) => [o.workOrderNumber, o.code]), [[woA.number, "OP10"], [woA.number, "OP20"], [woB.number, "OP10"], [woB.number, "OP20"]]);
    const op = p.operations[0];
    assert.deepEqual([op.plannedMinutes, op.priority, op.nodeId, op.frozen, op.plannedStart], [60, 2, cell.id, false, null], "30 setup + 5 x 6 run");
    assert.equal(op.dueDate.slice(0, 10), day(10));
    assert.equal(p.operations[3].dueDate.slice(0, 10), day(20));
    assert.ok(p.horizon.from < p.horizon.to);
    assert.equal(p.profile.horizonDays, 30);
  });

  test("a named need is eligible only for that resource, a typed need for the active machines of the work centre", async () => {
    const p = await build();
    assert.deepEqual(p.operations[0].needs, [{ type: "MACHINE", resourceId: cnc1.id, skill: null, quantity: 1, eligibleIds: [cnc1.id] }]);
    assert.deepEqual(p.operations[1].needs[0].eligibleIds.sort((a, b) => a - b), [cnc1.id, cnc2.id].sort((a, b) => a - b), "not the machine in maintenance, not another cell's machine");
    assert.deepEqual(p.resources.map((r) => r.code).sort(), ["PB-CNC1", "PB-CNC2"], "resources in maintenance or elsewhere are not offered");
  });

  test("shifts and closed dates are carried per work centre", async () => {
    const p = await build();
    const cal = p.calendars[cell.id];
    assert.equal(cal.shifts.length, 1);
    assert.deepEqual([cal.shifts[0].start_time, cal.shifts[0].end_time, cal.zone], ["08:00", "16:00", "UTC"]);
    assert.deepEqual(cal.closed, [day(3)]);
  });

  test("in-progress and completed operations are frozen, with their bookings kept as fixed", async () => {
    run(h.db, "UPDATE mes_work_order_operations SET status = 'COMPLETED', planned_start = ?, planned_end = ? WHERE id = ?", [`${day(1)} 08:00:00`, `${day(1)} 10:00:00`, opRow(woB, "OP10").id]);
    run(h.db, "INSERT INTO mes_resource_bookings (tenant_id, resource_id, work_order_operation_id, kind, start_at, end_at) VALUES (?, ?, ?, 'JOB', ?, ?)", [h.tenant, cnc1.id, opRow(woB, "OP10").id, `${day(1)} 08:00:00`, `${day(1)} 10:00:00`]);
    const p = await build();
    const done = p.operations.find((o) => o.workOrderNumber === woB.number && o.code === "OP10");
    assert.equal(done.frozen, true);
    assert.deepEqual([done.plannedStart, done.plannedEnd], [`${day(1)}T08:00:00Z`, `${day(1)}T10:00:00Z`]);
    assert.deepEqual(p.bookings.filter((b) => b.operationId === done.id).map((b) => [b.resourceId, b.start, b.end]), [[cnc1.id, `${day(1)}T08:00:00Z`, `${day(1)}T10:00:00Z`]]);
    run(h.db, "UPDATE mes_work_order_operations SET status = 'PENDING', planned_start = NULL, planned_end = NULL WHERE id = ?", [done.id]);
    run(h.db, "DELETE FROM mes_resource_bookings WHERE work_order_operation_id = ?", [done.id]);
  });

  test("an operation with locked = true is frozen", async () => {
    run(h.db, "UPDATE mes_work_order_operations SET locked = true WHERE id = ?", [opRow(woA, "OP20").id]);
    const p = await build();
    assert.equal(p.operations.find((o) => o.workOrderNumber === woA.number && o.code === "OP20").frozen, true);
    run(h.db, "UPDATE mes_work_order_operations SET locked = false WHERE id = ?", [opRow(woA, "OP20").id]);
  });

  test("scope filters by work order list, priority and work centre", async () => {
    assert.deepEqual([...new Set((await build({ scope: { workOrders: [woB.number] } })).operations.map((o) => o.workOrderNumber))], [woB.number]);
    assert.deepEqual([...new Set((await build({ scope: { priorities: [2] } })).operations.map((o) => o.workOrderNumber))], [woA.number]);
    assert.equal((await build({ scope: { nodeId: cell2.id } })).operations.length, 0, "no operation of these orders runs in the other cell");
    assert.equal((await build({ scope: { nodeId: cell.id } })).operations.length, 4);
  });

  test("a maintenance booking inside the horizon is carried as a fixed booking", async () => {
    const b = await api("POST", `/resources/${cnc2.id}/bookings`, { kind: "MAINTENANCE", start: `${day(2)}T09:00:00Z`, end: `${day(2)}T11:00:00Z` });
    assert.equal(b.status, 201, JSON.stringify(b.body));
    const p = await build();
    assert.deepEqual(p.bookings.filter((x) => x.kind === "MAINTENANCE").map((x) => [x.resourceId, x.start, x.operationId]), [[cnc2.id, `${day(2)}T09:00:00Z`, null]]);
    run(h.db, "DELETE FROM mes_resource_bookings WHERE id = ?", [b.body.id]);
  });

  test("materialReadyAt is the latest date the material is expected, null when it is ready", async () => {
    let p = await build();
    assert.equal(p.operations[0].materialReadyAt, null, "nothing on order: no date, but the note says why");
    assert.match(p.operations[0].materialNote, /short by 10/);
    assert.equal(p.operations[0].materialStatus, "short");
    assert.equal((await api("POST", "/stock/locations", { code: "PB-ST", name: "Stores" })).status, 201);
    const location = queryOne(h.db, "SELECT id FROM mes_stock_locations WHERE tenant_id = ? LIMIT 1", [h.tenant]);
    const lot = Number(run(h.db, "INSERT INTO mes_lots (tenant_id, organization_id, item_id, lot_number, source, quantity_initial, quantity_remaining, status) SELECT ?, ?, id, 'PB-L1', 'RECEIVED', 100, 100, 'AVAILABLE' FROM pdm_items WHERE item_number = 'PB-NUT' AND tenant_id = ?", [h.tenant, h.DESIGN, h.tenant]).lastInsertId);
    run(h.db, "INSERT INTO mes_stock_movements (tenant_id, organization_id, item_id, lot_id, location_id, kind, quantity) SELECT ?, ?, id, ?, ?, 'RECEIPT', 100 FROM pdm_items WHERE item_number = 'PB-NUT' AND tenant_id = ?", [h.tenant, h.DESIGN, lot, location.id, h.tenant]);
    p = await build();
    assert.deepEqual([p.operations[0].materialReadyAt, p.operations[0].materialStatus], [null, "ready"]);
    assert.equal(p.operations[1].materialStatus, "not_checked", "an operation that consumes nothing is not checked");
  });

  test("the fingerprint is stable and changes when a booking moves", async () => {
    const a = fingerprintOf(await build());
    assert.equal(fingerprintOf(await build()), a);
    run(h.db, "UPDATE mes_work_order_operations SET planned_start = ?, planned_end = ? WHERE id = ?", [`${day(5)} 08:00:00`, `${day(5)} 09:00:00`, opRow(woA, "OP20").id]);
    assert.notEqual(fingerprintOf(await build()), a);
    run(h.db, "UPDATE mes_work_order_operations SET planned_start = NULL, planned_end = NULL WHERE id = ?", [opRow(woA, "OP20").id]);
  });

  test("bookings are carried well past the horizon, so work that runs past it still avoids them", async () => {
    const b = await api("POST", `/resources/${cnc2.id}/bookings`, { kind: "MAINTENANCE", start: `${day(60)}T09:00:00Z`, end: `${day(60)}T10:00:00Z` });
    assert.equal(b.status, 201, JSON.stringify(b.body));
    const p = await build({ profile: { rule: "EDD", direction: "FORWARD", mode: "KEEP", material: "WARN", horizon_days: 30 } });
    assert.ok(p.bookings.some((x) => x.id === b.body.id), "a booking 60 days out is loaded for a 30 day horizon");
    run(h.db, "DELETE FROM mes_resource_bookings WHERE id = ?", [b.body.id]);
  });
});
