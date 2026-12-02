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
  "iam.mes-core.quality-book": ["read", "create"],
};

describe("MES core: measurements and inspection reports", () => {
  let h;
  const base = "/api/v1/mes-core";
  const api = (who, method, path, body) => h.api(who, method, `${base}${path}`, body);
  let cell, asha, planA, planB;
  let day = 0;

  const order = async (planCode, quantity) => {
    const created = await api("designer", "POST", "/work-orders", { plan: planCode, quantity });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const wo = created.body;
    assert.equal((await api("designer", "POST", `/work-orders/${wo.id}/release`)).status, 200);
    day += 1;
    assert.equal((await api("designer", "POST", `/work-orders/${wo.id}/operations/OP10/schedule`, { start: `2027-07-${String(day).padStart(2, "0")}T05:00:00Z`, resource_ids: [asha.id], allow_overlap: true })).status, 200);
    return wo;
  };
  const startOp = async (wo) => {
    const started = await api("designer", "POST", `/work-orders/${wo.id}/operations/OP10/executions`, {});
    assert.equal(started.status, 201, JSON.stringify(started.body));
    return started.body.execution;
  };
  const planWith = async (code, kind) => {
    const created = await api("designer", "POST", "/process-plans", { code, name: code });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const op = await api("designer", "POST", `/process-plans/${created.body.id}/operations`, { name: "Inspect", node_id: cell.id, run_minutes_per_unit: 1, ...(kind ? { activity_kind: kind } : {}) });
    assert.equal(op.status, 201, JSON.stringify(op.body));
    assert.equal((await api("designer", "POST", `/process-plans/${created.body.id}/operations/OP10/resources`, { resource_type: "OPERATOR" })).status, 201);
    return created.body;
  };

  before(async () => {
    h = await startAccessHarness({ prefix: "mesqual", grants: GRANTS });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    const site = (await api("englead", "POST", "/factory/nodes", { node_type: "SITE", code: "QU-SITE", name: "Site" })).body;
    const area = (await api("englead", "POST", "/factory/nodes", { node_type: "AREA", code: "QU-HALL", name: "Hall", parent_id: site.id, organization_id: h.DESIGN })).body;
    cell = (await api("designer", "POST", "/factory/nodes", { node_type: "CELL", code: "QU-C1", name: "Cell", parent_id: area.id })).body;
    asha = (await api("designer", "POST", "/resources", { code: "QU-ASHA", name: "Asha", resource_type: "OPERATOR", node_id: cell.id, user_id: h.people.designer.id })).body;
  });
  after(() => h?.close());

  test("activity kinds are the customer's own list, with capture rules", async () => {
    assert.equal((await api("nobody", "GET", "/activity-kinds")).status, 403);
    const made = await api("designer", "POST", "/activity-kinds", { code: "inspect", name: "Inspection", requires_measurements: true });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.deepEqual([made.body.code, made.body.requires_measurements, made.body.requires_buyoff], ["INSPECT", true, false]);
    assert.equal((await api("designer", "POST", "/activity-kinds", { code: "INSPECT", name: "again" })).status, 409);
    assert.equal((await api("designer", "POST", "/activity-kinds", { code: "PACK", name: "Packing" })).status, 201);
    assert.deepEqual((await api("designer", "GET", "/activity-kinds")).body.items.map((k) => k.code), ["INSPECT", "PACK"]);
    // An operation can only name a kind that exists and is active.
    const plan = (await api("designer", "POST", "/process-plans", { code: "PP-KIND", name: "Kind" })).body;
    assert.equal((await api("designer", "POST", `/process-plans/${plan.id}/operations`, { name: "x", node_id: cell.id, activity_kind: "NOPE" })).status, 422);
    assert.equal((await api("designer", "PATCH", "/activity-kinds/PACK", { status: "INACTIVE" })).body.status, "INACTIVE");
    assert.equal((await api("designer", "POST", `/process-plans/${plan.id}/operations`, { name: "x", node_id: cell.id, activity_kind: "PACK" })).status, 422);
    const ok = await api("designer", "POST", `/process-plans/${plan.id}/operations`, { name: "x", node_id: cell.id, activity_kind: "inspect" });
    assert.equal(ok.body.activity_kind, "INSPECT");
  });

  test("characteristics belong to the plan: limits are checked, and a released plan is frozen", async () => {
    planA = await planWith("PP-QA", "INSPECT");
    const add = (body) => api("designer", "POST", `/process-plans/${planA.id}/operations/OP10/characteristics`, body);
    assert.equal((await add({ ref: "DIM-1", min: 10, max: 9 })).status, 422);
    assert.equal((await add({ ref: "DIM-1", min: 9.9, max: 10.1, nominal: 11 })).status, 422);
    assert.equal((await add({ ref: "DIM-1", min: "x", max: 10.1 })).status, 422);
    assert.equal((await add({ min: 1, max: 2 })).status, 422);
    const dim1 = await add({ ref: "dim-1", description: "Bore diameter", zone: "A2", nominal: 10, min: 9.9, max: 10.1, uom: "mm" });
    assert.equal(dim1.status, 201, JSON.stringify(dim1.body));
    assert.equal(dim1.body.ref, "DIM-1");
    assert.ok(Math.abs(dim1.body.tolerance - 0.1) < 1e-9);
    assert.equal((await add({ ref: "DIM-1", min: 1, max: 2 })).status, 409);
    assert.equal((await add({ ref: "DIM-2", min: 5, max: 6, uom: "mm" })).status, 201);
    assert.equal((await add({ ref: "DIM-3", min: 0, max: 1, mandatory: false })).status, 201);
    assert.equal((await api("designer", "PATCH", `/process-plans/${planA.id}/operations/OP10/characteristics/DIM-3`, { max: 2 })).body.max, 2);
    assert.equal((await api("designer", "GET", `/process-plans/${planA.id}/operations/OP10/characteristics`)).body.total, 3);
    // A kind that requires measurements needs characteristics before release.
    const empty = await planWith("PP-EMPTY", "INSPECT");
    const refused = await api("designer", "POST", `/process-plans/${empty.id}/release`);
    assert.ok([409, 422].includes(refused.status), JSON.stringify(refused.body));
    assert.equal((await api("designer", "POST", `/process-plans/${planA.id}/release`)).status, 200);
    assert.equal((await add({ ref: "DIM-4", min: 1, max: 2 })).status, 409); // released: frozen
    assert.equal((await api("designer", "DELETE", `/process-plans/${planA.id}/operations/OP10/characteristics/DIM-3`)).status, 409);
    // A revision carries the characteristics and the kind.
    const revised = (await api("designer", "POST", `/process-plans/${planA.id}/revise`)).body;
    assert.equal((await api("designer", "GET", `/process-plans/${revised.id}/operations/OP10/characteristics`)).body.total, 3);
    assert.equal((await api("designer", "GET", `/process-plans/${revised.id}/operations/OP10`)).body.activity_kind, "INSPECT");
    assert.equal((await api("designer", "DELETE", `/process-plans/${revised.id}`)).status, 200);
    planB = await planWith("PP-QB");
    assert.equal((await api("designer", "POST", `/process-plans/${planB.id}/release`)).status, 200);
  });

  let wo, report;

  test("the operator records measurements; deviation and conformance are computed, and the operation completes only when all mandatory ones are measured", async () => {
    wo = await order("PP-QA@1", 3);
    assert.equal((await api("designer", "GET", `/work-orders/${wo.id}`)).body.operations[0].activity_kind, "INSPECT");
    const ex = await startOp(wo);
    // The operator's work list carries what the terminal needs: the kind of work, what is measured and how much of it is done.
    const mine = (await api("designer", "GET", "/my-work")).body.items.find((i) => i.work_order === wo.number);
    assert.deepEqual([mine.activity_kind.code, mine.activity_kind.requires_measurements, mine.activity_kind.requires_buyoff], ["INSPECT", true, false]);
    assert.deepEqual(mine.characteristics.map((c) => [c.ref, c.mandatory, c.measured]), [["DIM-1", true, 0], ["DIM-2", true, 0], ["DIM-3", false, 0]]);
    assert.equal(mine.open_execution.id, ex.id);
    assert.equal(mine.produces, null);
    const measure = (body, who = "designer") => api(who, "POST", `/executions/${ex.id}/measurements`, body);
    assert.equal((await measure({ characteristic: "DIM-9", actual: 1 })).status, 404);
    assert.equal((await measure({ characteristic: "DIM-1", actual: "abc" })).status, 422);
    assert.equal((await measure({ characteristic: "DIM-1" })).status, 422);
    assert.equal((await measure({ characteristic: "DIM-1", actual: 10.05 }, "englead")).status, 409); // only the operator
    assert.equal((await measure({ characteristic: "DIM-1", actual: 10.05 }, "nobody")).status, 403);
    const good = await measure({ characteristic: "dim-1", actual: 10.05, sample: "unit 1" });
    assert.equal(good.status, 201, JSON.stringify(good.body));
    assert.equal(good.body.conforming, true);
    assert.ok(Math.abs(good.body.deviation - 0.05) < 1e-9);
    assert.equal(good.body.inspector.length > 0, true);
    // Not all mandatory characteristics are measured: the operation cannot be completed.
    const early = await api("designer", "POST", `/executions/${ex.id}/end`, { accepted: 3, complete: true });
    assert.equal(early.status, 409, JSON.stringify(early.body));
    assert.deepEqual(early.body.details.unmeasured, ["DIM-2"]);
    // DIM-2 has no nominal, so the middle of its limits (5.5) is used; 6.2 is out of tolerance.
    const bad = await measure({ characteristic: "DIM-2", actual: 6.2, note: "burr on the edge" });
    assert.equal(bad.body.conforming, false);
    assert.ok(Math.abs(bad.body.deviation - 0.7) < 1e-9);
    assert.equal(bad.body.nominal, 5.5);
    const done = await api("designer", "POST", `/executions/${ex.id}/end`, { accepted: 3, complete: true });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.nonconforming_measurements, 1);
    assert.equal(done.body.non_conformance_suggested, true);
    assert.equal((await measure({ characteristic: "DIM-1", actual: 10 })).status, 409); // ended
    assert.equal((await api("designer", "GET", `/executions/${ex.id}/measurements`)).body.total, 2);
    const all = (await api("designer", "GET", `/work-orders/${wo.id}/operations/OP10/measurements`)).body;
    assert.deepEqual([all.total, all.nonconforming, all.unmeasured_mandatory], [2, 1, []]);
  });

  test("an inspection report is numbered, complete and immutable", async () => {
    // A work order whose mandatory characteristic is unmeasured cannot be reported.
    const other = await order("PP-QA@1", 1);
    const refused = await api("designer", "POST", `/work-orders/${other.id}/operations/OP10/quality-book`);
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.deepEqual(refused.body.details.unmeasured, ["DIM-1", "DIM-2"]);
    // An operation with nothing to measure has nothing to report.
    const plain = await order("PP-QB", 1);
    assert.equal((await api("designer", "POST", `/work-orders/${plain.id}/operations/OP10/quality-book`)).status, 422);
    assert.equal((await api("nobody", "POST", `/work-orders/${wo.id}/operations/OP10/quality-book`)).status, 403);

    const made = await api("designer", "POST", `/work-orders/${wo.id}/operations/OP10/quality-book`);
    assert.equal(made.status, 201, JSON.stringify(made.body));
    report = made.body;
    assert.match(report.number, /^INS-REP-\d{6}$/);
    assert.equal(report.conforming, false);
    assert.equal(report.report.work_order, wo.number);
    assert.equal(report.report.quantity, 3);
    assert.equal(report.report.stage.operation, "OP10");
    assert.deepEqual(report.report.summary, { characteristics: 3, measurements: 2, nonconforming: 1 });
    assert.deepEqual(report.report.characteristics.map((c) => [c.ref, c.measurements.length]), [["DIM-1", 1], ["DIM-2", 1], ["DIM-3", 0]]);
    assert.equal(report.report.characteristics[1].measurements[0].conforming, false);
    // A second report is a new number; the first stays as issued.
    const second = await api("designer", "POST", `/work-orders/${wo.id}/operations/OP10/quality-book`);
    assert.notEqual(second.body.number, report.number);
    assert.equal((await api("designer", "GET", `/quality-books/${report.number}`)).body.report.summary.measurements, 2);
    assert.equal((await api("designer", "GET", `/quality-books?work_order=${wo.number}`)).body.total, 2);
    assert.equal((await api("designer", "PATCH", `/quality-books/${report.number}`, { conforming: true })).status, 404); // no way to change it
    assert.equal((await api("designer", "GET", "/quality-books/INS-REP-999999")).status, 404);
    assert.equal((await api("nobody", "GET", "/quality-books")).status, 403);
  });
});
