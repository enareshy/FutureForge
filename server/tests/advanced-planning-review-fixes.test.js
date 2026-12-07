process.env.FILE_STORAGE_PROVIDER = "memory";

// Fixes from the stage 2 review: a release cannot be undone by a late edit, a scoped run replaces only what it replans, free stock counts every line, and a
// release that created its record is never repeated.
import { describe, test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { queryAll, queryOne, run } from "../db.js";
import * as roles from "../services/roles.js";
import { createDemand } from "../services/advanced-planning/demand.js";
import { saveParams } from "../services/advanced-planning/params.js";
import { cancelPlannedOrder, createPlanRun, getPlannedOrder, listPlannedOrders, mergePlannedOrders, updatePlannedOrder } from "../services/advanced-planning/planned-orders.js";
import { releasePlannedOrder } from "../services/advanced-planning/release.js";
import { startAccessHarness } from "./access-harness.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = { "iam.advanced-planning.overview": ["read"], "iam.advanced-planning.demand": ALL, "iam.advanced-planning.parameters": ALL, "iam.advanced-planning.runs": ALL, "iam.advanced-planning.release": ["execute"], "iam.mes-core.overview": ["read"], "iam.mes-core.work-orders": [...ALL, "execute"], "iam.mes-core.plans": ["read"], "iam.pdm.items": ["read"] };
const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

describe("Advanced Planning: stage 2 review fixes", () => {
  let h; let n = 0;
  const actor = () => ({ id: h.people.designer.id, username: "designer" });
  const demand = (item, quantity, due, extra = {}) => createDemand(h.db, h.tenant, { item, quantity, due_date: due, ...extra }, actor(), null);
  const plan = (body = {}) => createPlanRun(h.db, h.tenant, { name: "Plan", ...body }, actor(), null);
  const reset = () => { for (const t of ["ap_planned_orders", "ap_runs", "ap_demand", "ap_counters"]) run(h.db, `DELETE FROM ${t} WHERE tenant_id = ?`, [h.tenant]); run(h.db, "DELETE FROM mes_stock_movements WHERE tenant_id = ?", [h.tenant]); };
  const itemId = (num) => Number(queryOne(h.db, "SELECT id FROM pdm_items WHERE tenant_id = ? AND item_number = ?", [h.tenant, num]).id);
  const stock = (num, quantity) => {
    n += 1;
    const lot = Number(run(h.db, "INSERT INTO mes_lots (tenant_id, organization_id, item_id, lot_number, source, quantity_initial, quantity_remaining, status) VALUES (?, ?, ?, ?, 'RECEIVED', ?, ?, 'AVAILABLE')", [h.tenant, h.DESIGN, itemId(num), `FX-L${n}`, quantity, quantity]).lastInsertId);
    const loc = queryOne(h.db, "SELECT id FROM mes_stock_locations WHERE tenant_id = ? LIMIT 1", [h.tenant]);
    run(h.db, "INSERT INTO mes_stock_movements (tenant_id, organization_id, item_id, lot_id, location_id, kind, quantity) VALUES (?, ?, ?, ?, ?, 'RECEIPT', ?)", [h.tenant, h.DESIGN, itemId(num), lot, loc.id, quantity]);
  };
  before(async () => {
    h = await startAccessHarness({ prefix: "apfx", grants: GRANTS });
    for (const m of ["mes_core", "procurement", "advanced_planning"]) assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/${m}`, { enabled: true, source: "contract" })).status, 200);
    for (const x of ["FX-MAKE", "FX-A", "FX-S"]) run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, ?, ?, 'PART', 'RELEASED')", [h.tenant, h.DESIGN, x, `Name ${x}`]);
    const planId = Number(run(h.db, "INSERT INTO mes_process_plans (tenant_id, organization_id, code, revision, name, status) VALUES (?, ?, 'PP-FX', 1, 'Route', 'RELEASED')", [h.tenant, h.DESIGN]).lastInsertId);
    run(h.db, "INSERT INTO mes_operations (tenant_id, plan_id, sequence, code, name, setup_minutes, run_minutes_per_unit) VALUES (?, ?, 10, 'OP10', 'Cut', 10, 1)", [h.tenant, planId]);
    run(h.db, "INSERT INTO mes_stock_locations (tenant_id, code, name) VALUES (?, 'FX-ST', 'Stores')", [h.tenant]);
    await saveParams(h.db, h.tenant, "FX-MAKE", { supply: "MAKE", make_plan_code: "PP-FX" }, actor(), null);
    await saveParams(h.db, h.tenant, "FX-A", { supply: "BUY" }, actor(), null);
    await saveParams(h.db, h.tenant, "FX-S", { supply: "BUY", safety_stock: 50 }, actor(), null);
  });
  after(() => h?.close());
  beforeEach(() => reset());

  test("a release is never undone by an edit, cancel or merge that read the order earlier", async () => {
    for (let i = 0; i < 6; i += 1) await demand("FX-MAKE", 5 + i, day(30 + i * 7));
    const orders = (await plan()).orders;
    const before = Number(queryOne(h.db, "SELECT COUNT(*) AS c FROM mes_work_orders WHERE tenant_id = ?", [h.tenant]).c);
    await Promise.allSettled(orders.flatMap((o) => [releasePlannedOrder(h.db, h.tenant, o.number, actor(), null), updatePlannedOrder(h.db, h.tenant, o.number, { status: "FIRM" }, actor(), null), cancelPlannedOrder(h.db, h.tenant, o.number, actor(), null)]));
    const rows = queryAll(h.db, "SELECT number, status, released_ref FROM ap_planned_orders WHERE tenant_id = ?", [h.tenant]);
    for (const r of rows) if (r.released_ref) assert.equal(r.status, "RELEASED", `${r.number} was released as ${r.released_ref} but is ${r.status}`);
    const after = Number(queryOne(h.db, "SELECT COUNT(*) AS c FROM mes_work_orders WHERE tenant_id = ?", [h.tenant]).c);
    assert.equal(after - before, rows.filter((r) => r.released_ref).length, "a work order for each released order, and no more");
  });

  test("merging the same order twice (by number and by id) is one order, not a doubled one", async () => {
    await demand("FX-A", 10, day(30));
    await demand("FX-A", 10, day(60));
    const [a, b] = (await plan()).orders;
    await assert.rejects(() => mergePlannedOrders(h.db, h.tenant, [a.number, String(a.id)], actor(), null), (e) => e.status === 422 && /at least two/.test(e.message));
    const merged = await mergePlannedOrders(h.db, h.tenant, [a.number, String(b.id), b.number], actor(), null);
    assert.equal(merged.quantity, 20);
  });

  test("a run for one customer replaces only the proposals it replans, and leaves the other customer's", async () => {
    await demand("FX-A", 10, day(30), { customer: "Acme" });
    await demand("FX-A", 20, day(60), { customer: "Beta" });
    const full = (await plan({ name: "Full" })).orders;
    assert.equal(full.length, 2);
    const scoped = await plan({ name: "Acme only", scope: { customer: "acme" } });
    assert.equal(scoped.orders.length, 1);
    const beta = full.find((o) => o.quantity === 20);
    const acme = full.find((o) => o.quantity === 10);
    assert.equal((await getPlannedOrder(h.db, h.tenant, beta.number)).status, "PROPOSED", "Beta's proposal is still there");
    assert.equal((await getPlannedOrder(h.db, h.tenant, acme.number)).status, "CANCELLED", "Acme's was replanned");
    assert.equal((await listPlannedOrders(h.db, h.tenant, { status: "PROPOSED" })).total, 2);
  });

  test("a run scoped to an item with no open demand cancels that item's stale proposals", async () => {
    await demand("FX-A", 10, day(30));
    const [o] = (await plan()).orders;
    run(h.db, "UPDATE ap_demand SET status = 'CANCELLED' WHERE tenant_id = ?", [h.tenant]);
    await plan({ name: "Item", scope: { item: "FX-A" } });
    assert.equal((await getPlannedOrder(h.db, h.tenant, o.number)).status, "CANCELLED");
  });

  test("stock taken by lines outside the scope is not free stock for the safety stock", async () => {
    stock("FX-S", 100);
    await demand("FX-S", 100, day(10), { customer: "Beta" }); // takes all the stock
    await demand("FX-S", 20, day(40), { customer: "Acme" });  // short by 20
    const scoped = await plan({ scope: { customer: "acme" } });
    assert.equal(scoped.orders[0].quantity, 70, "20 short plus the 50 safety stock, since no stock is free");
  });

  test("a release whose record was created is completed, not undone, when a later check fails", async () => {
    run(h.db, "INSERT INTO mes_vendors (tenant_id, organization_id, code, name, status) VALUES (?, ?, 'FX-V', 'Vendor', 'QUALIFIED')", [h.tenant, h.DESIGN]);
    const role = roles.createRole(h.db, { code: "apfx.create-only", name: "Create requisitions, not read them", description: "" }, null, null);
    const grant = (codes, actions) => { for (const row of queryAll(h.db, `SELECT p.id FROM permissions p JOIN resources r ON r.id = p.resource_id WHERE r.code IN (${codes.map((c) => `'${c}'`).join(",")}) AND p.action IN (${actions.map((a) => `'${a}'`).join(",")})`)) run(h.db, "INSERT INTO role_permissions (role_id, permission_id, effect, organization_id) VALUES (?, ?, 'allow', 0)", [role.id, row.id]); };
    grant(["iam.advanced-planning.overview", "iam.advanced-planning.demand", "iam.advanced-planning.parameters", "iam.advanced-planning.runs", "iam.mes-core.overview", "iam.pdm.items"], ["read", "create", "update"]);
    grant(["iam.advanced-planning.release"], ["execute"]);
    grant(["iam.procurement.requisitions"], ["create"]);
    roles.assignUserRole(h.db, h.people.nobody.id, role.id, 0, null, null);
    const api = (method, path, body) => h.api("nobody", method, `/api/v1/advanced-planning${path}`, body);
    assert.equal((await api("POST", "/demand", { item: "FX-A", quantity: 8, due_date: day(30) })).status, 201);
    const planned = (await api("POST", "/plan-runs", { name: "Mine" })).body.orders[0];
    const res = await api("POST", `/planned-orders/${planned.number}/release`);
    const reqs = queryAll(h.db, "SELECT number FROM proc_requisitions WHERE tenant_id = ? AND source_ref = ?", [h.tenant, planned.number]);
    assert.equal(reqs.length, 1, "exactly one requisition exists");
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual([res.body.created.number, res.body.order.status], [reqs[0].number, "RELEASED"]);
    assert.equal((await api("POST", `/planned-orders/${planned.number}/release`)).status, 409, "and it cannot be released again");
  });
});
