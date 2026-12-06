// The database side of coverage: reads the open demand and, per item, stock, the open work orders of its make route, and the purchase supply, then asks the engine.
// Nothing is copied or stored: supply is read from MES and Procurement as it is now.
import { queryAllAsync, queryOneAsync } from "../../db-async.js";
import { listFilter } from "../access-control/engine.js";
import { moduleLicenseDecision } from "../deployment/module-licenses.js";
import { onHandOf, purchaseSupply, requisitionSupply } from "../mes-core/planner/material.js";
import { getPlanningSettings } from "../mes-core/planner/settings.js";
import { ADVANCED_PLANNING_RESOURCES as R } from "./constants.js";
import { coverage } from "./coverage.js";
import { DEMAND_OBJECT } from "./demand.js";
import { getSettings } from "./settings.js";

const num = (x) => Number(x ?? 0);
const dateOf = (text) => (text ? String(text).slice(0, 10) : null);

async function openWorkOrders(db, tenant, planCode) {
  const rows = await queryAllAsync(
    db,
    `SELECT w.id, w.number, w.quantity, w.due_date, (SELECT MAX(o.planned_end) FROM mes_work_order_operations o WHERE o.work_order_id = w.id AND o.planned_end IS NOT NULL) AS planned_end,
            COALESCE((SELECT SUM(l.quantity_initial) FROM mes_lots l WHERE l.work_order_id = w.id AND l.source = 'PRODUCED'), 0) AS made
       FROM mes_work_orders w JOIN mes_process_plans p ON p.id = w.plan_id
      WHERE w.tenant_id = ? AND upper(p.code) = ? AND w.status IN ('RELEASED', 'IN_PROGRESS') ORDER BY w.number`,
    [tenant, String(planCode).toUpperCase()]
  );
  return rows.map((w) => ({ ref: w.number, quantity: num(w.quantity) - num(w.made), date: dateOf(w.planned_end) || dateOf(w.due_date), risks: [] })).filter((w) => w.quantity > 1e-9);
}

/** The problem for the engine, with the demand lines' details kept alongside. */
export async function buildCoverageProblem(db, tenantId, scope = {}, { now = new Date() } = {}) {
  const tenant = Number(tenantId);
  const today = now.toISOString().slice(0, 10);
  const clauses = ["d.tenant_id = ?", "d.status IN ('OPEN', 'PLANNED')"];
  const params = [tenant];
  if (scope.item) { clauses.push("lower(i.item_number) = lower(?)"); params.push(String(scope.item).trim()); }
  if (scope.customer) { clauses.push("d.customer ILIKE ?"); params.push(`%${String(scope.customer).trim()}%`); }
  if (scope.from) { clauses.push("d.due_date >= ?"); params.push(String(scope.from)); }
  if (scope.to) { clauses.push("d.due_date <= ?"); params.push(String(scope.to)); }
  const access = await listFilter(db, { tenantId: tenant, resource: R.demand, objectType: DEMAND_OBJECT, orgColumn: "d.organization_id", idColumn: "d.id" });
  if (access) { clauses.push(access.sql); params.push(...access.params); }
  const rows = await queryAllAsync(db, `SELECT d.*, i.item_number, i.name AS item_name FROM ap_demand d JOIN pdm_items i ON i.id = d.item_id WHERE ${clauses.join(" AND ")} ORDER BY d.due_date, d.priority, d.id`, params);
  const purchasing = (await moduleLicenseDecision(db, tenant, "procurement")).allowed;
  const settings = await getSettings(db, tenant);
  const buffer = (await getPlanningSettings(db, tenant)).no_date_buffer_days;
  const supply = {};
  for (const item of [...new Set(rows.map((r) => r.item_number))]) {
    const itemId = rows.find((r) => r.item_number === item).item_id;
    const params_ = await queryOneAsync(db, "SELECT make_plan_code FROM ap_item_params WHERE tenant_id = ? AND item_id = ?", [tenant, itemId]);
    const purchase = purchasing ? [...(await purchaseSupply(db, tenant, itemId, { today, buffer })), ...(settings.count_requisitions ? await requisitionSupply(db, tenant, itemId) : [])] : [];
    supply[item] = {
      stock: await onHandOf(db, tenant, itemId),
      workOrders: params_?.make_plan_code ? await openWorkOrders(db, tenant, params_.make_plan_code) : [],
      purchase: purchase.map((p) => ({ uid: p.uid, ref: p.ref, quantity: p.quantity, date: p.expectedDate, risks: p.risks })),
      notes: params_ ? [] : ["no planning parameters"],
    };
  }
  const demand = rows.map((r) => ({ id: Number(r.id), number: r.number, item: r.item_number, quantity: num(r.quantity), due_date: r.due_date, priority: Number(r.priority) }));
  return { problem: { today, demand, supply }, purchasing, details: new Map(rows.map((r) => [Number(r.id), r])) };
}

/** Coverage for the open demand in scope: { lines, kpis, purchasing_available, as_of }. */
export async function runCoverage(db, tenantId, scope = {}, options = {}) {
  const { problem, purchasing, details } = await buildCoverageProblem(db, tenantId, scope, options);
  const result = coverage(problem);
  return {
    as_of: problem.today, purchasing_available: purchasing, kpis: result.kpis,
    lines: result.lines.map((l) => { const d = details.get(l.demandId); return { ...l, customer: d.customer, external_ref: d.external_ref, line_ref: d.line_ref, item_name: d.item_name, priority: Number(d.priority), uom: d.uom, demand_status: d.status }; }),
  };
}
