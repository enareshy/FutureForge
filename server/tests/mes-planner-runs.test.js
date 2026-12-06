process.env.FILE_STORAGE_PROVIDER = "memory";

// Schedule runs: a run is a proposal and a what-if; nothing changes until it is applied, and applying goes through the normal scheduling path.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { queryAll, queryOne, run } from "../db.js";
import { applyRun, compareRuns, createRun, discardRun, getRun, listRuns } from "../services/mes-core/planner/runs.js";
import { startAccessHarness } from "./access-harness.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = { "iam.mes-core.overview": ["read"], "iam.mes-core.factory": ALL, "iam.mes-core.resources": ALL, "iam.mes-core.plans": ALL, "iam.mes-core.work-orders": ALL, "iam.pdm.items": ["read"] };
const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

describe("MES planning: runs", () => {
  let h; let cell; let cnc1; let cnc2; const wos = [];
  const base = "/api/v1/mes-core";
  const api = (method, path, body) => h.api("designer", method, `${base}${path}`, body);
  const actor = () => ({ id: h.people.designer.id, username: "designer" });
  const profile = (extra = {}) => ({ name: "Test", rule: "EDD", direction: "FORWARD", mode: "KEEP", material: "IGNORE", horizon_days: 30, ...extra });
  const clean = () => {
    run(h.db, "DELETE FROM mes_resource_bookings WHERE tenant_id = ?", [h.tenant]);
    run(h.db, "UPDATE mes_work_order_operations SET planned_start = NULL, planned_end = NULL WHERE tenant_id = ?", [h.tenant]);
    run(h.db, "UPDATE mes_work_orders SET status = 'RELEASED' WHERE tenant_id = ?", [h.tenant]);
    run(h.db, "DELETE FROM mes_schedule_runs WHERE tenant_id = ?", [h.tenant]);
  };

  before(async () => {
    h = await startAccessHarness({ prefix: "mespr", grants: GRANTS });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    const site = (await h.api("englead", "POST", `${base}/factory/nodes`, { node_type: "SITE", code: "PR-SITE", name: "Site" })).body;
    const area = (await h.api("englead", "POST", `${base}/factory/nodes`, { node_type: "AREA", code: "PR-HALL", name: "Hall", parent_id: site.id, organization_id: h.DESIGN })).body;
    cell = (await api("POST", "/factory/nodes", { node_type: "CELL", code: "PR-C1", name: "Cell", parent_id: area.id })).body;
    assert.equal((await api("POST", `/factory/nodes/${cell.id}/shifts`, { code: "DAY", name: "Day", weekdays: "1,2,3,4,5", start_time: "08:00", end_time: "16:00" })).status, 201);
    cnc1 = (await api("POST", "/resources", { code: "PR-CNC1", name: "CNC 1", resource_type: "MACHINE", node_id: cell.id })).body;
    cnc2 = (await api("POST", "/resources", { code: "PR-CNC2", name: "CNC 2", resource_type: "MACHINE", node_id: cell.id })).body;
    const plan = (await api("POST", "/process-plans", { code: "PP-PR", name: "Plan" })).body;
    await api("POST", `/process-plans/${plan.id}/operations`, { name: "Mill", node_id: cell.id, setup_minutes: 30, run_minutes_per_unit: 10 });
    await api("POST", `/process-plans/${plan.id}/operations`, { name: "Finish", node_id: cell.id, run_minutes_per_unit: 5 });
    for (const code of ["OP10", "OP20"]) assert.equal((await api("POST", `/process-plans/${plan.id}/operations/${code}/resources`, { resource_type: "MACHINE" })).status, 201);
    assert.equal((await api("POST", `/process-plans/${plan.id}/release`)).status, 200);
    for (const [q, p, d] of [[3, 3, 20], [2, 1, 10], [4, 5, 30]]) {
      const w = (await api("POST", "/work-orders", { plan: "PP-PR", quantity: q, priority: p, due_date: day(d) })).body;
      assert.equal((await api("POST", `/work-orders/${w.id}/release`)).status, 200);
      wos.push(w);
    }
  });
  after(() => h?.close());

  test("a run stores a proposal and changes nothing in the schedule", async () => {
    clean();
    const r = await createRun(h.db, h.tenant, { profile: profile(), scope: {}, name: "First" }, actor(), null);
    assert.deepEqual([r.status, r.name], ["PROPOSED", "First"]);
    assert.equal(r.proposal.placements.length, 6, "three work orders, two operations each");
    assert.equal(r.proposal.unplaced.length, 0);
    assert.equal(queryOne(h.db, "SELECT COUNT(*) AS c FROM mes_work_order_operations WHERE tenant_id = ? AND planned_start IS NOT NULL", [h.tenant]).c, 0);
    assert.equal(queryOne(h.db, "SELECT COUNT(*) AS c FROM mes_resource_bookings WHERE tenant_id = ?", [h.tenant]).c, 0);
    const again = await getRun(h.db, h.tenant, r.id);
    assert.equal(again.proposal.placements.length, 6);
    assert.deepEqual((await listRuns(h.db, h.tenant, { status: "PROPOSED" })).items.map((x) => x.id), [r.id]);
  });

  test("two runs with different rules can be compared by their KPIs", async () => {
    clean();
    const a = await createRun(h.db, h.tenant, { profile: profile({ rule: "EDD" }) }, actor(), null);
    const b = await createRun(h.db, h.tenant, { profile: profile({ rule: "LPT" }) }, actor(), null);
    const cmp = await compareRuns(h.db, h.tenant, [a.id, b.id]);
    assert.deepEqual(cmp.runs.map((x) => x.id), [a.id, b.id]);
    for (const x of cmp.runs) assert.ok("ordersLate" in x.kpis && "totalLatenessMinutes" in x.kpis && Array.isArray(x.kpis.utilisation));
    await assert.rejects(() => compareRuns(h.db, h.tenant, [a.id]), /two/i);
  });

  test("apply schedules each work order through scheduleOperation and records who applied it", async () => {
    clean();
    const r = await createRun(h.db, h.tenant, { profile: profile() }, actor(), null);
    const applied = await applyRun(h.db, h.tenant, r.id, actor(), null);
    assert.equal(applied.status, "APPLIED");
    assert.deepEqual(applied.applied.sort(), wos.map((w) => w.number).sort());
    assert.deepEqual(applied.skipped, []);
    for (const p of r.proposal.placements) {
      const op = queryOne(h.db, "SELECT o.planned_start, o.planned_end FROM mes_work_order_operations o JOIN mes_work_orders w ON w.id = o.work_order_id WHERE w.number = ? AND o.code = ?", [p.workOrder, p.operation]);
      assert.equal(op.planned_start.replace(" ", "T") + "Z", p.start);
      assert.equal(op.planned_end.replace(" ", "T") + "Z", p.end);
      const booked = queryAll(h.db, "SELECT resource_id FROM mes_resource_bookings b JOIN mes_work_order_operations o ON o.id = b.work_order_operation_id JOIN mes_work_orders w ON w.id = o.work_order_id WHERE w.number = ? AND o.code = ?", [p.workOrder, p.operation]).map((x) => Number(x.resource_id)).sort();
      assert.deepEqual(booked, [...p.resourceIds].sort());
    }
    assert.ok(queryAll(h.db, "SELECT 1 FROM audit_logs WHERE action = 'mes.operation.schedule'").length >= 6, "each operation audited as a manual schedule is");
    assert.ok(queryAll(h.db, "SELECT 1 FROM audit_logs WHERE action = 'mes.planning.run.apply'").length >= 1);
    const stored = await getRun(h.db, h.tenant, r.id);
    assert.deepEqual([stored.status, stored.appliedBy], ["APPLIED", h.people.designer.id]);
    await assert.rejects(() => applyRun(h.db, h.tenant, r.id, actor(), null), (e) => e.status === 409, "applying twice is refused");
  });

  test("apply refuses a stale run, which is then marked STALE", async () => {
    clean();
    const r = await createRun(h.db, h.tenant, { profile: profile() }, actor(), null);
    assert.equal((await api("POST", `/resources/${cnc1.id}/bookings`, { kind: "MAINTENANCE", start: `${day(1)}T09:00:00Z`, end: `${day(1)}T10:00:00Z` })).status, 201);
    await assert.rejects(() => applyRun(h.db, h.tenant, r.id, actor(), null), (e) => e.status === 409 && /run it again/i.test(e.message));
    assert.equal((await getRun(h.db, h.tenant, r.id)).status, "STALE");
    assert.equal(queryOne(h.db, "SELECT COUNT(*) AS c FROM mes_work_order_operations WHERE tenant_id = ? AND planned_start IS NOT NULL", [h.tenant]).c, 0, "nothing was applied");
  });

  test("a work order cancelled between run and apply is skipped with the reason and the rest apply", async () => {
    clean();
    const r = await createRun(h.db, h.tenant, { profile: profile() }, actor(), null);
    run(h.db, "UPDATE mes_work_orders SET status = 'CANCELLED' WHERE id = ?", [wos[1].id]);
    const applied = await applyRun(h.db, h.tenant, r.id, actor(), null);
    assert.deepEqual(applied.applied.sort(), [wos[0].number, wos[2].number].sort());
    assert.equal(applied.skipped.length, 1);
    assert.equal(applied.skipped[0].workOrder, wos[1].number);
    assert.match(applied.skipped[0].reason, /no longer released|changed/i);
    assert.equal(queryOne(h.db, "SELECT planned_start FROM mes_work_order_operations WHERE work_order_id = ? AND code = 'OP10'", [wos[1].id]).planned_start, null);
  });

  test("discard keeps the record and a discarded run cannot be applied", async () => {
    clean();
    const r = await createRun(h.db, h.tenant, { profile: profile() }, actor(), null);
    assert.equal((await discardRun(h.db, h.tenant, r.id, actor(), null)).status, "DISCARDED");
    await assert.rejects(() => applyRun(h.db, h.tenant, r.id, actor(), null), (e) => e.status === 409);
    assert.equal((await getRun(h.db, h.tenant, r.id)).status, "DISCARDED");
    await assert.rejects(() => getRun(h.db, h.tenant, 999999), (e) => e.status === 404);
  });

  test("operations the run could not place stay unscheduled after apply", async () => {
    clean();
    run(h.db, "UPDATE mes_resources SET status = 'OUT_OF_SERVICE' WHERE id IN (?, ?)", [cnc1.id, cnc2.id]);
    try {
      const r = await createRun(h.db, h.tenant, { profile: profile() }, actor(), null);
      assert.equal(r.proposal.placements.length, 0);
      assert.ok(r.proposal.unplaced.length >= 6);
      const applied = await applyRun(h.db, h.tenant, r.id, actor(), null);
      assert.deepEqual(applied.applied, []);
      assert.equal(queryOne(h.db, "SELECT COUNT(*) AS c FROM mes_work_order_operations WHERE tenant_id = ? AND planned_start IS NOT NULL", [h.tenant]).c, 0);
    } finally {
      run(h.db, "UPDATE mes_resources SET status = 'ACTIVE' WHERE tenant_id = ?", [h.tenant]);
    }
  });

  test("a run can be made from a saved profile by id, and an unknown one is a 404", async () => {
    clean();
    const id = Number(run(h.db, "INSERT INTO mes_schedule_profiles (tenant_id, name, rule, direction, horizon_days, mode, material) VALUES (?, 'Saved', 'PRIORITY', 'FORWARD', 14, 'KEEP', 'IGNORE')", [h.tenant]).lastInsertId);
    const r = await createRun(h.db, h.tenant, { profileId: id }, actor(), null);
    assert.deepEqual([r.profile.name, r.profile.rule, r.profile.horizonDays], ["Saved", "PRIORITY", 14]);
    await assert.rejects(() => createRun(h.db, h.tenant, { profileId: 987654 }, actor(), null), (e) => e.status === 404);
  });

  test("a replan that swaps two orders applies cleanly: the urgent one takes the slot the other still holds", async () => {
    clean();
    run(h.db, "UPDATE mes_work_orders SET due_date = ? WHERE id = ?", [day(10), wos[1].id]);
    run(h.db, "UPDATE mes_work_orders SET due_date = ? WHERE id = ?", [day(30), wos[2].id]);
    const first = await createRun(h.db, h.tenant, { profile: profile({ mode: "KEEP" }) }, actor(), null);
    assert.deepEqual((await applyRun(h.db, h.tenant, first.id, actor(), null)).skipped, []);
    run(h.db, "UPDATE mes_work_orders SET due_date = ? WHERE id = ?", [day(1), wos[2].id]); // the least urgent order is suddenly the most urgent
    const swap = await createRun(h.db, h.tenant, { profile: profile({ mode: "REPLAN" }) }, actor(), null);
    assert.ok(swap.kpis.moved >= 1, "the replan moves something");
    const applied = await applyRun(h.db, h.tenant, swap.id, actor(), null);
    assert.deepEqual(applied.skipped, [], JSON.stringify(applied));
    assert.equal(applied.applied.length, 3);
    const clash = queryAll(h.db, "SELECT 1 FROM mes_resource_bookings a JOIN mes_resource_bookings b ON a.resource_id = b.resource_id AND a.id < b.id AND a.start_at < b.end_at AND b.start_at < a.end_at WHERE a.tenant_id = ?", [h.tenant]);
    assert.equal(clash.length, 0, "no resource is booked twice");
    for (const p of swap.proposal.placements) assert.equal(queryOne(h.db, "SELECT o.planned_start FROM mes_work_order_operations o JOIN mes_work_orders w ON w.id = o.work_order_id WHERE w.number = ? AND o.code = ?", [p.workOrder, p.operation]).planned_start.replace(" ", "T") + "Z", p.start);
  });

  test("if a scheduling rule refuses part of an apply, nothing is applied and the run says why", async () => {
    clean();
    const r = await createRun(h.db, h.tenant, { profile: profile() }, actor(), null);
    run(h.db, "UPDATE mes_resources SET status = 'OUT_OF_SERVICE' WHERE id IN (?, ?)", [cnc1.id, cnc2.id]);
    try {
      await assert.rejects(() => applyRun(h.db, h.tenant, r.id, actor(), null), (e) => e.status === 409 && /nothing was changed/i.test(e.message));
      assert.equal(queryOne(h.db, "SELECT COUNT(*) AS c FROM mes_work_order_operations WHERE tenant_id = ? AND planned_start IS NOT NULL", [h.tenant]).c, 0);
      assert.equal((await getRun(h.db, h.tenant, r.id)).status, "PROPOSED", "still a proposal; the planner can discard or rerun it");
    } finally {
      run(h.db, "UPDATE mes_resources SET status = 'ACTIVE' WHERE tenant_id = ?", [h.tenant]);
    }
  });

  test("a run that has aged is refused as stale: its placements would start in the past", async () => {
    clean();
    const r = await createRun(h.db, h.tenant, { profile: profile() }, actor(), null);
    const row = queryOne(h.db, "SELECT proposal_json FROM mes_schedule_runs WHERE id = ?", [r.id]);
    const proposal = JSON.parse(row.proposal_json);
    proposal.placements[0].start = new Date(Date.now() - 3 * 3600000).toISOString();
    run(h.db, "UPDATE mes_schedule_runs SET proposal_json = ? WHERE id = ?", [JSON.stringify(proposal), r.id]);
    await assert.rejects(() => applyRun(h.db, h.tenant, r.id, actor(), null), (e) => e.status === 409 && /out of date/i.test(e.message));
    assert.equal((await getRun(h.db, h.tenant, r.id)).status, "STALE");
  });

  test("a saved profile's scope applies to its runs, and the request's scope overrides it", async () => {
    clean();
    const id = Number(run(h.db, "INSERT INTO mes_schedule_profiles (tenant_id, name, rule, direction, horizon_days, mode, material, scope_json) VALUES (?, 'Rush only', 'EDD', 'FORWARD', 30, 'KEEP', 'IGNORE', ?)", [h.tenant, JSON.stringify({ priorities: [1] })]).lastInsertId);
    const rush = await createRun(h.db, h.tenant, { profileId: id }, actor(), null);
    assert.deepEqual([...new Set(rush.proposal.placements.map((p) => p.workOrder))], [wos[1].number], "only the priority 1 order");
    const all = await createRun(h.db, h.tenant, { profileId: id, scope: { priorities: [1, 3, 5] } }, actor(), null);
    assert.equal(new Set(all.proposal.placements.map((p) => p.workOrder)).size, 3);
    const byStatus = await createRun(h.db, h.tenant, { profile: profile(), scope: { status: ["IN_PROGRESS"] } }, actor(), null);
    assert.equal(byStatus.proposal.placements.length, 0, "no order is in progress");
  });
});
