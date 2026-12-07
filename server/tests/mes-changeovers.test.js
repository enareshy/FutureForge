process.env.FILE_STORAGE_PROVIDER = "memory";

// Setup groups on plan operations, the changeover matrix of a work centre, and what the scheduling problem carries.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { buildProblem } from "../services/mes-core/planner/problem.js";
import { startAccessHarness } from "./access-harness.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = { "iam.mes-core.overview": ["read"], "iam.mes-core.factory": ALL, "iam.mes-core.resources": ALL, "iam.mes-core.plans": ALL, "iam.mes-core.work-orders": [...ALL, "execute"], "iam.mes-core.planning": [...ALL, "execute"] };
const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

describe("MES planning: changeovers", () => {
  let h; let cell; let plan;
  const base = "/api/v1/mes-core";
  const api = (method, path, body, who = "designer") => h.api(who, method, `${base}${path}`, body);
  before(async () => {
    h = await startAccessHarness({ prefix: "mesco", grants: GRANTS });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    const site = (await h.api("englead", "POST", `${base}/factory/nodes`, { node_type: "SITE", code: "CO-SITE", name: "Site" })).body;
    const area = (await h.api("englead", "POST", `${base}/factory/nodes`, { node_type: "AREA", code: "CO-HALL", name: "Hall", parent_id: site.id, organization_id: h.DESIGN })).body;
    cell = (await api("POST", "/factory/nodes", { node_type: "CELL", code: "CO-C1", name: "Cell", parent_id: area.id })).body;
    assert.equal((await api("POST", `/factory/nodes/${cell.id}/shifts`, { code: "DAY", name: "Day", weekdays: "1,2,3,4,5", start_time: "08:00", end_time: "16:00" })).status, 201);
    assert.equal((await api("POST", "/resources", { code: "CO-M1", name: "M1", resource_type: "MACHINE", node_id: cell.id })).status, 201);
    plan = (await api("POST", "/process-plans", { code: "PP-CO", name: "Plan" })).body;
  });
  after(() => h?.close());

  test("an operation has a setup group, kept when it is changed and when the plan is copied to a new revision", async () => {
    const made = await api("POST", `/process-plans/${plan.id}/operations`, { name: "Cut", node_id: cell.id, run_minutes_per_unit: 5, setup_group: " Steel " });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal(made.body.setup_group, "Steel");
    assert.equal((await api("POST", `/process-plans/${plan.id}/operations`, { name: "Finish", node_id: cell.id })).body.setup_group, "", "none by default");
    assert.equal((await api("PATCH", `/process-plans/${plan.id}/operations/OP10`, { run_minutes_per_unit: 6 })).body.setup_group, "Steel", "an edit that does not name it keeps it");
    assert.equal((await api("POST", `/process-plans/${plan.id}/operations`, { name: "Bad", setup_group: "x".repeat(41) })).status, 422);
    assert.equal((await api("POST", `/process-plans/${plan.id}/release`)).status, 200);
    const revised = (await api("POST", `/process-plans/${plan.id}/revise`, {})).body;
    const ops = (await api("GET", `/process-plans/${revised.id}/operations`)).body;
    assert.deepEqual((ops.items || ops).map((o) => o.setup_group), ["Steel", ""], "the new revision keeps the groups");
  });

  test("the matrix of a work centre: set, change, list, delete, and refuse what makes no sense", async () => {
    const put = (body, who) => api("PUT", "/planning/changeovers", body, who);
    assert.equal((await put({ node_id: cell.id, from_group: "Steel", to_group: "Brass", minutes: 30 })).status, 200);
    const again = await put({ node_id: cell.id, from_group: "Steel", to_group: "Brass", minutes: 45 });
    assert.equal(again.body.minutes, 45, "the same pair is changed, not added");
    assert.equal((await put({ from_group: "Steel", to_group: "Brass", minutes: 20 })).status, 200, "no work centre: the default for all");
    assert.equal((await put({ node: "co-c1", from_group: "Steel", to_group: "Brass", minutes: 45 })).body.node_id, Number(cell.id), "a work centre can be named by its code");
    assert.equal((await put({ node: "NOPE", from_group: "A", to_group: "B", minutes: 1 })).status, 422);
    const list = (await api("GET", "/planning/changeovers")).body.items;
    assert.deepEqual(list.map((c) => [c.node_code, c.from_group, c.to_group, c.minutes]).sort(), [["CO-C1", "Steel", "Brass", 45], [null, "Steel", "Brass", 20]].sort());
    assert.equal((await api("GET", `/planning/changeovers?node_id=${cell.id}`)).body.items.length, 1);
    for (const bad of [{ from_group: "", to_group: "B", minutes: 1 }, { from_group: "A", to_group: "A", minutes: 1 }, { from_group: "A", to_group: "B", minutes: -1 }, { from_group: "A", to_group: "B", minutes: "soon" }, { from_group: "A", to_group: "B", minutes: 99999 }, { node_id: 99999999, from_group: "A", to_group: "B", minutes: 1 }]) assert.equal((await put(bad)).status, 422, JSON.stringify(bad));
    assert.equal((await put({ from_group: "A", to_group: "B", minutes: 1 }, "nobody")).status, 403);
    assert.equal((await api("GET", "/planning/changeovers", undefined, "nobody")).status, 403);
    const del = await api("DELETE", `/planning/changeovers/${list.find((c) => c.node_code === null).id}`);
    assert.equal(del.status, 200);
    assert.equal((await api("GET", "/planning/changeovers")).body.items.length, 1);
    assert.equal((await api("DELETE", `/planning/changeovers/${list[1].id}`)).status, 200);
    assert.equal((await api("DELETE", "/planning/changeovers/99999999")).status, 404);
  });

  test("the scheduling problem carries the setup groups and the matrix", async () => {
    assert.equal((await api("PUT", "/planning/changeovers", { node_id: cell.id, from_group: "Steel", to_group: "Brass", minutes: 30 })).status, 200);
    const latest = (await api("GET", "/process-plans?code=PP-CO&latest_only=true")).body.items[0];
    assert.equal((await api("POST", `/process-plans/${latest.id}/release`)).status, 200, "the revision made in the first test is released");
    const wo = (await api("POST", "/work-orders", { plan: "PP-CO", quantity: 2, due_date: day(10) })).body;
    assert.equal((await api("POST", `/work-orders/${wo.id}/release`)).status, 200);
    const problem = await buildProblem(h.db, h.tenant, { scope: {}, profile: { rule: "EDD", direction: "FORWARD", mode: "KEEP", material: "IGNORE", horizon_days: 30 } });
    assert.deepEqual(problem.operations.filter((o) => o.workOrderNumber === wo.number).map((o) => o.setupGroup).sort(), ["", "Steel"]);
    assert.deepEqual(problem.changeovers.map((c) => [c.nodeId, c.from, c.to, c.minutes]), [[Number(cell.id), "Steel", "Brass", 30]]);
  });

  test("a scheduling profile can choose the optimising solver, with its limits, and a run with it says what it improved", async () => {
    const make = (options) => api("POST", "/planning/profiles", { name: `Opt ${Math.random()}`, rule: "EDD", direction: "FORWARD", mode: "KEEP", material: "IGNORE", horizon_days: 30, options });
    assert.equal((await make({ solver: "nonsense" })).status, 422);
    assert.equal((await make({ solver: "optimise", time_limit_seconds: 999 })).status, 422);
    assert.equal((await make({ solver: "optimise", max_evaluations: -1 })).status, 422);
    assert.equal((await make({ solver: "optimise", weights: { changeover: "lots" } })).status, 422);
    const ok = await make({ solver: "optimise", time_limit_seconds: 3, max_evaluations: 50, weights: { changeover: 2 } });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    const run = await api("POST", "/planning/runs", { profileId: ok.body.id });
    assert.equal(run.status, 201, JSON.stringify(run.body));
    assert.ok(run.body.proposal.kpis.optimiser, "the proposal carries the optimiser's figures");
    assert.ok(run.body.proposal.kpis.optimiser.evaluations >= 6);
    const plain = await api("POST", "/planning/runs", { profile: { name: "Plain", rule: "EDD", direction: "FORWARD", mode: "KEEP", material: "IGNORE", horizon_days: 30 } });
    assert.equal(plain.body.proposal.kpis.optimiser, undefined, "the rule-based solver has none");
    const cp = await make({ solver: "cpsat", time_limit_seconds: 2 });
    assert.equal(cp.status, 201, "the constraint solver can be chosen");
    const cpRun = await api("POST", "/planning/runs", { profileId: cp.body.id });
    assert.equal(cpRun.status, 201, JSON.stringify(cpRun.body));
    assert.equal(cpRun.body.proposal.kpis.cpsat.used, false, "no service is configured here: the run falls back and says so");
    assert.match(cpRun.body.proposal.kpis.cpsat.reason, /not configured/);
    const inline = await api("POST", "/planning/runs", { profile: { name: "Inline", rule: "EDD", direction: "FORWARD", mode: "KEEP", material: "IGNORE", horizon_days: 30, solver: "optimise", options: { max_evaluations: 10 } } });
    assert.ok(inline.body.proposal.kpis.optimiser);
  });
});
