process.env.FILE_STORAGE_PROVIDER = "memory";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startAccessHarness } from "./access-harness.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = {
  "iam.mes-core.overview": ["read"],
  "iam.mes-core.factory": ALL,
  "iam.mes-core.resources": ALL,
  "iam.mes-core.plans": ALL,
  "iam.mes-core.work-orders": ALL,
  "iam.mes-core.execution": ["read", "create", "update"],
};

describe("MES core: the production board", () => {
  let h;
  const base = "/api/v1/mes-core";
  const api = (who, method, path, body) => h.api(who, method, `${base}${path}`, body);
  let woA, woB, woC;

  before(async () => {
    h = await startAccessHarness({ prefix: "meswip", grants: GRANTS });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    const site = (await api("englead", "POST", "/factory/nodes", { node_type: "SITE", code: "WP-SITE", name: "Site" })).body;
    const area = (await api("englead", "POST", "/factory/nodes", { node_type: "AREA", code: "WP-HALL", name: "Hall", parent_id: site.id, organization_id: h.DESIGN })).body;
    const cell = (await api("designer", "POST", "/factory/nodes", { node_type: "CELL", code: "WP-C1", name: "Cell", parent_id: area.id })).body;
    const cnc = (await api("designer", "POST", "/resources", { code: "WP-CNC", name: "CNC", resource_type: "MACHINE", node_id: cell.id })).body;
    const asha = (await api("designer", "POST", "/resources", { code: "WP-ASHA", name: "Asha", resource_type: "OPERATOR", node_id: cell.id, user_id: h.people.designer.id })).body;
    const plan = (await api("designer", "POST", "/process-plans", { code: "PP-WIP", name: "Shaft" })).body;
    await api("designer", "POST", `/process-plans/${plan.id}/operations`, { name: "Turn", node_id: cell.id, run_minutes_per_unit: 1 });
    await api("designer", "POST", `/process-plans/${plan.id}/operations`, { name: "Finish", node_id: cell.id, run_minutes_per_unit: 1 });
    await api("designer", "POST", `/process-plans/${plan.id}/operations/OP10/resources`, { resource_id: cnc.id });
    await api("designer", "POST", `/process-plans/${plan.id}/operations/OP10/resources`, { resource_type: "OPERATOR" });
    await api("designer", "POST", `/process-plans/${plan.id}/operations/OP20/resources`, { resource_type: "OPERATOR" });
    assert.equal((await api("designer", "POST", `/process-plans/${plan.id}/release`)).status, 200);
    woA = (await api("designer", "POST", "/work-orders", { plan: "PP-WIP", quantity: 10, due_date: "2020-01-01", name: "Late shafts" })).body;
    woB = (await api("designer", "POST", "/work-orders", { plan: "PP-WIP", quantity: 4, due_date: "2099-01-01", name: "Future shafts" })).body;
    woC = (await api("designer", "POST", "/work-orders", { plan: "PP-WIP", quantity: 2, name: "Not released" })).body;
    for (const wo of [woA, woB]) assert.equal((await api("designer", "POST", `/work-orders/${wo.id}/release`)).status, 200);
    assert.equal((await api("designer", "POST", `/work-orders/${woA.id}/operations/OP10/schedule`, { start: "2027-11-01T05:00:00Z", resource_ids: [cnc.id, asha.id], allow_overlap: true })).status, 200);
    assert.equal((await api("designer", "POST", `/work-orders/${woA.id}/operations/OP20/schedule`, { start: "2027-11-02T05:00:00Z", resource_ids: [asha.id], allow_overlap: true })).status, 200);
  });
  after(() => h?.close());

  test("released orders appear soonest due first, with nothing started", async () => {
    assert.equal((await api("nobody", "GET", "/wip")).status, 403);
    const board = (await api("designer", "GET", "/wip")).body;
    assert.deepEqual(board.items.map((i) => i.number), [woA.number, woB.number]); // the late one first; the unreleased one is not on the board
    assert.deepEqual(board.summary, { orders: 2, in_progress: 0, overdue: 1, working_now: 0 });
    const a = board.items[0];
    assert.deepEqual([a.overdue, a.progress_percent, a.current_operation, a.working_now, a.status], [true, 0, "OP10", 0, "RELEASED"]);
    assert.deepEqual(a.operations.map((o) => [o.code, o.received, o.accepted, o.available]), [["OP10", 10, 0, 10], ["OP20", 0, 0, 0]]);
    assert.equal(board.items[1].overdue, false);
  });

  test("it shows what is accepted, who is working now and whether they are paused", async () => {
    const started = (await api("designer", "POST", `/work-orders/${woA.id}/operations/OP10/executions`, {})).body.execution;
    assert.equal((await api("designer", "POST", `/executions/${started.id}/end`, { accepted: 6, rejected: 1, reject_reason: "burr" })).status, 200);
    const again = (await api("designer", "POST", `/work-orders/${woA.id}/operations/OP10/executions`, {})).body.execution;
    let a = (await api("designer", "GET", "/wip")).body.items[0];
    assert.equal(a.status, "IN_PROGRESS");
    const op10 = a.operations[0];
    assert.deepEqual([op10.received, op10.accepted, op10.rejected, op10.available, op10.awaiting_rework], [10, 6, 1, 3, 1]);
    assert.deepEqual([op10.working.length, op10.working[0].execution_id, op10.working[0].machines, op10.working[0].paused], [1, again.id, "WP-CNC", false]);
    assert.equal(op10.working[0].operator, h.people.designer.display_name ?? op10.working[0].operator);
    assert.equal(a.operations[1].received, 6); // what OP10 accepted is what OP20 receives
    assert.equal(a.working_now, 1);
    assert.equal((await api("designer", "POST", `/executions/${again.id}/pause`, { kind: "BREAK" })).status, 201);
    a = (await api("designer", "GET", "/wip")).body.items[0];
    assert.equal(a.operations[0].working[0].paused, true);
    const board = (await api("designer", "GET", "/wip")).body;
    assert.deepEqual(board.summary, { orders: 2, in_progress: 1, overdue: 1, working_now: 1 });
  });

  test("it can be filtered, and follows the department rules", async () => {
    assert.deepEqual((await api("designer", "GET", "/wip?overdue=true")).body.items.map((i) => i.number), [woA.number]);
    assert.deepEqual((await api("designer", "GET", "/wip?q=future")).body.items.map((i) => i.number), [woB.number]);
    assert.deepEqual((await api("designer", "GET", "/wip?status=DRAFT")).body.items.map((i) => i.number), [woC.number]);
    assert.equal((await api("designer", "GET", "/wip?status=NOPE")).status, 422);
    assert.equal((await api("englead", "GET", "/wip")).body.total, 2); // the parent department sees what is below it
    assert.equal((await api("mfg", "GET", "/wip")).body.total, 0); // another department sees nothing
  });
});
