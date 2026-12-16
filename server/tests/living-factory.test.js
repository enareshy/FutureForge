process.env.FILE_STORAGE_PROVIDER = "memory";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { queryAll, queryOne, run } from "../db.js";
import { startAccessHarness } from "./access-harness.js";
import { taskFor } from "../services/mes-core/living.ts";
import { palletArrives } from "../services/advanced-planning/alerts.ts";

// D9: the living factory. Who is on shift and what each person is doing comes from real data (bookings, executions, material, receipts),
// a machine that goes down shows red at once, and nothing about where a person walks is ever stored.

const ALL = ["read", "create", "update", "delete"];
const GRANTS = {
  "iam.mes-core.overview": ["read"], "iam.mes-core.factory": ALL, "iam.mes-core.resources": ALL, "iam.mes-core.plans": ALL, "iam.mes-core.work-orders": ALL,
  "iam.mes-core.execution": ["read", "create", "update"], "iam.mes-core.tracking": ["read", "update"], "iam.mes-core.identities": ALL, "iam.mes-core.inventory": ALL,
  "iam.mes-core.material-requests": ALL, "iam.pdm.items": ["read"], "iam.bom.boms": ["read"], "iam.bom.revisions": ["read"],
};
const soon = (minutes) => new Date(Date.now() + minutes * 60_000).toISOString().replace(/\.\d+Z$/, "Z");

describe("D9: taskFor, the rules that decide what a person does", () => {
  const now = new Date("2027-03-15T08:00:00Z");
  const base = { machineState: new Map([[1, "idle"], [2, "idle"]]), issuedFor: new Set(), pallets: 0, now, lookaheadMinutes: 60 };
  const job = (over) => ({ operation_id: 1, work_order_id: 7, work_order: "WO-7", operation: "OP10", operation_name: "Turn", starts: new Date("2027-03-15T08:20:00Z"), machine_id: 1, open: false, ...over });

  test("a running operation means work at its machine", () => {
    const t = taskFor({ role: "operator" }, { ...base, jobs: [job({ open: true })] });
    assert.deepEqual([t.kind, t.machine_id], ["work", 1]);
  });
  test("a job that is due soon sends the operator to its machine; one far off does not", () => {
    assert.equal(taskFor({ role: "operator" }, { ...base, jobs: [job()] }).kind, "ready");
    assert.equal(taskFor({ role: "operator" }, { ...base, jobs: [job({ starts: new Date("2027-03-15T14:00:00Z") })] }).kind, "idle");
  });
  test("material issued for the next job means fetching it first", () => {
    assert.equal(taskFor({ role: "operator" }, { ...base, jobs: [job()], issuedFor: new Set([7]) }).kind, "fetch");
  });
  test("when the machine is down the operator moves on to the next job whose machine is up", () => {
    const jobs = [job(), job({ work_order_id: 8, work_order: "WO-8", machine_id: 2 })];
    const t = taskFor({ role: "operator" }, { ...base, machineState: new Map([[1, "down"], [2, "idle"]]), jobs });
    assert.deepEqual([t.kind, t.machine_id, t.work_order], ["ready", 2, "WO-8"]);
  });
  test("nothing assigned: the break area; a forklift driver hauls a waiting pallet", () => {
    assert.equal(taskFor({ role: "operator" }, { ...base, jobs: [] }).kind, "break");
    assert.equal(taskFor({ role: "forklift" }, { ...base, jobs: [], pallets: 2 }).kind, "haul");
    assert.equal(taskFor({ role: "forklift" }, { ...base, jobs: [], pallets: 0 }).kind, "idle");
  });
});

describe("D9: the living factory on the server", () => {
  let h, cell, cnc, lathe, asha, ravi, forklift, planA, planB, wo1, wo2, stock;
  const api = (who, method, path, body) => h.api(who, method, `/api/v1/mes-core${path}`, body);
  const living = async () => (await api("designer", "GET", "/world/living")).body;
  // a person linked to a user shows that user's name, so people are found by their roster code
  const person = (state, code) => state.people.find((p) => p.code === code);

  before(async () => {
    h = await startAccessHarness({ prefix: "d9live", grants: GRANTS });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    const site = (await api("englead", "POST", "/factory/nodes", { node_type: "SITE", code: "D9-SITE", name: "Site" })).body;
    const area = (await api("englead", "POST", "/factory/nodes", { node_type: "AREA", code: "D9-HALL", name: "Hall", parent_id: site.id, organization_id: h.DESIGN })).body;
    cell = (await api("designer", "POST", "/factory/nodes", { node_type: "CELL", code: "D9-C1", name: "Cell", parent_id: area.id })).body;
    cnc = (await api("designer", "POST", "/resources", { code: "D9-CNC", name: "CNC", resource_type: "MACHINE", node_id: cell.id })).body;
    lathe = (await api("designer", "POST", "/resources", { code: "D9-LATHE", name: "Lathe", resource_type: "MACHINE", node_id: cell.id })).body;
    asha = (await api("designer", "POST", "/resources", { code: "D9-ASHA", name: "Asha", resource_type: "OPERATOR", node_id: cell.id, user_id: h.people.designer.id, metadata: { role: "operator" } })).body;
    ravi = (await api("designer", "POST", "/resources", { code: "D9-RAVI", name: "Ravi", resource_type: "OPERATOR", node_id: cell.id, metadata: { role: "operator" } })).body;
    forklift = (await api("designer", "POST", "/resources", { code: "D9-DEV", name: "Dev", resource_type: "OPERATOR", node_id: cell.id, metadata: { role: "forklift" } })).body;
    // two plans, each one operation at the cell needing one named machine and an operator
    for (const [code, machine] of [["D9-PA", cnc], ["D9-PB", lathe]]) {
      const plan = (await api("designer", "POST", "/process-plans", { code, name: code })).body;
      await api("designer", "POST", `/process-plans/${plan.id}/operations`, { name: "Turn", node_id: cell.id, run_minutes_per_unit: 2 });
      await api("designer", "POST", `/process-plans/${plan.id}/operations/OP10/resources`, { resource_id: machine.id });
      await api("designer", "POST", `/process-plans/${plan.id}/operations/OP10/resources`, { resource_type: "OPERATOR" });
      assert.equal((await api("designer", "POST", `/process-plans/${plan.id}/release`)).status, 200);
      if (code === "D9-PA") planA = plan; else planB = plan;
    }
    const order = async (plan, start, resources) => {
      const wo = (await api("designer", "POST", "/work-orders", { plan: plan.code, quantity: 5 })).body;
      assert.equal((await api("designer", "POST", `/work-orders/${wo.id}/release`)).status, 200);
      const sched = await api("designer", "POST", `/work-orders/${wo.id}/operations/OP10/schedule`, { start, resource_ids: resources, allow_overlap: true });
      assert.equal(sched.status, 200, JSON.stringify(sched.body));
      return wo;
    };
    wo1 = await order(planA, soon(15), [cnc.id, asha.id]);
    wo2 = await order(planB, soon(40), [lathe.id, asha.id]);
    stock = (await api("designer", "POST", "/stock/locations", { code: "D9-DOCK", name: "Goods in" })).body;
    run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, 'D9-PART', 'Bracket', 'PART', 'RELEASED')", [h.tenant, h.DESIGN]);
  });
  after(() => h?.close());

  test("an assigned work order sends its operator to the right machine; anyone not assigned stays at the break area", async () => {
    const s = await living();
    const a = person(s, "D9-ASHA");
    assert.equal(a.role, "operator");
    assert.deepEqual([a.task.kind, a.task.machine_id, a.task.work_order], ["ready", cnc.id, wo1.number]);
    assert.equal(person(s, "D9-RAVI").task.kind, "break");
    assert.equal(person(s, "D9-DEV").role, "forklift");
    assert.equal((await api("nobody", "GET", "/world/living")).status, 403);
  });

  test("a machine that goes down turns red within 2 seconds, and its operator moves to the next job", async () => {
    const t0 = Date.now();
    assert.equal((await api("designer", "PATCH", `/resources/${cnc.id}`, { status: "OUT_OF_SERVICE" })).status, 200);
    const state = (await api("designer", "GET", "/world/state")).body;
    assert.equal(state.machines.find((m) => m.code === "D9-CNC").state, "down");
    assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
    const a = person(await living(), "D9-ASHA");
    assert.deepEqual([a.task.kind, a.task.machine_id, a.task.work_order], ["ready", lathe.id, wo2.number]);
    assert.equal((await api("designer", "PATCH", `/resources/${cnc.id}`, { status: "ACTIVE" })).status, 200);
  });

  test("a started operation puts its operator to work at the machine", async () => {
    const started = await api("designer", "POST", `/work-orders/${wo1.id}/operations/OP10/executions`, {});
    assert.equal(started.status, 201, JSON.stringify(started.body));
    const a = person(await living(), "D9-ASHA");
    assert.deepEqual([a.task.kind, a.task.machine_id], ["work", cnc.id]);
    assert.equal((await api("designer", "GET", "/world/state")).body.machines.find((m) => m.code === "D9-CNC").state, "running");
  });

  test("material asked for and not yet delivered shows the machine as waiting for material", async () => {
    const lathe0 = (await api("designer", "GET", "/world/state")).body.machines.find((m) => m.code === "D9-LATHE");
    assert.equal(lathe0.state, "idle");
    run(h.db, "INSERT INTO mes_material_requests (tenant_id, organization_id, seq, number, work_order_id, status) VALUES (?, ?, 1, 'MR-D9-1', ?, 'SUBMITTED')", [h.tenant, h.DESIGN, wo2.id]);
    const l = (await api("designer", "GET", "/world/state")).body.machines.find((m) => m.code === "D9-LATHE");
    assert.equal(l.state, "waiting");
  });

  test("a pallet booked in is told to the forklift driver, and is refused outside the sample company", async () => {
    await assert.rejects(palletArrives(h.db, h.tenant, {}, h.people.designer, null), /sample company/);
    run(h.db, "INSERT INTO platform_settings (key, value) VALUES ('planning.test_event_tenants', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", [JSON.stringify(["helix"])]);
    const got = await palletArrives(h.db, h.tenant, { item: "D9-PART", quantity: 12 }, h.people.designer, "127.0.0.1");
    assert.equal(got.quantity, 12);
    const s = await living();
    assert.equal(s.pallets.length, 1);
    assert.equal(s.pallets[0].item, "D9-PART");
    assert.deepEqual([person(s, "D9-DEV").task.kind], ["haul"]);
    run(h.db, "DELETE FROM platform_settings WHERE key = 'planning.test_event_tenants'");
  });

  test("a place can be marked goods in, break or storage in the layout, and nothing else", async () => {
    const put = (zone) => api("designer", "POST", "/resources", { code: `D9-FX-${String(zone).toUpperCase()}`, name: "Fixture", resource_type: "FIXTURE", node_id: cell.id, metadata: { layout: { x: 1, y: 1, w: 2, d: 1, zone } } });
    for (const zone of ["goods_in", "break", "storage"]) assert.equal((await put(zone)).status, 201, zone);
    assert.equal((await put("kitchen")).status, 422);
  });

  test("no person's movements are stored: nothing is written when the living state is read, and no table holds a position", async () => {
    const tables = queryAll(h.db, "SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'").map((r) => r.table_name).filter((t) => /^(mes_|event_|audit)/.test(t));
    const total = () => tables.reduce((n, t) => n + Number(queryOne(h.db, `SELECT COUNT(*) AS c FROM "${t}"`).c), 0);
    const before = total();
    for (let i = 0; i < 3; i += 1) await living();
    assert.equal(total(), before, "reading the living state must not write anything");
    const columns = queryAll(h.db, "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = current_schema()");
    // (the workflow editor and BOM lines have their own "position" columns; they are not about people)
    const trail = columns.filter((c) => /^(mes_|living)/.test(c.table_name) && /^(pos|position|pos_x|pos_z|x_pos|z_pos|heading|latitude|longitude|breadcrumb|trail)/i.test(c.column_name) || /living|(position|trail|breadcrumb)_?(history|log)/i.test(c.table_name));
    assert.deepEqual(trail, [], "no column or table may hold where a person has been");
    const s = JSON.stringify(await living());
    assert.equal(/"(x|y|z|position|pos|heading)"/.test(s), false, "the answer carries tasks, never positions");
  });

  test("traffic is counted per area, never per person", async () => {
    const s = await living();
    assert.ok(Array.isArray(s.traffic));
    for (const t of s.traffic) assert.deepEqual(Object.keys(t).sort(), ["code", "movements", "name", "node_id"]);
  });
});
