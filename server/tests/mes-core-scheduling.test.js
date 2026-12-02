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
};

// The site works in India: a 06:00-14:00 shift is 00:30Z-08:30Z. 2027-03-15 is a Monday.
const MON = "2027-03-15";
const TUE = "2027-03-16";
const SAT = "2027-03-20";
const z = (day, time) => `${day}T${time}:00Z`;

describe("MES core: calendars, bookings, scheduling and dispatch", () => {
  let h;
  const base = "/api/v1/mes-core";
  const api = (who, method, path, body) => h.api(who, method, `${base}${path}`, body);
  let site, line, cell, cnc, ashaRes, bobRes, plan;

  const newOrder = async (quantity = 10, { release = true } = {}) => {
    const created = await api("designer", "POST", "/work-orders", { plan: "PP-S", quantity });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    if (release) assert.equal((await api("designer", "POST", `/work-orders/${created.body.id}/release`)).status, 200);
    return created.body;
  };
  const schedule = (wo, op, body, who = "designer") => api(who, "POST", `/work-orders/${wo.id}/operations/${op}/schedule`, body);

  before(async () => {
    h = await startAccessHarness({ prefix: "messched", grants: GRANTS });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    site = (await api("englead", "POST", "/factory/nodes", { node_type: "SITE", code: "PLANT", name: "Plant", time_zone: "Asia/Kolkata" })).body;
    const area = (await api("englead", "POST", "/factory/nodes", { node_type: "AREA", code: "HALL", name: "Hall", parent_id: site.id, organization_id: h.DESIGN })).body;
    line = (await api("designer", "POST", "/factory/nodes", { node_type: "LINE", code: "L1", name: "Line 1", parent_id: area.id })).body;
    cell = (await api("designer", "POST", "/factory/nodes", { node_type: "CELL", code: "C1", name: "Cell 1", parent_id: line.id })).body;
    cnc = (await api("designer", "POST", "/resources", { code: "CNC-1", name: "CNC 1", resource_type: "MACHINE", node_id: cell.id })).body;
    ashaRes = (await api("designer", "POST", "/resources", { code: "OP-ASHA", name: "Asha", resource_type: "OPERATOR", skills: ["CNC"], node_id: cell.id })).body;
    bobRes = (await api("designer", "POST", "/resources", { code: "OP-BOB", name: "Bob", resource_type: "OPERATOR", node_id: cell.id })).body;
    // PP-S: OP10 at the cell (30 + 4/unit; needs CNC-1 and an operator with skill CNC), OP20 at the line (2/unit).
    plan = (await api("designer", "POST", "/process-plans", { code: "PP-S", name: "Scheduled plan" })).body;
    await api("designer", "POST", `/process-plans/${plan.id}/operations`, { name: "Turn", node_id: cell.id, setup_minutes: 30, run_minutes_per_unit: 4 });
    await api("designer", "POST", `/process-plans/${plan.id}/operations`, { name: "Finish", node_id: line.id, run_minutes_per_unit: 2 });
    assert.equal((await api("designer", "POST", `/process-plans/${plan.id}/operations/OP10/resources`, { resource_id: cnc.id })).status, 201);
    assert.equal((await api("designer", "POST", `/process-plans/${plan.id}/operations/OP10/resources`, { resource_type: "OPERATOR", skill: "CNC" })).status, 201);
    assert.equal((await api("designer", "POST", `/process-plans/${plan.id}/release`)).status, 200);
  });
  after(() => h?.close());

  // ── Calendar ────────────────────────────────────────────────────────────────
  test("shifts are added to a node and validated", async () => {
    const add = (body) => api("englead", "POST", `/factory/nodes/${site.id}/shifts`, body);
    const day = await add({ code: "day", name: "Day", weekdays: [1, 2, 3, 4, 5], start_time: "06:00", end_time: "14:00" });
    assert.equal(day.status, 201, JSON.stringify(day.body));
    assert.deepEqual(day.body.weekdays, [1, 2, 3, 4, 5]);
    assert.equal(day.body.code, "DAY");
    assert.equal((await add({ code: "DAY", name: "again", weekdays: "1", start_time: "20:00", end_time: "22:00" })).status, 409);
    assert.equal((await add({ code: "X1", name: "x", weekdays: [], start_time: "06:00", end_time: "14:00" })).status, 422);
    assert.equal((await add({ code: "X2", name: "x", weekdays: [8], start_time: "06:00", end_time: "14:00" })).status, 422);
    assert.equal((await add({ code: "X3", name: "x", weekdays: [1], start_time: "6am", end_time: "14:00" })).status, 422);
    assert.equal((await add({ code: "X4", name: "x", weekdays: [1], start_time: "08:00", end_time: "08:00" })).status, 422);
    assert.equal((await add({ code: "X5", name: "x", weekdays: [1], start_time: "08:00", end_time: "09:00", break_minutes: 60 })).status, 422);
    const overlap = await add({ code: "CLASH", name: "Clash", weekdays: [3], start_time: "13:00", end_time: "15:00" });
    assert.equal(overlap.status, 409, JSON.stringify(overlap.body));
    assert.equal(overlap.body.code, "MES_CALENDAR_CONFLICT");
    // The other days and the evening do not clash; a night shift ending before the day shift starts does not either.
    assert.equal((await add({ code: "SAT", name: "Saturday", weekdays: [6], start_time: "06:00", end_time: "10:00" })).status, 201);
    assert.equal((await add({ code: "NIGHT", name: "Night", weekdays: [1, 2, 3, 4, 5], start_time: "22:00", end_time: "05:00" })).status, 201);
    assert.equal((await api("designer", "POST", `/factory/nodes/${site.id}/shifts`, { code: "Z", name: "z", weekdays: [1], start_time: "01:00", end_time: "02:00" })).status, 404); // the site is not the designer's
    const patched = await api("englead", "PATCH", `/factory/nodes/PLANT/shifts/NIGHT`, { status: "INACTIVE" });
    assert.equal(patched.status, 200, JSON.stringify(patched.body));
    assert.equal(patched.body.status, "INACTIVE");
    assert.equal((await api("englead", "PATCH", `/factory/nodes/PLANT/shifts/SAT`, { code: "OTHER" })).status, 422);
    assert.equal((await api("englead", "DELETE", `/factory/nodes/PLANT/shifts/NIGHT`)).status, 200);
    const list = await api("englead", "GET", `/factory/nodes/PLANT/shifts`);
    assert.deepEqual(list.body.items.map((s) => s.code).sort(), ["DAY", "SAT"]);
  });

  test("a node's calendar is seen as UTC windows in its zone, inherited below it, with closed dates", async () => {
    const view = await api("englead", "GET", `/factory/nodes/PLANT/calendar?from=${z(MON, "00:00")}&to=${z(TUE, "00:00")}`);
    assert.equal(view.status, 200, JSON.stringify(view.body));
    assert.equal(view.body.time_zone, "Asia/Kolkata");
    assert.deepEqual(view.body.windows.map((w) => [w.shift, w.start, w.end, w.minutes]), [["DAY", z(MON, "00:30"), z(MON, "08:30"), 480]]);
    // The cell has no shifts of its own: it works to the site's.
    const below = await api("designer", "GET", `/factory/nodes/C1/calendar?from=${z(MON, "00:00")}&to=${z(TUE, "00:00")}`);
    assert.equal(below.body.calendar_node, "PLANT");
    assert.equal(below.body.total_minutes, 480);
    assert.equal((await api("englead", "GET", `/factory/nodes/PLANT/calendar?from=${z(MON, "00:00")}&to=2028-12-01T00:00:00Z`)).status, 422); // too long
    assert.equal((await api("englead", "GET", `/factory/nodes/PLANT/calendar?from=${z(TUE, "00:00")}&to=${z(MON, "00:00")}`)).status, 422);

    assert.equal((await api("englead", "POST", `/factory/nodes/PLANT/calendar-exceptions`, { date: "2027-03-17", reason: "Holiday" })).status, 201);
    assert.equal((await api("englead", "POST", `/factory/nodes/PLANT/calendar-exceptions`, { date: "2027-03-17" })).status, 409);
    assert.equal((await api("englead", "POST", `/factory/nodes/PLANT/calendar-exceptions`, { date: "2027-02-30" })).status, 422);
    const wed = await api("designer", "GET", `/factory/nodes/C1/calendar?from=${z("2027-03-17", "00:00")}&to=${z("2027-03-18", "00:00")}`);
    assert.equal(wed.body.total_minutes, 0); // the holiday set on the site closes the cell
    assert.deepEqual(wed.body.closed_dates, ["2027-03-17"]);
    assert.equal((await api("englead", "DELETE", `/factory/nodes/PLANT/calendar-exceptions/2027-03-17`)).status, 200);
    assert.equal((await api("englead", "DELETE", `/factory/nodes/PLANT/calendar-exceptions/2027-03-17`)).status, 422);
  });

  // ── Bookings and capacity ───────────────────────────────────────────────────
  test("a resource can be booked for maintenance; overlapping bookings are refused, touching ones are not", async () => {
    const book = (body, who = "designer") => api(who, "POST", `/resources/${cnc.id}/bookings`, body);
    const first = await book({ kind: "MAINTENANCE", start: z(MON, "02:00"), end: z(MON, "04:00"), notes: "Spindle service" });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal(first.body.kind, "MAINTENANCE");
    assert.equal(first.body.resource_code, "CNC-1");
    const clash = await book({ kind: "UNAVAILABLE", start: z(MON, "03:00"), end: z(MON, "05:00") });
    assert.equal(clash.status, 409, JSON.stringify(clash.body));
    assert.equal(clash.body.code, "MES_BOOKING_CONFLICT");
    assert.equal(clash.body.details.conflicts[0].id, first.body.id);
    assert.equal((await book({ kind: "UNAVAILABLE", start: z(MON, "04:00"), end: z(MON, "05:00") })).status, 201); // touches: fine
    assert.equal((await book({ kind: "UNAVAILABLE", start: z(MON, "01:00"), end: z(MON, "02:00") })).status, 201); // touches the other side
    assert.equal((await book({ kind: "JOB", start: z(MON, "06:00"), end: z(MON, "07:00") })).status, 422); // jobs come from scheduling
    assert.equal((await book({ start: z(MON, "07:00"), end: z(MON, "06:00") })).status, 422);
    assert.equal((await book({ start: "2027-03-15T06:00:00", end: z(MON, "07:00") })).status, 422); // a zone is required
    assert.equal((await book({ start: z(MON, "06:00") })).status, 422);
    assert.equal((await book({ start: z(MON, "06:00"), end: z(MON, "07:00") }, "mfg")).status, 404); // another department's resource
    const list = await api("designer", "GET", `/resources/CNC-1/bookings?from=${z(MON, "00:00")}&to=${z(TUE, "00:00")}`);
    assert.deepEqual(list.body.items.map((b) => [b.kind, b.start]), [["UNAVAILABLE", z(MON, "01:00")], ["MAINTENANCE", z(MON, "02:00")], ["UNAVAILABLE", z(MON, "04:00")]]);
    assert.equal((await api("designer", "GET", `/resources/CNC-1/bookings?from=${z(MON, "00:00")}&to=${z(TUE, "00:00")}&kind=MAINTENANCE`)).body.total, 1);
  });

  test("two requests for the same resource and time cannot both succeed", async () => {
    const results = await Promise.all(
      [1, 2, 3, 4].map(() => api("designer", "POST", `/resources/${cnc.id}/bookings`, { kind: "MAINTENANCE", start: z(MON, "07:00"), end: z(MON, "08:00") }))
    );
    const codes = results.map((r) => r.status).sort();
    assert.deepEqual(codes, [201, 409, 409, 409], JSON.stringify(results.map((r) => r.body)));
    const mine = (await api("designer", "GET", `/resources/CNC-1/bookings?from=${z(MON, "06:30")}&to=${z(MON, "08:30")}`)).body.items;
    assert.equal(mine.length, 1);
  });

  test("capacity per day: what the calendar gives, what jobs and maintenance take, what is free", async () => {
    const cap = await api("designer", "GET", `/resources/CNC-1/capacity?from=${z(MON, "00:00")}&to=${z(TUE, "00:00")}`);
    assert.equal(cap.status, 200, JSON.stringify(cap.body));
    const day = cap.body.days[0];
    assert.equal(day.date, MON);
    assert.equal(day.available_minutes, 480); // 00:30-08:30Z
    assert.equal(day.blocked_minutes, 60 + 120 + 60 + 60); // unavailable 01-02, maintenance 02-04, unavailable 04-05, maintenance 07-08: all inside 00:30-08:30
    assert.equal(day.job_minutes, 0);
    assert.equal(day.free_minutes, 480 - day.blocked_minutes);
    assert.equal(cap.body.totals.available_minutes, 480);
    assert.equal((await api("designer", "GET", `/resources/OP-ASHA/capacity?from=${z(MON, "00:00")}&to=${z(TUE, "00:00")}`)).status, 200);
    // A resource at no node has no calendar; a node chain without shifts means round the clock.
    const loose = (await api("designer", "POST", "/resources", { code: "LOOSE", name: "Loose", resource_type: "TOOL" })).body;
    assert.equal((await api("designer", "GET", `/resources/${loose.id}/capacity`)).status, 422);
    const plain = (await api("englead", "POST", "/factory/nodes", { node_type: "SITE", code: "ROUNDCLOCK", name: "Round the clock", organization_id: h.DESIGN })).body;
    const tool = (await api("designer", "POST", "/resources", { code: "T-RC", name: "Tool", resource_type: "TOOL", node_id: plain.id })).body;
    const rc = await api("designer", "GET", `/resources/${tool.id}/capacity?from=${z(MON, "00:00")}&to=${z(TUE, "00:00")}`);
    assert.equal(rc.body.always_working, true);
    assert.equal(rc.body.totals.available_minutes, 1440);
  });

  // ── Scheduling ──────────────────────────────────────────────────────────────
  let wo;
  test("an operation is scheduled: the end comes from the calendar and the plan's named resources are booked", async () => {
    wo = await newOrder(10);
    const res = await schedule(wo, "OP10", { start: z(MON, "05:00") });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.operation.planned_start, z(MON, "05:00"));
    assert.equal(res.body.operation.planned_end, z(MON, "06:10")); // 70 planned minutes inside the shift
    assert.deepEqual(res.body.bookings.map((b) => b.resource_code), ["CNC-1"]); // the operator is a type requirement: not booked by default
    assert.deepEqual(res.body.warnings, []);
    assert.equal(res.body.calendar.node, "PLANT");
    assert.equal(res.body.readiness.ready, false);
    assert.equal(res.body.readiness.machine.status, "ready");
    assert.equal(res.body.readiness.operator.status, "not_ready");
    assert.equal(res.body.readiness.material.status, "not_checked");
  });

  test("work that does not fit in the shift continues in the next one; a start outside a shift is flagged", async () => {
    const spill = await schedule(wo, "OP10", { start: z(MON, "08:00"), resource_ids: [] });
    assert.equal(spill.status, 200, JSON.stringify(spill.body));
    assert.equal(spill.body.operation.planned_end, z(TUE, "01:10")); // 30 minutes Monday, 40 on Tuesday from 00:30Z
    assert.deepEqual(spill.body.bookings, []);
    const sat = await schedule(wo, "OP10", { start: z(SAT, "12:00"), resource_ids: [] });
    assert.equal(sat.status, 200);
    assert.ok(sat.body.warnings.includes("start_outside_shift"));
    assert.equal(sat.body.operation.planned_start, z(SAT, "12:00"));
  });

  test("a resource that is taken refuses the whole request and nothing changes", async () => {
    await schedule(wo, "OP10", { start: z(MON, "05:00") }); // CNC-1 at 05:00-06:10 (maintenance holds 02:00-05:00 and 07:00-08:00)
    const other = await newOrder(1);
    const conflict = await schedule(other, "OP10", { start: z(MON, "05:30"), resource_ids: [cnc.id, ashaRes.id] });
    assert.equal(conflict.status, 409, JSON.stringify(conflict.body));
    assert.equal(conflict.body.code, "MES_BOOKING_CONFLICT");
    assert.equal(conflict.body.details.conflicts[0].work_order, wo.number);
    const after = (await api("designer", "GET", `/work-orders/${other.id}`)).body;
    assert.equal(after.operations[0].planned_start, null);
    assert.equal((await api("designer", "GET", `/resources/OP-ASHA/bookings?from=${z(MON, "00:00")}&to=${z(TUE, "00:00")}`)).body.total, 0); // the free resource was not booked either
    const maintenance = await schedule(other, "OP10", { start: z(MON, "03:00"), resource_ids: [cnc.id] });
    assert.equal(maintenance.status, 409, JSON.stringify(maintenance.body)); // maintenance blocks jobs too
    assert.equal(maintenance.body.details.conflicts[0].kind, "MAINTENANCE");
  });

  test("moving an operation replaces its own bookings; the same slot is not a conflict with itself", async () => {
    const moved = await schedule(wo, "OP10", { start: z(MON, "05:20"), resource_ids: [cnc.id, ashaRes.id] });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.equal(moved.body.operation.planned_start, z(MON, "05:20"));
    assert.deepEqual(moved.body.bookings.map((b) => b.resource_code), ["CNC-1", "OP-ASHA"]);
    const all = (await api("designer", "GET", `/resources/CNC-1/bookings?kind=JOB&from=${z(MON, "00:00")}&to=${z(TUE, "00:00")}`)).body;
    assert.equal(all.total, 1); // the old booking is gone
    assert.equal(moved.body.readiness.operator.status, "ready"); // Asha has the CNC skill
    assert.equal(moved.body.readiness.ready, true, JSON.stringify(moved.body.readiness.blockers));
  });

  test("readiness counts only operators with the required skill", async () => {
    const wrong = await schedule(wo, "OP10", { start: z(MON, "05:20"), resource_ids: [cnc.id, bobRes.id] });
    assert.equal(wrong.status, 200, JSON.stringify(wrong.body));
    assert.equal(wrong.body.readiness.ready, false);
    assert.equal(wrong.body.readiness.operator.status, "not_ready");
    assert.ok(wrong.body.readiness.blockers.some((b) => /operator \(CNC\): 0 of 1/.test(b)), JSON.stringify(wrong.body.readiness.blockers));
    const fixed = await schedule(wo, "OP10", { start: z(MON, "05:20"), resource_ids: [cnc.id, ashaRes.id] });
    assert.equal(fixed.body.readiness.ready, true);
    const read = await api("designer", "GET", `/work-orders/${wo.id}/operations/OP10/readiness`);
    assert.equal(read.status, 200);
    assert.equal(read.body.ready, true);
    assert.deepEqual(read.body.requirements.map((r) => [r.type, r.required, r.assigned]), [["MACHINE", 1, 1], ["OPERATOR", 1, 1]]);
    const draftOrder = await newOrder(1, { release: false });
    await schedule(draftOrder, "OP20", { start: z(TUE, "02:00") });
    const draftReady = await api("designer", "GET", `/work-orders/${draftOrder.id}/operations/OP20/readiness`);
    assert.ok(draftReady.body.blockers.some((b) => /not released/.test(b)));
    assert.equal(draftReady.body.operator.status, "not_required");
  });

  test("an operation may not start before the ones ahead of it end, unless overlap is allowed", async () => {
    // OP10 runs 05:20-06:30. OP20 at 06:00 would overlap it.
    const early = await schedule(wo, "OP20", { start: z(MON, "06:00") });
    assert.equal(early.status, 409, JSON.stringify(early.body));
    assert.equal(early.body.code, "MES_SCHEDULE_CONFLICT");
    const allowed = await schedule(wo, "OP20", { start: z(MON, "06:00"), allow_overlap: true });
    assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
    const ok = await schedule(wo, "OP20", { start: z(MON, "06:30") });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.operation.planned_end, z(MON, "06:50")); // 20 planned minutes
    // Moving OP10 later than OP20's start is allowed but flagged.
    const later = await schedule(wo, "OP10", { start: z(MON, "06:00"), resource_ids: [] });
    assert.ok(later.body.warnings.includes("overlaps_next_operation"), JSON.stringify(later.body));
    await schedule(wo, "OP10", { start: z(MON, "05:20"), resource_ids: [cnc.id, ashaRes.id] });
  });

  test("input and state rules", async () => {
    assert.equal((await schedule(wo, "OP10", {})).status, 422);
    assert.equal((await schedule(wo, "OP10", { start: "soon" })).status, 422);
    assert.equal((await schedule(wo, "OP10", { start: z(MON, "05:00"), end: z(MON, "04:00") })).status, 422);
    assert.equal((await schedule(wo, "OP10", { start: z(MON, "05:00"), resource_ids: ["x"] })).status, 422);
    assert.equal((await schedule(wo, "OP10", { start: z(MON, "05:00"), resource_ids: [999999999] })).status, 404);
    assert.equal((await schedule(wo, "OP99", { start: z(MON, "05:00") })).status, 404);
    const given = await schedule(wo, "OP20", { start: z(MON, "06:30"), end: z(MON, "09:00") });
    assert.equal(given.body.operation.planned_end, z(MON, "09:00")); // an end given by the caller is taken as it is
    await api("designer", "PATCH", `/resources/${bobRes.id}`, { status: "MAINTENANCE" });
    const notActive = await schedule(wo, "OP20", { start: z(MON, "06:30"), resource_ids: [bobRes.id] });
    assert.equal(notActive.status, 422, JSON.stringify(notActive.body));
    await api("designer", "PATCH", `/resources/${bobRes.id}`, { status: "ACTIVE" });
    const cancelled = await newOrder(1, { release: false });
    await api("designer", "POST", `/work-orders/${cancelled.id}/cancel`, { reason: "not needed" });
    assert.equal((await schedule(cancelled, "OP10", { start: z(TUE, "02:00") })).status, 409);
  });

  test("the dispatch list shows what to run in a range, by start time, for released orders only", async () => {
    await schedule(wo, "OP20", { start: z(MON, "06:30") });
    const day = `from=${z(MON, "00:00")}&to=${z(TUE, "00:00")}`;
    const all = await api("designer", "GET", `/dispatch?${day}`);
    assert.equal(all.status, 200, JSON.stringify(all.body));
    const mine = all.body.items.filter((i) => i.work_order === wo.number);
    assert.deepEqual(mine.map((i) => [i.operation, i.start, i.end, i.work_centre]), [["OP10", z(MON, "05:20"), z(MON, "06:30"), "C1"], ["OP20", z(MON, "06:30"), z(MON, "06:50"), "L1"]]);
    assert.deepEqual(mine[0].resources.map((r) => r.code), ["CNC-1", "OP-ASHA"]);
    assert.ok(all.body.items.every((i, n, arr) => n === 0 || arr[n - 1].start <= i.start), "ordered by start");
    const byLine = await api("designer", "GET", `/dispatch?${day}&node_id=${line.id}`);
    assert.ok(byLine.body.items.some((i) => i.operation === "OP10") && byLine.body.items.some((i) => i.operation === "OP20")); // the cell is below the line
    const byCell = await api("designer", "GET", `/dispatch?${day}&node_id=${cell.id}`);
    assert.ok(byCell.body.items.every((i) => i.work_centre === "C1"));
    const byMachine = await api("designer", "GET", `/dispatch?${day}&resource_id=${cnc.id}`);
    assert.ok(byMachine.body.items.length >= 1 && byMachine.body.items.every((i) => i.resources.some((r) => r.code === "CNC-1")));
    assert.equal((await api("designer", "GET", `/dispatch?from=${z(SAT, "00:00")}&to=${z("2027-03-21", "00:00")}`)).body.items.filter((i) => i.work_order === wo.number).length, 0);
    assert.equal((await api("designer", "GET", `/dispatch?from=${z(TUE, "00:00")}&to=${z(MON, "00:00")}`)).status, 422);
    // The draft order scheduled earlier is not dispatched; another department sees nothing.
    assert.ok(all.body.items.every((i) => i.operation_id !== undefined));
    assert.equal((await api("mfg", "GET", `/dispatch?${day}`)).body.total, 0);
    assert.ok((await api("englead", "GET", `/dispatch?${day}`)).body.total >= mine.length);
  });

  test("two schedulers racing for the same resource and time: exactly one wins", async () => {
    const [a, b] = [await newOrder(1), await newOrder(1)];
    const [ra, rb] = await Promise.all([
      schedule(a, "OP10", { start: z(TUE, "03:00"), resource_ids: [cnc.id] }),
      schedule(b, "OP10", { start: z(TUE, "03:00"), resource_ids: [cnc.id] }),
    ]);
    assert.deepEqual([ra.status, rb.status].sort(), [200, 409], JSON.stringify([ra.body, rb.body]));
    const jobs = (await api("designer", "GET", `/resources/CNC-1/bookings?kind=JOB&from=${z(TUE, "02:00")}&to=${z(TUE, "05:00")}`)).body;
    assert.equal(jobs.total, 1);
  });

  test("unscheduling frees the resources and clears the dates; the operation can be scheduled again", async () => {
    const un = await api("designer", "DELETE", `/work-orders/${wo.id}/operations/OP10/schedule`);
    assert.equal(un.status, 200, JSON.stringify(un.body));
    assert.equal(un.body.planned_start, null);
    assert.equal((await api("designer", "GET", `/resources/CNC-1/bookings?kind=JOB&from=${z(MON, "05:00")}&to=${z(MON, "07:00")}`)).body.total, 0);
    const again = await schedule(wo, "OP10", { start: z(MON, "05:20") });
    assert.equal(again.status, 200, JSON.stringify(again.body));
  });

  test("scheduling follows the work order's department rules", async () => {
    assert.equal((await schedule(wo, "OP10", { start: z(MON, "05:00") }, "mfg")).status, 404);
    assert.equal((await api("mfg", "GET", `/work-orders/${wo.id}/operations/OP10/readiness`)).status, 404);
    assert.equal((await api("mfg", "DELETE", `/work-orders/${wo.id}/operations/OP10/schedule`)).status, 404);
    assert.equal((await schedule(wo, "OP10", { start: z(MON, "05:00") }, "nobody")).status, 403);
    // A work centre, a resource or a plan used by scheduled work cannot be removed from under it.
    assert.equal((await api("designer", "DELETE", `/resources/${cnc.id}`)).status, 409);
  });
});
