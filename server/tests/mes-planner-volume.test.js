process.env.FILE_STORAGE_PROVIDER = "memory";

// Volume check for automatic scheduling (docs/MES_PLANNING.md). Opt-in: PLAN_VOLUME=1 (PLAN_OPS sets the number of operations, default 500; the budgets are PLAN_RUN_MS, default 5000,
// for a whole run, and PLAN_OUTLOOK_MS, default 2000, for the material outlook of 200 operations).
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { queryAll, queryOne, run } from "../db.js";
import { createRun } from "../services/mes-core/planner/runs.js";
import { createAllocationLedger, materialOutlook } from "../services/mes-core/planner/material.js";
import { startAccessHarness } from "./access-harness.js";

const ON = process.env.PLAN_VOLUME === "1";
const OPS = Number(process.env.PLAN_OPS || 500);
const RUN_MS = Number(process.env.PLAN_RUN_MS || 5000);
const OUTLOOK_MS = Number(process.env.PLAN_OUTLOOK_MS || 2000);
const ALL = ["read", "create", "update", "delete"];
const GRANTS = { "iam.mes-core.overview": ["read"], "iam.mes-core.factory": ALL, "iam.mes-core.resources": ALL, "iam.mes-core.plans": ALL, "iam.mes-core.work-orders": ALL, "iam.mes-core.tracking": ["read", "update"], "iam.mes-core.inventory": ALL, "iam.pdm.items": ["read"], "iam.bom.boms": ["read"], "iam.bom.revisions": ["read"] };

describe("MES planning volume", { skip: !ON }, () => {
  let h; let matPlan; let plainPlan;
  const base = "/api/v1/mes-core";
  const api = (method, path, body) => h.api("designer", method, `${base}${path}`, body);

  before(async () => {
    h = await startAccessHarness({ prefix: "mesvol", grants: GRANTS });
    for (const m of ["mes_core", "procurement"]) assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/${m}`, { enabled: true, source: "contract" })).status, 200);
    const site = (await h.api("englead", "POST", `${base}/factory/nodes`, { node_type: "SITE", code: "VL-SITE", name: "Site" })).body;
    const area = (await h.api("englead", "POST", `${base}/factory/nodes`, { node_type: "AREA", code: "VL-HALL", name: "Hall", parent_id: site.id, organization_id: h.DESIGN })).body;
    const cell = (await api("POST", "/factory/nodes", { node_type: "CELL", code: "VL-C1", name: "Cell", parent_id: area.id })).body;
    assert.equal((await api("POST", `/factory/nodes/${cell.id}/shifts`, { code: "DAY", name: "Day", weekdays: "1,2,3,4,5,6", start_time: "06:00", end_time: "18:00" })).status, 201);
    run(h.db, "INSERT INTO mes_resources (tenant_id, organization_id, node_id, code, name, resource_type, status) SELECT ?, ?, ?, 'VL-M' || g, 'Machine ' || g, 'MACHINE', 'ACTIVE' FROM generate_series(1, 50) g", [h.tenant, h.DESIGN, cell.id]);
    const nut = Number(run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, 'VL-NUT', 'Nut', 'PART', 'RELEASED')", [h.tenant, h.DESIGN]).lastInsertId);
    assert.equal((await api("PUT", "/items/VL-NUT/tracking", { mode: "LOT", stock_controlled: true })).status, 200);
    const header = Number(run(h.db, "INSERT INTO bom_headers (tenant_id, organization_id, bom_number, name, bom_type, status) VALUES (?, ?, 'VL-MBOM', 'MBOM', 'MBOM', 'RELEASED')", [h.tenant, h.DESIGN]).lastInsertId);
    const rev = Number(run(h.db, "INSERT INTO bom_revisions (tenant_id, organization_id, bom_id, revision_number, status) VALUES (?, ?, ?, 'A', 'RELEASED')", [h.tenant, h.DESIGN, header]).lastInsertId);
    const bomLine = Number(run(h.db, "INSERT INTO bom_lines (tenant_id, organization_id, bom_revision_id, child_object_id, quantity, uom, find_number, sequence, line_status) VALUES (?, ?, ?, 'VL-NUT', 2, 'EA', 10, 10, 'ACTIVE')", [h.tenant, h.DESIGN, rev]).lastInsertId);
    const mk = async (code, withMaterial) => {
      const plan = (await api("POST", "/process-plans", { code, name: code, ...(withMaterial ? { mbom_revision_id: rev } : {}) })).body;
      await api("POST", `/process-plans/${plan.id}/operations`, { name: "Work", node_id: cell.id, setup_minutes: 20, run_minutes_per_unit: 5 });
      assert.equal((await api("POST", `/process-plans/${plan.id}/operations/OP10/resources`, { resource_type: "MACHINE" })).status, 201);
      if (withMaterial) assert.equal((await api("POST", `/process-plans/${plan.id}/operations/OP10/materials`, { bom_line_id: bomLine })).status, 201);
      assert.equal((await api("POST", `/process-plans/${plan.id}/release`)).status, 200);
      return queryOne(h.db, "SELECT id FROM mes_process_plans WHERE tenant_id = ? AND code = ?", [h.tenant, code]).id;
    };
    plainPlan = await mk("VL-PLAIN", false);
    matPlan = await mk("VL-MAT", true);
    const seed = (plan, count, prefix) => {
      run(h.db, `INSERT INTO mes_work_orders (tenant_id, organization_id, seq, number, name, plan_id, quantity, priority, due_date, status, released_at)
        SELECT ?, ?, (SELECT COALESCE(MAX(seq), 0) FROM mes_work_orders WHERE tenant_id = ?) + g, ? || g, 'Volume ' || g, ?, 2 + (g % 10), 1 + (g % 5), to_char(current_date + ((g % 30) + 3)::int, 'YYYY-MM-DD'), 'RELEASED', to_char(now(), 'YYYY-MM-DD HH24:MI:SS') FROM generate_series(1, ?) g`, [h.tenant, h.DESIGN, h.tenant, prefix, plan, count]);
      run(h.db, `INSERT INTO mes_work_order_operations (tenant_id, work_order_id, plan_operation_id, sequence, code, name, node_id, planned_minutes)
        SELECT w.tenant_id, w.id, o.id, o.sequence, o.code, o.name, o.node_id, o.setup_minutes + o.run_minutes_per_unit * w.quantity FROM mes_work_orders w JOIN mes_operations o ON o.plan_id = w.plan_id WHERE w.tenant_id = ? AND w.number LIKE ? || '%'`, [h.tenant, prefix]);
    };
    seed(plainPlan, OPS, "VP-");
    seed(matPlan, 200, "VM-");
    run(h.db, "INSERT INTO mes_vendors (tenant_id, organization_id, code, name, status) VALUES (?, ?, 'VLV-1', 'Volume vendor', 'QUALIFIED')", [h.tenant, h.DESIGN]);
    run(h.db, "ANALYZE");
    await api("GET", "/work-orders?pageSize=1").catch(() => null);
    const v1 = queryOne(h.db, "SELECT id FROM mes_vendors WHERE tenant_id = ? LIMIT 1", [h.tenant]);
    run(h.db, "INSERT INTO proc_orders (tenant_id, organization_id, number, vendor_id, mode, status, currency, subtotal_minor, tax_minor, total_minor, source_kind, sent_at) SELECT ?, ?, 'PO-VL' || g, ?, 'PLATFORM', 'SENT', 'INR', 0, 0, 0, 'MANUAL', to_char(now(), 'YYYY-MM-DD HH24:MI:SS') FROM generate_series(1, 100) g", [h.tenant, h.DESIGN, v1.id]);
    run(h.db, "INSERT INTO proc_order_lines (tenant_id, order_id, line_no, kind, item_id, quantity, uom, unit_price_minor, line_total_minor, received_quantity) SELECT o.tenant_id, o.id, 1, 'ITEM', ?, 10, 'EA', 100, 0, 0 FROM proc_orders o WHERE o.tenant_id = ? AND o.number LIKE 'PO-VL%'", [nut, h.tenant]);
    run(h.db, "INSERT INTO proc_order_schedules (tenant_id, order_line_id, due_date, quantity, confirmed_date, received_quantity) SELECT l.tenant_id, l.id, to_char(current_date + (l.id % 20)::int, 'YYYY-MM-DD'), 10, NULL, 0 FROM proc_order_lines l WHERE l.tenant_id = ?", [h.tenant]);
  });
  after(() => h?.close());

  test(`a run over ${OPS} operations and 50 machines stays inside the budget`, async () => {
    const t0 = performance.now();
    const r = await createRun(h.db, h.tenant, { profile: { name: "Volume", rule: "EDD", direction: "FORWARD", mode: "REPLAN", material: "IGNORE", horizon_days: 120 }, scope: { workOrders: queryAll(h.db, "SELECT number FROM mes_work_orders WHERE tenant_id = ? AND number LIKE 'VP-%'", [h.tenant]).map((x) => x.number) } }, null, null);
    const ms = Math.round(performance.now() - t0);
    console.log(`run over ${OPS} operations: ${ms} ms, placed ${r.proposal.placements.length}, unplaced ${r.proposal.unplaced.length}`);
    assert.equal(r.proposal.placements.length + r.proposal.unplaced.length, OPS);
    assert.ok(ms <= RUN_MS, `${ms} ms is over the ${RUN_MS} ms budget`);
  });

  test("the material outlook for 200 operations stays inside the budget", async () => {
    const ops = queryAll(h.db, "SELECT o.*, w.quantity AS wq, w.id AS wid FROM mes_work_order_operations o JOIN mes_work_orders w ON w.id = o.work_order_id WHERE w.tenant_id = ? AND w.number LIKE 'VM-%' LIMIT 200", [h.tenant]);
    assert.equal(ops.length, 200);
    // As a run does it: one allocation ledger (and its cache of stock and supply) for all the operations.
    const ledger = createAllocationLedger();
    const t0 = performance.now();
    for (const o of ops) await materialOutlook(h.db, h.tenant, { id: o.wid, quantity: o.wq }, o, { ledger });
    const ms = Math.round(performance.now() - t0);
    console.log(`outlook for 200 operations in one run: ${ms} ms`);
    assert.ok(ms <= OUTLOOK_MS, `${ms} ms is over the ${OUTLOOK_MS} ms budget`);
    // One operation on its own (a badge on a screen) has no cache to lean on and must still be quick.
    const t1 = performance.now();
    await materialOutlook(h.db, h.tenant, { id: ops[0].wid, quantity: ops[0].wq }, ops[0]);
    const single = Math.round(performance.now() - t1);
    console.log(`outlook for one operation: ${single} ms`);
    assert.ok(single <= 250, `${single} ms for one operation`);
  });
});
