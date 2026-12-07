process.env.FILE_STORAGE_PROVIDER = "memory";

// The capacity view: per work centre and time bucket, machine minutes available against the load of scheduled and unscheduled operations and the demand shortfall.
import { describe, test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { queryOne, run } from "../db.js";
import { capacityView } from "../services/advanced-planning/capacity.js";
import { createDemand } from "../services/advanced-planning/demand.js";
import { saveParams } from "../services/advanced-planning/params.js";
import { startAccessHarness } from "./access-harness.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = { "iam.advanced-planning.overview": ["read"], "iam.advanced-planning.demand": ALL, "iam.advanced-planning.parameters": ALL, "iam.mes-core.overview": ["read"], "iam.mes-core.factory": ALL, "iam.mes-core.resources": ALL, "iam.pdm.items": ["read"] };
const MON = "2027-03-15"; const TUE = "2027-03-16"; const WED = "2027-03-17"; const THU = "2027-03-18"; const FRI = "2027-03-19";

describe("Advanced Planning: capacity view", () => {
  let h; let cell1; let cell2; let cell3; let m1; let plan; let fg; let seq = 0;
  const base = "/api/v1/mes-core";
  const api = (method, path, body) => h.api("designer", method, `${base}${path}`, body);
  const actor = () => ({ id: h.people.designer.id, username: "designer" });
  const view = (extra = {}) => capacityView(h.db, h.tenant, { from: MON, to: "2027-03-22", bucket: "day", ...extra });
  const centre = (v, id) => v.centres.find((c) => c.node_id === id);
  const addWo = (due, status = "RELEASED") => { seq += 1; return Number(run(h.db, "INSERT INTO mes_work_orders (tenant_id, organization_id, seq, number, plan_id, quantity, priority, due_date, status) VALUES (?, ?, ?, ?, ?, 1, 3, ?, ?)", [h.tenant, h.DESIGN, 8000 + seq, `WO-CP${seq}`, plan, due, status]).lastInsertId); };
  const addOp = (woId, node, minutes, plannedStart = null, status = "PENDING") => run(h.db, "INSERT INTO mes_work_order_operations (tenant_id, work_order_id, plan_operation_id, sequence, code, name, node_id, planned_minutes, status, planned_start, planned_end) VALUES (?, ?, (SELECT id FROM mes_operations WHERE plan_id = ? LIMIT 1), ?, ?, 'Op', ?, ?, ?, ?, ?)", [h.tenant, woId, plan, ++seq, `OP${seq}`, node, minutes, status, plannedStart, plannedStart]);
  const reset = () => {
    for (const t of ["mes_resource_bookings", "mes_work_order_operations", "mes_work_orders", "ap_demand"]) run(h.db, `DELETE FROM ${t} WHERE tenant_id = ?`, [h.tenant]);
    run(h.db, "DELETE FROM mes_calendar_exceptions WHERE tenant_id = ?", [h.tenant]);
  };

  before(async () => {
    h = await startAccessHarness({ prefix: "apcap", grants: GRANTS });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    const site = (await h.api("englead", "POST", `${base}/factory/nodes`, { node_type: "SITE", code: "CP-SITE", name: "Site" })).body;
    const area = (await h.api("englead", "POST", `${base}/factory/nodes`, { node_type: "AREA", code: "CP-HALL", name: "Hall", parent_id: site.id, organization_id: h.DESIGN })).body;
    cell1 = (await api("POST", "/factory/nodes", { node_type: "CELL", code: "CP-C1", name: "Cell one", parent_id: area.id })).body;
    cell2 = (await api("POST", "/factory/nodes", { node_type: "CELL", code: "CP-C2", name: "Cell two (no shifts)", parent_id: area.id })).body;
    cell3 = (await api("POST", "/factory/nodes", { node_type: "CELL", code: "CP-C3", name: "Cell three (no machines)", parent_id: area.id })).body;
    assert.equal((await api("POST", `/factory/nodes/${cell1.id}/shifts`, { code: "DAY", name: "Day", weekdays: "1,2,3,4,5", start_time: "08:00", end_time: "16:00" })).status, 201);
    assert.equal((await api("POST", `/factory/nodes/${cell3.id}/shifts`, { code: "DAY", name: "Day", weekdays: "1,2,3,4,5", start_time: "08:00", end_time: "16:00" })).status, 201);
    m1 = (await api("POST", "/resources", { code: "CP-M1", name: "M1", resource_type: "MACHINE", node_id: cell1.id })).body;
    assert.equal((await api("POST", "/resources", { code: "CP-M2", name: "M2", resource_type: "MACHINE", node_id: cell1.id })).status, 201);
    assert.equal((await api("POST", "/resources", { code: "CP-M3", name: "M3", resource_type: "MACHINE", node_id: cell2.id })).status, 201);
    fg = Number(run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, 'CP-FG', 'Finished', 'PART', 'RELEASED')", [h.tenant, h.DESIGN]).lastInsertId);
    plan = Number(run(h.db, "INSERT INTO mes_process_plans (tenant_id, organization_id, code, revision, name, status) VALUES (?, ?, 'PP-CP', 1, 'Route', 'RELEASED')", [h.tenant, h.DESIGN]).lastInsertId);
    run(h.db, "INSERT INTO mes_operations (tenant_id, plan_id, sequence, code, name, node_id, setup_minutes, run_minutes_per_unit) VALUES (?, ?, 10, 'OP10', 'Cut', ?, 30, 10)", [h.tenant, plan, cell1.id]);
    await saveParams(h.db, h.tenant, "CP-FG", { supply: "MAKE", make_plan_code: "PP-CP" }, actor(), null);
  });
  after(() => h?.close());
  beforeEach(() => reset());

  test("available minutes are the working minutes of the calendar times the machines, and weekends have none", async () => {
    const v = await view();
    assert.deepEqual(v.buckets.map((b) => b.start), [MON, TUE, WED, THU, FRI, "2027-03-20", "2027-03-21"]);
    assert.deepEqual(v.buckets.map((b) => b.end), [TUE, WED, THU, FRI, "2027-03-20", "2027-03-21", "2027-03-22"]);
    const c = centre(v, cell1.id);
    assert.equal(c.machines, 2);
    assert.deepEqual(c.buckets.map((b) => b.available_minutes), [960, 960, 960, 960, 960, 0, 0]);
    assert.ok(c.buckets[5].notes.includes("no working time"));
    assert.equal(c.buckets[5].utilisation_percent, null, "no division by zero");
    const weekly = await view({ bucket: "week", to: "2027-03-29" });
    assert.deepEqual(weekly.buckets.map((b) => b.start), [MON, "2027-03-22"]);
    assert.deepEqual(centre(weekly, cell1.id).buckets.map((b) => b.available_minutes), [4800, 4800]);
  });

  test("a maintenance block and a closed date reduce it", async () => {
    assert.equal((await api("POST", `/resources/${m1.id}/bookings`, { kind: "MAINTENANCE", start: `${MON}T08:00:00Z`, end: `${MON}T12:00:00Z` })).status, 201);
    assert.equal((await api("POST", `/factory/nodes/${cell1.id}/calendar-exceptions`, { date: TUE, reason: "Holiday" })).status, 201);
    const c = centre(await view(), cell1.id);
    assert.equal(c.buckets[0].available_minutes, 720, "one machine down for 4 hours");
    assert.deepEqual([c.buckets[1].available_minutes, c.buckets[1].notes.includes("no working time")], [0, true]);
    assert.equal(c.buckets[2].available_minutes, 960);
  });

  test("a centre with no shifts is always available, and one with no machines has none, with a note", async () => {
    addOp(addWo(WED), cell3.id, 90, `${WED} 09:00:00`); // work planned at a centre that has no machines: it shows up, with no capacity
    const v = await view();
    assert.deepEqual(centre(v, cell2.id).buckets.slice(0, 2).map((b) => b.available_minutes), [1440, 1440]);
    const none = centre(v, cell3.id);
    assert.deepEqual([none.machines, none.buckets[0].available_minutes, none.buckets[0].utilisation_percent], [0, 0, null]);
    assert.ok(none.buckets[0].notes.includes("no machines"));
  });

  test("scheduled operations count in the bucket of their start, unscheduled ones in the bucket of the work order's due date", async () => {
    addOp(addWo(WED), cell1.id, 300, `${WED} 09:00:00`);
    addOp(addWo(FRI), cell1.id, 200, null);
    addOp(addWo("2027-03-01"), cell1.id, 50, null); // due before the range: counted in the first bucket
    addOp(addWo(THU), cell1.id, 40, null, "COMPLETED"); // finished work is not load
    addOp(addWo(THU, "CANCELLED"), cell1.id, 60, null);
    const c = centre(await view(), cell1.id);
    assert.deepEqual(c.buckets.map((b) => b.scheduled_minutes), [0, 0, 300, 0, 0, 0, 0]);
    assert.deepEqual(c.buckets.map((b) => b.unscheduled_minutes), [50, 0, 0, 0, 200, 0, 0]);
    assert.deepEqual(c.buckets.map((b) => b.load_minutes), [50, 0, 300, 0, 200, 0, 0]);
  });

  test("a demand shortfall adds the route's minutes in the bucket of its due date", async () => {
    await createDemand(h.db, h.tenant, { item: "CP-FG", quantity: 10, due_date: THU }, actor(), null);
    const c = centre(await view(), cell1.id);
    assert.equal(c.buckets[3].demand_minutes, 130, "30 setup + 10 minutes x 10 pieces");
    assert.equal(c.buckets[3].load_minutes, 130);
  });

  test("an overloaded bucket is flagged and its utilisation shown", async () => {
    addOp(addWo(MON), cell1.id, 1200, `${MON} 08:00:00`);
    const c = centre(await view(), cell1.id);
    assert.deepEqual([c.buckets[0].overloaded, c.buckets[0].utilisation_percent, c.buckets[1].overloaded], [true, 125, false]);
    addOp(addWo(SAT()), cell1.id, 30, `${"2027-03-20"} 10:00:00`);
    assert.equal(centre(await view(), cell1.id).buckets[5].overloaded, true, "load on a day with no working time is an overload");
  });

  test("a machine under a work centre that is itself listed counts only at the deepest one", async () => {
    const line = (await api("POST", "/factory/nodes", { node_type: "LINE", code: "CP-LINE", name: "Line", parent_id: cell1.parent_id })).body;
    const sub = (await api("POST", "/factory/nodes", { node_type: "CELL", code: "CP-SUBCELL", name: "Cell on the line", parent_id: line.id })).body;
    assert.equal((await api("POST", "/resources", { code: "CP-LM", name: "Line machine", resource_type: "MACHINE", node_id: line.id })).status, 201);
    assert.equal((await api("POST", "/resources", { code: "CP-SM", name: "Sub machine", resource_type: "MACHINE", node_id: sub.id })).status, 201);
    const v = await view();
    assert.deepEqual([centre(v, line.id).machines, centre(v, sub.id).machines], [1, 1], "the cell's machine is not also counted at its line");
  });

  test("an invalid range or bucket is a 422", async () => {
    for (const bad of [{ bucket: "month" }, { from: "soon" }, { to: "2027-03-01" }, { from: MON, to: "2029-03-01" }]) await assert.rejects(() => capacityView(h.db, h.tenant, { from: MON, to: "2027-03-22", bucket: "day", ...bad }), (e) => e.status === 422, JSON.stringify(bad));
  });
});
function SAT() { return "2027-03-20"; }
