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

describe("MES core: work orders", () => {
  let h;
  const base = "/api/v1/mes-core";
  const api = (who, method, path, body) => h.api(who, method, `${base}${path}`, body);
  const order = (who, body) => api(who, "POST", "/work-orders", body);
  let cell, line;

  // A released plan PP-1 (two operations: 30 + 4/unit at the cell, 0 + 2/unit at the line).
  const releasedPlan = async (code) => {
    const p = (await api("designer", "POST", "/process-plans", { code, name: `Plan ${code}` })).body;
    await api("designer", "POST", `/process-plans/${p.id}/operations`, { name: "Turn", node_id: cell.id, setup_minutes: 30, run_minutes_per_unit: 4 });
    await api("designer", "POST", `/process-plans/${p.id}/operations`, { name: "Finish", node_id: line.id, run_minutes_per_unit: 2 });
    const released = await api("designer", "POST", `/process-plans/${p.id}/release`);
    assert.equal(released.status, 200, JSON.stringify(released.body));
    return released.body;
  };

  before(async () => {
    h = await startAccessHarness({ prefix: "meswo", grants: GRANTS });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    const site = (await api("englead", "POST", "/factory/nodes", { node_type: "SITE", code: "PLANT", name: "Plant" })).body;
    const area = (await api("englead", "POST", "/factory/nodes", { node_type: "AREA", code: "HALL", name: "Hall", parent_id: site.id, organization_id: h.DESIGN })).body;
    line = (await api("designer", "POST", "/factory/nodes", { node_type: "LINE", code: "L1", name: "Line 1", parent_id: area.id })).body;
    cell = (await api("designer", "POST", "/factory/nodes", { node_type: "CELL", code: "C1", name: "Cell 1", parent_id: line.id })).body;
    assert.ok(cell.id && line.id);
  });
  after(() => h?.close());

  let plan1;
  let wo;
  test("a work order is created in draft from a released plan, with an operation row per plan operation", async () => {
    plan1 = await releasedPlan("PP-1");
    const res = await order("designer", { plan: "PP-1", quantity: 10, due_date: "2027-03-15", priority: 2, reference: "SO-77", description: "First lot" });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    wo = res.body;
    assert.match(wo.number, /^WO-\d{6}$/);
    assert.equal(wo.status, "DRAFT");
    assert.equal(wo.quantity, 10);
    assert.equal(wo.uom, "EA");
    assert.equal(wo.priority, 2);
    assert.equal(wo.due_date, "2027-03-15");
    assert.equal(wo.organization_id, h.DESIGN); // the plan's department
    assert.equal(wo.plan_id, plan1.id);
    assert.equal(wo.name, "Plan PP-1");

    const detail = await api("designer", "GET", `/work-orders/${wo.number}`);
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    assert.deepEqual(detail.body.operations.map((o) => [o.sequence, o.code, o.status, o.planned_minutes]), [[10, "OP10", "PENDING", 70], [20, "OP20", "PENDING", 20]]);
    assert.equal(detail.body.operations[0].node_id, cell.id);
    assert.equal(detail.body.totals.planned_minutes, 90);
    assert.equal(detail.body.plan.code, "PP-1");
    assert.equal(detail.body.plan.revision, 1);
  });

  test("numbers run on, and a number can be given", async () => {
    const second = await order("designer", { plan: String(plan1.id), quantity: 1 });
    assert.equal(second.status, 201, JSON.stringify(second.body));
    assert.equal(Number(second.body.number.slice(3)), Number(wo.number.slice(3)) + 1);
    const given = await order("designer", { plan: "PP-1@1", quantity: 1, number: "wo-ext-9" });
    assert.equal(given.body.number, "WO-EXT-9");
    const dup = await order("designer", { plan: "PP-1", quantity: 1, number: "WO-EXT-9" });
    assert.equal(dup.status, 409, JSON.stringify(dup.body));
    assert.equal(dup.body.code, "MES_WORK_ORDER_CONFLICT");
  });

  test("input and plan rules", async () => {
    const make = (body) => order("designer", { plan: "PP-1", quantity: 1, ...body });
    assert.equal((await order("designer", { quantity: 1 })).status, 422); // no plan
    assert.equal((await make({ quantity: 0 })).status, 422);
    assert.equal((await make({ quantity: -3 })).status, 422);
    assert.equal((await make({ quantity: "many" })).status, 422);
    assert.equal((await make({ priority: 0 })).status, 422);
    assert.equal((await make({ priority: 6 })).status, 422);
    assert.equal((await make({ due_date: "2027-02-30" })).status, 422);
    assert.equal((await make({ number: "bad number!" })).status, 422);
    assert.equal((await make({ plan: "NOPE" })).status, 404);
    const draftPlan = (await api("designer", "POST", "/process-plans", { code: "PP-DRAFT", name: "Draft" })).body;
    const notReleased = await make({ plan: String(draftPlan.id) });
    assert.equal(notReleased.status, 422, JSON.stringify(notReleased.body));
    assert.equal(notReleased.body.code, "MES_INVALID_WORK_ORDER");
    // A plan without operations cannot be released at all, so such an order cannot exist; an order for it fails earlier.
  });

  test("a draft is changed freely; quantity changes recompute the planned minutes", async () => {
    const changed = await api("designer", "PATCH", `/work-orders/${wo.id}`, { quantity: 20, priority: 1, name: "Lot A", due_date: "2027-04-01" });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    assert.equal(changed.body.quantity, 20);
    assert.equal(changed.body.priority, 1);
    assert.equal(changed.body.name, "Lot A");
    const detail = (await api("designer", "GET", `/work-orders/${wo.id}`)).body;
    assert.deepEqual(detail.operations.map((o) => o.planned_minutes), [110, 40]); // 30 + 4*20, 0 + 2*20
    assert.equal(detail.totals.planned_minutes, 150);
    assert.equal((await api("designer", "PATCH", `/work-orders/${wo.id}`, { plan: "PP-2" })).status, 422);
    assert.equal((await api("designer", "PATCH", `/work-orders/${wo.id}`, { number: "WO-999999" })).status, 422);
    assert.equal((await api("designer", "PATCH", `/work-orders/${wo.id}`, { quantity: 0 })).status, 422);
  });

  test("release hands the order to the floor; then only priority, due date, description and reference change", async () => {
    const released = await api("designer", "POST", `/work-orders/${wo.id}/release`);
    assert.equal(released.status, 200, JSON.stringify(released.body));
    assert.equal(released.body.status, "RELEASED");
    assert.equal(released.body.released_by, h.people.designer.id);
    assert.ok(released.body.released_at);
    assert.equal((await api("designer", "POST", `/work-orders/${wo.id}/release`)).status, 409);

    const ok = await api("designer", "PATCH", `/work-orders/${wo.id}`, { priority: 4, due_date: "2027-05-01", description: "Moved out" });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.priority, 4);
    const quantity = await api("designer", "PATCH", `/work-orders/${wo.id}`, { quantity: 5 });
    assert.equal(quantity.status, 409, JSON.stringify(quantity.body));
    assert.equal(quantity.body.code, "MES_WORK_ORDER_STATE");
    assert.equal((await api("designer", "DELETE", `/work-orders/${wo.id}`)).status, 409); // cancel a released order, do not delete it
  });

  test("the order keeps its plan revision when the plan is revised", async () => {
    const revised = await api("designer", "POST", "/process-plans/PP-1/revise");
    assert.equal(revised.status, 201, JSON.stringify(revised.body));
    await api("designer", "PATCH", `/process-plans/${revised.body.id}/operations/OP10`, { name: "Turn v2" });
    assert.equal((await api("designer", "POST", `/process-plans/${revised.body.id}/release`)).status, 200);
    const detail = (await api("designer", "GET", `/work-orders/${wo.id}`)).body;
    assert.equal(detail.plan.revision, 1);
    assert.equal(detail.plan.status, "SUPERSEDED");
    assert.equal(detail.operations[0].name, "Turn");
    // New orders against the code use the new revision; the superseded one is refused.
    const latest = await order("designer", { plan: "PP-1", quantity: 1 });
    assert.equal(latest.status, 201, JSON.stringify(latest.body));
    assert.equal((await api("designer", "GET", `/work-orders/${latest.body.id}`)).body.plan.revision, 2);
    const old = await order("designer", { plan: "PP-1@1", quantity: 1 });
    assert.equal(old.status, 422, JSON.stringify(old.body));
  });

  test("a draft order can still be released after its plan was superseded, but not after it was made obsolete", async () => {
    const draft = (await order("designer", { plan: "PP-1", quantity: 2 })).body; // revision 2
    assert.equal((await api("designer", "POST", "/process-plans/PP-1@2/obsolete")).status, 200);
    const blocked = await api("designer", "POST", `/work-orders/${draft.id}/release`);
    assert.equal(blocked.status, 422, JSON.stringify(blocked.body));
    const superseded = await releasedPlan("PP-S");
    const o = (await order("designer", { plan: "PP-S", quantity: 1 })).body;
    assert.equal((await api("designer", "POST", "/process-plans/PP-S/revise")).status, 201);
    const rev2 = (await api("designer", "GET", "/process-plans/PP-S@2")).body;
    await api("designer", "POST", `/process-plans/${rev2.id}/release`);
    assert.equal((await api("designer", "GET", `/process-plans/${superseded.id}`)).body.status, "SUPERSEDED");
    assert.equal((await api("designer", "POST", `/work-orders/${o.id}/release`)).status, 200);
  });

  test("an order is cancelled with a reason; a cancelled order is final", async () => {
    assert.equal((await api("designer", "POST", `/work-orders/${wo.id}/cancel`, {})).status, 422);
    assert.equal((await api("designer", "POST", `/work-orders/${wo.id}/cancel`, { reason: "x" })).status, 422);
    const cancelled = await api("designer", "POST", `/work-orders/${wo.id}/cancel`, { reason: "Customer withdrew the order" });
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    assert.equal(cancelled.body.status, "CANCELLED");
    assert.equal(cancelled.body.cancel_reason, "Customer withdrew the order");
    assert.equal((await api("designer", "PATCH", `/work-orders/${wo.id}`, { priority: 1 })).status, 409);
    assert.equal((await api("designer", "POST", `/work-orders/${wo.id}/release`)).status, 409);
    assert.equal((await api("designer", "POST", `/work-orders/${wo.id}/cancel`, { reason: "again" })).status, 409);
  });

  test("list filters and order: earliest due first, urgent first, undated last", async () => {
    const a = (await order("designer", { plan: "PP-S", quantity: 1, due_date: "2027-01-10", priority: 3, name: "A" })).body;
    const b = (await order("designer", { plan: "PP-S", quantity: 1, due_date: "2027-01-10", priority: 1, name: "B" })).body;
    const c = (await order("designer", { plan: "PP-S", quantity: 1, name: "C-undated", reference: "ZZ-REF" })).body;
    const d = (await order("designer", { plan: "PP-S", quantity: 1, due_date: "2026-12-20", name: "D" })).body;
    const listed = await api("designer", "GET", "/work-orders?q=&status=DRAFT&due_after=2026-12-01");
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    const ids = listed.body.items.map((x) => x.id);
    assert.ok(ids.indexOf(d.id) < ids.indexOf(b.id) && ids.indexOf(b.id) < ids.indexOf(a.id), "due date, then priority");
    const all = (await api("designer", "GET", "/work-orders?pageSize=500")).body.items.map((x) => x.id);
    assert.ok(all.indexOf(c.id) > all.indexOf(a.id), "undated orders come last");
    assert.deepEqual((await api("designer", "GET", "/work-orders?q=zz-ref")).body.items.map((x) => x.id), [c.id]);
    assert.ok((await api("designer", "GET", "/work-orders?due_before=2026-12-31")).body.items.every((x) => x.due_date && x.due_date <= "2026-12-31"));
    assert.ok((await api("designer", "GET", "/work-orders?status=CANCELLED")).body.items.every((x) => x.status === "CANCELLED"));
    assert.ok((await api("designer", "GET", "/work-orders?priority=1")).body.items.every((x) => x.priority === 1));
    assert.equal((await api("designer", "GET", "/work-orders?status=BOGUS")).status, 422);
    assert.equal((await api("designer", "GET", `/work-orders?plan_id=${plan1.id}`)).body.items.every((x) => x.plan_id === plan1.id), true);
  });

  test("a draft order is deleted with its operation rows; a work centre or plan used by an order cannot be deleted", async () => {
    const draft = (await order("designer", { plan: "PP-S", quantity: 1, name: "to delete" })).body;
    assert.equal((await api("designer", "DELETE", `/work-orders/${draft.id}`)).status, 200);
    assert.equal((await api("designer", "GET", `/work-orders/${draft.id}`)).status, 404);
    const node = await api("designer", "DELETE", `/factory/nodes/${cell.id}`);
    assert.equal(node.status, 409, JSON.stringify(node.body));
    assert.equal((await api("designer", "DELETE", `/process-plans/${plan1.id}`)).status, 409); // released plan anyway
  });

  test("work orders follow the department rules", async () => {
    assert.equal((await api("mfg", "GET", "/work-orders")).body.total, 0);
    assert.equal((await api("mfg", "GET", `/work-orders/${wo.id}`)).status, 404);
    assert.equal((await api("mfg", "PATCH", `/work-orders/${wo.id}`, { priority: 1 })).status, 404);
    assert.equal((await api("mfg", "POST", `/work-orders/${wo.id}/cancel`, { reason: "hijack" })).status, 404);
    assert.equal((await order("mfg", { plan: "PP-S", quantity: 1 })).status, 404); // the plan is another department's
    assert.equal((await order("nobody", { plan: "PP-S", quantity: 1 })).status, 403);
    assert.ok((await api("englead", "GET", "/work-orders")).body.total >= 5); // the parent department sees what is below it
    const handed = await order("englead", { plan: "PP-S", quantity: 1, organization_id: h.MFG });
    assert.equal(handed.status, 403, JSON.stringify(handed.body)); // englead holds the role in ENG, which does not cover MFG
  });
});
