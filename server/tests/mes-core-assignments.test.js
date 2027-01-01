process.env.FILE_STORAGE_PROVIDER = "memory";

// Supervisors assign jobs to operators: an operator sees on their work list (and as Next job at home) the operations booked to them. The board lists
// the open jobs of released work orders with their operator, and the active operators with what they have. Assigning books the operator for the
// job's time (its planned time, or from now for its planned minutes) beside the machine bookings; again moves it; a busy operator is refused.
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
const z = (day, time) => `${day}T${time}:00Z`;

describe("MES core: supervisors assign jobs to operators", () => {
  let h, cell, cnc, asha, bob, plan;
  const base = "/api/v1/mes-core";
  const api = (who, method, path, body) => h.api(who, method, `${base}${path}`, body);
  const order = async (quantity, { release = true } = {}) => {
    const created = await api("designer", "POST", "/work-orders", { plan: "PP-AS", quantity });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    if (release) assert.equal((await api("designer", "POST", `/work-orders/${created.body.id}/release`, { schedule: false })).status, 200);
    return created.body;
  };
  const schedule = async (wo, op, day, time, resourceIds) => {
    const res = await api("designer", "POST", `/work-orders/${wo.id}/operations/${op}/schedule`, { start: z(day, time), resource_ids: resourceIds, allow_overlap: true });
    assert.equal(res.status, 200, JSON.stringify(res.body));
  };
  const assign = (who, wo, op, operator) => api(who, "POST", `/work-orders/${wo.id}/operations/${op}/operator`, { operator });
  const myWork = async (who) => ((await api(who, "GET", "/my-work")).body.items ?? []).map((i) => `${i.work_order}:${i.operation}`);
  const board = async () => (await api("englead", "GET", "/assignments")).body;
  const jobOf = (b, wo, op) => (b.jobs ?? []).find((j) => j.work_order === wo.number && j.operation === op);

  before(async () => {
    h = await startAccessHarness({ prefix: "mesassign", grants: GRANTS });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    const site = (await api("englead", "POST", "/factory/nodes", { node_type: "SITE", code: "AS-SITE", name: "Site" })).body;
    const area = (await api("englead", "POST", "/factory/nodes", { node_type: "AREA", code: "AS-HALL", name: "Hall", parent_id: site.id, organization_id: h.DESIGN })).body;
    cell = (await api("designer", "POST", "/factory/nodes", { node_type: "CELL", code: "AS-C1", name: "Cell 1", parent_id: area.id })).body;
    cnc = (await api("designer", "POST", "/resources", { code: "AS-CNC", name: "CNC", resource_type: "MACHINE", node_id: cell.id })).body;
    asha = (await api("designer", "POST", "/resources", { code: "AS-ASHA", name: "Asha", resource_type: "OPERATOR", node_id: cell.id, user_id: h.people.designer.id })).body;
    bob = (await api("designer", "POST", "/resources", { code: "AS-BOB", name: "Bob", resource_type: "OPERATOR", node_id: cell.id, user_id: h.people.custadmin.id })).body;
    plan = (await api("designer", "POST", "/process-plans", { code: "PP-AS", name: "Plan AS" })).body;
    await api("designer", "POST", `/process-plans/${plan.id}/operations`, { name: "Turn", node_id: cell.id, run_minutes_per_unit: 4 });
    await api("designer", "POST", `/process-plans/${plan.id}/operations`, { name: "Finish", node_id: cell.id, run_minutes_per_unit: 2 });
    await api("designer", "POST", `/process-plans/${plan.id}/operations/OP10/resources`, { resource_id: cnc.id });
    await api("designer", "POST", `/process-plans/${plan.id}/operations/OP10/resources`, { resource_type: "OPERATOR" });
    assert.equal((await api("designer", "POST", `/process-plans/${plan.id}/release`)).status, 200);
  });
  after(() => h?.close());

  let wo1, wo2;

  test("the board lists the open jobs of released work orders and the active operators", async () => {
    wo1 = await order(5);
    await order(2, { release: false });
    const b = await board();
    const job = jobOf(b, wo1, "OP10");
    assert.ok(job, JSON.stringify(b.jobs?.slice(0, 3)));
    assert.equal(job.operator, null);
    assert.equal(job.name, "Turn");
    assert.ok(!(b.jobs ?? []).some((j) => j.work_order !== wo1.number), "a draft work order's jobs are not offered");
    assert.deepEqual((b.operators ?? []).map((o) => o.code).sort(), ["AS-ASHA", "AS-BOB"]);
  });

  test("assigning a job puts it on the operator's work list and keeps the machine booking", async () => {
    await schedule(wo1, "OP10", "2027-03-01", "08:00", [cnc.id]);
    const r = await assign("englead", wo1, "OP10", asha.id);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(await myWork("designer"), [`${wo1.number}:OP10`]);
    const b = await board();
    assert.equal(jobOf(b, wo1, "OP10").operator.code, "AS-ASHA");
    assert.equal(b.operators.find((o) => o.code === "AS-ASHA").jobs, 1);
    const machine = (await api("designer", "GET", `/resources/${cnc.id}/bookings?kind=JOB&from=2027-02-28T00:00:00Z&to=2027-03-03T00:00:00Z`)).body;
    assert.equal((machine.items ?? machine).length, 1, "the machine stays booked");
  });

  test("assigning again moves the job to another operator", async () => {
    const r = await assign("englead", wo1, "OP10", "AS-BOB");
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(await myWork("designer"), []);
    assert.deepEqual(await myWork("custadmin"), [`${wo1.number}:OP10`]);
    assert.equal(jobOf(await board(), wo1, "OP10").operator.code, "AS-BOB");
  });

  test("an operator already booked then is refused, naming the job", async () => {
    wo2 = await order(3);
    await schedule(wo2, "OP10", "2027-03-01", "08:10", []);
    const r = await assign("englead", wo2, "OP10", bob.id);
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.match(JSON.stringify(r.body), new RegExp(wo1.number));
    assert.deepEqual(await myWork("custadmin"), [`${wo1.number}:OP10`]);
  });

  test("a job not yet scheduled is booked from now for its planned minutes", async () => {
    const r = await assign("englead", wo2, "OP20", asha.id);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(r.body.booking.start && r.body.booking.end > r.body.booking.start, JSON.stringify(r.body));
    assert.deepEqual(await myWork("designer"), [`${wo2.number}:OP20`]);
  });

  test("taking the operator off removes the job from their list", async () => {
    const r = await api("englead", "DELETE", `/work-orders/${wo2.id}/operations/OP20/operator`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(await myWork("designer"), []);
    assert.equal(jobOf(await board(), wo2, "OP20").operator, null);
  });

  test("only someone who may change work orders assigns, and only real operators get jobs", async () => {
    assert.equal((await assign("nobody", wo2, "OP20", asha.id)).status, 403);
    assert.equal((await assign("englead", wo2, "OP20", cnc.id)).status, 422, "a machine is not an operator");
    const draft = (await api("designer", "POST", "/work-orders", { plan: "PP-AS", quantity: 1 })).body;
    assert.equal((await assign("englead", draft, "OP10", asha.id)).status, 409, "a draft work order is not released yet");
  });
});
