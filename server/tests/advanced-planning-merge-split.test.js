process.env.FILE_STORAGE_PROVIDER = "memory";

// Reviewing planned orders: merge, split, and the capacity warning on make orders.
import { describe, test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { run } from "../db.js";
import { createDemand } from "../services/advanced-planning/demand.js";
import { saveParams } from "../services/advanced-planning/params.js";
import { cancelPlannedOrder, createPlanRun, getPlannedOrder, mergePlannedOrders, splitPlannedOrder, updatePlannedOrder } from "../services/advanced-planning/planned-orders.js";
import { startAccessHarness } from "./access-harness.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = { "iam.advanced-planning.overview": ["read"], "iam.advanced-planning.demand": ALL, "iam.advanced-planning.parameters": ALL, "iam.advanced-planning.runs": ALL, "iam.mes-core.overview": ["read"], "iam.mes-core.factory": ALL, "iam.mes-core.resources": ALL, "iam.pdm.items": ["read"] };
const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
// A Wednesday at least n days ahead, plus `extra` days: two demands on midweek(30) and midweek(30, 1) are always in the same planning week (weeks start on
// Monday), whatever day the test runs. day(30) and day(31) fall in two weeks whenever day(31) is a Monday, which happens every Friday.
const midweek = (n, extra = 0) => {
  let t = Date.now() + n * 86400000;
  while (new Date(t).getUTCDay() !== 3) t += 86400000;
  return new Date(t + extra * 86400000).toISOString().slice(0, 10);
};

describe("Advanced Planning: merge, split and capacity warnings", () => {
  let h;
  const base = "/api/v1/mes-core";
  const actor = () => ({ id: h.people.designer.id, username: "designer" });
  const demand = (item, quantity, due) => createDemand(h.db, h.tenant, { item, quantity, due_date: due }, actor(), null);
  const plan = async () => (await createPlanRun(h.db, h.tenant, { name: "Plan" }, actor(), null)).orders;
  const reset = () => { for (const t of ["ap_planned_orders", "ap_runs", "ap_demand", "ap_counters"]) run(h.db, `DELETE FROM ${t} WHERE tenant_id = ?`, [h.tenant]); };
  const overloaded = (o) => o.warnings.some((w) => /would be overloaded in the week of/.test(w));
  before(async () => {
    h = await startAccessHarness({ prefix: "apms", grants: GRANTS });
    for (const m of ["mes_core", "advanced_planning"]) assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/${m}`, { enabled: true, source: "contract" })).status, 200);
    const site = (await h.api("englead", "POST", `${base}/factory/nodes`, { node_type: "SITE", code: "MS-SITE", name: "Site" })).body;
    const area = (await h.api("englead", "POST", `${base}/factory/nodes`, { node_type: "AREA", code: "MS-HALL", name: "Hall", parent_id: site.id, organization_id: h.DESIGN })).body;
    const cell = (await h.api("designer", "POST", `${base}/factory/nodes`, { node_type: "CELL", code: "MS-C1", name: "Cell one", parent_id: area.id })).body;
    assert.equal((await h.api("designer", "POST", `${base}/factory/nodes/${cell.id}/shifts`, { code: "DAY", name: "Day", weekdays: "1,2,3,4,5", start_time: "08:00", end_time: "16:00" })).status, 201);
    assert.equal((await h.api("designer", "POST", `${base}/resources`, { code: "MS-M1", name: "M1", resource_type: "MACHINE", node_id: cell.id })).status, 201);
    for (const n of ["MS-A", "MS-B", "MS-C", "MS-D"]) run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, ?, ?, 'PART', 'RELEASED')", [h.tenant, h.DESIGN, n, `Name ${n}`]);
    const plan = Number(run(h.db, "INSERT INTO mes_process_plans (tenant_id, organization_id, code, revision, name, status) VALUES (?, ?, 'PP-MS', 1, 'Route', 'RELEASED')", [h.tenant, h.DESIGN]).lastInsertId);
    run(h.db, "INSERT INTO mes_operations (tenant_id, plan_id, sequence, code, name, node_id, setup_minutes, run_minutes_per_unit) VALUES (?, ?, 10, 'OP10', 'Cut', ?, 30, 10)", [h.tenant, plan, cell.id]);
    await saveParams(h.db, h.tenant, "MS-A", { supply: "BUY" }, actor(), null);
    await saveParams(h.db, h.tenant, "MS-B", { supply: "MAKE", make_plan_code: "PP-MS" }, actor(), null);
    await saveParams(h.db, h.tenant, "MS-C", { supply: "BUY" }, actor(), null);
    await saveParams(h.db, h.tenant, "MS-D", { supply: "MAKE", make_plan_code: "PP-MS" }, actor(), null);
  });
  after(() => h?.close());
  beforeEach(() => reset());

  test("a make order that would overload its work centre in its week is warned, and the warning follows its quantity", async () => {
    await demand("MS-B", 300, day(40)); // 30 + 10 x 300 = 3030 minutes against about 2400 a week
    const big = (await plan())[0];
    assert.equal(overloaded(big), true, JSON.stringify(big.warnings));
    assert.match(big.warnings.find((w) => /overloaded/.test(w)), /MS-C1 would be overloaded in the week of \d{4}-\d{2}-\d{2} \(3030 of \d+ minutes\)/);
    assert.equal(overloaded(await updatePlannedOrder(h.db, h.tenant, big.number, { quantity: 100 }, actor(), null)), false);
    assert.equal(overloaded(await updatePlannedOrder(h.db, h.tenant, big.number, { quantity: 300 }, actor(), null)), true);
  });

  test("a make order with room, and a buy order, have no capacity warning", async () => {
    await demand("MS-B", 100, day(40));
    await demand("MS-A", 100000, day(40));
    for (const o of await plan()) assert.equal(overloaded(o), false, o.item);
  });

  test("merging orders of one item adds the quantities, keeps the earliest dates and the pegging, and cancels the others", async () => {
    const d = [await demand("MS-A", 10, day(30)), await demand("MS-A", 20, day(45)), await demand("MS-A", 30, day(60))];
    const orders = await plan();
    assert.equal(orders.length, 3);
    const m = await mergePlannedOrders(h.db, h.tenant, orders.map((o) => o.number), actor(), null);
    assert.deepEqual([m.number, m.quantity, m.due_date, m.status], [orders[0].number, 60, day(30), "PROPOSED"]);
    assert.deepEqual(m.pegging.map((p) => [p.number, p.quantity]), d.map((x, i) => [x.number, [10, 20, 30][i]]));
    for (const o of orders.slice(1)) {
      const gone = await getPlannedOrder(h.db, h.tenant, o.number);
      assert.deepEqual([gone.status, gone.notes.includes(`merged into ${m.number}`)], ["CANCELLED", true]);
    }
  });

  test("merging refuses one order, different items, and orders that are not open", async () => {
    await demand("MS-A", 10, day(30));
    await demand("MS-C", 10, day(30));
    await demand("MS-A", 5, day(60));
    const all = await plan();
    const a1 = all.find((o) => o.item === "MS-A" && o.due_date === day(30));
    const a2 = all.find((o) => o.item === "MS-A" && o.due_date === day(60));
    const c1 = all.find((o) => o.item === "MS-C");
    const refuse = (refs, status, re) => assert.rejects(() => mergePlannedOrders(h.db, h.tenant, refs, actor(), null), (e) => e.status === status && re.test(e.message));
    await refuse([a1.number], 422, /at least two/);
    await refuse([a1.number, c1.number], 422, /same item/);
    await refuse([a1.number, a1.number], 422, /at least two/);
    run(h.db, "UPDATE ap_planned_orders SET status = 'RELEASED' WHERE id = ?", [a2.id]);
    await refuse([a1.number, a2.number], 409, /released/);
  });

  test("splitting divides the quantity and the pegging in proportion and keeps the totals", async () => {
    const d1 = await demand("MS-A", 60, midweek(30));
    const d2 = await demand("MS-A", 40, midweek(30, 1));
    const order = (await plan())[0];
    assert.equal(order.quantity, 100);
    const { original, created } = await splitPlannedOrder(h.db, h.tenant, order.number, { quantity: 30 }, actor(), null);
    assert.deepEqual([original.quantity, created.quantity, created.status, original.status], [70, 30, "PROPOSED", "PROPOSED"]);
    assert.deepEqual(created.pegging.map((p) => [p.number, p.quantity]), [[d1.number, 18], [d2.number, 12]]);
    assert.deepEqual(original.pegging.map((p) => [p.number, p.quantity]), [[d1.number, 42], [d2.number, 28]]);
    assert.deepEqual([created.due_date, created.run_id], [original.due_date, original.run_id]);
    assert.match(created.notes, new RegExp(`split from ${order.number}`));
    for (const q of [0, 70.0001 + 30, 100, -5, "x"]) await assert.rejects(() => splitPlannedOrder(h.db, h.tenant, order.number, { quantity: q }, actor(), null), (e) => e.status === 422, String(q));
  });

  test("when one order changes, the capacity warnings of the others in the same week are recomputed", async () => {
    await demand("MS-B", 150, day(40)); // 30 + 10 x 150 = 1530 minutes each, 3060 together against about 2400 a week
    await demand("MS-D", 150, day(40));
    const both = await plan();
    assert.ok(both.every(overloaded), "together they overload the cell");
    const [first, second] = both;
    await cancelPlannedOrder(h.db, h.tenant, second.number, actor(), null);
    assert.equal(overloaded(await getPlannedOrder(h.db, h.tenant, first.number)), false, "alone the first fits again");
  });

  test("orders more than 400 days apart still get their capacity warnings", async () => {
    await demand("MS-B", 300, day(40));
    await demand("MS-B", 300, day(600));
    const orders = await plan();
    assert.equal(orders.length, 2);
    assert.ok(orders.every(overloaded), JSON.stringify(orders.map((o) => o.warnings)));
  });
});
