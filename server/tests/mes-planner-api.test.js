process.env.FILE_STORAGE_PROVIDER = "memory";

// Planning over HTTP: profiles, settings, runs, the operation outlook and lock, and who may do what.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { queryAll, queryOne, run } from "../db.js";
import * as roles from "../services/roles.js";
import { startAccessHarness } from "./access-harness.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = { "iam.mes-core.overview": ["read"], "iam.mes-core.factory": ALL, "iam.mes-core.resources": ALL, "iam.mes-core.plans": ALL, "iam.mes-core.work-orders": ALL, "iam.mes-core.planning": [...ALL, "execute"], "iam.pdm.items": ["read"] };
const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

describe("MES planning: API", () => {
  let h; let cell; const wos = [];
  const base = "/api/v1/mes-core/planning";
  const api = (who, method, path, body) => h.api(who, method, `${base}${path}`, body);
  const mes = (method, path, body) => h.api("designer", method, `/api/v1/mes-core${path}`, body);
  const clean = () => {
    run(h.db, "DELETE FROM mes_resource_bookings WHERE tenant_id = ?", [h.tenant]);
    run(h.db, "UPDATE mes_work_order_operations SET planned_start = NULL, planned_end = NULL, locked = false WHERE tenant_id = ?", [h.tenant]);
    run(h.db, "DELETE FROM mes_schedule_runs WHERE tenant_id = ?", [h.tenant]);
  };

  before(async () => {
    h = await startAccessHarness({ prefix: "mespa", grants: GRANTS });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    const site = (await h.api("englead", "POST", "/api/v1/mes-core/factory/nodes", { node_type: "SITE", code: "PA-SITE", name: "Site" })).body;
    const area = (await h.api("englead", "POST", "/api/v1/mes-core/factory/nodes", { node_type: "AREA", code: "PA-HALL", name: "Hall", parent_id: site.id, organization_id: h.DESIGN })).body;
    cell = (await mes("POST", "/factory/nodes", { node_type: "CELL", code: "PA-C1", name: "Cell", parent_id: area.id })).body;
    assert.equal((await mes("POST", `/factory/nodes/${cell.id}/shifts`, { code: "DAY", name: "Day", weekdays: "1,2,3,4,5", start_time: "08:00", end_time: "16:00" })).status, 201);
    for (const c of ["PA-M1", "PA-M2"]) assert.equal((await mes("POST", "/resources", { code: c, name: c, resource_type: "MACHINE", node_id: cell.id })).status, 201);
    const plan = (await mes("POST", "/process-plans", { code: "PP-PA", name: "Plan" })).body;
    await mes("POST", `/process-plans/${plan.id}/operations`, { name: "Mill", node_id: cell.id, setup_minutes: 30, run_minutes_per_unit: 10 });
    assert.equal((await mes("POST", `/process-plans/${plan.id}/operations/OP10/resources`, { resource_type: "MACHINE" })).status, 201);
    assert.equal((await mes("POST", `/process-plans/${plan.id}/release`)).status, 200);
    for (const [q, p, d] of [[3, 3, 20], [2, 1, 10]]) {
      const w = (await mes("POST", "/work-orders", { plan: "PP-PA", quantity: q, priority: p, due_date: day(d) })).body;
      assert.equal((await mes("POST", `/work-orders/${w.id}/release`)).status, 200);
      wos.push(w);
    }
  });
  after(() => h?.close());

  test("starter profiles exist once, can be edited and deleted, and do not come back", async () => {
    const first = await api("designer", "GET", "/profiles");
    assert.equal(first.status, 200);
    assert.deepEqual(first.body.items.map((p) => p.name).sort(), ["Due date, backward", "Due date, forward", "Full replan, wait for material", "Priority first"]);
    assert.ok(first.body.items.every((p) => p.isStarter === true));
    const id = first.body.items.find((p) => p.name === "Priority first").id;
    const edited = await api("designer", "PUT", `/profiles/${id}`, { name: "Rush orders first", rule: "PRIORITY", horizon_days: 14 });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    assert.deepEqual([edited.body.name, edited.body.horizonDays], ["Rush orders first", 14]);
    assert.equal((await api("designer", "DELETE", `/profiles/${id}`)).status, 200);
    assert.equal((await api("designer", "GET", "/profiles")).body.items.length, 3, "a deleted starter is not recreated");
    const made = await api("designer", "POST", "/profiles", { name: "Mine", rule: "SPT", direction: "BACKWARD_THEN_FORWARD", horizon_days: 45, mode: "REPLAN", material: "WAIT", scope: { priorities: [1, 2] } });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.deepEqual([made.body.rule, made.body.mode, made.body.material, made.body.scope], ["SPT", "REPLAN", "WAIT", { priorities: [1, 2] }]);
  });

  test("a bad rule, direction, mode, material or horizon is a 422, and a duplicate name a 409", async () => {
    const post = (b) => api("designer", "POST", "/profiles", { name: `X${Math.random()}`, ...b });
    for (const bad of [{ rule: "RANDOM" }, { direction: "SIDEWAYS" }, { mode: "ALL" }, { material: "MAYBE" }, { horizon_days: 0 }, { horizon_days: 400 }, { horizon_days: "soon" }]) assert.equal((await post(bad)).status, 422, JSON.stringify(bad));
    assert.equal((await api("designer", "POST", "/profiles", { rule: "EDD" })).status, 422, "a name is required");
    assert.equal((await api("designer", "POST", "/profiles", { name: "Mine", rule: "EDD" })).status, 409);
    assert.equal((await api("designer", "PUT", "/profiles/999999", { name: "Nope" })).status, 404);
  });

  test("run, read, compare, apply and discard work over HTTP", async () => {
    clean();
    const profiles = (await api("designer", "GET", "/profiles")).body.items;
    const forward = profiles.find((p) => p.name === "Due date, forward");
    const a = await api("designer", "POST", "/runs", { profileId: forward.id, name: "By due date" });
    assert.equal(a.status, 201, JSON.stringify(a.body));
    assert.equal(a.body.proposal.placements.length, 2);
    const b = await api("designer", "POST", "/runs", { profile: { name: "Ad hoc", rule: "LPT", direction: "FORWARD", mode: "KEEP", material: "IGNORE", horizon_days: 30 } });
    assert.equal(b.status, 201);
    assert.equal((await api("designer", "POST", "/runs", {})).status, 422);
    const list = await api("designer", "GET", "/runs?status=PROPOSED");
    assert.deepEqual(list.body.items.map((r) => r.id), [b.body.id, a.body.id]);
    assert.equal(list.body.items[0].proposal, undefined, "the list is light; the run has the proposal");
    const cmp = await api("designer", "GET", `/runs/compare?ids=${a.body.id},${b.body.id}`);
    assert.equal(cmp.body.runs.length, 2);
    assert.equal((await api("designer", "GET", `/runs/${a.body.id}`)).body.proposal.placements.length, 2);
    const applied = await api("designer", "POST", `/runs/${a.body.id}/apply`);
    assert.equal(applied.status, 200, JSON.stringify(applied.body));
    assert.deepEqual(applied.body.applied.sort(), wos.map((w) => w.number).sort());
    assert.equal((await api("designer", "POST", `/runs/${a.body.id}/apply`)).status, 409);
    assert.equal((await api("designer", "POST", `/runs/${b.body.id}/discard`)).status, 200);
    assert.equal((await api("designer", "GET", "/runs/999999")).status, 404);
  });

  test("settings can be read and changed, and the change is audited", async () => {
    assert.deepEqual((await api("designer", "GET", "/settings")).body, { no_date_buffer_days: 3, count_requisitions: false });
    const put = await api("designer", "PUT", "/settings", { no_date_buffer_days: 5, count_requisitions: true });
    assert.deepEqual(put.body, { no_date_buffer_days: 5, count_requisitions: true });
    assert.equal((await api("designer", "PUT", "/settings", { no_date_buffer_days: -2 })).status, 422);
    assert.ok(queryAll(h.db, "SELECT 1 FROM audit_logs WHERE action = 'mes.planning.settings'").length >= 1);
  });

  test("an operation's material outlook can be read, and locking an operation makes the next run leave it alone", async () => {
    clean();
    const op = queryOne(h.db, "SELECT id FROM mes_work_order_operations WHERE work_order_id = ? AND code = 'OP10'", [wos[0].id]);
    const outlook = await api("designer", "GET", `/operations/${op.id}/material`);
    assert.equal(outlook.status, 200);
    assert.deepEqual([outlook.body.status, outlook.body.lines], ["not_checked", []], "this plan consumes no material");
    assert.equal((await api("designer", "PATCH", `/operations/${op.id}/lock`, { locked: true })).body.locked, true);
    const r = await api("designer", "POST", "/runs", { profile: { name: "Lock", rule: "EDD", direction: "FORWARD", mode: "REPLAN", material: "IGNORE", horizon_days: 30 } });
    assert.deepEqual(r.body.proposal.placements.map((p) => p.workOrder), [wos[1].number], "the locked operation is not placed");
    assert.equal((await api("designer", "PATCH", `/operations/${op.id}/lock`, { locked: false })).body.locked, false);
    assert.equal((await api("designer", "GET", "/operations/999999/material")).status, 404);
  });

  test("a user without the planning grant is refused everywhere; a read-only user can look but not run or apply", async () => {
    for (const [method, path, body] of [["GET", "/profiles"], ["POST", "/profiles", { name: "x" }], ["GET", "/settings"], ["POST", "/runs", {}], ["GET", "/runs"], ["POST", "/runs/1/apply"]]) assert.equal((await api("nobody", method, path, body)).status, 403, `${method} ${path}`);
    const reader = roles.createRole(h.db, { code: "mespa.reader", name: "Planning reader", description: "" }, null, null);
    for (const row of queryAll(h.db, "SELECT p.id FROM permissions p JOIN resources r ON r.id = p.resource_id WHERE r.code = 'iam.mes-core.planning' AND p.action = 'read'")) run(h.db, "INSERT INTO role_permissions (role_id, permission_id, effect, organization_id) VALUES (?, ?, 'allow', 0)", [reader.id, row.id]);
    roles.assignUserRole(h.db, h.people.nobody.id, reader.id, 0, null, null);
    assert.equal((await api("nobody", "GET", "/profiles")).status, 200);
    assert.equal((await api("nobody", "GET", "/runs")).status, 200);
    assert.equal((await api("nobody", "POST", "/runs", { profile: { rule: "EDD" } })).status, 403);
    assert.equal((await api("nobody", "POST", "/profiles", { name: "y" })).status, 403);
    assert.equal((await api("nobody", "PUT", "/settings", { no_date_buffer_days: 1 })).status, 403);
  });

  test("department rules apply: another department's planner gets a run with none of these work orders", async () => {
    clean();
    const r = await api("mfg", "POST", "/runs", { profile: { name: "Other", rule: "EDD", direction: "FORWARD", mode: "KEEP", material: "IGNORE", horizon_days: 30 } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.deepEqual([r.body.proposal.placements.length, r.body.proposal.unplaced.length], [0, 0]);
  });

  test("an inline profile is validated like a saved one: no huge horizon, no unknown rule, no junk scope", async () => {
    const post = (profile, scope) => api("designer", "POST", "/runs", { profile: { name: "x", rule: "EDD", direction: "FORWARD", mode: "KEEP", material: "IGNORE", horizon_days: 30, ...profile }, ...(scope ? { scope } : {}) });
    for (const bad of [{ horizon_days: 100000 }, { horizon_days: -5 }, { horizon_days: "x" }, { rule: "RANDOM" }, { direction: "SIDEWAYS" }, { mode: "ALL" }, { material: "MAYBE" }, { solver: "nope" }]) assert.equal((await post(bad)).status, 422, JSON.stringify(bad));
    for (const scope of [{ priorities: ["a"] }, { priorities: [9] }, { nodeId: "x" }, { workOrders: "WO-1" }, { status: ["DRAFT"] }]) assert.equal((await post({}, scope)).status, 422, JSON.stringify(scope));
    assert.equal((await post({ horizon_days: 30 }, { priorities: [1, 2], workOrders: ["WO-000001"] })).status, 201);
  });

  test("another department's planner sees a run only for the work orders they may read, and cannot apply it", async () => {
    clean();
    const r = await api("designer", "POST", "/runs", { profile: { name: "A", rule: "EDD", direction: "FORWARD", mode: "KEEP", material: "IGNORE", horizon_days: 30 } });
    assert.equal(r.status, 201);
    const seen = await api("mfg", "GET", `/runs/${r.body.id}`);
    assert.equal(seen.status, 200);
    assert.deepEqual([seen.body.proposal.placements.length, seen.body.proposal.unplaced.length, seen.body.proposal.workOrders.length], [0, 0, 0], "no work order of the other department is shown");
    const refused = await api("mfg", "POST", `/runs/${r.body.id}/apply`);
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal((await api("designer", "GET", `/runs/${r.body.id}`)).body.status, "PROPOSED", "the run is untouched");
    assert.equal((await api("designer", "POST", `/runs/${r.body.id}/apply`)).status, 200);
  });

  test("a machine the planner may not read is never proposed, even when it is the only one free", async () => {
    clean();
    const eng = Number(run(h.db, "INSERT INTO mes_resources (tenant_id, organization_id, node_id, code, name, resource_type, status) VALUES (?, ?, ?, 'PA-ENG', 'Engineering machine', 'MACHINE', 'ACTIVE')", [h.tenant, h.ENG, cell.id]).lastInsertId);
    run(h.db, "UPDATE mes_resources SET status = 'MAINTENANCE' WHERE tenant_id = ? AND code IN ('PA-M1', 'PA-M2')", [h.tenant]);
    try {
      const r = await api("designer", "POST", "/runs", { profile: { name: "B", rule: "EDD", direction: "FORWARD", mode: "KEEP", material: "IGNORE", horizon_days: 30 } });
      assert.equal(r.status, 201, JSON.stringify(r.body));
      assert.equal(r.body.proposal.placements.length, 0, "the only free machine is not theirs to book");
      assert.match(r.body.proposal.unplaced[0].reason, /no eligible machine/);
    } finally {
      run(h.db, "UPDATE mes_resources SET status = 'ACTIVE' WHERE tenant_id = ? AND code IN ('PA-M1', 'PA-M2')", [h.tenant]);
      run(h.db, "DELETE FROM mes_resources WHERE id = ?", [eng]);
    }
  });
});
