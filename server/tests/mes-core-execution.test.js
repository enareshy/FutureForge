process.env.FILE_STORAGE_PROVIDER = "memory";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { queryOne, run } from "../db.js";
import { startAccessHarness } from "./access-harness.js";
import { formatDuration } from "../services/mes-core/execution.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = {
  "iam.mes-core.overview": ["read"],
  "iam.mes-core.factory": ALL,
  "iam.mes-core.resources": ALL,
  "iam.mes-core.plans": ALL,
  "iam.mes-core.work-orders": ALL,
  "iam.mes-core.execution": ["read", "create", "update"],
  "iam.bom.boms": ["read"],
  "iam.bom.revisions": ["read"],
};
const z = (day, time) => `${day}T${time}:00Z`;

describe("formatDuration", () => {
  test("hours and minutes, rounded to the minute", () => {
    assert.equal(formatDuration(0), "0h 00m");
    assert.equal(formatDuration(5), "0h 05m");
    assert.equal(formatDuration(125), "2h 05m");
    assert.equal(formatDuration(59.6), "1h 00m");
    assert.equal(formatDuration(780), "13h 00m");
    assert.equal(formatDuration(-3), "0h 00m");
    assert.equal(formatDuration(undefined), "0h 00m");
  });
});

describe("MES core: production execution", () => {
  let h;
  const base = "/api/v1/mes-core";
  const api = (who, method, path, body) => h.api(who, method, `${base}${path}`, body);
  let cell, line, cnc, asha, bob, planX, planY, mbomLine;

  // A work order from plan X (OP10 at the cell: CNC-1, an operator, one MBOM line; OP20 at the line: an operator).
  const order = async (planCode, quantity, { release = true } = {}) => {
    const created = await api("designer", "POST", "/work-orders", { plan: planCode, quantity });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    if (release) assert.equal((await api("designer", "POST", `/work-orders/${created.body.id}/release`)).status, 200);
    return created.body;
  };
  const book = async (wo, op, day, time, resourceIds) => {
    const res = await api("designer", "POST", `/work-orders/${wo.id}/operations/${op}/schedule`, { start: z(day, time), resource_ids: resourceIds, allow_overlap: true });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body;
  };
  const start = (who, wo, op, body = {}) => api(who, "POST", `/work-orders/${wo.id}/operations/${op}/executions`, body);
  const end = (who, id, body) => api(who, "POST", `/executions/${id}/end`, body);
  const balance = async (wo, op) => (await api("designer", "GET", `/work-orders/${wo.id}/operations/${op}/executions`)).body;

  before(async () => {
    h = await startAccessHarness({ prefix: "mesexec", grants: GRANTS, supervisorGrants: { "iam.mes-core.supervision": ["execute"] } });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    const site = (await api("englead", "POST", "/factory/nodes", { node_type: "SITE", code: "EX-SITE", name: "Site" })).body;
    const area = (await api("englead", "POST", "/factory/nodes", { node_type: "AREA", code: "EX-HALL", name: "Hall", parent_id: site.id, organization_id: h.DESIGN })).body;
    line = (await api("designer", "POST", "/factory/nodes", { node_type: "LINE", code: "EX-L1", name: "Line 1", parent_id: area.id })).body;
    cell = (await api("designer", "POST", "/factory/nodes", { node_type: "CELL", code: "EX-C1", name: "Cell 1", parent_id: line.id })).body;
    cnc = (await api("designer", "POST", "/resources", { code: "EX-CNC", name: "CNC", resource_type: "MACHINE", node_id: cell.id })).body;
    asha = (await api("designer", "POST", "/resources", { code: "EX-ASHA", name: "Asha", resource_type: "OPERATOR", node_id: cell.id, user_id: h.people.designer.id })).body;
    bob = (await api("designer", "POST", "/resources", { code: "EX-BOB", name: "Bob", resource_type: "OPERATOR", node_id: cell.id, user_id: h.people.custadmin.id })).body;
    // An MBOM with one line, released, for the raw material.
    const header = Number(run(h.db, "INSERT INTO bom_headers (tenant_id, organization_id, bom_number, name, bom_type, status) VALUES (?, ?, 'EX-MBOM', 'MBOM', 'MBOM', 'RELEASED')", [h.tenant, h.DESIGN]).lastInsertId);
    const rev = Number(run(h.db, "INSERT INTO bom_revisions (tenant_id, organization_id, bom_id, revision_number, status) VALUES (?, ?, ?, 'A', 'RELEASED')", [h.tenant, h.DESIGN, header]).lastInsertId);
    mbomLine = Number(run(h.db, "INSERT INTO bom_lines (tenant_id, organization_id, bom_revision_id, child_object_id, quantity, uom, find_number, sequence, line_status) VALUES (?, ?, ?, 'NUT-M8', 2, 'EA', '10', 10, 'ACTIVE')", [h.tenant, h.DESIGN, rev]).lastInsertId);
    planX = (await api("designer", "POST", "/process-plans", { code: "PP-X", name: "Plan X", mbom_revision_id: rev })).body;
    await api("designer", "POST", `/process-plans/${planX.id}/operations`, { name: "Turn", node_id: cell.id, setup_minutes: 30, run_minutes_per_unit: 4, instructions: "Clamp the blank, turn to 62 mm, deburr.", description: "Rough turning" });
    await api("designer", "POST", `/process-plans/${planX.id}/operations`, { name: "Finish", node_id: line.id, run_minutes_per_unit: 2 });
    await api("designer", "POST", `/process-plans/${planX.id}/operations/OP10/resources`, { resource_id: cnc.id });
    await api("designer", "POST", `/process-plans/${planX.id}/operations/OP10/resources`, { resource_type: "OPERATOR" });
    await api("designer", "POST", `/process-plans/${planX.id}/operations/OP20/resources`, { resource_type: "OPERATOR" });
    assert.equal((await api("designer", "POST", `/process-plans/${planX.id}/operations/OP10/materials`, { bom_line_id: mbomLine })).status, 201);
    assert.equal((await api("designer", "POST", `/process-plans/${planX.id}/release`)).status, 200);
    // Plan Y: one operation that needs only an operator (no machine), for the race test.
    planY = (await api("designer", "POST", "/process-plans", { code: "PP-Y", name: "Plan Y" })).body;
    await api("designer", "POST", `/process-plans/${planY.id}/operations`, { name: "Pack", node_id: cell.id, run_minutes_per_unit: 1 });
    await api("designer", "POST", `/process-plans/${planY.id}/operations/OP10/resources`, { resource_type: "OPERATOR" });
    assert.equal((await api("designer", "POST", `/process-plans/${planY.id}/release`)).status, 200);
  });
  after(() => h?.close());

  let wo1;
  let ex1;
  let ex2;

  test("the operator's work list shows their operations with material, machine, work centre and instructions", async () => {
    wo1 = await order("PP-X", 10);
    await book(wo1, "OP10", "2027-03-15", "05:00", [cnc.id, asha.id]);
    await book(wo1, "OP20", "2027-03-15", "07:00", [asha.id]);
    const mine = await api("designer", "GET", "/my-work");
    assert.equal(mine.status, 200, JSON.stringify(mine.body));
    const items = mine.body.items.filter((i) => i.work_order === wo1.number);
    assert.deepEqual(items.map((i) => i.operation), ["OP10", "OP20"]); // soonest first
    const op10 = items[0];
    assert.equal(op10.work_centre.code, "EX-C1");
    assert.deepEqual(op10.machines_and_tools.map((m) => m.code), ["EX-CNC"]);
    assert.deepEqual(op10.raw_material, [{ find_number: "10", item: "NUT-M8", type: "part", per_unit: 2, required: 20, uom: "EA" }]);
    assert.equal(op10.instructions.text, "Clamp the blank, turn to 62 mm, deburr.");
    assert.equal(op10.quantity, 10);
    assert.equal(op10.planned_duration, "1h 10m"); // 30 + 4 x 10 minutes
    assert.equal(op10.balance.received, 10);
    assert.equal(op10.balance.available, 10);
    assert.equal(op10.ready, true, JSON.stringify(op10.blockers));
    assert.equal(items[1].balance.available, 0); // nothing has come from OP10 yet
    // Nobody else's operations appear.
    assert.equal((await api("custadmin", "GET", "/my-work")).body.items.filter((i) => i.work_order === wo1.number).length, 0);
    assert.equal((await api("englead", "GET", "/my-work")).body.total, 0);
    assert.equal((await api("nobody", "GET", "/my-work")).status, 403);
  });

  test("an operator who is not assigned cannot start; only a supervisor with permission can override, with a reason", async () => {
    const notAssigned = await start("custadmin", wo1, "OP10");
    assert.equal(notAssigned.status, 409, JSON.stringify(notAssigned.body));
    assert.equal(notAssigned.body.code, "MES_EXECUTION_NOT_READY");
    assert.ok(notAssigned.body.details.blockers.includes("you are not assigned to this operation"));
    // custadmin holds no supervision right: a reason does not help.
    assert.equal((await start("custadmin", wo1, "OP10", { override_reason: "I am in a hurry" })).status, 409);
    // The engineering lead holds it, but a reason is required.
    assert.equal((await start("englead", wo1, "OP10")).status, 409);
    const overridden = await start("englead", wo1, "OP10", { override_reason: "Asha is on a break, covering" });
    assert.equal(overridden.status, 201, JSON.stringify(overridden.body));
    ex1 = overridden.body.execution;
    assert.equal(ex1.operator.user_id, h.people.englead.id); // never anonymous: the supervisor is the operator of record
    assert.equal(ex1.overridden, true);
    assert.equal(ex1.override_reason, "Asha is on a break, covering");
    assert.equal(ex1.status, "OPEN");
    assert.deepEqual(ex1.resources.map((r) => r.code), ["EX-CNC"]);
    const wo = (await api("designer", "GET", `/work-orders/${wo1.id}`)).body;
    assert.equal(wo.status, "IN_PROGRESS"); // the first start moves the work order on
    assert.equal(wo.operations[0].status, "IN_PROGRESS");
  });

  test("the end is stamped by the server, needs quantities that fit, and a reason for a rejection", async () => {
    const wrongPerson = await end("custadmin", ex1.id, { accepted: 1 });
    assert.equal(wrongPerson.status, 409, JSON.stringify(wrongPerson.body));
    assert.equal((await end("designer", ex1.id, { accepted: 1 })).status, 409); // another operator's execution
    assert.equal((await end("englead", ex1.id, { accepted: -1 })).status, 422);
    assert.equal((await end("englead", ex1.id, { accepted: 1, rejected: 1 })).status, 422); // a rejection needs a reason
    assert.equal((await end("englead", ex1.id, { accepted: 11 })).status, 422); // more than the order
    const done = await end("englead", ex1.id, { accepted: 2, rejected: 0 });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.execution.status, "ENDED");
    assert.ok(done.body.execution.run_minutes >= 0 && /^\d+h \d\dm$/.test(done.body.execution.duration));
    assert.ok(done.body.execution.ended_at > done.body.execution.started_at, "the end is after the start");
    assert.equal(done.body.balance.accepted, 2);
    assert.equal(done.body.balance.available, 8);
    assert.equal(done.body.operation_status, "IN_PROGRESS");
    assert.equal((await end("englead", ex1.id, { accepted: 1 })).status, 409); // an ended execution is final
  });

  test("an execution keeps the hours and minutes the server recorded", async () => {
    const detail = await api("designer", "GET", `/executions/${ex1.id}`);
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    assert.equal(detail.body.operator.user_id, h.people.englead.id);
    const row = queryOne(h.db, "SELECT started_at, ended_at FROM mes_operation_executions WHERE id = ?", [ex1.id]);
    assert.match(row.started_at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    assert.ok(row.ended_at > row.started_at);
  });

  test("the assigned operator starts and ends with a rejection; quantities roll forward and the operation completes when accounted for", async () => {
    const first = await start("designer", wo1, "OP10");
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal(first.body.execution.operator.resource_id, asha.id);
    assert.equal(first.body.execution.overridden, false);
    ex2 = first.body.execution;
    assert.equal((await end("designer", ex2.id, { accepted: 9 })).status, 422); // only 8 are left
    const part = await end("designer", ex2.id, { accepted: 6, rejected: 1, reject_reason: "burr on the flange" });
    assert.equal(part.status, 200, JSON.stringify(part.body));
    assert.equal(part.body.non_conformance_suggested, true);
    assert.equal(part.body.execution.reject_reason, "burr on the flange");
    assert.deepEqual([part.body.balance.accepted, part.body.balance.rejected, part.body.balance.available, part.body.balance.awaiting_rework], [8, 1, 1, 1]);
    assert.equal(part.body.operation_status, "IN_PROGRESS");
    const last = await start("designer", wo1, "OP10");
    const closed = await end("designer", last.body.execution.id, { accepted: 1 });
    assert.equal(closed.status, 200, JSON.stringify(closed.body));
    assert.equal(closed.body.operation_status, "COMPLETED"); // 9 accepted + 1 rejected = the 10 ordered
    assert.equal(closed.body.work_order_status, "IN_PROGRESS"); // OP20 is still to do
    assert.equal(closed.body.balance.available, 0);
    assert.equal((await start("designer", wo1, "OP10")).status, 409); // nothing left to execute
  });

  test("rework works on what was rejected and what it accepts flows to the next operation", async () => {
    const before = await balance(wo1, "OP20");
    assert.equal(before.balance.received, 9);
    const rework = await start("designer", wo1, "OP10", { kind: "REWORK" });
    assert.equal(rework.status, 201, JSON.stringify(rework.body));
    assert.equal((await end("designer", rework.body.execution.id, { accepted: 2 })).status, 422); // only 1 is awaiting rework
    const reworked = await end("designer", rework.body.execution.id, { accepted: 1 });
    assert.equal(reworked.status, 200, JSON.stringify(reworked.body));
    assert.equal(reworked.body.execution.kind, "REWORK");
    assert.equal(reworked.body.balance.accepted, 10); // 9 first time + 1 after rework
    assert.equal(reworked.body.balance.awaiting_rework, 0);
    assert.equal(reworked.body.operation_status, "COMPLETED"); // rework does not reopen it
    assert.equal((await balance(wo1, "OP20")).balance.received, 10);
    assert.equal((await start("designer", wo1, "OP10", { kind: "REWORK" })).status, 409); // nothing awaits rework now
    const history = await balance(wo1, "OP10");
    assert.deepEqual(history.items.map((e) => [e.kind, e.status]), [["NORMAL", "ENDED"], ["NORMAL", "ENDED"], ["NORMAL", "ENDED"], ["REWORK", "ENDED"]]); // nothing is overwritten
  });

  test("the last operation completes the work order", async () => {
    const op20 = await start("designer", wo1, "OP20");
    assert.equal(op20.status, 201, JSON.stringify(op20.body));
    assert.deepEqual(op20.body.execution.resources, []); // no machine was booked
    const done = await end("designer", op20.body.execution.id, { accepted: 10 });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.operation_status, "COMPLETED");
    assert.equal(done.body.work_order_status, "COMPLETED");
    assert.equal((await api("designer", "GET", `/work-orders/${wo1.id}`)).body.status, "COMPLETED");
    assert.equal((await api("designer", "POST", `/work-orders/${wo1.id}/cancel`, { reason: "too late" })).status, 409);
    assert.equal((await api("designer", "GET", "/my-work")).body.items.filter((i) => i.work_order === wo1.number).length, 0); // nothing left to do
  });

  test("closing an operation short needs a reason", async () => {
    const wo = await order("PP-X", 5);
    await book(wo, "OP10", "2027-03-16", "05:00", [cnc.id, asha.id]);
    const s = await start("designer", wo, "OP10");
    const noReason = await end("designer", s.body.execution.id, { accepted: 3, complete: true });
    assert.equal(noReason.status, 422, JSON.stringify(noReason.body));
    const short = await end("designer", s.body.execution.id, { accepted: 3, complete: true, short_close_reason: "material ran out" });
    assert.equal(short.status, 200, JSON.stringify(short.body));
    assert.equal(short.body.operation_status, "COMPLETED");
    assert.equal(short.body.execution.short_close_reason, "material ran out");
    assert.equal((await balance(wo, "OP20")).balance.received, 3);
  });

  test("an operation that is not scheduled, or a work order not released, cannot be started", async () => {
    const unscheduled = await order("PP-X", 4);
    const blocked = await start("designer", unscheduled, "OP10");
    assert.equal(blocked.status, 409, JSON.stringify(blocked.body));
    assert.ok(blocked.body.details.blockers.some((b) => /not scheduled|assigned/.test(b)));
    const draft = await order("PP-X", 4, { release: false });
    const early = await start("designer", draft, "OP10");
    assert.equal(early.status, 409, JSON.stringify(early.body));
    assert.equal(early.body.code, "MES_EXECUTION_STATE");
  });

  test("an operator has one open execution at a time, and a machine is used by one", async () => {
    const wo = await order("PP-X", 6);
    await book(wo, "OP10", "2027-03-17", "05:00", [cnc.id, asha.id]);
    const open = await start("designer", wo, "OP10");
    assert.equal(open.status, 201, JSON.stringify(open.body));
    // The same operator cannot start a second.
    const other = await order("PP-Y", 3);
    await book(other, "OP10", "2027-03-17", "08:00", [asha.id]);
    const twice = await start("designer", other, "OP10");
    assert.equal(twice.status, 409, JSON.stringify(twice.body));
    // Another operator cannot take the machine while it is in use.
    const bobs = await order("PP-X", 6);
    await book(bobs, "OP10", "2027-03-18", "05:00", [cnc.id, bob.id]);
    const busy = await start("custadmin", bobs, "OP10");
    assert.equal(busy.status, 409, JSON.stringify(busy.body));
    assert.match(busy.body.error || busy.body.message || "", /EX-CNC is in use/);
    // Once the first ends, Bob can.
    assert.equal((await end("designer", open.body.execution.id, { accepted: 6 })).status, 200);
    const bobStart = await start("custadmin", bobs, "OP10");
    assert.equal(bobStart.status, 201, JSON.stringify(bobStart.body));
    assert.equal(bobStart.body.execution.operator.resource_id, bob.id);
    assert.equal((await end("custadmin", bobStart.body.execution.id, { accepted: 6 })).status, 200);
  });

  test("two starts by one operator at the same moment: exactly one succeeds", async () => {
    const a = await order("PP-Y", 2);
    const b = await order("PP-Y", 2);
    await book(a, "OP10", "2027-03-19", "05:00", [asha.id]);
    await book(b, "OP10", "2027-03-19", "09:00", [asha.id]);
    const results = await Promise.all([start("designer", a, "OP10"), start("designer", b, "OP10")]);
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 409], JSON.stringify(results.map((r) => r.body)));
    const open = (await api("designer", "GET", "/executions?status=OPEN")).body;
    assert.equal(open.total, 1);
    assert.equal((await end("designer", open.items[0].id, { accepted: 2 })).status, 200);
  });

  test("an execution left open too long is flagged, and a supervisor can end it with a reason", async () => {
    const wo = await order("PP-Y", 2);
    await book(wo, "OP10", "2027-03-20", "05:00", [asha.id]);
    const s = await start("designer", wo, "OP10");
    assert.equal(s.body.execution.overdue, false);
    const longAgo = new Date(Date.now() - 13 * 3_600_000).toISOString().slice(0, 19).replace("T", " ");
    run(h.db, "UPDATE mes_operation_executions SET started_at = ? WHERE id = ?", [longAgo, s.body.execution.id]);
    const flagged = await api("englead", "GET", "/executions?overdue=true");
    assert.deepEqual(flagged.body.items.map((e) => e.id), [s.body.execution.id]);
    assert.equal(flagged.body.items[0].overdue, true);
    assert.match(flagged.body.items[0].duration, /^13h \d\dm$/);
    assert.equal((await end("englead", s.body.execution.id, { accepted: 2 })).status, 409); // another operator's: needs a reason
    const closed = await end("englead", s.body.execution.id, { accepted: 2, override_reason: "Operator went home without ending" });
    assert.equal(closed.status, 200, JSON.stringify(closed.body));
    assert.equal(closed.body.execution.overridden, true);
    assert.equal(closed.body.execution.ended_by, h.people.englead.id);
    assert.equal((await api("englead", "GET", "/executions?overdue=true")).body.total, 0);
  });

  test("utilization: run, available and idle time per operator, zero for one with no activity", async () => {
    const res = await api("englead", "GET", "/operators/utilization");
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const byName = Object.fromEntries(res.body.operators.map((o) => [o.operator.resource, o]));
    assert.ok(byName["EX-ASHA"].executions >= 5);
    assert.ok(byName["EX-ASHA"].run_minutes > 12 * 60, "includes the long execution");
    assert.match(byName["EX-ASHA"].run, /^\d+h \d\dm$/);
    assert.equal(byName["EX-ASHA"].available_minutes, 7 * 24 * 60); // no shifts: round the clock
    assert.ok(byName["EX-ASHA"].idle_minutes < byName["EX-ASHA"].available_minutes);
    assert.ok(byName["EX-ASHA"].utilization_percent > 0 && byName["EX-ASHA"].utilization_percent <= 100);
    assert.ok(byName["EX-BOB"].executions >= 1);
    assert.ok(byName["EX-ASHA"].accepted >= 25);
    assert.equal((await api("englead", "GET", "/operators/utilization?from=2020-01-01T00:00:00Z&to=2020-01-02T00:00:00Z")).body.operators.find((o) => o.operator.resource === "EX-ASHA").utilization_percent, 0);
    assert.equal((await api("englead", "GET", "/operators/utilization?from=2020-01-01T00:00:00Z&to=2021-01-01T00:00:00Z")).status, 422);
    // Times are stored to the second, so an execution that started in the same second as the end of the range is inside it. A strict
    // comparison missed it, which only showed on fast machines where a test ran within a second of the execution. Fixed data, fixed range:
    const probe = await order("PP-Y", 1);
    await book(probe, "OP10", "2027-03-21", "05:00", [asha.id]);
    const probeStart = await start("designer", probe, "OP10");
    assert.equal((await end("designer", probeStart.body.execution.id, { accepted: 1 })).status, 200);
    run(h.db, "UPDATE mes_operation_executions SET started_at = '2030-01-01 10:00:00', ended_at = '2030-01-01 10:30:00' WHERE id = ?", [probeStart.body.execution.id]);
    const window = (from, to) => api("englead", "GET", `/operators/utilization?from=${from}&to=${to}`).then((r) => r.body.operators.find((o) => o.operator.resource === "EX-ASHA"));
    const atEdge = await window("2029-12-31T00:00:00Z", "2030-01-01T10:00:00Z"); // ends exactly when the execution starts
    assert.equal(atEdge.executions, 1);
    const before = await window("2029-12-31T00:00:00Z", "2030-01-01T09:59:59Z"); // ends a second earlier
    assert.equal(before.executions, 0);
    const inside = await window("2030-01-01T10:00:00Z", "2030-01-01T11:00:00Z");
    assert.equal(inside.run_minutes, 30);
    assert.equal(inside.run, "0h 30m");
  });

  test("executions follow the department rules", async () => {
    assert.equal((await api("mfg", "GET", "/executions")).body.total, 0);
    assert.equal((await api("mfg", "GET", `/executions/${ex2.id}`)).status, 404);
    assert.equal((await start("mfg", wo1, "OP10")).status, 404);
    assert.equal((await api("mfg", "GET", "/my-work")).body.total, 0);
    assert.equal((await api("nobody", "GET", "/executions")).status, 403);
    assert.ok((await api("englead", "GET", "/executions")).body.total >= 8); // the parent department sees what is below it
    const mineOnly = await api("designer", "GET", `/executions?operator=${h.people.englead.id}&work_order=${wo1.number}`);
    assert.deepEqual(mineOnly.body.items.map((e) => e.id), [ex1.id]);
  });
});
