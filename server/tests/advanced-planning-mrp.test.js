process.env.FILE_STORAGE_PROVIDER = "memory";

// The planning run over bills of materials and forecast, on the real records: sub-assemblies, components, phantom assemblies, forecast and release.
import { describe, test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { queryOne, run } from "../db.js";
import { createDemand } from "../services/advanced-planning/demand.js";
import { periodStart, saveForecastLine } from "../services/advanced-planning/forecast.js";
import { saveParams } from "../services/advanced-planning/params.js";
import { createPlanRun, getPlannedOrder, listPlannedOrders, mergePlannedOrders, peggingForOrder, splitPlannedOrder, updatePlannedOrder } from "../services/advanced-planning/planned-orders.js";
import { releasePlannedOrder } from "../services/advanced-planning/release.js";
import { updateSettings } from "../services/advanced-planning/settings.js";
import { startAccessHarness } from "./access-harness.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = { "iam.advanced-planning.overview": ["read"], "iam.advanced-planning.demand": ALL, "iam.advanced-planning.parameters": ALL, "iam.advanced-planning.runs": ALL, "iam.mes-core.overview": ["read"], "iam.pdm.items": ["read"] };
const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

describe("Advanced Planning: multi-level planning run", () => {
  let h; let seq = 0;
  const actor = () => ({ id: h.people.designer.id, username: "designer" });
  const demand = (item, quantity, due, extra = {}) => createDemand(h.db, h.tenant, { item, quantity, due_date: due, ...extra }, actor(), null);
  const plan = (body = {}) => createPlanRun(h.db, h.tenant, { name: "Plan", ...body }, actor(), null);
  const of = (r, item) => r.orders.filter((o) => o.item === item);
  const reset = async () => {
    for (const t of ["ap_planned_orders", "ap_runs", "ap_demand", "ap_forecast", "ap_counters", "ap_settings", "mes_stock_movements", "mes_lots"]) run(h.db, `DELETE FROM ${t} WHERE tenant_id = ?`, [h.tenant]);
  };
  // A released process plan whose MBOM revision has the given components.
  const route = (code, components) => {
    seq += 1;
    const bom = Number(run(h.db, "INSERT INTO bom_headers (tenant_id, organization_id, bom_number, name, bom_type, status) VALUES (?, ?, ?, ?, 'MBOM', 'RELEASED')", [h.tenant, h.DESIGN, `MB-${code}-${seq}`, code]).lastInsertId);
    const rev = Number(run(h.db, "INSERT INTO bom_revisions (tenant_id, organization_id, bom_id, revision_number, status) VALUES (?, ?, ?, 'A', 'RELEASED')", [h.tenant, h.DESIGN, bom]).lastInsertId);
    components.forEach(([child, quantity, extra = {}], i) => run(h.db, "INSERT INTO bom_lines (tenant_id, bom_revision_id, child_object_id, quantity, sequence, line_status, optional, substitute, effectivity_json, variant_code) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [h.tenant, rev, child, quantity, i, extra.status || "ACTIVE", extra.optional ? 1 : 0, extra.substitute ? 1 : 0, JSON.stringify(extra.effectivity || {}), extra.variant || ""]));
    const plan_ = Number(run(h.db, "INSERT INTO mes_process_plans (tenant_id, organization_id, code, revision, name, status, mbom_revision_id) VALUES (?, ?, ?, 1, 'Route', 'RELEASED', ?)", [h.tenant, h.DESIGN, code, rev]).lastInsertId);
    run(h.db, "INSERT INTO mes_operations (tenant_id, plan_id, sequence, code, name, setup_minutes, run_minutes_per_unit) VALUES (?, ?, 10, 'OP10', 'Cut', 10, 1)", [h.tenant, plan_]);
  };
  before(async () => {
    h = await startAccessHarness({ prefix: "apmr", grants: GRANTS });
    for (const m of ["mes_core", "procurement", "advanced_planning"]) assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/${m}`, { enabled: true, source: "contract" })).status, 200);
    for (const x of ["MR-TOP", "MR-SUB", "MR-PART", "MR-PH", "MR-SCREW", "MR-LEAF", "MR-ALT", "MR-EFF", "MR-CHG"]) run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, ?, ?, 'PART', 'RELEASED')", [h.tenant, h.DESIGN, x, `Name ${x}`]);
    run(h.db, "INSERT INTO mes_stock_locations (tenant_id, code, name) VALUES (?, 'MR-ST', 'Stores')", [h.tenant]);
    route("PP-TOP", [["MR-SUB", 2], ["mr-ph", 1], ["MR-GHOST", 1], ["MR-ALT", 1, { substitute: true }], ["MR-SCREW", 1, { optional: true }], ["MR-SCREW", 1, { status: "INACTIVE" }]]);
    route("PP-SUB", [["MR-PART", 3]]);
    route("PP-PH", [["MR-SCREW", 4]]);
    route("PP-CHG", [["MR-PART", 1, { effectivity: { change_number: "ECO-D" } }], ["MR-SCREW", 1, { effectivity: { change_number: "ECO-U" } }], ["MR-ALT", 1, { effectivity: { serial_from: "100" } }], ["MR-EFF", 1, { effectivity: { change_number: "ECO-W" } }]]);
    run(h.db, "INSERT INTO change_orders (tenant_id, organization_id, order_number, title, status, effective_strategy, effective_context_json, released_at) VALUES (?, ?, 'ECO-D', 'In force on a date', 'RELEASED', 'DATE', ?, '2026-12-01 00:00:00')", [h.tenant, h.DESIGN, JSON.stringify({ date: day(20) })]);
    run(h.db, "INSERT INTO change_orders (tenant_id, organization_id, order_number, title, status, effective_strategy) VALUES (?, ?, 'ECO-U', 'Not released', 'DRAFT', 'IMMEDIATE')", [h.tenant, h.DESIGN]);
    run(h.db, "INSERT INTO change_orders (tenant_id, organization_id, order_number, title, status, effective_strategy, effective_context_json) VALUES (?, ?, 'ECO-W', 'Dated but still a draft', 'DRAFT', 'DATE', ?)", [h.tenant, h.DESIGN, JSON.stringify({ date: day(1) })]);
    route("PP-EFF", [["MR-PART", 1, { effectivity: { end: day(30) } }], ["MR-SCREW", 1, { effectivity: { start: day(31) } }], ["MR-ALT", 1, { variant: "X" }]]);
    run(h.db, "INSERT INTO mes_process_plans (tenant_id, organization_id, code, revision, name, status) VALUES (?, ?, 'PP-LEAF', 1, 'Route', 'RELEASED')", [h.tenant, h.DESIGN]);
    await saveParams(h.db, h.tenant, "MR-TOP", { supply: "MAKE", make_plan_code: "PP-TOP", lead_time_days: 2 }, actor(), null);
    await saveParams(h.db, h.tenant, "MR-SUB", { supply: "MAKE", make_plan_code: "PP-SUB", lead_time_days: 3 }, actor(), null);
    await saveParams(h.db, h.tenant, "MR-PH", { supply: "MAKE", make_plan_code: "PP-PH", phantom: true }, actor(), null);
    await saveParams(h.db, h.tenant, "MR-EFF", { supply: "MAKE", make_plan_code: "PP-EFF" }, actor(), null);
    await saveParams(h.db, h.tenant, "MR-CHG", { supply: "MAKE", make_plan_code: "PP-CHG" }, actor(), null);
    await saveParams(h.db, h.tenant, "MR-LEAF", { supply: "MAKE", make_plan_code: "PP-LEAF" }, actor(), null);
    await saveParams(h.db, h.tenant, "MR-PART", { supply: "BUY", lead_time_days: 5 }, actor(), null);
    await saveParams(h.db, h.tenant, "MR-SCREW", { supply: "BUY" }, actor(), null);
  });
  after(() => h?.close());
  beforeEach(() => reset());

  test("one demand becomes orders at every level, with quantities, dates, levels and the root demand pegged; a phantom passes through", async () => {
    const d = await demand("MR-TOP", 10, day(60));
    const r = await plan();
    const [top] = of(r, "MR-TOP"); const [sub] = of(r, "MR-SUB"); const [part] = of(r, "MR-PART"); const [screw] = of(r, "MR-SCREW");
    assert.deepEqual([top.level, top.quantity, top.kind], [0, 10, "MAKE"]);
    assert.deepEqual([sub.level, sub.quantity, sub.kind, sub.due_date, sub.start_date], [1, 20, "MAKE", top.start_date, day(60 - 2 - 3)]);
    assert.deepEqual([part.level, part.quantity, part.kind], [2, 60, "BUY"]);
    assert.deepEqual([screw.level, screw.quantity, screw.due_date], [1, 40, top.start_date], "the phantom's screws come at the parent's level, for 10 x 1 x 4");
    assert.equal(of(r, "MR-PH").length, 0, "a phantom is never ordered");
    assert.equal(of(r, "MR-ALT").length, 0, "a substitute line is not a component");
    for (const o of [sub, part, screw]) assert.deepEqual(o.pegging.map((p) => [p.demand_id, p.number, p.quantity]), [[d.id, d.number, o.quantity]], o.item);
    assert.deepEqual([r.run.kpis.orders, r.run.kpis.levels], [4, 3]);
  });

  test("with multi-level off only the demanded item is planned", async () => {
    await updateSettings(h.db, h.tenant, { multi_level: false }, actor(), null);
    await demand("MR-TOP", 10, day(60));
    assert.deepEqual((await plan()).orders.map((o) => o.item), ["MR-TOP"]);
  });

  test("stock of a sub-assembly reduces its order and the parts below it", async () => {
    const lot = Number(run(h.db, "INSERT INTO mes_lots (tenant_id, organization_id, item_id, lot_number, source, quantity_initial, quantity_remaining, status) VALUES (?, ?, (SELECT id FROM pdm_items WHERE tenant_id = ? AND item_number = 'MR-SUB'), 'MR-L1', 'RECEIVED', 15, 15, 'AVAILABLE')", [h.tenant, h.DESIGN, h.tenant]).lastInsertId);
    run(h.db, "INSERT INTO mes_stock_movements (tenant_id, organization_id, item_id, lot_id, location_id, kind, quantity) VALUES (?, ?, (SELECT id FROM pdm_items WHERE tenant_id = ? AND item_number = 'MR-SUB'), ?, (SELECT id FROM mes_stock_locations WHERE tenant_id = ? LIMIT 1), 'RECEIPT', 15)", [h.tenant, h.DESIGN, h.tenant, lot, h.tenant]);
    await demand("MR-TOP", 10, day(60));
    const r = await plan();
    assert.deepEqual([of(r, "MR-SUB")[0].quantity, of(r, "MR-PART")[0].quantity], [5, 15]);
  });

  test("a firm sub-assembly order counts as supply on the next run, is kept, and still asks for its parts", async () => {
    await demand("MR-TOP", 10, day(60));
    const first = await plan({ name: "First" });
    const sub = of(first, "MR-SUB")[0];
    await updatePlannedOrder(h.db, h.tenant, sub.number, { status: "FIRM" }, actor(), null);
    const second = await plan({ name: "Second" });
    assert.deepEqual(second.orders.map((o) => o.item).sort(), ["MR-PART", "MR-SCREW", "MR-TOP"], "the firm order covers the sub-assembly (no new one), and its parts are still ordered");
    assert.equal((await getPlannedOrder(h.db, h.tenant, sub.number)).status, "FIRM");
    const part = of(second, "MR-PART")[0];
    assert.deepEqual([part.quantity, part.level, part.parents], [60, 2, [sub.number]], "the parts belong to the firm order");
    assert.equal(part.pegging[0].number, (await getPlannedOrder(h.db, h.tenant, sub.number)).pegging[0].number, "and trace back to the same demand");
    assert.equal((await getPlannedOrder(h.db, h.tenant, of(first, "MR-PART")[0].number)).status, "CANCELLED", "the old part order was replanned");
  });

  test("forecast in the active version is planned, reduced inside the fence by real orders, and its orders are pegged to the forecast", async () => {
    const near = periodStart(day(8), "week"); const far = periodStart(day(70), "week");
    await updateSettings(h.db, h.tenant, { forecast_version: "F1", forecast_fence_days: 14 }, actor(), null);
    for (const [period, q] of [[near, 50], [far, 30]]) await saveForecastLine(h.db, h.tenant, { version: "F1", item: "MR-PART", period, quantity: q }, actor(), null);
    await saveForecastLine(h.db, h.tenant, { version: "OTHER", item: "MR-PART", period: far, quantity: 999 }, actor(), null);
    await demand("MR-PART", 20, near);
    const r = await plan();
    const parts = of(r, "MR-PART");
    const total = parts.reduce((t, o) => t + o.quantity, 0);
    assert.equal(total, 20 + 30 + 30, "20 real + (50 forecast - 20 consumed) inside the fence + 30 forecast beyond it; the other version is ignored");
    const fc = parts.flatMap((o) => o.pegging).filter((p) => p.kind === "FORECAST");
    assert.deepEqual(fc.map((p) => [p.demand_id, p.quantity]).sort((a, b) => a[1] - b[1]), [[null, 30], [null, 30]]);
    await updateSettings(h.db, h.tenant, { include_forecast: false }, actor(), null);
    assert.equal((await plan({ name: "No forecast" })).orders.reduce((t, o) => t + o.quantity, 0), 20);
  });

  test("a component that is not an item and a make item with no bill of materials are warnings, not errors", async () => {
    await demand("MR-TOP", 10, day(60));
    await demand("MR-LEAF", 3, day(60));
    const r = await plan();
    assert.ok(of(r, "MR-TOP")[0].warnings.includes("component MR-GHOST is not an item"), JSON.stringify(of(r, "MR-TOP")[0].warnings));
    assert.ok(of(r, "MR-LEAF")[0].warnings.includes("no bill of materials"));
  });

  test("a sub-assembly order releases as its own work order and a part order as a requisition", async () => {
    await demand("MR-TOP", 10, day(60));
    const r = await plan();
    const sub = await releasePlannedOrder(h.db, h.tenant, of(r, "MR-SUB")[0].number, actor(), null);
    assert.equal(sub.created.kind, "WORK_ORDER");
    assert.equal(Number(queryOne(h.db, "SELECT quantity FROM mes_work_orders WHERE tenant_id = ? AND number = ?", [h.tenant, sub.created.number]).quantity), 20);
    const part = await releasePlannedOrder(h.db, h.tenant, of(r, "MR-PART")[0].number, actor(), null);
    assert.equal(part.created.kind, "REQUISITION");
    assert.equal((await listPlannedOrders(h.db, h.tenant, { status: "RELEASED" })).total, 2);
  });

  test("a run for one item does not cancel the proposals of its parents' demand, and a run for one customer replaces the whole chain it replans", async () => {
    await demand("MR-TOP", 10, day(60), { customer: "Acme" });
    const full = await plan({ name: "Full" });
    await plan({ name: "Part only", scope: { item: "MR-PART" } });
    assert.equal((await getPlannedOrder(h.db, h.tenant, of(full, "MR-PART")[0].number)).status, "PROPOSED", "the part order serves the top item's demand, which that run did not replan");
    await plan({ name: "Acme", scope: { customer: "acme" } });
    const proposed = (await listPlannedOrders(h.db, h.tenant, { status: "PROPOSED", pageSize: 200 })).items;
    for (const item of ["MR-TOP", "MR-SUB", "MR-PART", "MR-SCREW"]) assert.equal(proposed.filter((o) => o.item === item).length, 1, `one open proposal for ${item}`);
  });

  test("forecast proposals are replaced only by a run that replans them: not by a run for another item, but yes when the forecast is switched off", async () => {
    await updateSettings(h.db, h.tenant, { forecast_version: "F1", forecast_fence_days: 14 }, actor(), null);
    await saveForecastLine(h.db, h.tenant, { version: "F1", item: "MR-PART", period: periodStart(day(70), "week"), quantity: 30 }, actor(), null);
    const first = await plan({ name: "With forecast" });
    const fc = of(first, "MR-PART")[0];
    assert.equal(fc.pegging[0].kind, "FORECAST");
    await plan({ name: "Other item", scope: { item: "MR-TOP" } });
    assert.equal((await getPlannedOrder(h.db, h.tenant, fc.number)).status, "PROPOSED");
    await updateSettings(h.db, h.tenant, { include_forecast: false }, actor(), null);
    await plan({ name: "No forecast" });
    assert.equal((await getPlannedOrder(h.db, h.tenant, fc.number)).status, "CANCELLED", "forecast is off: its proposals are replaced");
  });

  test("merging keeps every forecast period and every parent, and re-points components; splitting keeps the level and the parents", async () => {
    await updateSettings(h.db, h.tenant, { forecast_version: "F1" }, actor(), null);
    for (const [n, q] of [[70, 30], [90, 20]]) await saveForecastLine(h.db, h.tenant, { version: "F1", item: "MR-PART", period: periodStart(day(n), "week"), quantity: q }, actor(), null);
    const fp = of(await plan({ name: "Forecast" }), "MR-PART");
    assert.equal(fp.length, 2);
    const merged = await mergePlannedOrders(h.db, h.tenant, fp.map((o) => o.number), actor(), null);
    assert.deepEqual(merged.pegging.map((p) => p.quantity).sort(), [20, 30], "two forecast periods stay two entries");
    // two customer orders in different weeks: two chains, then the two part orders merged
    await demand("MR-TOP", 10, day(60));
    await demand("MR-TOP", 10, day(200));
    const r = await plan({ name: "Two chains" });
    const parts = of(r, "MR-PART").filter((o) => o.pegging.every((p) => p.kind === "DEMAND"));
    const subs = of(r, "MR-SUB");
    assert.equal(parts.length, 2);
    const one = await mergePlannedOrders(h.db, h.tenant, parts.map((o) => o.number), actor(), null);
    assert.deepEqual(one.parents.sort(), subs.map((o) => o.number).sort(), "the merged order is asked for by both sub-assembly orders");
    const second = subs.find((o) => o.number !== one.parents[0]);
    assert.ok((await peggingForOrder(h.db, h.tenant, second.number)).children.some((c) => c.number === one.number), "the sibling's parent now lists the survivor as its component");
    const { created } = await splitPlannedOrder(h.db, h.tenant, one.number, { quantity: 10 }, actor(), null);
    assert.deepEqual([created.level, created.parents.sort()], [2, one.parents.sort()]);
  });

  test("a component's effectivity dates choose between the old and the new part by the order's start, and a variant line is warned, not planned", async () => {
    await demand("MR-EFF", 10, day(10));
    const early = await plan({ name: "Early" });
    assert.deepEqual([of(early, "MR-PART").length, of(early, "MR-SCREW").length], [1, 0], "an order starting before the change needs the old part");
    assert.ok(of(early, "MR-EFF")[0].warnings.includes("variant lines of MR-EFF are not used: the demand names no variant"), JSON.stringify(of(early, "MR-EFF")[0].warnings));
    assert.equal(of(early, "MR-ALT").length, 0);
    await reset();
    await demand("MR-EFF", 10, day(60));
    const late = await plan({ name: "Late" });
    assert.deepEqual([of(late, "MR-PART").length, of(late, "MR-SCREW").length], [0, 1], "an order starting after it needs the new part");
  });

  test("a demand that names a variant gets that variant's parts; variants are planned apart and cannot be merged; forecast follows its variant", async () => {
    await demand("MR-EFF", 10, day(10), { variant: "X" });
    await demand("MR-EFF", 5, day(10));
    const r = await plan({ name: "Variants" });
    const eff = of(r, "MR-EFF");
    assert.deepEqual(eff.map((o) => [o.variant, o.quantity]).sort(), [["", 5], ["X", 10]]);
    assert.deepEqual(of(r, "MR-ALT").map((o) => o.quantity), [10], "the variant's own part is asked for only by the variant's order");
    await assert.rejects(() => mergePlannedOrders(h.db, h.tenant, eff.map((o) => o.number), actor(), null), (e) => e.status === 422 && /variant/.test(e.message));
    const wo = await releasePlannedOrder(h.db, h.tenant, eff.find((o) => o.variant === "X").number, actor(), null);
    assert.match(queryOne(h.db, "SELECT reference FROM mes_work_orders WHERE tenant_id = ? AND number = ?", [h.tenant, wo.created.number]).reference, /variant X/);
    await updateSettings(h.db, h.tenant, { forecast_version: "FV" }, actor(), null);
    await saveForecastLine(h.db, h.tenant, { version: "FV", item: "MR-EFF", period: periodStart(day(90), "week"), quantity: 7, variant: "X" }, actor(), null);
    const f = of(await plan({ name: "With variant forecast" }), "MR-EFF").find((o) => o.pegging.some((p) => p.kind === "FORECAST"));
    assert.equal(f.variant, "X");
  });

  test("a line tied to a change is in force from the change's effective date; an unreleased change keeps its line out, with a warning; serial and lot effectivity is warned, not planned", async () => {
    await demand("MR-CHG", 10, day(10));
    const before = await plan({ name: "Before the change" });
    assert.equal(of(before, "MR-PART").length, 0, "the change is not in force yet");
    assert.equal(of(before, "MR-SCREW").length, 0, "this change is not released at all");
    const w = of(before, "MR-CHG")[0].warnings;
    assert.ok(w.includes("change ECO-U is not in force: line MR-SCREW not used"), JSON.stringify(w));
    assert.ok(w.includes("line MR-ALT has serial or lot effectivity, which planning does not use"), JSON.stringify(w));
    assert.equal(of(before, "MR-ALT").length, 1, "the serial-effective line is planned");
    assert.equal(of(before, "MR-EFF").length, 0, "a change that has a date but was never released is not in force");
    assert.ok(w.includes("change ECO-W is not in force: line MR-EFF not used"), JSON.stringify(w));
    await reset();
    await demand("MR-CHG", 10, day(40));
    assert.equal(of(await plan({ name: "After the change" }), "MR-PART").length, 1, "an order starting after the change date needs the new part");
  });

  test("with multi-level off, items whose own bill has variant lines are still planned per variant (but nothing is exploded)", async () => {
    await updateSettings(h.db, h.tenant, { multi_level: false }, actor(), null);
    await demand("MR-EFF", 10, day(10), { variant: "X" });
    await demand("MR-EFF", 5, day(10));
    await demand("MR-SUB", 4, day(10), { variant: "X" });
    await demand("MR-SUB", 3, day(10));
    const r = await plan({ name: "Single level" });
    assert.deepEqual(of(r, "MR-EFF").map((o) => [o.variant, o.quantity]).sort(), [["", 5], ["X", 10]], "MR-EFF has a variant line in its bill");
    assert.deepEqual(of(r, "MR-SUB").map((o) => [o.variant, o.quantity]), [["", 7]], "MR-SUB has none, so its variants share an order");
    assert.equal(of(r, "MR-ALT").length + of(r, "MR-PART").length, 0, "nothing is exploded");
  });
});
