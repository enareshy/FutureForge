// The optimising solver: a local search around the list solver that trades lateness against changeover time. Pure functions on a problem, no database.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { hasSolver, solve } from "../services/mes-core/planner/index.js";

const MON = "2027-03-15"; const FRI = "2027-03-19";
const at = (d, hhmm) => `${d}T${hhmm}:00Z`;
const DAY_SHIFT = { code: "DAY", weekdays: "1,2,3,4,5", start_time: "08:00", end_time: "16:00", break_minutes: 0 };
let nextId = 1;
const op = (wo, minutes, extra = {}) => ({ id: nextId++, workOrderId: wo, workOrderNumber: `WO-${wo}`, sequence: 1, code: "OP10", plannedMinutes: minutes, nodeId: 1, needs: [{ type: "MACHINE", resourceId: null, skill: null, quantity: 1, eligibleIds: [1] }], dueDate: null, priority: 3, releaseAt: null, frozen: false, status: "PENDING", plannedStart: null, plannedEnd: null, materialReadyAt: null, materialStatus: "ok", materialNote: "", setupGroup: "", ...extra });
const problem = (operations, { changeovers = [], profile = {} } = {}) => ({
  now: at(MON, "08:00"), horizon: { from: at(MON, "08:00"), to: new Date(Date.parse(at(MON, "08:00")) + 30 * 86400000).toISOString() },
  profile: { rule: "EDD", direction: "FORWARD", mode: "KEEP", material: "WARN", horizonDays: 30, solver: "optimise", ...profile },
  operations, resources: [{ id: 1, code: "M1", type: "MACHINE", skills: [], nodeId: 1 }], calendars: { 1: { shifts: [DAY_SHIFT], zone: "UTC", closed: [] } }, bookings: [], changeovers,
});
const SWITCH = [{ nodeId: null, from: "A", to: "B", minutes: 30 }, { nodeId: null, from: "B", to: "A", minutes: 30 }];
const alternating = () => {
  nextId = 1;
  return [1, 2, 3, 4, 5, 6].map((n) => op(n, 60, { setupGroup: n % 2 ? "A" : "B", dueDate: at(FRI, `${String(10 + n).padStart(2, "0")}:00`) }));
};
const score = (k) => k.totalLatenessMinutes + 60 * k.ordersLate + k.changeoverMinutes;

describe("MES planning: the optimising solver", () => {
  test("it is registered under the name 'optimise'", () => {
    assert.equal(hasSolver("optimise"), true);
  });

  test("setup groups that alternate in due-date order are grouped, so the machine changes over far less", () => {
    const list = solve({ ...problem(alternating(), { changeovers: SWITCH }), profile: { ...problem([]).profile, solver: "list" } });
    assert.equal(list.kpis.changeoverMinutes, 150, "the rule-based schedule changes over five times");
    const out = solve(problem(alternating(), { changeovers: SWITCH, profile: { maxEvaluations: 400 } }));
    assert.ok(out.kpis.changeoverMinutes <= 60, `changeover ${out.kpis.changeoverMinutes} minutes`);
    assert.equal(out.kpis.ordersLate, 0, "and everything is still on time");
    assert.equal(out.placements.length, 6);
    assert.ok(out.kpis.optimiser.evaluations > 6 && out.kpis.optimiser.score < out.kpis.optimiser.baseline, JSON.stringify(out.kpis.optimiser));
  });

  test("lateness comes before changeovers: an urgent order is not held back to save a changeover", () => {
    nextId = 1;
    const ops = [op(1, 60, { setupGroup: "A", dueDate: at(FRI, "16:00") }), op(2, 60, { setupGroup: "B", dueDate: at(MON, "09:00") }), op(3, 60, { setupGroup: "A", dueDate: at(FRI, "16:00") })];
    const out = solve(problem(ops, { changeovers: SWITCH, profile: { maxEvaluations: 200 } }));
    const second = out.placements.find((p) => p.workOrder === "WO-2");
    assert.equal(second.start, at(MON, "08:00"), "the order due at 09:00 goes first");
    assert.equal(out.kpis.ordersLate, 0);
  });

  test("it is never worse than the best of the rules", () => {
    nextId = 1;
    const ops = [60, 30, 90, 45, 75].map((m, i) => op(i + 1, m, { setupGroup: i % 2 ? "A" : "B", priority: 1 + (i % 3), dueDate: at(MON, `${String(11 + i).padStart(2, "0")}:00`) }));
    const base = { ...problem(ops, { changeovers: SWITCH }) };
    const best = Math.min(...["EDD", "PRIORITY", "CRITICAL_RATIO", "SPT", "LPT", "FIFO"].map((rule) => score(solve({ ...base, profile: { ...base.profile, solver: "list", rule } }).kpis)));
    const out = solve({ ...base, profile: { ...base.profile, maxEvaluations: 100 } });
    assert.ok(score(out.kpis) <= best, `optimised ${score(out.kpis)}, best rule ${best}`);
  });

  test("the number of schedules it tries is capped, and the same problem always gives the same answer", () => {
    const small = solve(problem(alternating(), { changeovers: SWITCH, profile: { maxEvaluations: 5 } }));
    assert.ok(small.kpis.optimiser.evaluations <= 6 + 5, `tried ${small.kpis.optimiser.evaluations}`);
    const a = JSON.stringify(solve(problem(alternating(), { changeovers: SWITCH, profile: { maxEvaluations: 50 } })));
    const b = JSON.stringify(solve(problem(alternating(), { changeovers: SWITCH, profile: { maxEvaluations: 50 } })));
    assert.equal(a, b);
  });

  test("with nothing to place, or nothing to gain, it returns the plain schedule", () => {
    nextId = 1;
    assert.equal(solve(problem([], {})).placements.length, 0);
    const one = solve(problem([op(1, 60, { dueDate: at(FRI, "16:00") })], {}));
    assert.deepEqual([one.placements.length, one.kpis.ordersLate], [1, 0]);
  });
});
