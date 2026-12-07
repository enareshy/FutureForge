// The database side of coverage: reads the open demand and, per item, stock, the open work orders of its make route, and the purchase supply, then asks the engine.
// Nothing is copied or stored: supply is read from MES and Procurement as it is now.
import { queryAllAsync } from "../../db-async.js";
import { listFilter } from "../access-control/engine.js";
import { moduleLicenseDecision } from "../deployment/module-licenses.js";
import { purchaseSupply, requisitionSupply } from "../mes-core/planner/material.js";
import { getPlanningSettings } from "../mes-core/planner/settings.js";
import { ADVANCED_PLANNING_RESOURCES as R } from "./constants.js";
import { coverage } from "./coverage.js";
import { DEMAND_OBJECT } from "./demand.js";
import { getSettings } from "./settings.js";

const num = (x) => Number(x ?? 0);
const dateOf = (text) => (text ? String(text).slice(0, 10) : null);

/** The open work orders (released or in progress, less what is already produced) of each make route in `codes`: Map of upper-case plan code to rows. */
async function openWorkOrdersByCode(db, tenant, codes) {
  const out = new Map(codes.map((c) => [c, []]));
  if (!codes.length) return out;
  const rows = await queryAllAsync(
    db,
    `SELECT upper(p.code) AS plan_code, w.id, w.number, w.quantity, w.due_date, (SELECT MAX(o.planned_end) FROM mes_work_order_operations o WHERE o.work_order_id = w.id AND o.planned_end IS NOT NULL) AS planned_end,
            COALESCE((SELECT SUM(l.quantity_initial) FROM mes_lots l WHERE l.work_order_id = w.id AND l.source = 'PRODUCED'), 0) AS made
       FROM mes_work_orders w JOIN mes_process_plans p ON p.id = w.plan_id
      WHERE w.tenant_id = ? AND upper(p.code) IN (${codes.map(() => "?").join(",")}) AND w.status IN ('RELEASED', 'IN_PROGRESS') ORDER BY w.number`,
    [tenant, ...codes]
  );
  for (const w of rows) {
    const remaining = num(w.quantity) - num(w.made);
    if (remaining > 1e-9) out.get(w.plan_code).push({ ref: w.number, quantity: remaining, date: dateOf(w.planned_end) || dateOf(w.due_date), risks: [] });
  }
  return out;
}

/** Free stock on hand per item id (available lots only), for the items given. */
export async function stockByItem(db, tenant, ids) {
  const out = new Map();
  if (!ids.length) return out;
  const marks = ids.map(() => "?").join(",");
  for (const r of await queryAllAsync(db, `SELECT item_id, COALESCE(SUM(quantity), 0) AS q FROM mes_stock_movements WHERE tenant_id = ? AND item_id IN (${marks}) AND (lot_id IS NULL OR lot_id IN (SELECT id FROM mes_lots WHERE status = 'AVAILABLE')) GROUP BY item_id`, [Number(tenant), ...ids])) out.set(Number(r.item_id), Math.max(0, num(r.q)));
  return out;
}

/** The ids of the open demand lines the caller may see within the scope's customer and date filters (department rules apply). */
export async function visibleDemandIds(db, tenantId, scope = {}) {
  const tenant = Number(tenantId);
  const clauses = ["d.tenant_id = ?", "d.status IN ('OPEN', 'PLANNED')"];
  const params = [tenant];
  if (scope.customer) { clauses.push("d.customer ILIKE ?"); params.push(`%${String(scope.customer).trim()}%`); }
  if (scope.from) { clauses.push("d.due_date >= ?"); params.push(String(scope.from)); }
  if (scope.to) { clauses.push("d.due_date <= ?"); params.push(String(scope.to)); }
  const access = await listFilter(db, { tenantId: tenant, resource: R.demand, objectType: DEMAND_OBJECT, orgColumn: "d.organization_id", idColumn: "d.id" });
  if (access) { clauses.push(access.sql); params.push(...access.params); }
  return (await queryAllAsync(db, `SELECT d.id FROM ap_demand d WHERE ${clauses.join(" AND ")}`, params)).map((r) => Number(r.id));
}

/** Keeps the lines whose demand id is in `ids` and counts them afresh. */
export function onlyLines(result, ids) {
  const keep = ids instanceof Set ? ids : new Set(ids);
  const lines = result.lines.filter((l) => keep.has(Number(l.demandId)));
  const count = (s) => lines.filter((l) => l.status === s).length;
  return { ...result, lines, kpis: { lines: lines.length, covered: count("COVERED"), at_risk: count("AT_RISK"), short: count("SHORT") } };
}

/**
 * The supply of each item (stock, work orders of its make route, purchase orders, firm planned orders) as the coverage engine reads it. `itemIds` maps item number to
 * item id. Stock and parameters are read for every item in one query each, and the work orders once per route.
 */
export async function loadSupply(db, tenant, itemIds, { today, purchasing, settings, buffer }) {
  const supply = {};
  const ids = [...new Set(itemIds.values())];
  // Stock and parameters for every item in one query each, and the work orders once per route, not once per item.
  const stock = ids.length ? await stockByItem(db, tenant, ids) : new Map();
  const planCodes = new Map();
  const firm = new Map(); // firm planned orders are supply: a make order like a work order, a buy order like a purchase order
  if (ids.length) {
    const marks = ids.map(() => "?").join(",");
    for (const r of await queryAllAsync(db, `SELECT item_id, make_plan_code FROM ap_item_params WHERE tenant_id = ? AND item_id IN (${marks})`, [tenant, ...ids])) planCodes.set(Number(r.item_id), r.make_plan_code);
    for (const r of await queryAllAsync(db, `SELECT id, number, kind, variant, item_id, quantity, due_date FROM ap_planned_orders WHERE tenant_id = ? AND status = 'FIRM' AND item_id IN (${marks})`, [tenant, ...ids])) {
      const key = Number(r.item_id);
      if (!firm.has(key)) firm.set(key, []);
      firm.get(key).push(r);
    }
  }
  // A make route has one set of work orders; if several items name the same route they cannot all have them, so the first item by number does.
  const routeOwner = new Map();
  const wantedCodes = [...new Set([...itemIds.values()].map((id) => String(planCodes.get(id) || "").toUpperCase()).filter(Boolean))];
  if (wantedCodes.length) {
    // the owner is the first item by number among every item that names the route, whatever this call is looking at
    for (const r of await queryAllAsync(db, `SELECT upper(p.make_plan_code) AS code, MIN(i.item_number) AS owner FROM ap_item_params p JOIN pdm_items i ON i.id = p.item_id WHERE p.tenant_id = ? AND p.supply = 'MAKE' AND upper(p.make_plan_code) IN (${wantedCodes.map(() => "?").join(",")}) GROUP BY upper(p.make_plan_code)`, [tenant, ...wantedCodes])) routeOwner.set(r.code, r.owner);
  }
  const routes = await openWorkOrdersByCode(db, tenant, [...new Set([...routeOwner.entries()].filter(([, owner]) => itemIds.has(owner)).map(([code]) => code))]);
  for (const [item, itemId] of itemIds) {
    const configured = planCodes.has(itemId);
    const raw = planCodes.get(itemId);
    const code = raw ? String(raw).toUpperCase() : "";
    const shared = code && routeOwner.get(code) !== item ? routeOwner.get(code) : null;
    // A line for outside processing is parts sent out for a work order's operation: they come back to that work order, never to stock, so they are not supply of the item.
    const purchase = purchasing ? [...(await purchaseSupply(db, tenant, itemId, { today, buffer })).filter((p) => p.source !== "OUTSIDE_PROCESSING"), ...(settings.count_requisitions ? await requisitionSupply(db, tenant, itemId, { excludeOutside: true }) : [])] : [];
    supply[item] = {
      stock: stock.get(itemId) || 0,
      workOrders: [...(code && !shared ? routes.get(code) || [] : []), ...(firm.get(itemId) || []).filter((f) => f.kind === "MAKE").map((f) => ({ ref: f.number, source: "PLANNED_ORDER", variant: f.variant || "", quantity: num(f.quantity), date: dateOf(f.due_date), risks: [] }))],
      purchase: [...purchase.map((p) => ({ uid: p.uid, ref: p.ref, source: p.source, quantity: p.quantity, date: p.expectedDate, risks: p.risks })), ...(firm.get(itemId) || []).filter((f) => f.kind === "BUY").map((f) => ({ uid: `PL${f.id}`, ref: f.number, variant: f.variant || "", quantity: num(f.quantity), date: dateOf(f.due_date), risks: [] }))],
      notes: [...(configured ? [] : ["no planning parameters"]), ...(shared ? [`${item} shares the route ${code} with ${shared}; its work orders count for ${shared}`] : [])],
    };
  }
  // Co-products: what the open work orders and the firm orders of other items' routes also yield is supply of these items.
  if (ids.length) {
    const nameOf = new Map([...itemIds].map(([number, id]) => [id, number]));
    const coRows = await queryAllAsync(db, `SELECT item_id AS main_id, co_item_id, quantity FROM ap_coproducts WHERE tenant_id = ? AND co_item_id IN (${ids.map(() => "?").join(",")})`, [tenant, ...ids]);
    if (coRows.length) {
      const mainIds = [...new Set(coRows.map((r) => Number(r.main_id)))];
      const marks = mainIds.map(() => "?").join(",");
      const mainCode = new Map((await queryAllAsync(db, `SELECT item_id, upper(make_plan_code) AS code FROM ap_item_params WHERE tenant_id = ? AND supply = 'MAKE' AND make_plan_code <> '' AND item_id IN (${marks})`, [tenant, ...mainIds])).map((r) => [Number(r.item_id), r.code]));
      // a shared route's work orders belong to its owner (the first item by number) alone, here as above
      const codes = [...new Set(mainCode.values())];
      const owners = new Map();
      if (codes.length) for (const r of await queryAllAsync(db, `SELECT upper(p.make_plan_code) AS code, MIN(i.item_number) AS owner FROM ap_item_params p JOIN pdm_items i ON i.id = p.item_id WHERE p.tenant_id = ? AND p.supply = 'MAKE' AND upper(p.make_plan_code) IN (${codes.map(() => "?").join(",")}) GROUP BY upper(p.make_plan_code)`, [tenant, ...codes])) owners.set(r.code, r.owner);
      const numberOf = new Map((await queryAllAsync(db, `SELECT id, item_number FROM pdm_items WHERE tenant_id = ? AND id IN (${marks})`, [tenant, ...mainIds])).map((r) => [Number(r.id), r.item_number]));
      for (const [id, code] of [...mainCode]) if (owners.get(code) !== numberOf.get(id)) mainCode.delete(id);
      const mainWos = await openWorkOrdersByCode(db, tenant, [...new Set(mainCode.values())]);
      const mainFirm = await queryAllAsync(db, `SELECT number, item_id, quantity, due_date FROM ap_planned_orders WHERE tenant_id = ? AND kind = 'MAKE' AND status = 'FIRM' AND item_id IN (${marks})`, [tenant, ...mainIds]);
      for (const r of coRows) {
        const target = supply[nameOf.get(Number(r.co_item_id))];
        const per = num(r.quantity);
        for (const w of mainWos.get(mainCode.get(Number(r.main_id))) || []) target.workOrders.push({ ref: w.ref, source: "CO_PRODUCT", quantity: w.quantity * per, date: w.date, risks: [] });
        for (const f of mainFirm.filter((x) => Number(x.item_id) === Number(r.main_id))) target.workOrders.push({ ref: f.number, source: "CO_PRODUCT", quantity: num(f.quantity) * per, date: dateOf(f.due_date), risks: [] });
      }
    }
  }
  return supply;
}

/** The problem for the engine, with the demand lines' details kept alongside. */
export async function buildCoverageProblem(db, tenantId, scope = {}, { now = new Date() } = {}) {
  const tenant = Number(tenantId);
  const today = now.toISOString().slice(0, 10);
  // The netting runs over every open line (only the item filter is safe, supply being per item): a filtered or department-limited view must show the answer the
  // whole plan gives, not supply that lines hidden from it have already taken.
  const clauses = ["d.tenant_id = ?", "d.status IN ('OPEN', 'PLANNED')"];
  const params = [tenant];
  if (scope.item) { clauses.push("lower(i.item_number) = lower(?)"); params.push(String(scope.item).trim()); }
  const rows = await queryAllAsync(db, `SELECT d.*, i.item_number, i.name AS item_name FROM ap_demand d JOIN pdm_items i ON i.id = d.item_id WHERE ${clauses.join(" AND ")} ORDER BY d.due_date, d.priority, d.id`, params);
  const shown = new Set(await visibleDemandIds(db, tenant, scope));
  const purchasing = (await moduleLicenseDecision(db, tenant, "procurement")).allowed;
  const settings = await getSettings(db, tenant);
  const buffer = (await getPlanningSettings(db, tenant)).no_date_buffer_days;
  const itemIds = new Map(rows.map((r) => [r.item_number, Number(r.item_id)]));
  const supply = await loadSupply(db, tenant, itemIds, { today, purchasing, settings, buffer });
  const demand = rows.map((r) => ({ id: Number(r.id), number: r.number, item: r.item_number, quantity: num(r.quantity), due_date: r.due_date, priority: Number(r.priority), variant: r.variant || "" }));
  return { problem: { today, demand, supply }, purchasing, shown, details: new Map(rows.map((r) => [Number(r.id), r])) };
}

/** Coverage for the open demand in scope: { lines, kpis, purchasing_available, as_of }. */
export async function runCoverage(db, tenantId, scope = {}, options = {}) {
  const { problem, purchasing, shown, details } = await buildCoverageProblem(db, tenantId, scope, options);
  const whole = coverage(problem);
  const stockUsed = {};
  for (const l of whole.lines) for (const c of l.covered) if (c.source === "STOCK") stockUsed[l.item] = (stockUsed[l.item] || 0) + Number(c.quantity);
  const result = onlyLines(whole, shown);
  return {
    as_of: problem.today, purchasing_available: purchasing, kpis: result.kpis, stock_used: stockUsed,
    lines: result.lines.map((l) => { const d = details.get(l.demandId); return { ...l, customer: d.customer, external_ref: d.external_ref, line_ref: d.line_ref, item_name: d.item_name, priority: Number(d.priority), uom: d.uom, variant: d.variant || "", demand_status: d.status }; }),
  };
}
