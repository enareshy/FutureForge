process.env.FILE_STORAGE_PROVIDER = "memory";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { run } from "../db.js";
import { startAccessHarness } from "./access-harness.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = {
  "iam.mes-core.overview": ["read"],
  "iam.mes-core.factory": ALL,
  "iam.mes-core.resources": ALL,
  "iam.mes-core.plans": ALL,
  "iam.mes-core.work-orders": ALL,
  "iam.mes-core.execution": ["read", "create", "update"],
  "iam.pdm.items": ["read"],
};
const MIN = 60_000;

describe("MES core: digital work instructions (steps)", () => {
  let h, cell, asha, plan, doc;
  const api = (who, method, path, body) => h.api(who, method, `/api/v1/mes-core${path}`, body);
  let day = 0;

  const order = async (planCode = "PP-WI") => {
    const wo = (await api("designer", "POST", "/work-orders", { plan: planCode, quantity: 2 })).body;
    assert.equal((await api("designer", "POST", `/work-orders/${wo.id}/release`)).status, 200);
    day += 1;
    assert.equal((await api("designer", "POST", `/work-orders/${wo.id}/operations/OP10/schedule`, { start: `2027-10-${String(day).padStart(2, "0")}T05:00:00Z`, resource_ids: [asha.id], allow_overlap: true })).status, 200);
    return wo;
  };
  const start = async (wo) => (await api("designer", "POST", `/work-orders/${wo.id}/operations/OP10/executions`, {})).body.execution;

  before(async () => {
    h = await startAccessHarness({ prefix: "meswi", grants: GRANTS });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    const site = (await api("englead", "POST", "/factory/nodes", { node_type: "SITE", code: "WI-SITE", name: "Site" })).body;
    const area = (await api("englead", "POST", "/factory/nodes", { node_type: "AREA", code: "WI-HALL", name: "Hall", parent_id: site.id, organization_id: h.DESIGN })).body;
    cell = (await api("designer", "POST", "/factory/nodes", { node_type: "CELL", code: "WI-C1", name: "Cell", parent_id: area.id })).body;
    asha = (await api("designer", "POST", "/resources", { code: "WI-ASHA", name: "Asha", resource_type: "OPERATOR", node_id: cell.id, user_id: h.people.designer.id })).body;
    run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, 'WI-PART', 'WI-PART', 'PART', 'RELEASED')", [h.tenant, h.DESIGN]);
    doc = Number(run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, 'DWG-100', 'Assembly drawing', 'DOCUMENT', 'RELEASED')", [h.tenant, h.DESIGN]).lastInsertId);
    plan = (await api("designer", "POST", "/process-plans", { code: "PP-WI", name: "Part", item: "WI-PART" })).body;
    await api("designer", "POST", `/process-plans/${plan.id}/operations`, { name: "Assemble", node_id: cell.id, run_minutes_per_unit: 1 });
    await api("designer", "POST", `/process-plans/${plan.id}/operations/OP10/resources`, { resource_type: "OPERATOR" });
  });
  after(() => h?.close());

  test("steps are authored on a draft plan: ordered, with safety and mandatory flags and a document", async () => {
    const add = (body) => api("designer", "POST", `/process-plans/${plan.id}/operations/OP10/steps`, body);
    assert.equal((await add({})).status, 422); // text
    const first = await add({ text: "Wear gloves and safety glasses", safety: true });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.deepEqual([first.body.seq, first.body.safety, first.body.mandatory], [1, true, true]);
    const second = await add({ text: "Fit the housing as shown in the drawing", document: "DWG-100" });
    assert.equal(second.body.seq, 2);
    assert.equal(second.body.document.item_number, "DWG-100");
    assert.equal((await add({ text: "Optional visual check", mandatory: false })).body.seq, 3);
    assert.equal((await add({ text: "Duplicate position", seq: 2 })).status, 422);
    assert.equal((await add({ text: "x", document: "WI-PART" })).status, 422); // a part is not a document
    assert.equal((await add({ text: "x", document: "NOPE" })).status, 422);
    const patched = await api("designer", "PATCH", `/process-plans/${plan.id}/operations/OP10/steps/${second.body.id}`, { text: "Fit the housing (see drawing)", safety: false });
    assert.equal(patched.status, 200, JSON.stringify(patched.body));
    const list = await api("designer", "GET", `/process-plans/${plan.id}/operations/OP10/steps`);
    assert.deepEqual(list.body.items.map((s) => [s.seq, s.safety, s.mandatory]), [[1, true, true], [2, false, true], [3, false, false]]);
    const del = await add({ text: "To be deleted" });
    assert.equal((await api("designer", "DELETE", `/process-plans/${plan.id}/operations/OP10/steps/${del.body.id}`)).status, 200);
    assert.equal((await api("designer", "GET", `/process-plans/${plan.id}/operations/OP10/steps`)).body.total, 3);
    assert.equal((await api("designer", "POST", `/process-plans/${plan.id}/release`)).status, 200);
    assert.equal((await add({ text: "Late step" })).status, 409, "a released plan is frozen");
    assert.equal((await api("designer", "DELETE", `/process-plans/${plan.id}/operations/OP10/steps/${first.body.id}`)).status, 409);
  });

  test("the operator's work list carries the steps in order with their warnings and documents", async () => {
    const wo = await order();
    const mine = (await api("designer", "GET", "/my-work")).body.items.find((i) => i.work_order === wo.number);
    assert.deepEqual(mine.instructions.steps.map((s) => [s.seq, s.safety, s.done]), [[1, true, false], [2, false, false], [3, false, false]]);
    assert.equal(mine.instructions.steps[1].document.item_number, "DWG-100");
  });

  // The offline test goes first: an operator cannot start (even in the past) before work of theirs that has already ended.
  test("steps done while offline are applied in order with the corrected time, and gate the End like live ones", async () => {
    const wo = await order("PP-WI");
    const device = (agoMs) => new Date(Date.now() - agoMs).toISOString();
    const batch = (actions) => api("designer", "POST", "/terminal/batch", { operator_user_id: h.people.designer.id, sent_at: new Date().toISOString(), actions });
    const B = 40 * 86_400_000 / 40; // one day ago
    const actions = [{ client_id: "wi-s", type: "START", device_time: device(B + 30 * MIN), payload: { work_order: wo.number, operation: "OP10" } }];
    const first = await batch(actions);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.rejected, 0, JSON.stringify(first.body.results));
    const exId = first.body.results[0].execution_id;
    const steps = (await api("designer", "GET", `/executions/${exId}/steps`)).body.items;
    const more = await batch([
      { client_id: "wi-1", type: "STEP", device_time: device(B + 25 * MIN), payload: { execution: exId, step: steps[0].id, acknowledged: true } },
      { client_id: "wi-e1", type: "END", device_time: device(B + 20 * MIN), payload: { execution: exId, accepted: 2 } },
    ]);
    assert.equal(more.body.applied, 1);
    assert.equal(more.body.results[1].status, "rejected", "the End is refused: step 2 is mandatory and not done");
    assert.match(more.body.results[1].reason, /Mandatory work instruction steps/);
    const rest = await batch([
      { client_id: "wi-2", type: "STEP", device_time: device(B + 15 * MIN), payload: { execution: exId, step: steps[1].id } },
      { client_id: "wi-e2", type: "END", device_time: device(B + 10 * MIN), payload: { execution: exId, accepted: 2 } },
    ]);
    assert.equal(rest.body.rejected, 0, JSON.stringify(rest.body.results));
    const after = (await api("designer", "GET", `/executions/${exId}/steps`)).body;
    assert.equal(after.done, 2);
    const at = after.items[0].completed_at;
    assert.ok(Math.abs(Date.parse(`${at.replace(" ", "T")}Z`) - (Date.now() - B - 25 * MIN)) < 5000, "the step carries the device time, corrected");
  });

  test("a safety step needs an acknowledgement; a step done stays done; only the operator completes steps", async () => {
    const wo = await order();
    const ex = await start(wo);
    const steps = (await api("designer", "GET", `/executions/${ex.id}/steps`)).body;
    assert.deepEqual([steps.total, steps.done, steps.mandatory_left], [3, 0, 2]);
    const [safety, fit, optional] = steps.items;
    const done = (s, body = {}, who = "designer") => api(who, "POST", `/executions/${ex.id}/steps/${s.id}/complete`, body);
    assert.equal((await done(safety)).status, 422); // no acknowledgement
    assert.equal((await done(safety, { acknowledged: false })).status, 422);
    assert.equal((await done(safety, { acknowledged: true }, "englead")).status, 409); // not their execution
    const ack = await done(safety, { acknowledged: true });
    assert.equal(ack.status, 200, JSON.stringify(ack.body));
    assert.deepEqual([ack.body.done, ack.body.acknowledged], [true, true]);
    const again = await done(safety, { acknowledged: true });
    assert.equal(again.body.repeated, true);
    assert.equal(again.body.completed_at, ack.body.completed_at, "the first time stays");
    assert.equal((await done({ id: 999999999 })).status, 422);
    // End is refused while a mandatory step is not done; the optional one does not block.
    const end = (body = {}) => api("designer", "POST", `/executions/${ex.id}/end`, { accepted: 2, ...body });
    const blocked = await end();
    assert.equal(blocked.status, 409, JSON.stringify(blocked.body));
    assert.match(blocked.body.error, /Mandatory work instruction steps/);
    assert.deepEqual(blocked.body.details.steps_left, [2]);
    assert.equal((await done(fit)).status, 200);
    assert.equal((await api("designer", "GET", `/executions/${ex.id}/steps`)).body.mandatory_left, 0);
    const ended = await end();
    assert.equal(ended.status, 200, JSON.stringify(ended.body));
    assert.equal((await done(optional)).status, 409, "an ended execution takes no more steps");
  });

  test("a step done in an earlier execution of the operation counts for the next one", async () => {
    const wo = await order();
    const first = await start(wo);
    const { items } = (await api("designer", "GET", `/executions/${first.id}/steps`)).body;
    for (const s of items.filter((x) => x.mandatory)) assert.equal((await api("designer", "POST", `/executions/${first.id}/steps/${s.id}/complete`, { acknowledged: true })).status, 200);
    assert.equal((await api("designer", "POST", `/executions/${first.id}/end`, { accepted: 1 })).status, 200);
    const second = await start(wo);
    assert.equal((await api("designer", "POST", `/executions/${second.id}/end`, { accepted: 1 })).status, 200); // the mandatory steps are already done
  });

  test("a revised plan keeps its steps", async () => {
    const revised = await api("designer", "POST", `/process-plans/${plan.id}/revise`);
    assert.equal(revised.status, 201, JSON.stringify(revised.body));
    const list = await api("designer", "GET", `/process-plans/${revised.body.id}/operations/OP10/steps`);
    assert.deepEqual(list.body.items.map((s) => [s.seq, s.safety, s.mandatory, s.document?.item_number ?? null]), [[1, true, true, null], [2, false, true, "DWG-100"], [3, false, false, null]]);
    assert.equal((await api("designer", "POST", `/process-plans/${revised.body.id}/release`)).status, 200); // later orders use the new revision, with its steps
  });

  test("another department sees none of it", async () => {
    const wo = await order();
    const ex = await start(wo);
    assert.equal((await api("mfg", "GET", `/executions/${ex.id}/steps`)).status, 404);
    assert.equal((await api("nobody", "GET", `/process-plans/${plan.id}/operations/OP10/steps`)).status, 403);
  });
});
