process.env.FILE_STORAGE_PROVIDER = "memory";

// Releasing a planned order: a real work order in MES or a real requisition in Procurement, exactly once.
import { describe, test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { queryAll, queryOne, run } from "../db.js";
import { createDemand } from "../services/advanced-planning/demand.js";
import { saveParams } from "../services/advanced-planning/params.js";
import { createPlanRun, getPlannedOrder, updatePlannedOrder } from "../services/advanced-planning/planned-orders.js";
import { releasePlannedOrder } from "../services/advanced-planning/release.js";
import { startAccessHarness } from "./access-harness.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = { "iam.advanced-planning.overview": ["read"], "iam.advanced-planning.demand": ALL, "iam.advanced-planning.parameters": ALL, "iam.advanced-planning.runs": ALL, "iam.advanced-planning.release": ["execute"], "iam.mes-core.overview": ["read"], "iam.pdm.items": ["read"] };
const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

describe("Advanced Planning: release", () => {
  let h; let planId;
  const actor = () => ({ id: h.people.designer.id, username: "designer" });
  const demand = (item, quantity, due, extra = {}) => createDemand(h.db, h.tenant, { item, quantity, due_date: due, ...extra }, actor(), null);
  const planned = async (item, quantity, due) => { await demand(item, quantity, due); return (await createPlanRun(h.db, h.tenant, { name: "Plan" }, actor(), null)).orders.find((o) => o.item === item); };
  const release = (ref) => releasePlannedOrder(h.db, h.tenant, ref, actor(), null);
  const count = (sql) => Number(queryOne(h.db, sql, [h.tenant]).c);
  const woCount = () => count("SELECT COUNT(*) AS c FROM mes_work_orders WHERE tenant_id = ?");
  const released = () => queryAll(h.db, "SELECT 1 FROM audit_logs WHERE action = 'advanced_planning.plan.release'").length;
  const reset = () => { for (const t of ["ap_planned_orders", "ap_runs", "ap_demand", "ap_counters"]) run(h.db, `DELETE FROM ${t} WHERE tenant_id = ?`, [h.tenant]); };
  before(async () => {
    h = await startAccessHarness({ prefix: "aprel", grants: GRANTS });
    for (const m of ["mes_core", "procurement", "advanced_planning"]) assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/${m}`, { enabled: true, source: "contract" })).status, 200);
    for (const n of ["RL-MAKE", "RL-BUY", "RL-DRAFT"]) run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, ?, ?, 'PART', 'RELEASED')", [h.tenant, h.DESIGN, n, `Name ${n}`]);
    planId = Number(run(h.db, "INSERT INTO mes_process_plans (tenant_id, organization_id, code, revision, name, status) VALUES (?, ?, 'PP-RL', 1, 'Route', 'RELEASED')", [h.tenant, h.DESIGN]).lastInsertId);
    run(h.db, "INSERT INTO mes_operations (tenant_id, plan_id, sequence, code, name, setup_minutes, run_minutes_per_unit) VALUES (?, ?, 10, 'OP10', 'Cut', 10, 1)", [h.tenant, planId]);
    const draft = Number(run(h.db, "INSERT INTO mes_process_plans (tenant_id, organization_id, code, revision, name, status) VALUES (?, ?, 'PP-DRAFT', 1, 'Draft route', 'DRAFT')", [h.tenant, h.DESIGN]).lastInsertId);
    run(h.db, "INSERT INTO mes_operations (tenant_id, plan_id, sequence, code, name, setup_minutes, run_minutes_per_unit) VALUES (?, ?, 10, 'OP10', 'Cut', 10, 1)", [h.tenant, draft]);
    await saveParams(h.db, h.tenant, "RL-MAKE", { supply: "MAKE", make_plan_code: "PP-RL" }, actor(), null);
    await saveParams(h.db, h.tenant, "RL-BUY", { supply: "BUY" }, actor(), null);
  });
  after(() => h?.close());
  beforeEach(() => reset());

  test("a make order becomes a work order that carries the demand reference, and records its number", async () => {
    const o = await planned("RL-MAKE", 20, day(30));
    const r = await release(o.number);
    assert.equal(r.created.kind, "WORK_ORDER");
    const wo = queryOne(h.db, "SELECT * FROM mes_work_orders WHERE tenant_id = ? AND number = ?", [h.tenant, r.created.number]);
    assert.deepEqual([Number(wo.quantity), wo.due_date, Number(wo.plan_id)], [20, day(30), planId]);
    assert.match(wo.reference, new RegExp(o.pegging[0].number));
    const after = await getPlannedOrder(h.db, h.tenant, o.number);
    assert.deepEqual([after.status, after.released_ref], ["RELEASED", r.created.number]);
  });

  test("a buy order becomes a requisition from planning with the planned number as its source", async () => {
    const o = await planned("RL-BUY", 7, day(30));
    const r = await release(o.number);
    assert.equal(r.created.kind, "REQUISITION");
    const req = queryOne(h.db, "SELECT * FROM proc_requisitions WHERE tenant_id = ? AND number = ?", [h.tenant, r.created.number]);
    assert.deepEqual([req.source_kind, req.source_ref, req.need_by], ["PLANNING", o.number, day(30)]);
    assert.equal(Number(queryOne(h.db, "SELECT quantity FROM proc_requisition_lines WHERE requisition_id = ?", [req.id]).quantity), 7);
  });

  test("an order cannot be released twice, not even at the same moment", async () => {
    const o = await planned("RL-MAKE", 5, day(30));
    const before = woCount();
    const both = await Promise.allSettled([release(o.number), release(o.number)]);
    assert.deepEqual(both.map((x) => x.status).sort(), ["fulfilled", "rejected"]);
    assert.equal(both.find((x) => x.status === "rejected").reason.status, 409);
    assert.equal(woCount(), before + 1);
    await assert.rejects(() => release(o.number), (e) => e.status === 409);
  });

  test("a make order whose route is not released stays unreleased and says why", async () => {
    const o = await planned("RL-MAKE", 5, day(30));
    const before = woCount();
    run(h.db, "UPDATE ap_planned_orders SET plan_code = 'PP-DRAFT' WHERE id = ?", [o.id]);
    await assert.rejects(() => release(o.number), (e) => e.status === 422 && /released process plan/.test(e.message));
    assert.equal((await getPlannedOrder(h.db, h.tenant, o.number)).status, "PROPOSED");
    assert.equal(woCount(), before);
    run(h.db, "UPDATE ap_planned_orders SET plan_code = '' WHERE id = ?", [o.id]);
    await assert.rejects(() => release(o.number), (e) => e.status === 422 && /make route/.test(e.message));
  });

  test("a buy order is refused without Procurement, and a cancelled order is refused", async () => {
    const o = await planned("RL-BUY", 7, day(30));
    const audited = released();
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/procurement`, { enabled: false, source: "contract" })).status, 200);
    await assert.rejects(() => release(o.number), (e) => e.status === 409 && /Procurement/.test(e.message));
    assert.equal((await getPlannedOrder(h.db, h.tenant, o.number)).status, "PROPOSED");
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/procurement`, { enabled: true, source: "contract" })).status, 200);
    run(h.db, "UPDATE ap_planned_orders SET status = 'CANCELLED' WHERE id = ?", [o.id]);
    await assert.rejects(() => release(o.number), (e) => e.status === 409);
    assert.equal(released(), audited, "nothing released, nothing audited");
  });

  test("a firm order can be released, and the release is audited", async () => {
    const o = await planned("RL-MAKE", 5, day(30));
    await updatePlannedOrder(h.db, h.tenant, o.number, { status: "FIRM" }, actor(), null);
    const audited = released();
    await release(o.number);
    assert.equal(released(), audited + 1);
  });
});
