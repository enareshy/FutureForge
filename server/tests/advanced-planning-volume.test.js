process.env.FILE_STORAGE_PROVIDER = "memory";

// Volume check (docs/ADVANCED_PLANNING.md). Seeds a busy planning horizon straight into the tables and times the coverage and capacity views.
// Slow to seed, so it only runs when AP_VOLUME=1 (AP_VOLUME_LINES sets the demand size, default 2000). Budgets are per call on a laptop-class database.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { run } from "../db.js";
import { runCoverage } from "../services/advanced-planning/coverage-data.js";
import { capacityView } from "../services/advanced-planning/capacity.js";
import { createPlanRun } from "../services/advanced-planning/planned-orders.js";
import { startAccessHarness } from "./access-harness.js";

const ON = process.env.AP_VOLUME === "1";
const LINES = Number(process.env.AP_VOLUME_LINES || 2000);
const CENTRES = 50;
const COVERAGE_BUDGET_MS = Number(process.env.AP_VOLUME_COVERAGE_MS || 3000);
const PLAN_BUDGET_MS = Number(process.env.AP_VOLUME_PLAN_MS || 5000);
const MRP_BUDGET_MS = Number(process.env.AP_VOLUME_MRP_MS || 10000);
const CAPACITY_BUDGET_MS = Number(process.env.AP_VOLUME_CAPACITY_MS || 2000);
const ALL = ["read", "create", "update", "delete"];
const GRANTS = { "iam.advanced-planning.overview": ["read"], "iam.mes-core.overview": ["read"], "iam.mes-core.factory": ALL, "iam.mes-core.resources": ALL, "iam.pdm.items": ["read"] };

describe("Advanced Planning volume", { skip: !ON }, () => {
  let h;
  const timings = [];
  const timed = async (name, budget, fn) => {
    const t0 = performance.now();
    const out = await fn();
    const ms = Math.round(performance.now() - t0);
    timings.push([name, ms]);
    assert.ok(ms <= budget, `${name} took ${ms} ms, over the ${budget} ms budget`);
    return out;
  };

  before(async () => {
    h = await startAccessHarness({ prefix: "apvol", grants: GRANTS });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    const base = "/api/v1/mes-core";
    const site = (await h.api("englead", "POST", `${base}/factory/nodes`, { node_type: "SITE", code: "VL-SITE", name: "Site" })).body;
    const area = (await h.api("englead", "POST", `${base}/factory/nodes`, { node_type: "AREA", code: "VL-HALL", name: "Hall", parent_id: site.id, organization_id: h.DESIGN })).body;
    const cells = [];
    for (let i = 1; i <= CENTRES; i += 1) {
      const cell = (await h.api("designer", "POST", `${base}/factory/nodes`, { node_type: "CELL", code: `VL-C${i}`, name: `Cell ${i}`, parent_id: area.id })).body;
      assert.equal((await h.api("designer", "POST", `${base}/factory/nodes/${cell.id}/shifts`, { code: "DAY", name: "Day", weekdays: "1,2,3,4,5", start_time: "08:00", end_time: "16:00" })).status, 201);
      assert.equal((await h.api("designer", "POST", `${base}/resources`, { code: `VL-M${i}`, name: `M${i}`, resource_type: "MACHINE", node_id: cell.id })).status, 201);
      cells.push(cell.id);
    }
    const t = h.tenant; const org = h.DESIGN;
    const t0 = performance.now();
    run(h.db, `INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) SELECT ?, ?, 'VL-' || lpad(g::text, 5, '0'), 'Volume item ' || g, 'PART', 'RELEASED' FROM generate_series(1, ?) g`, [t, org, Math.ceil(LINES / 5)]);
    run(h.db, `INSERT INTO ap_demand (tenant_id, organization_id, number, source, customer, item_id, quantity, due_date, priority)
               SELECT ?, ?, 'DM-' || lpad(g::text, 7, '0'), 'IMPORT', 'Customer ' || (g % 40), i.id, 5 + (g % 20), to_char(current_date + (g % 120), 'YYYY-MM-DD'), 1 + (g % 5)
                 FROM generate_series(1, ?) g
                 JOIN LATERAL (SELECT id FROM pdm_items WHERE tenant_id = ? AND item_number = 'VL-' || lpad(((g % ?) + 1)::text, 5, '0')) i ON true`, [t, org, LINES, t, Math.ceil(LINES / 5)]);
    const plan = Number(run(h.db, "INSERT INTO mes_process_plans (tenant_id, organization_id, code, revision, name, status) VALUES (?, ?, 'PP-VL', 1, 'Route', 'RELEASED')", [t, org]).lastInsertId);
    run(h.db, "INSERT INTO mes_operations (tenant_id, plan_id, sequence, code, name, node_id, setup_minutes, run_minutes_per_unit) VALUES (?, ?, 10, 'OP10', 'Cut', ?, 30, 10)", [t, plan, cells[0]]);
    run(h.db, `INSERT INTO mes_work_orders (tenant_id, organization_id, seq, number, plan_id, quantity, priority, due_date, status)
               SELECT ?, ?, 90000 + g, 'WO-VL' || g, ?, 10, 3, to_char(current_date + (g % 120), 'YYYY-MM-DD'), 'RELEASED' FROM generate_series(1, ?) g`, [t, org, plan, LINES / 2]);
    run(h.db, `INSERT INTO mes_work_order_operations (tenant_id, work_order_id, plan_operation_id, sequence, code, name, node_id, planned_minutes, status)
               SELECT ?, w.id, (SELECT id FROM mes_operations WHERE plan_id = ? LIMIT 1), 10, 'OP10', 'Op', (ARRAY[${cells.join(",")}])[1 + (w.seq % ?)], 60 + (w.seq % 120), 'PENDING'
                 FROM mes_work_orders w WHERE w.tenant_id = ? AND w.plan_id = ?`, [t, plan, CENTRES, t, plan]);
    run(h.db, "ANALYZE");
    console.log(`seeded ${LINES} demand lines and ${LINES / 2} operations over ${CENTRES} centres in ${Math.round(performance.now() - t0)} ms`);
  });
  after(() => {
    console.log("\nVolume timings (ms):\n" + timings.map(([n, ms]) => `  ${String(ms).padStart(6)}  ${n}`).join("\n"));
    h?.close();
  });

  test("coverage over the whole demand book stays quick", async () => {
    const out = await timed("coverage (all lines)", COVERAGE_BUDGET_MS, () => runCoverage(h.db, h.tenant, {}));
    const result = out;
    assert.equal(result.lines.length, LINES);
  });

  test("capacity over fifty centres and half a year stays quick", async () => {
    const from = new Date().toISOString().slice(0, 10);
    const to = new Date(Date.now() + 182 * 86400000).toISOString().slice(0, 10);
    const v = await timed("capacity (50 centres x 26 weeks)", CAPACITY_BUDGET_MS, () => capacityView(h.db, h.tenant, { from, to, bucket: "week" }));
    assert.equal(v.centres.length, CENTRES);
    assert.ok(v.buckets.length >= 26);
  });

  test("a planning run over every short line stays quick", async () => {
    const r = await timed("planning run (all short lines)", PLAN_BUDGET_MS, () => createPlanRun(h.db, h.tenant, { name: "Volume" }, null, null));
    assert.ok(r.orders.length > 0);
    assert.ok(r.orders.length <= LINES);
  });

  test("a four-level bill of materials over 200 finished items plans quickly", async () => {
    const t = h.tenant; const org = h.DESIGN;
    const make = (prefix, count) => { for (let i = 1; i <= count; i += 1) run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, ?, ?, 'PART', 'RELEASED')", [t, org, `${prefix}-${i}`, `${prefix} ${i}`]); };
    make("MF", 200); make("MS", 40); make("MT", 20); make("MP", 100);
    const route = (code, components) => {
      const bom = Number(run(h.db, "INSERT INTO bom_headers (tenant_id, organization_id, bom_number, name, bom_type, status) VALUES (?, ?, ?, ?, 'MBOM', 'RELEASED')", [t, org, `MB-${code}`, code]).lastInsertId);
      const rev = Number(run(h.db, "INSERT INTO bom_revisions (tenant_id, organization_id, bom_id, revision_number, status) VALUES (?, ?, ?, 'A', 'RELEASED')", [t, org, bom]).lastInsertId);
      components.forEach(([child, quantity], i) => run(h.db, "INSERT INTO bom_lines (tenant_id, bom_revision_id, child_object_id, quantity, sequence, line_status) VALUES (?, ?, ?, ?, ?, 'ACTIVE')", [t, rev, child, quantity, i]));
      run(h.db, "INSERT INTO mes_process_plans (tenant_id, organization_id, code, revision, name, status, mbom_revision_id) VALUES (?, ?, ?, 1, 'Route', 'RELEASED', ?)", [t, org, code, rev]);
    };
    for (let i = 1; i <= 200; i += 1) route(`PP-MF-${i}`, [[`MS-${(i % 40) + 1}`, 2], [`MP-${(i % 100) + 1}`, 1]]);
    for (let j = 1; j <= 40; j += 1) route(`PP-MS-${j}`, [[`MT-${(j % 20) + 1}`, 2], [`MP-${((j * 3) % 100) + 1}`, 1]]);
    for (let k = 1; k <= 20; k += 1) route(`PP-MT-${k}`, [[`MP-${((k * 7) % 100) + 1}`, 3]]);
    for (const [prefix, count, supply] of [["MF", 200, "MAKE"], ["MS", 40, "MAKE"], ["MT", 20, "MAKE"], ["MP", 100, "BUY"]]) {
      run(h.db, `INSERT INTO ap_item_params (tenant_id, item_id, supply, make_plan_code, lead_time_days, min_lot) SELECT ?, id, ?, CASE WHEN ? = 'MAKE' THEN 'PP-' || item_number ELSE '' END, 3, 10 FROM pdm_items WHERE tenant_id = ? AND item_number LIKE ?`, [t, supply, supply, t, `${prefix}-%`]);
    }
    run(h.db, "DELETE FROM ap_demand WHERE tenant_id = ?", [t]);
    run(h.db, `INSERT INTO ap_demand (tenant_id, organization_id, number, source, customer, item_id, quantity, due_date, priority)
               SELECT ?, ?, 'DM-' || lpad(g::text, 7, '0'), 'IMPORT', 'Customer ' || (g % 40), i.id, 5 + (g % 20), to_char(current_date + 20 + (g % 120), 'YYYY-MM-DD'), 1 + (g % 5)
                 FROM generate_series(1, ?) g JOIN LATERAL (SELECT id FROM pdm_items WHERE tenant_id = ? AND item_number = 'MF-' || ((g % 200) + 1)) i ON true`, [t, org, LINES, t]);
    run(h.db, "ANALYZE");
    const r = await timed("multi-level planning run (4 levels, 2,000 lines)", MRP_BUDGET_MS, () => createPlanRun(h.db, t, { name: "Volume MRP" }, null, null));
    assert.equal(r.run.kpis.levels, 4);
    assert.ok(r.orders.some((o) => o.level === 3), "orders at the deepest level");
  });
});
