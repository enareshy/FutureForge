process.env.FILE_STORAGE_PROVIDER = "memory";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { queryAll, queryOne, run } from "../db.js";
import { startAccessHarness } from "./access-harness.js";
import { buildScenario } from "../services/simulation/snapshot.ts";
import { buildPlan as serverPlan } from "../services/simulation/geometry.ts";
import { buildPlan as webPlan } from "../../web/src/factory/model.js";
import { check as checkChange } from "../services/simulation/scenario.ts";

// D10: the factory simulation. The server builds a snapshot of the factory (layout, walking distances on the D9 floor, calendars, people, orders), applies what-ifs to a copy,
// asks the simulator service to run it and keeps the answer. It never writes to the factory. The model itself is tested in ai-platform/services/simulator.

const ALL = ["read", "create", "update", "delete"];
const GRANTS = {
  "iam.mes-core.overview": ["read"], "iam.mes-core.factory": ALL, "iam.mes-core.resources": ALL, "iam.mes-core.plans": ALL, "iam.mes-core.work-orders": ALL,
  "iam.mes-core.execution": ["read", "create", "update"], "iam.mes-core.inventory": ALL, "iam.mes-core.material-requests": ALL, "iam.pdm.items": ["read"], "iam.bom.boms": ["read"], "iam.bom.revisions": ["read"],
  "iam.advanced-planning.overview": ["read"], "iam.advanced-planning.previews": ALL, "iam.advanced-planning.parameters": ALL, "iam.advanced-planning.runs": ALL, "iam.advanced-planning.demand": ALL, "iam.advanced-planning.release": ALL,
};
const layout = (x, y, w, d, extra = {}) => ({ layout: { x, y, w, d, ...extra } });
const WATCHED = ["mes_resources", "mes_factory_nodes", "mes_shifts", "mes_work_orders", "mes_work_order_operations", "mes_resource_bookings", "mes_stock_movements", "mes_material_requests", "mes_operation_executions", "ap_planned_orders", "ap_runs", "plan_previews", "plan_commits"];

// a stand-in for the simulator service: records what it is sent, answers like the real one
function stubSimulator() {
  const runs = new Map();
  const seen = [];
  let n = 0;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
      const send = (status, obj) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
      if (req.headers.authorization !== "Bearer stub-token" && req.url !== "/healthz") return send(401, { error: "unauthorised" });
      if (req.url === "/healthz") return send(200, { status: "ok" });
      if (req.method === "POST" && req.url === "/runs") {
        seen.push(body);
        if (body.name === "REFUSE") return send(422, { error: "refused", messages: ["There is no walking path between A and B."] });
        const id = `r${(n += 1).toString(16)}`;
        runs.set(id, { body, polls: 0, cancelled: false });
        return send(202, { id });
      }
      const m = /^\/runs\/(\w+)$/.exec(req.url);
      const r = m && runs.get(m[1]);
      if (!r) return send(404, { error: "no such run" });
      if (req.method === "DELETE") { r.cancelled = true; return send(200, { status: "cancelling" }); }
      if (r.cancelled) return send(200, { status: "cancelled", progress: 0.4 });
      r.polls += 1;
      if (r.body.name === "SLOW" || r.polls < 2) return send(200, { status: "running", progress: 0.5 });
      const events = [[0, "order_released", "", "", r.body.orders[0]?.number || "", { qty: 1, due: 100, ops: 1 }]];
      return send(200, { status: "done", progress: 1, result: { seed: r.body.seed, days: r.body.days, meta: { end_min: r.body.days * 1440, machines: [], operators: [], orders: [] }, events, kpis: { throughput_per_day: 12.5, late_orders: 2, explain: {} } } });
    });
  });
  return new Promise((ok) => server.listen(0, "127.0.0.1", () => ok({ server, seen, url: `http://127.0.0.1:${server.address().port}` })));
}

describe("D10: factory simulation", { timeout: 300000 }, () => {
  let h, stub, hall, cutCell, weldCell, cut1, cut2, weld1, dock, rack, planA;
  const api = (who, method, path, body) => h.api(who, method, `/api/v1/mes-core${path}`, body);
  const ap = (who, method, path, body) => h.api(who, method, `/api/v1/advanced-planning${path}`, body);
  const scenario = (changes = [], over = {}) => buildScenario(h.db, h.tenant, { days: 7, seed: 1, name: "t", changes, ...over });
  const counts = () => Object.fromEntries(WATCHED.map((t) => [t, queryOne(h.db, `SELECT count(*) AS n FROM ${t}`).n]));
  const settled = async (id) => {
    for (let i = 0; i < 100; i += 1) {
      const r = await ap("designer", "GET", `/simulation/runs/${id}`);
      if (r.body.status !== "Running") return r.body;
      await new Promise((ok) => setTimeout(ok, 100));
    }
    throw new Error("the run never finished");
  };

  before(async () => {
    stub = await stubSimulator();
    process.env.SIMULATOR_URL = stub.url;
    process.env.SIMULATOR_TOKEN = "stub-token";
    h = await startAccessHarness({ prefix: "d10sim", grants: GRANTS });
    for (const m of ["mes_core", "advanced_planning"]) assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/${m}`, { enabled: true, source: "contract" })).status, 200, m);
    const site = (await api("englead", "POST", "/factory/nodes", { node_type: "SITE", code: "D10-SITE", name: "Site", metadata: layout(0, 0, 60, 40) })).body;
    hall = (await api("englead", "POST", "/factory/nodes", { node_type: "AREA", code: "D10-HALL", name: "Hall", parent_id: site.id, organization_id: h.DESIGN, metadata: layout(0, 0, 60, 40) })).body;
    cutCell = (await api("designer", "POST", "/factory/nodes", { node_type: "CELL", code: "CUT", name: "Cutting", parent_id: hall.id, metadata: layout(2, 2, 20, 12) })).body;
    weldCell = (await api("designer", "POST", "/factory/nodes", { node_type: "CELL", code: "WELD", name: "Welding", parent_id: hall.id, metadata: layout(26, 2, 20, 12) })).body;
    const machine = async (code, cell, x, y) => (await api("designer", "POST", "/resources", { code, name: code, resource_type: "MACHINE", node_id: cell.id, metadata: layout(x, y, 3, 2) })).body;
    cut1 = await machine("CUT-1", cutCell, 2, 2);
    cut2 = await machine("CUT-2", cutCell, 8, 2);
    weld1 = await machine("WELD-1", weldCell, 2, 2);
    const fixture = async (code, x, y, zone) => (await api("designer", "POST", "/resources", { code, name: code, resource_type: "FIXTURE", node_id: hall.id, metadata: layout(x, y, 4, 2, { zone }) })).body;
    dock = await fixture("DOCK", 2, 30, "goods_in");
    rack = await fixture("RACK-1", 30, 30, "storage");
    await fixture("BREAK", 50, 30, "break");
    for (const [code, role] of [["OP-A", "operator"], ["OP-B", "operator"], ["FORK-1", "forklift"]]) await api("designer", "POST", "/resources", { code, name: code, resource_type: "OPERATOR", node_id: hall.id, metadata: { role } });
    // calendars: one shift on each cell, and a second one at the welding cell that is defined but not running
    for (const cell of [cutCell, weldCell]) assert.equal((await api("englead", "POST", `/factory/nodes/${cell.id}/shifts`, { code: "S1", name: "Day", weekdays: "1,2,3,4,5,6,7", start_time: "06:00", end_time: "14:00", break_minutes: 30 })).status, 201);
    assert.equal((await api("englead", "POST", `/factory/nodes/${weldCell.id}/shifts`, { code: "S2", name: "Late", weekdays: "1,2,3,4,5,6,7", start_time: "14:00", end_time: "22:00", break_minutes: 30, status: "INACTIVE" })).status, 201);
    planA = (await api("designer", "POST", "/process-plans", { code: "D10-PLAN", name: "Bracket" })).body;
    await api("designer", "POST", `/process-plans/${planA.id}/operations`, { name: "Cut", node_id: cutCell.id, setup_minutes: 10, run_minutes_per_unit: 2 });
    await api("designer", "POST", `/process-plans/${planA.id}/operations`, { name: "Weld", node_id: weldCell.id, setup_minutes: 15, run_minutes_per_unit: 3 });
    assert.equal((await api("designer", "POST", `/process-plans/${planA.id}/release`)).status, 200);
    for (const qty of [10, 20]) {
      const due = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
      const wo = (await api("designer", "POST", "/work-orders", { plan: planA.code, quantity: qty, due_date: due })).body;
      assert.equal((await api("designer", "POST", `/work-orders/${wo.id}/release`)).status, 200);
    }
  });
  after(async () => { await h?.close(); await new Promise((ok) => stub?.server.close(ok)); });

  test("the snapshot has the plant: machines, calendars, people, orders and distances along the floor", async () => {
    const { snapshot: s, layout: l } = await scenario();
    assert.deepEqual(s.machines.map((m) => m.code).sort(), ["CUT-1", "CUT-2", "WELD-1"]);
    assert.deepEqual(s.work_centres.map((w) => w.code).sort(), ["CUT", "WELD"]);
    assert.equal(s.operators.length, 2);
    assert.equal(s.forklifts.length, 1);
    assert.equal(s.orders.length, 2);
    assert.deepEqual(s.orders[0].route.map((r) => [r.code, r.wc, r.setup_min]), [["OP10", "CUT", 10], ["OP20", "WELD", 15]]);
    assert.equal(s.stations["DOCK"].kind, "dock");
    assert.equal(s.stations["RACK-1"].kind, "rack");
    assert.ok(s.distances["CUT-1"]["WELD-1"] >= Math.hypot(s.stations["CUT-1"].x - s.stations["WELD-1"].x, s.stations["CUT-1"].y - s.stations["WELD-1"].y) - 0.5);
    assert.ok(l.items.length >= 6 && l.nodes.length >= 3);
    // the windows are the shift calendar: 8 hours a day from 06:00, in minutes from the start of the run, and a break for the operators
    const w = s.work_centres.find((x) => x.code === "WELD").windows;
    assert.ok(w.length >= 6 && w.every(([a, b]) => b - a <= 480 + 1e-6));
    assert.ok(s.operators[0].breaks.length >= 6);
  });

  test("moving a machine changes the distances, and so the result", async () => {
    const base = (await scenario()).snapshot;
    const moved = (await scenario([{ kind: "move_item", code: "WELD-1", x: 30, y: 20 }])).snapshot;
    assert.notEqual(moved.distances["CUT-1"]["WELD-1"], base.distances["CUT-1"]["WELD-1"]);
    assert.notEqual(moved.distances["DOCK"]["WELD-1"], base.distances["DOCK"]["WELD-1"]);
    const closer = (await scenario([{ kind: "move_item", code: "RACK-1", x: 6, y: 30 }])).snapshot;
    assert.ok(closer.distances["DOCK"]["RACK-1"] < base.distances["DOCK"]["RACK-1"]);
  });

  test("what-ifs in plain words: a shift, an operator, a batch size, an order first, a late supplier, a new machine", async () => {
    const base = (await scenario()).snapshot;
    const s = await scenario([
      { kind: "add_shift", work_centre: "WELD", start: "14:00", end: "22:00", crew: 1 },
      { kind: "add_operator", count: 2 },
      { kind: "batch_size", size: 5 },
      { kind: "do_first", order: base.orders[1].number },
      { kind: "delay_supplier", days: 3 },
      { kind: "add_machine", work_centre: "CUT", model: "saw", x: 14, y: 4 },
    ]);
    const x = s.snapshot;
    assert.ok(x.work_centres.find((w) => w.code === "WELD").windows.length > base.work_centres.find((w) => w.code === "WELD").windows.length);
    assert.equal(x.operators.length, base.operators.length + 1 + 2);
    assert.ok(x.operators.some((o) => o.skills.includes("WELD") && o.code.startsWith("NEW-CREW")));
    assert.ok(x.orders.every((o) => o.batch_size <= 5));
    assert.equal(x.orders.find((o) => o.number === base.orders[1].number).first, true);
    assert.ok(x.machines.some((m) => m.code === "NEW-CUT-1"));
    assert.ok(s.changes.every((c) => c.text));
    assert.ok(s.warnings.some((t) => /no order waits for a delivery/i.test(t)));
    assert.equal(checkChange({ kind: "batch_size", size: "7" }, { wcs: new Map(), orders: [], items: [] }).size, 7);
    await assert.rejects(() => scenario([{ kind: "move_item", code: "NOPE", x: 1, y: 1 }]), /no machine or rack NOPE/);
    await assert.rejects(() => scenario([{ kind: "move_item", code: "WELD-1", x: 300, y: 1 }]), /does not fit on the floor/);
    await assert.rejects(() => scenario([{ kind: "move_item", code: "WELD-1", x: 2, y: 30 }]), /stands on that spot|cannot go there/);
  });

  test("a machine that is not linked to a work centre, or has no way through to the others, is refused in plain words", async () => {
    const loose = (await api("designer", "POST", "/resources", { code: "LOOSE-1", name: "Loose", resource_type: "MACHINE" })).body;
    await assert.rejects(() => scenario(), /LOOSE-1 is not linked to a work centre/);
    run(h.db, "UPDATE mes_resources SET status = 'RETIRED' WHERE id = ?", [loose.id]);
    // a wall across the hall, between the machines and the goods-in place
    const wall = (await api("designer", "POST", "/resources", { code: "WALL", name: "Wall", resource_type: "FIXTURE", node_id: hall.id, metadata: layout(0, 20, 60, 3) })).body;
    await assert.rejects(() => scenario(), /no walking path between .*Check that no machine, rack or wall closes the aisle/);
    run(h.db, "UPDATE mes_resources SET status = 'RETIRED' WHERE id = ?", [wall.id]);
    await scenario();
  });

  test("a run goes to the simulator, shows progress, is stored, and a what-if can be cancelled; the factory is not changed", async () => {
    const before = counts();
    const started = await ap("designer", "POST", "/simulation/runs", { name: "Baseline", days: 7 });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    assert.equal(started.body.status, "Running");
    const done = await settled(started.body.id);
    assert.equal(done.status, "Done");
    assert.equal(done.kpis.throughput_per_day, 12.5);
    const sent = stub.seen.at(-1);
    assert.equal(sent.days, 7);
    assert.ok(sent.distances && sent.machines.length === 3);
    const log = (await ap("designer", "GET", `/simulation/runs/${started.body.id}/log`)).body;
    assert.equal(log.events.length, 1);
    assert.ok(log.layout.items.length >= 6, "the layout that was simulated is kept for the playback");
    // a refused run says why, a cancelled run stops
    const refused = await ap("designer", "POST", "/simulation/runs", { name: "REFUSE", days: 3 });
    assert.equal((await settled(refused.body.id)).status, "Refused");
    assert.match((await ap("designer", "GET", `/simulation/runs/${refused.body.id}`)).body.messages[0], /no walking path/);
    const slow = await ap("designer", "POST", "/simulation/runs", { name: "SLOW", days: 3 });
    const cancelled = await ap("designer", "POST", `/simulation/runs/${slow.body.id}/cancel`);
    assert.equal(cancelled.body.status, "Cancelled");
    // the whole point: nothing live was written
    assert.deepEqual(counts(), before);
    assert.ok(queryOne(h.db, "SELECT count(*) AS n FROM plan_simulations WHERE tenant_id = ?", [h.tenant]).n >= 3);
  });

  test("the simulator only ever writes its own table: no other table is touched by a run", async () => {
    const tables = queryAll(h.db, "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name ~ '^(mes_|proc_|ap_|pdm_|bom_|sales_|inv_)'").map((t) => t.table_name);
    const snap = () => Object.fromEntries(tables.map((t) => [t, queryOne(h.db, `SELECT count(*) AS n FROM ${t}`).n]));
    const before = snap();
    const r = await ap("designer", "POST", "/simulation/runs", { name: "Another", days: 3, changes: [{ kind: "add_shift", work_centre: "CUT", start: "14:00", end: "22:00" }] });
    assert.equal((await settled(r.body.id)).status, "Done");
    assert.deepEqual(snap(), before);
  });

  test("without the simulator, the answer says so; a bad scenario says why", async () => {
    const url = process.env.SIMULATOR_URL;
    process.env.SIMULATOR_URL = "";
    const off = await ap("designer", "POST", "/simulation/runs", { name: "x" });
    assert.equal(off.status, 503);
    assert.match(off.body.error, /simulator is not switched on/i);
    assert.equal((await ap("designer", "GET", "/simulation/status")).body.configured, false);
    process.env.SIMULATOR_URL = url;
    assert.equal((await ap("designer", "GET", "/simulation/status")).body.ready, true);
    const tooLong = await ap("designer", "POST", "/simulation/runs", { name: "long", days: 500 });
    assert.equal(tooLong.status, 400);
    assert.match(tooLong.body.error, /between 1 and/);
  });

  test("a what-if with a shift becomes a plan preview: the shift is switched on, the rest is written in the note", async () => {
    const r = await ap("designer", "POST", "/simulation/runs", { name: "Late shift", days: 7, changes: [{ kind: "add_shift", work_centre: "WELD", start: "14:00", end: "22:00" }, { kind: "move_item", code: "RACK-1", x: 6, y: 30 }] });
    const done = await settled(r.body.id);
    assert.equal(done.status, "Done");
    const made = await ap("designer", "POST", `/simulation/runs/${r.body.id}/plan-preview`);
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal(made.body.applied.length, 1);
    assert.match(made.body.applied[0], /shifts running at WELD 1 → 2/);
    assert.match(made.body.not_applied[0], /published in the plant world/);
    assert.equal(queryOne(h.db, "SELECT count(*) AS n FROM mes_shifts WHERE node_id = ? AND status = 'ACTIVE'", [weldCell.id]).n, 2);
    assert.ok((await ap("designer", "GET", `/simulation/runs/${r.body.id}`)).body.plan_preview_id);
    // only the plan owner commits: the simulation never commits anything
    assert.equal(queryOne(h.db, "SELECT count(*) AS n FROM plan_commits WHERE tenant_id = ?", [h.tenant]).n, 0);
    // a run that has not finished cannot be turned into a preview
    const slow = await ap("designer", "POST", "/simulation/runs", { name: "SLOW", days: 3 });
    assert.equal((await ap("designer", "POST", `/simulation/runs/${slow.body.id}/plan-preview`)).status, 409);
    await ap("designer", "POST", `/simulation/runs/${slow.body.id}/cancel`);
  });

  test("the server's plan of the layout is the same as the one the 3D view draws", () => {
    const tree = { id: 1, node_type: "SITE", code: "S", name: "S", children: [{ id: 2, node_type: "AREA", code: "A", name: "A", metadata: layout(0, 0, 50, 30), children: [{ id: 3, node_type: "CELL", code: "C", name: "C", children: [], metadata: {} }] }], metadata: {} };
    const resources = [
      { id: 10, code: "M1", name: "M1", resource_type: "MACHINE", status: "ACTIVE", node_id: 3, metadata: {} },
      { id: 11, code: "M2", name: "M2", resource_type: "MACHINE", status: "ACTIVE", node_id: 3, metadata: layout(5, 5, 3, 2, { r: 90 }) },
      { id: 12, code: "R", name: "R", resource_type: "FIXTURE", status: "ACTIVE", node_id: 2, metadata: layout(1, 20, 2, 1, { zone: "storage" }) },
    ];
    const pick = (boxes) => boxes.map((b) => [b.key, b.x, b.y, b.w, b.d].join(","));
    assert.deepEqual(pick(serverPlan(tree, resources)), pick(webPlan(tree, resources)));
  });
});
