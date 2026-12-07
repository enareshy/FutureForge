process.env.FILE_STORAGE_PROVIDER = "memory";

// Co-products: what a made item also yields. They are supply of their own item (never demand that makes the main item), counted from open work orders, firm orders and the
// orders a planning run proposes.
import { describe, test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { run } from "../db.js";
import { runCoverage } from "../services/advanced-planning/coverage-data.js";
import { createDemand } from "../services/advanced-planning/demand.js";
import { saveParams } from "../services/advanced-planning/params.js";
import { createPlanRun } from "../services/advanced-planning/planned-orders.js";
import { startAccessHarness } from "./access-harness.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = { "iam.advanced-planning.overview": ["read"], "iam.advanced-planning.demand": ALL, "iam.advanced-planning.parameters": ALL, "iam.advanced-planning.runs": ALL, "iam.mes-core.overview": ["read"], "iam.pdm.items": ["read"] };
const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

describe("Advanced Planning: co-products", () => {
  let h; let plan; let n = 0;
  const base = "/api/v1/advanced-planning";
  const api = (who, method, path, body) => h.api(who, method, `${base}${path}`, body);
  const actor = () => ({ id: h.people.designer.id, username: "designer" });
  const demand = (item, quantity, due) => createDemand(h.db, h.tenant, { item, quantity, due_date: due }, actor(), null);
  const wo = (quantity, due) => { n += 1; return run(h.db, "INSERT INTO mes_work_orders (tenant_id, organization_id, seq, number, plan_id, quantity, priority, due_date, status) VALUES (?, ?, ?, ?, ?, ?, 3, ?, 'RELEASED')", [h.tenant, h.DESIGN, 7000 + n, `WO-CP${n}`, plan, quantity, due]); };
  const reset = () => { for (const t of ["ap_coproducts", "ap_planned_orders", "ap_runs", "ap_demand", "mes_work_orders"]) run(h.db, `DELETE FROM ${t} WHERE tenant_id = ?`, [h.tenant]); run(h.db, "DELETE FROM ap_counters WHERE tenant_id = ?", [h.tenant]); };
  before(async () => {
    h = await startAccessHarness({ prefix: "apcop", grants: GRANTS });
    for (const m of ["mes_core", "advanced_planning"]) assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/${m}`, { enabled: true, source: "contract" })).status, 200);
    for (const x of ["CP-MAIN", "CP-B", "CP-BY", "CP-BUYONLY", "CP-ZZ"]) run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, ?, ?, 'PART', 'RELEASED')", [h.tenant, h.DESIGN, x, `Name ${x}`]);
    plan = Number(run(h.db, "INSERT INTO mes_process_plans (tenant_id, organization_id, code, revision, name, status) VALUES (?, ?, 'PP-CP', 1, 'Route', 'RELEASED')", [h.tenant, h.DESIGN]).lastInsertId);
    await saveParams(h.db, h.tenant, "CP-MAIN", { supply: "MAKE", make_plan_code: "PP-CP" }, actor(), null);
    await saveParams(h.db, h.tenant, "CP-ZZ", { supply: "MAKE", make_plan_code: "PP-CP" }, actor(), null);
    await saveParams(h.db, h.tenant, "CP-B", { supply: "BUY" }, actor(), null);
    await saveParams(h.db, h.tenant, "CP-BUYONLY", { supply: "BUY" }, actor(), null);
  });
  after(() => h?.close());
  beforeEach(() => reset());

  test("the co-products of a made item are set, listed and replaced, and refused when they make no sense", async () => {
    const put = (items, who = "designer", item = "CP-MAIN") => api(who, "PUT", `/item-params/${item}/coproducts`, { items });
    const ok = await put([{ item: "CP-B", quantity: 0.5 }, { item: "CP-BY", quantity: 0.1, kind: "BY" }]);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.deepEqual(ok.body.items.map((c) => [c.item, c.quantity, c.kind]), [["CP-B", 0.5, "CO"], ["CP-BY", 0.1, "BY"]]);
    assert.deepEqual((await api("designer", "GET", "/item-params/CP-MAIN/coproducts")).body.items.map((c) => c.item), ["CP-B", "CP-BY"]);
    assert.equal((await put([{ item: "CP-B", quantity: 2 }])).body.items.length, 1, "a new list replaces the old one");
    for (const bad of [[{ item: "NOPE", quantity: 1 }], [{ item: "CP-MAIN", quantity: 1 }], [{ item: "CP-B", quantity: 0 }], [{ item: "CP-B", quantity: "lots" }], [{ item: "CP-B", quantity: 1 }, { item: "cp-b", quantity: 1 }], [{ item: "CP-B", quantity: 1, kind: "WASTE" }]]) assert.equal((await put(bad)).status, 422, JSON.stringify(bad));
    assert.equal((await put([{ item: "CP-B", quantity: 1 }], "designer", "CP-BUYONLY")).status, 422, "only a made item has co-products");
    assert.equal((await put([{ item: "CP-B", quantity: 1 }], "nobody")).status, 403);
    assert.equal((await api("nobody", "GET", "/item-params/CP-MAIN/coproducts")).status, 403);
    assert.equal((await put([])).body.items.length, 0, "an empty list clears them");
  });

  test("open work orders of the main route show as supply of the co-product in coverage", async () => {
    assert.equal((await api("designer", "PUT", "/item-params/CP-MAIN/coproducts", { items: [{ item: "CP-B", quantity: 0.5 }] })).status, 200);
    wo(20, day(10));
    const d = await demand("CP-B", 6, day(30));
    const l = (await runCoverage(h.db, h.tenant, {})).lines.find((x) => x.number === d.number);
    assert.deepEqual([l.status, l.covered.map((c) => [c.source, c.quantity])], ["COVERED", [["CO_PRODUCT", 6]]], JSON.stringify(l.covered));
    const big = await demand("CP-B", 9, day(31));
    const r = await runCoverage(h.db, h.tenant, {});
    assert.equal(r.lines.find((x) => x.number === big.number).shortfall, 5, "the work order yields 10 in all: 6 and then 4 of the 9");
  });

  test("an item that shares the route with another does not own its work orders, so they are not its co-product supply either", async () => {
    assert.equal((await api("designer", "PUT", "/item-params/CP-ZZ/coproducts", { items: [{ item: "CP-B", quantity: 0.5 }] })).status, 200);
    wo(20, day(10));
    const d = await demand("CP-B", 6, day(30));
    const l = (await runCoverage(h.db, h.tenant, {})).lines.find((x) => x.number === d.number);
    assert.equal(l.shortfall, 6, JSON.stringify(l.covered));
  });

  test("a planning run counts what its own orders yield, and orders only the rest of the co-product", async () => {
    assert.equal((await api("designer", "PUT", "/item-params/CP-MAIN/coproducts", { items: [{ item: "CP-B", quantity: 0.5 }] })).status, 200);
    await demand("CP-MAIN", 10, day(60));
    await demand("CP-B", 8, day(62));
    const r = await createPlanRun(h.db, h.tenant, { name: "Plan" }, actor(), null);
    const by = (item) => r.orders.filter((o) => o.item === item);
    assert.equal(by("CP-MAIN")[0].quantity, 10);
    assert.equal(by("CP-B")[0].quantity, 3, "8 needed, 5 yielded by the main order");
    const alone = await createPlanRun(h.db, h.tenant, { name: "Alone", scope: { item: "CP-B" } }, actor(), null);
    assert.equal(alone.orders.find((o) => o.item === "CP-B").quantity, 8, "a proposal is not supply until it is firmed: a run for the co-product alone does not count it");
  });
});
