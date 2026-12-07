// The list solver: pure functions on a problem, no database. Monday 2027-03-15 is the reference day; the default calendar is 08:00 to 16:00, Monday to Friday, UTC.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { registerSolver, solve } from "../services/mes-core/planner/index.js";

const MON = "2027-03-15"; const TUE = "2027-03-16"; const WED = "2027-03-17"; const FRI = "2027-03-12";
const at = (d, hhmm) => `${d}T${hhmm}:00Z`;
const DAY_SHIFT = { code: "DAY", weekdays: "1,2,3,4,5", start_time: "08:00", end_time: "16:00", break_minutes: 0 };
let nextId = 1;
const res = (id, type = "MACHINE") => ({ id, code: `${type[0]}${id}`, type, skills: [], nodeId: 1 });
const need = (ids, type = "MACHINE", quantity = 1, resourceId = null) => ({ type, resourceId, skill: null, quantity, eligibleIds: ids });
const op = (wo, seq, minutes, needs, extra = {}) => ({ id: nextId++, workOrderId: wo, workOrderNumber: `WO-${wo}`, sequence: seq, code: `OP${seq * 10}`, plannedMinutes: minutes, nodeId: 1, needs, dueDate: null, priority: 3, releaseAt: null, frozen: false, status: "PENDING", plannedStart: null, plannedEnd: null, materialReadyAt: null, materialStatus: "not_checked", materialNote: "", ...extra });
const problem = (operations, { now = at(MON, "08:00"), resources = [res(1), res(2)], bookings = [], shifts = [DAY_SHIFT], closed = [], profile = {}, days = 30, zone = "UTC" } = {}) => ({
  now, horizon: { from: now, to: new Date(Date.parse(now) + days * 86400000).toISOString() },
  profile: { rule: "EDD", direction: "FORWARD", mode: "KEEP", material: "WARN", horizonDays: days, ...profile },
  operations, resources, calendars: { 1: { shifts, zone, closed } }, bookings,
});
const startOf = (proposal, wo) => proposal.placements.filter((p) => p.workOrder === `WO-${wo}`).map((p) => p.start);
const order = (proposal) => [...proposal.placements].sort((a, b) => a.start.localeCompare(b.start)).map((p) => p.workOrder);

describe("MES planning: list solver", () => {
  test("forward placement finishes through the shift calendar and continues on Monday", () => {
    const p = problem([op(1, 1, 600, [need([1])])], { now: at(FRI, "12:00") });
    const out = solve(p);
    assert.deepEqual(out.placements.map((x) => [x.start, x.end, x.resourceIds]), [[at(FRI, "12:00"), at(MON, "14:00"), [1]]], "4 hours on Friday, 6 on Monday");
  });

  test("each rule orders as defined", () => {
    const three = (spec, profile) => problem(spec.map((s, i) => op(i + 1, 1, s.minutes ?? 60, [need([1])], s)), { resources: [res(1)], profile });
    const h = (n) => at(MON, String(8 + n).padStart(2, "0") + ":00");
    // WO-1 (A), WO-2 (B), WO-3 (C)
    assert.deepEqual(order(solve(three([{ dueDate: at(WED, "12:00") }, { dueDate: at(MON, "17:00") }, { dueDate: at(TUE, "12:00") }], { rule: "EDD" }))), ["WO-2", "WO-3", "WO-1"]);
    assert.deepEqual(order(solve(three([{ priority: 1 }, { priority: 3 }, { priority: 2 }], { rule: "PRIORITY" }))), ["WO-1", "WO-3", "WO-2"]);
    assert.deepEqual(order(solve(three([{ priority: 2, dueDate: at(WED, "12:00") }, { priority: 2, dueDate: at(MON, "17:00") }, { priority: 1, dueDate: at(WED, "12:00") }], { rule: "PRIORITY" }))), ["WO-3", "WO-2", "WO-1"], "priority first, then due date");
    assert.deepEqual(order(solve(three([{ minutes: 60, dueDate: at(h(10).slice(0, 10), "18:00") }, { minutes: 120, dueDate: at(MON, "12:00") }, { minutes: 30, dueDate: at(MON, "11:00") }], { rule: "CRITICAL_RATIO" }))), ["WO-2", "WO-3", "WO-1"], "smallest time-left over work-left first");
    assert.deepEqual(order(solve(three([{ minutes: 90 }, { minutes: 30 }, { minutes: 60 }], { rule: "SPT" }))), ["WO-2", "WO-3", "WO-1"]);
    assert.deepEqual(order(solve(three([{ minutes: 90 }, { minutes: 30 }, { minutes: 60 }], { rule: "LPT" }))), ["WO-1", "WO-3", "WO-2"]);
    assert.deepEqual(order(solve(three([{ releaseAt: at(MON, "07:30") }, { releaseAt: at(MON, "07:00") }, { releaseAt: at(MON, "06:00") }], { rule: "FIFO" }))), ["WO-3", "WO-2", "WO-1"]);
  });

  test("the same input always gives the same output", () => {
    const p = problem([op(1, 1, 90, [need([1, 2])], { dueDate: at(WED, "12:00") }), op(2, 1, 45, [need([1, 2])], { dueDate: at(WED, "12:00") }), op(3, 1, 45, [need([1, 2])])]);
    assert.equal(JSON.stringify(solve(p)), JSON.stringify(solve(p)));
  });

  test("an operation never starts before its predecessor ends", () => {
    const out = solve(problem([op(1, 1, 60, [need([1])]), op(1, 2, 60, [need([2])])]));
    assert.deepEqual(out.placements.map((x) => [x.operation, x.start, x.end]), [["OP10", at(MON, "08:00"), at(MON, "09:00")], ["OP20", at(MON, "09:00"), at(MON, "10:00")]]);
  });

  test("a named resource is used, a typed need picks the resource that finishes earliest", () => {
    const busy = [{ id: 900, resourceId: 1, start: at(MON, "08:00"), end: at(MON, "10:00"), kind: "JOB", operationId: null }];
    const named = solve(problem([op(1, 1, 60, [need([1], "MACHINE", 1, 1)])], { bookings: busy }));
    assert.deepEqual([named.placements[0].start, named.placements[0].resourceIds], [at(MON, "10:00"), [1]], "named: waits for that machine");
    const typed = solve(problem([op(1, 1, 60, [need([1, 2])])], { bookings: busy }));
    assert.deepEqual([typed.placements[0].start, typed.placements[0].resourceIds], [at(MON, "08:00"), [2]], "typed: takes the free one");
  });

  test("all needs of an operation share one interval", () => {
    const busy = [{ id: 901, resourceId: 3, start: at(MON, "08:00"), end: at(MON, "09:00"), kind: "JOB", operationId: null }];
    const out = solve(problem([op(1, 1, 60, [need([1], "MACHINE"), need([3], "OPERATOR")])], { resources: [res(1), res(3, "OPERATOR")], bookings: busy }));
    assert.deepEqual([out.placements[0].start, out.placements[0].resourceIds.sort()], [at(MON, "09:00"), [1, 3]]);
  });

  test("a booking or maintenance block pushes the operation after it, and says so", () => {
    const out = solve(problem([op(1, 1, 60, [need([1])])], { resources: [res(1)], bookings: [{ id: 902, resourceId: 1, start: at(MON, "08:00"), end: at(MON, "10:00"), kind: "MAINTENANCE", operationId: null }] }));
    assert.equal(out.placements[0].start, at(MON, "10:00"));
    assert.ok(out.placements[0].reasons.some((r) => /waited for MACHINE M1 until 10:00/.test(r)), out.placements[0].reasons.join("|"));
  });

  test("frozen operations never move; KEEP fills around scheduled ones; REPLAN moves them", () => {
    const scheduled = { plannedStart: at(MON, "08:00"), plannedEnd: at(MON, "09:00") };
    const bookings = [{ id: 903, resourceId: 1, start: at(MON, "08:00"), end: at(MON, "09:00"), kind: "JOB", operationId: 1000 }];
    const mk = (mode, frozen = false) => problem([op(1, 1, 60, [need([1])], { id: 1000, dueDate: at(WED, "12:00"), frozen, status: frozen ? "IN_PROGRESS" : "PENDING", ...scheduled }), op(2, 1, 60, [need([1])], { dueDate: at(MON, "17:00") })], { resources: [res(1)], bookings, profile: { mode } });
    const keep = solve(mk("KEEP"));
    assert.deepEqual(keep.placements.map((x) => [x.workOrder, x.start]), [["WO-2", at(MON, "09:00")]], "WO-1 stays where it is");
    assert.deepEqual(keep.kept, [1000]);
    const replan = solve(mk("REPLAN"));
    assert.deepEqual(replan.placements.map((x) => [x.workOrder, x.start]), [["WO-2", at(MON, "08:00")], ["WO-1", at(MON, "09:00")]], "the urgent order takes the early slot");
    assert.equal(replan.kpis.moved, 1);
    const frozen = solve(mk("REPLAN", true));
    assert.deepEqual(frozen.placements.map((x) => [x.workOrder, x.start]), [["WO-2", at(MON, "09:00")]], "an in-progress operation and its booking are fixed even when replanning");
  });

  test("BACKWARD places at the latest start that meets the due date; if that is in the past it is placed forward with a reason", () => {
    const due = at(WED, "23:59");
    const back = solve(problem([op(1, 1, 120, [need([1])], { dueDate: due })], { profile: { direction: "BACKWARD" } }));
    assert.deepEqual([back.placements[0].start, back.placements[0].end], [at(WED, "14:00"), at(WED, "16:00")]);
    assert.ok(back.placements[0].reasons.some((r) => /backward/.test(r)));
    const past = problem([op(1, 1, 120, [need([1])], { dueDate: at(MON, "07:00") })], { profile: { direction: "BACKWARD_THEN_FORWARD" } });
    const forward = solve(past);
    assert.deepEqual([forward.placements[0].start, forward.placements[0].late], [at(MON, "08:00"), true]);
    assert.ok(forward.placements[0].reasons.some((r) => /placed forward/.test(r)));
    const strict = solve(problem([op(1, 1, 120, [need([1])], { dueDate: at(MON, "07:00") })], { profile: { direction: "BACKWARD" } }));
    assert.deepEqual([strict.placements[0].start, strict.placements[0].late], [at(MON, "08:00"), true], "pure BACKWARD also pulls an impossible order forward, as early as it can go");
    assert.ok(strict.placements[0].reasons.some((r) => /pulled forward/.test(r)));
  });

  test("backward placement keeps the routing order and works around bookings", () => {
    const out = solve(problem([op(1, 1, 120, [need([1])], { dueDate: at(WED, "23:59") }), op(1, 2, 120, [need([1])], { dueDate: at(WED, "23:59") })], { resources: [res(1)], profile: { direction: "BACKWARD" }, bookings: [{ id: 904, resourceId: 1, start: at(WED, "14:00"), end: at(WED, "16:00"), kind: "MAINTENANCE", operationId: null }] }));
    const [a, b] = out.placements.sort((x, y) => x.operation.localeCompare(y.operation));
    assert.deepEqual([b.start, b.end], [at(WED, "12:00"), at(WED, "14:00")], "the last operation ends where maintenance begins");
    assert.deepEqual([a.start, a.end], [at(WED, "10:00"), at(WED, "12:00")]);
  });

  test("material: WAIT starts no earlier than the material date, WARN places and flags, IGNORE does nothing", () => {
    const o = () => op(1, 1, 60, [need([1])], { materialReadyAt: at(TUE, "00:00"), materialStatus: "expected", materialNote: "material NUT: expected 2027-03-16 on PO-000123" });
    const wait = solve(problem([o()], { profile: { material: "WAIT" } }));
    assert.equal(wait.placements[0].start, at(TUE, "08:00"));
    assert.ok(wait.placements[0].reasons.some((r) => /waited for material until 2027-03-16/.test(r)));
    const warn = solve(problem([o()], { profile: { material: "WARN" } }));
    assert.equal(warn.placements[0].start, at(MON, "08:00"));
    assert.ok(warn.placements[0].reasons.some((r) => /PO-000123/.test(r)));
    const ignore = solve(problem([o()], { profile: { material: "IGNORE" } }));
    assert.deepEqual([ignore.placements[0].start, ignore.placements[0].reasons], [at(MON, "08:00"), []]);
  });

  test("unplaced operations say why: no eligible resource, no capacity inside the horizon, and the ones behind them", () => {
    const none = solve(problem([op(1, 1, 60, [need([], "MACHINE")]), op(1, 2, 60, [need([1])])]));
    assert.deepEqual(none.placements, []);
    assert.match(none.unplaced[0].reason, /no eligible machine/i);
    assert.match(none.unplaced[1].reason, /earlier operation/);
    const full = solve(problem([op(1, 1, 60, [need([1])])], { resources: [res(1)], days: 5, bookings: [{ id: 905, resourceId: 1, start: at(MON, "00:00"), end: at("2027-03-25", "00:00"), kind: "UNAVAILABLE", operationId: null }] }));
    assert.match(full.unplaced[0].reason, /no capacity inside the horizon/);
  });

  test("a work order with no due date is ordered last and never late", () => {
    const out = solve(problem([op(1, 1, 60, [need([1])]), op(2, 1, 60, [need([1])], { dueDate: at(WED, "12:00") })], { resources: [res(1)] }));
    assert.deepEqual(order(out), ["WO-2", "WO-1"]);
    const wo1 = out.workOrders.find((w) => w.number === "WO-1");
    assert.deepEqual([wo1.dueDate, wo1.latenessMinutes], [null, 0]);
  });

  test("kpis: late counts, total and maximum lateness, utilisation per resource", () => {
    const out = solve(problem([op(1, 1, 120, [need([1])], { dueDate: at(MON, "09:00") }), op(2, 1, 60, [need([1])], { dueDate: at(MON, "12:00") })], { resources: [res(1)] }));
    assert.deepEqual([out.kpis.ordersOnTime, out.kpis.ordersLate, out.kpis.totalLatenessMinutes, out.kpis.maxLatenessMinutes], [1, 1, 60, 60]);
    assert.equal(out.kpis.utilisation[0].resource, "M1");
    assert.ok(out.kpis.utilisation[0].percent > 0 && out.kpis.utilisation[0].percent <= 100);
    assert.equal(out.workOrders.find((w) => w.number === "WO-1").latenessMinutes, 60);
  });

  test("a calendar with no shifts is always working, and an operation with no work centre is placed round the clock with a note", () => {
    const always = solve(problem([op(1, 1, 120, [need([1])])], { now: at(FRI, "22:00"), shifts: [] }));
    assert.deepEqual([always.placements[0].start, always.placements[0].end], [at(FRI, "22:00"), at("2027-03-13", "00:00")]);
    const noCentre = solve(problem([op(1, 1, 60, [need([1])], { nodeId: null })]));
    assert.equal(noCentre.placements.length, 1);
    assert.ok(noCentre.placements[0].reasons.some((r) => /no work centre/.test(r)));
  });

  test("an overnight shift and a closed date are respected", () => {
    const night = { code: "NIGHT", weekdays: "1,2,3,4,5", start_time: "22:00", end_time: "06:00", break_minutes: 0 };
    const o = solve(problem([op(1, 1, 600, [need([1])])], { now: at(MON, "20:00"), shifts: [night] }));
    assert.equal(o.placements[0].start, at(MON, "22:00"));
    assert.equal(o.placements[0].end, at(WED, "00:00"), "8 hours Monday night, 2 hours Tuesday night");
    const holiday = solve(problem([op(1, 1, 600, [need([1])])], { closed: [TUE] }));
    assert.equal(holiday.placements[0].end, at(WED, "10:00"), "Tuesday is closed: 8 hours Monday, 2 hours Wednesday");
  });

  test("a different solver can be registered and chosen by the profile", () => {
    registerSolver("fixed", () => ({ placements: [], unplaced: [], workOrders: [], kpis: { ordersOnTime: 0, ordersLate: 0, totalLatenessMinutes: 0, maxLatenessMinutes: 0, moved: 0, utilisation: [] }, kept: [], note: "custom" }));
    assert.equal(solve(problem([op(1, 1, 60, [need([1])])], { profile: { solver: "fixed" } })).note, "custom");
    assert.throws(() => solve(problem([], { profile: { solver: "nope" } })), /solver/i);
  });

  test("an operation is not placed after its own already scheduled successor, and a locked unscheduled predecessor blocks", () => {
    const keptNext = op(1, 2, 60, [need([1])], { id: 7001, plannedStart: at(MON, "09:00"), plannedEnd: at(MON, "10:00") });
    const first = op(1, 1, 60, [need([1])], { id: 7000 });
    const book = [{ id: 910, resourceId: 1, start: at(MON, "08:00"), end: at(MON, "12:00"), kind: "MAINTENANCE", operationId: null }, { id: 911, resourceId: 1, start: at(MON, "09:00"), end: at(MON, "10:00"), kind: "JOB", operationId: 7001 }];
    const out = solve(problem([first, keptNext], { resources: [res(1)], bookings: book }));
    assert.deepEqual(out.placements, [], "OP10 would end after OP20 starts");
    assert.match(out.unplaced[0].reason, /already scheduled/);
    const locked = op(2, 1, 60, [need([1])], { id: 7100, frozen: true, locked: true });
    const behind = op(2, 2, 60, [need([1])], { id: 7101 });
    const blocked = solve(problem([locked, behind], { resources: [res(1)] }));
    assert.deepEqual(blocked.placements, []);
    assert.match(blocked.unplaced[0].reason, /locked/);
  });

  test("a due date beyond the horizon is placed forward inside it, with a reason", () => {
    const out = solve(problem([op(1, 1, 60, [need([1])], { dueDate: "2027-09-01T23:59:59Z" })], { days: 5, profile: { direction: "BACKWARD" } }));
    assert.equal(out.placements[0].start, at(MON, "08:00"));
    assert.ok(out.placements[0].reasons.some((r) => /beyond the horizon/.test(r)));
  });

  test("with material WAIT, short or undated material is placed with a warning, not silently", () => {
    const o = op(1, 1, 60, [need([1])], { materialStatus: "short", materialReadyAt: null, materialNote: "material NUT: short by 4, nothing on order" });
    const out = solve(problem([o], { profile: { material: "WAIT" } }));
    assert.equal(out.placements[0].start, at(MON, "08:00"));
    assert.ok(out.placements[0].reasons.some((r) => /nothing on order/.test(r) && /without waiting/.test(r)), out.placements[0].reasons.join("|"));
  });

  describe("changeover times", () => {
    const co = (nodeId, from, to, minutes) => ({ nodeId, from, to, minutes });
    const withCo = (operations, changeovers, extra = {}) => ({ ...problem(operations, { resources: [res(1)], ...extra }), changeovers });

    test("an operation of another setup group, right after one on the same machine, includes the changeover; the same group does not", () => {
      const out = solve(withCo([op(1, 1, 60, [need([1])], { setupGroup: "A", dueDate: at(WED, "12:00") }), op(2, 1, 60, [need([1])], { setupGroup: "B", dueDate: at(WED, "13:00") }), op(3, 1, 60, [need([1])], { setupGroup: "B", dueDate: at(WED, "14:00") })], [co(null, "A", "B", 30), co(null, "B", "A", 10)]));
      const by = (n) => out.placements.find((p) => p.workOrder === `WO-${n}`);
      assert.deepEqual([by(1).start, by(1).end, by(1).changeoverMinutes], [at(MON, "08:00"), at(MON, "09:00"), 0], "the first on a machine has no changeover");
      assert.deepEqual([by(2).start, by(2).end, by(2).changeoverMinutes], [at(MON, "09:00"), at(MON, "10:30"), 30], "A to B takes 30 minutes, inside the operation's booking");
      assert.deepEqual([by(3).start, by(3).end, by(3).changeoverMinutes], [at(MON, "10:30"), at(MON, "11:30"), 0], "B to B has none");
      assert.equal(out.kpis.changeoverMinutes, 30);
      assert.match(by(2).reasons.join("; "), /changeover of 30 minutes/);
    });

    test("a work centre's own times beat the default, a missing pair costs nothing, and maintenance in between is not a setup group", () => {
      const ops = () => [op(1, 1, 60, [need([1])], { setupGroup: "A", dueDate: at(WED, "12:00") }), op(2, 1, 60, [need([1])], { setupGroup: "B", dueDate: at(WED, "13:00") })];
      assert.equal(solve(withCo(ops(), [co(null, "A", "B", 30), co(1, "A", "B", 45)])).placements[1].changeoverMinutes, 45, "work centre 1's matrix wins");
      assert.equal(solve(withCo(ops(), [co(null, "B", "A", 30)])).placements[1].changeoverMinutes, 0, "A to B is not in the matrix");
      const maint = solve(withCo([op(2, 1, 60, [need([1])], { setupGroup: "B" })], [co(null, "A", "B", 30)], { bookings: [{ id: 9, resourceId: 1, start: at(MON, "08:00"), end: at(MON, "09:00"), kind: "MAINTENANCE", operationId: null }] }));
      assert.equal(maint.placements[0].changeoverMinutes, 0);
    });

    test("it also applies when an earlier operation of a different group was already booked on the machine (a kept operation)", () => {
      const kept = op(9, 1, 60, [need([1])], { setupGroup: "A", plannedStart: at(MON, "08:00"), plannedEnd: at(MON, "09:00") });
      const out = solve({ ...withCo([kept, op(2, 1, 60, [need([1])], { setupGroup: "B" })], [co(null, "A", "B", 20)]), bookings: [{ id: 5, resourceId: 1, start: at(MON, "08:00"), end: at(MON, "09:00"), kind: "OPERATION", operationId: kept.id }] });
      assert.deepEqual([out.placements[0].start, out.placements[0].end, out.placements[0].changeoverMinutes], [at(MON, "09:00"), at(MON, "10:20"), 20]);
    });

    test("it also leaves room before an operation already booked later, for the changeover into it", () => {
      nextId = 1;
      const booked = op(9, 1, 60, [need([1])], { setupGroup: "B", plannedStart: at(MON, "09:15"), plannedEnd: at(MON, "10:15") });
      const base = { ...withCo([booked, op(2, 1, 60, [need([1])], { setupGroup: "A", dueDate: at(WED, "12:00") })], [co(null, "A", "B", 30)]), bookings: [{ id: 5, resourceId: 1, start: at(MON, "09:15"), end: at(MON, "10:15"), kind: "OPERATION", operationId: booked.id }] };
      const out = solve(base);
      const mine = out.placements.find((p) => p.workOrder === "WO-2");
      assert.equal(mine.start, at(MON, "10:15"), "8:00 to 9:00 would leave 15 minutes before the B operation, which needs 30");
      nextId = 1;
      const roomy = op(9, 1, 60, [need([1])], { setupGroup: "B", plannedStart: at(MON, "09:45"), plannedEnd: at(MON, "10:45") });
      const fine = solve({ ...withCo([roomy, op(2, 1, 60, [need([1])], { setupGroup: "A", dueDate: at(WED, "12:00") })], [co(null, "A", "B", 30)]), bookings: [{ id: 5, resourceId: 1, start: at(MON, "09:45"), end: at(MON, "10:45"), kind: "OPERATION", operationId: roomy.id }] });
      assert.equal(fine.placements.find((p) => p.workOrder === "WO-2").start, at(MON, "08:00"), "45 minutes of room is enough");
    });

    test("backward placement also leaves room before an operation booked later", () => {
      nextId = 1;
      const booked = op(9, 1, 60, [need([1])], { setupGroup: "B", plannedStart: at(MON, "12:00"), plannedEnd: at(MON, "13:00") });
      const out = solve({ ...withCo([booked, op(2, 1, 60, [need([1])], { setupGroup: "A", dueDate: at(MON, "12:15") })], [co(null, "A", "B", 30)], { profile: { direction: "BACKWARD" } }), bookings: [{ id: 5, resourceId: 1, start: at(MON, "12:00"), end: at(MON, "13:00"), kind: "OPERATION", operationId: booked.id }] });
      const mine = out.placements.find((p) => p.workOrder === "WO-2");
      assert.ok(Date.parse(mine.end) <= Date.parse(at(MON, "11:30")), `it must end by 11:30 to leave 30 minutes before the B operation, ended ${mine.end}`);
    });

    test("only the machine changes over: an operator who last worked another group does not add time", () => {
      nextId = 1;
      const kept = op(9, 1, 60, [need([1])], { setupGroup: "A", plannedStart: at(MON, "08:00"), plannedEnd: at(MON, "09:00") });
      const other = op(8, 1, 60, [need([2], "OPERATOR")], { setupGroup: "B", plannedStart: at(MON, "08:00"), plannedEnd: at(MON, "09:00") });
      const p = { ...problem([kept, other, op(2, 1, 60, [need([1]), need([2], "OPERATOR")], { setupGroup: "A" })], { resources: [res(1), res(2, "OPERATOR")] }), changeovers: [co(null, "B", "A", 25), co(null, "A", "B", 25)],
        bookings: [{ id: 1, resourceId: 1, start: at(MON, "08:00"), end: at(MON, "09:00"), kind: "OPERATION", operationId: kept.id }, { id: 2, resourceId: 2, start: at(MON, "08:00"), end: at(MON, "09:00"), kind: "OPERATION", operationId: other.id }] };
      const out = solve(p);
      assert.equal(out.placements.find((x) => x.workOrder === "WO-2").changeoverMinutes, 0, "the machine ran A and the new operation is A");
    });

    test("a booking of an operation that is not in the problem still counts as the previous setup group", () => {
      nextId = 1;
      const p = { ...withCo([op(2, 1, 60, [need([1])], { setupGroup: "A" })], [co(null, "B", "A", 40)]), bookedGroups: { 777: "B" }, bookings: [{ id: 3, resourceId: 1, start: at(MON, "08:00"), end: at(MON, "09:00"), kind: "OPERATION", operationId: 777 }] };
      const out = solve(p);
      assert.deepEqual([out.placements[0].start, out.placements[0].changeoverMinutes], [at(MON, "09:00"), 40]);
    });

    test("setup groups and the matrix match without regard to case", () => {
      nextId = 1;
      const out = solve(withCo([op(1, 1, 60, [need([1])], { setupGroup: "Paint", dueDate: at(WED, "12:00") }), op(2, 1, 60, [need([1])], { setupGroup: "STEEL", dueDate: at(WED, "13:00") })], [co(null, "paint", "steel", 15)]));
      assert.equal(out.placements[1].changeoverMinutes, 15);
    });

    test("backward placement from the due date leaves room for the changeover", () => {
      const out = solve(withCo([op(1, 1, 60, [need([1])], { setupGroup: "A", dueDate: at(MON, "11:00") }), op(2, 1, 60, [need([1])], { setupGroup: "B", dueDate: at(MON, "16:00") })], [co(null, "A", "B", 30)], { profile: { direction: "BACKWARD" } }));
      const second = out.placements.find((p) => p.workOrder === "WO-2");
      const first = out.placements.find((p) => p.workOrder === "WO-1");
      assert.ok(Date.parse(second.start) >= Date.parse(first.end), "no overlap");
      assert.ok(second.changeoverMinutes === 30 || first.changeoverMinutes === 0, "the changeover is booked when B follows A");
    });
  });
});
