// The constraint-solver client: it sends a reduced problem to the planner-solver service, places the sequence that comes back with the exact list solver, keeps the better
// of that and the in-process optimiser, and falls back to the optimiser (saying why) whenever the service is missing, slow or wrong. A stub server stands in for the service.
import { afterEach, before, after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { hasSolver, solve } from "../services/mes-core/planner/index.js";

const MON = "2027-03-15"; const FRI = "2027-03-19";
const at = (d, hhmm) => `${d}T${hhmm}:00Z`;
const SHIFT = { code: "DAY", weekdays: "1,2,3,4,5", start_time: "08:00", end_time: "16:00", break_minutes: 0 };
let nextId = 1;
const op = (wo, minutes, extra = {}) => ({ id: nextId++, workOrderId: wo, workOrderNumber: `WO-${wo}`, sequence: 1, code: "OP10", plannedMinutes: minutes, nodeId: 1, needs: [{ type: "MACHINE", resourceId: null, skill: null, quantity: 1, eligibleIds: [1] }], dueDate: null, priority: 3, releaseAt: null, frozen: false, status: "PENDING", plannedStart: null, plannedEnd: null, materialReadyAt: null, materialStatus: "ok", materialNote: "", setupGroup: "", ...extra });
const alternating = () => { nextId = 1; return [1, 2, 3, 4, 5, 6].map((n) => op(n, 60, { setupGroup: n % 2 ? "A" : "B", dueDate: at(FRI, `${String(10 + n).padStart(2, "0")}:00`) })); };
const problem = (operations, profile = {}) => ({
  now: at(MON, "08:00"), horizon: { from: at(MON, "08:00"), to: new Date(Date.parse(at(MON, "08:00")) + 30 * 86400000).toISOString() },
  profile: { rule: "EDD", direction: "FORWARD", mode: "KEEP", material: "WARN", horizonDays: 30, solver: "cpsat", maxEvaluations: 0, timeLimitSeconds: 2, ...profile },
  operations, resources: [{ id: 1, code: "M1", type: "MACHINE", skills: [], nodeId: 1 }], calendars: { 1: { shifts: [SHIFT], zone: "UTC", closed: [] } },
  bookings: [{ id: 1, resourceId: 1, start: at(MON, "12:00"), end: at(MON, "13:00"), kind: "MAINTENANCE", operationId: null }], changeovers: [{ nodeId: null, from: "A", to: "B", minutes: 30 }, { nodeId: null, from: "B", to: "A", minutes: 30 }],
});

describe("MES planning: the constraint solver (client)", () => {
  let stub; let url; let received; let reply;
  before(async () => {
    stub = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        received = { url: req.url, auth: req.headers.authorization, body: body ? JSON.parse(body) : null };
        const r = reply(received);
        setTimeout(() => { res.writeHead(r.status ?? 200, { "Content-Type": "application/json" }); res.end(typeof r.body === "string" ? r.body : JSON.stringify(r.body)); }, r.delay ?? 0);
      });
    });
    await new Promise((resolve) => stub.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${stub.address().port}`;
  });
  after(() => stub.close());
  afterEach(() => { delete process.env.PLANNER_SOLVER_URL; delete process.env.PLANNER_SOLVER_TOKEN; delete process.env.PLANNER_SOLVER_TIMEOUT_MS; });
  const configure = () => { process.env.PLANNER_SOLVER_URL = url; process.env.PLANNER_SOLVER_TOKEN = "secret-token"; };
  const grouped = ["WO-1", "WO-3", "WO-5", "WO-2", "WO-4", "WO-6"];

  test("it is registered, and without a configured service it uses the optimiser and says so", async () => {
    assert.equal(hasSolver("cpsat"), true);
    const out = await solve(problem(alternating()));
    assert.equal(out.kpis.cpsat.used, false);
    assert.match(out.kpis.cpsat.reason, /not configured/);
    assert.equal(out.placements.length, 6);
  });

  test("it sends the reduced problem with the token, places the sequence it gets back, and keeps it when it is better", async () => {
    configure();
    reply = () => ({ body: { status: "OPTIMAL", sequence: grouped, objective: 30, bound: 30, seconds: 0.4 } });
    const out = await solve(problem(alternating()));
    assert.deepEqual([received.url, received.auth], ["/solve", "Bearer secret-token"]);
    assert.equal(received.body.workOrders.length, 6);
    assert.deepEqual(received.body.workOrders[0].ops[0].machines, ["1"], "eligible machines as text ids");
    assert.deepEqual(received.body.busy, { 1: [[240, 300]] }, "the maintenance block, in minutes from now");
    assert.equal(received.body.changeovers.length, 2);
    assert.equal(received.body.workOrders[0].ops[0].group, "A");
    assert.equal(out.kpis.cpsat.used, true);
    assert.equal(out.kpis.changeoverMinutes, 30, "A, A, A then B, B, B: one changeover");
    assert.ok(out.kpis.cpsat.score < out.kpis.cpsat.baseline);
    assert.equal(out.placements.length, 6);
  });

  test("a sequence that is not better is not used: the optimiser's schedule stays", async () => {
    configure();
    reply = () => ({ body: { status: "FEASIBLE", sequence: ["WO-1", "WO-2", "WO-3", "WO-4", "WO-5", "WO-6"], objective: 999, seconds: 0.1 } });
    const out = await solve(problem(alternating(), { maxEvaluations: 300 }));
    assert.equal(out.kpis.cpsat.used, false);
    assert.match(out.kpis.cpsat.reason, /not better/);
    assert.ok(out.kpis.changeoverMinutes <= 60, "the optimiser had already grouped them");
  });

  test("a failing, slow or nonsensical service falls back to the optimiser, with the reason", async () => {
    configure();
    for (const [r, re] of [[{ status: 500, body: { error: "boom" } }, /500/], [{ status: 401, body: { error: "unauthorised" } }, /401/], [{ body: "<html>" }, /not valid JSON|invalid/i], [{ body: { status: "INFEASIBLE", sequence: [] } }, /INFEASIBLE|no sequence/], [{ delay: 800, body: { sequence: grouped } }, /timed out/]]) {
      reply = () => r;
      process.env.PLANNER_SOLVER_TIMEOUT_MS = "200";
      const out = await solve(problem(alternating()));
      assert.equal(out.kpis.cpsat.used, false);
      assert.match(out.kpis.cpsat.reason, re, JSON.stringify(out.kpis.cpsat));
      assert.equal(out.placements.length, 6, "the run still gives a full schedule");
    }
    process.env.PLANNER_SOLVER_URL = "http://127.0.0.1:1";
    const down = await solve(problem(alternating()));
    assert.match(down.kpis.cpsat.reason, /could not be reached|fetch failed|ECONNREFUSED/i);
  });

  test("operations that stay where they are are not sent as work to place, and work orders it does not mention are still placed", async () => {
    configure();
    const kept = op(9, 60, { plannedStart: at(MON, "09:00"), plannedEnd: at(MON, "10:00") });
    reply = () => ({ body: { status: "OPTIMAL", sequence: ["WO-2"], objective: 1 } });
    const out = await solve(problem([kept, op(1, 60, { dueDate: at(FRI, "12:00") }), op(2, 60, { dueDate: at(FRI, "12:00") })]));
    assert.deepEqual(received.body.workOrders.map((w) => w.id).sort(), ["WO-1", "WO-2"], "the kept operation is not offered");
    assert.equal(out.placements.length, 2);
  });
});
