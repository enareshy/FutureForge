process.env.FILE_STORAGE_PROVIDER = "memory";

// Planning runs and planned orders over the real records: propose, supersede, firm, edit, cancel.
import { describe, test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { queryAll, run } from "../db.js";
import { runCoverage } from "../services/advanced-planning/coverage-data.js";
import { createDemand } from "../services/advanced-planning/demand.js";
import { saveParams } from "../services/advanced-planning/params.js";
import { cancelPlannedOrder, createPlanRun, getPlannedOrder, listPlannedOrders, updatePlannedOrder } from "../services/advanced-planning/planned-orders.js";
import { startAccessHarness } from "./access-harness.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = { "iam.advanced-planning.overview": ["read"], "iam.advanced-planning.demand": ALL, "iam.advanced-planning.parameters": ALL, "iam.advanced-planning.runs": ALL, "iam.mes-core.overview": ["read"], "iam.pdm.items": ["read"] };
const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

describe("Advanced Planning: planning runs and planned orders", () => {
  let h;
  const actor = () => ({ id: h.people.designer.id, username: "designer" });
  const demand = (item, quantity, due, extra = {}) => createDemand(h.db, h.tenant, { item, quantity, due_date: due, ...extra }, actor(), null);
  const plan = (body = {}) => createPlanRun(h.db, h.tenant, { name: "Plan", ...body }, actor(), null);
  const reset = () => { for (const t of ["ap_planned_orders", "ap_runs", "ap_demand", "ap_counters"]) run(h.db, `DELETE FROM ${t} WHERE tenant_id = ?`, [h.tenant]); };
  before(async () => {
    h = await startAccessHarness({ prefix: "appln", grants: GRANTS });
    for (const m of ["mes_core", "advanced_planning"]) assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/${m}`, { enabled: true, source: "contract" })).status, 200);
    for (const n of ["PL-A", "PL-B"]) run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, ?, ?, 'PART', 'RELEASED')", [h.tenant, h.DESIGN, n, `Name ${n}`]);
    run(h.db, "INSERT INTO mes_process_plans (tenant_id, organization_id, code, revision, name, status) VALUES (?, ?, 'PP-PLB', 1, 'Route', 'RELEASED')", [h.tenant, h.DESIGN]);
    await saveParams(h.db, h.tenant, "PL-A", { supply: "BUY", lead_time_days: 3 }, actor(), null);
    await saveParams(h.db, h.tenant, "PL-B", { supply: "MAKE", make_plan_code: "PP-PLB", lead_time_days: 5, min_lot: 25 }, actor(), null);
  });
  after(() => h?.close());
  beforeEach(() => reset());

  test("a run proposes a planned order per short item, pegged to the demand it serves", async () => {
    const a = await demand("PL-A", 10, day(30));
    const b = await demand("PL-B", 20, day(40));
    const r = await plan();
    assert.deepEqual([r.run.kind, r.run.status, r.run.kpis.orders], ["MRP", "PROPOSED", 2]);
    const byItem = Object.fromEntries(r.orders.map((o) => [o.item, o]));
    assert.deepEqual([byItem["PL-A"].kind, byItem["PL-A"].quantity, byItem["PL-A"].status, byItem["PL-A"].due_date, byItem["PL-A"].start_date], ["BUY", 10, "PROPOSED", day(30), day(27)]);
    assert.deepEqual([byItem["PL-B"].kind, byItem["PL-B"].quantity, byItem["PL-B"].plan_code], ["MAKE", 25, "PP-PLB"]);
    assert.deepEqual(byItem["PL-A"].pegging, [{ demand_id: a.id, forecast_id: null, number: a.number, quantity: 10, kind: "DEMAND" }]);
    assert.equal(byItem["PL-B"].pegging[0].number, b.number);
    assert.deepEqual(r.orders.map((o) => o.number).sort(), ["PL-000001", "PL-000002"]);
    assert.equal((await listPlannedOrders(h.db, h.tenant, {})).total, 2);
  });

  test("a run with nothing short still makes a run, with no orders", async () => {
    const r = await plan();
    assert.deepEqual([r.orders.length, r.run.kpis.orders], [0, 0]);
  });

  test("a new run replaces proposed orders, keeps firm ones, and a firm order counts as supply", async () => {
    await demand("PL-A", 10, day(30));
    await demand("PL-B", 20, day(40));
    const first = await plan({ name: "First" });
    const a1 = first.orders.find((o) => o.item === "PL-A");
    const b1 = first.orders.find((o) => o.item === "PL-B");
    await updatePlannedOrder(h.db, h.tenant, a1.number, { status: "FIRM" }, actor(), null);
    const cov = await runCoverage(h.db, h.tenant, {});
    assert.equal(cov.lines.find((l) => l.item === "PL-A").status, "COVERED", "the firm order covers its demand");
    assert.equal(cov.lines.find((l) => l.item === "PL-B").status, "SHORT", "a proposed order is not supply");
    const second = await plan({ name: "Second" });
    assert.deepEqual(second.orders.map((o) => o.item), ["PL-B"], "PL-A is covered by the firm order, so only PL-B is planned again");
    assert.equal((await getPlannedOrder(h.db, h.tenant, a1.number)).status, "FIRM");
    const old = await getPlannedOrder(h.db, h.tenant, b1.number);
    assert.deepEqual([old.status, /superseded/.test(old.notes)], ["CANCELLED", true]);
  });

  test("editing validates, only proposed and firm orders can be edited, and cancelling works once", async () => {
    await demand("PL-A", 10, day(30));
    const o = (await plan()).orders[0];
    const refuse = (body, field) => assert.rejects(() => updatePlannedOrder(h.db, h.tenant, o.number, body, actor(), null), (e) => e.status === 422 && new RegExp(field).test(e.message));
    await refuse({ quantity: 0 }, "quantity");
    await refuse({ due_date: "2027-02-31" }, "due_date");
    await refuse({ start_date: day(40), due_date: day(30) }, "start_date");
    await refuse({ priority: 9 }, "priority");
    await refuse({ status: "RELEASED" }, "status");
    const edited = await updatePlannedOrder(h.db, h.tenant, o.number, { quantity: 12, notes: "checked", priority: 2 }, actor(), null);
    assert.deepEqual([edited.quantity, edited.notes, edited.priority], [12, "checked", 2]);
    assert.equal((await cancelPlannedOrder(h.db, h.tenant, o.number, actor(), null)).status, "CANCELLED");
    await assert.rejects(() => cancelPlannedOrder(h.db, h.tenant, o.number, actor(), null), (e) => e.status === 409);
    await assert.rejects(() => updatePlannedOrder(h.db, h.tenant, o.number, { quantity: 5 }, actor(), null), (e) => e.status === 409);
    run(h.db, "UPDATE ap_planned_orders SET status = 'RELEASED' WHERE tenant_id = ?", [h.tenant]);
    await assert.rejects(() => updatePlannedOrder(h.db, h.tenant, o.number, { quantity: 5 }, actor(), null), (e) => e.status === 409);
  });

  test("the list filters by status, kind, item and text, and paginates; audit entries are written", async () => {
    await demand("PL-A", 10, day(30));
    await demand("PL-B", 20, day(40));
    await plan();
    assert.equal((await listPlannedOrders(h.db, h.tenant, { kind: "MAKE" })).items.length, 1);
    assert.equal((await listPlannedOrders(h.db, h.tenant, { item: "PL-A" })).items[0].item, "PL-A");
    assert.equal((await listPlannedOrders(h.db, h.tenant, { status: "FIRM" })).total, 0);
    assert.equal((await listPlannedOrders(h.db, h.tenant, { pageSize: 1 })).items.length, 1);
    assert.equal((await listPlannedOrders(h.db, h.tenant, { q: "pl-0000" })).total, 2);
    assert.ok(queryAll(h.db, "SELECT 1 FROM audit_logs WHERE action = 'advanced_planning.plan.run'").length >= 1);
  });
});
