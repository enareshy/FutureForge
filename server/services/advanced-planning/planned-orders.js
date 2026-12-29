// Planned orders: what a planning run proposes to make or buy, and the review of it (edit, firm, cancel). A planning run reads the coverage of the open demand, plans
// what is short, and stores the proposals; nothing outside this module changes until a planner releases one (release.js). Firm orders count as supply in coverage.
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { canReadRecord, defaultOwnerOrg, guardCreate, guardRecord, listFilter } from "../access-control/engine.js";
import { writeAuditAsync } from "../audit.js";
import { HttpError } from "../../validation.js";
import { getPlanningSettings } from "../mes-core/planner/settings.js";
import { ADVANCED_PLANNING_RESOURCES as R } from "./constants.js";
import { capacityView } from "./capacity.js";
import { getDemand } from "./demand.js";
import { loadBoms, loadModel, loadParams } from "./bom.js";
import { planningForecastVersion } from "./forecast.js";
import { buildCoverageProblem, runCoverage, stockByItem } from "./coverage-data.js";
import { validDate } from "./dates.js";
import { publishApEvent } from "./events.js";
import { forecastDemand, mrp } from "./mrp.js";
import { plan } from "./planning.js";
import { checkCoverageScope } from "./runs.js";
import { getSettings } from "./settings.js";

export const PLANNED_OBJECT = "ap_planned_order";
const bad = (message) => new HttpError(422, message);
const num = (x) => Number(x);
const json = (text, fallback) => { try { return JSON.parse(text); } catch { return fallback; } };

const SELECT = "SELECT o.*, i.item_number, i.name AS item_name, v.code AS vendor_code FROM ap_planned_orders o JOIN pdm_items i ON i.id = o.item_id LEFT JOIN mes_vendors v ON v.id = o.vendor_id";
export const publicPlanned = (r) => ({
  id: Number(r.id), number: r.number, run_id: r.run_id == null ? null : Number(r.run_id), kind: r.kind, item: r.item_number, item_name: r.item_name, quantity: num(r.quantity), uom: r.uom,
  variant: r.variant || "", level: Number(r.level ?? 0), parents: json(r.parents_json, []), start_date: r.start_date, due_date: r.due_date, priority: Number(r.priority), status: r.status, vendor: r.vendor_code || "", plan_code: r.plan_code, notes: r.notes,
  pegging: json(r.pegging_json, []), warnings: json(r.warnings_json, []), released_ref: r.released_ref, released_at: r.released_at, created_at: r.created_at, updated_at: r.updated_at,
});

async function takeNumber(db, tenant) {
  const row = await queryOneAsync(db, "INSERT INTO ap_counters (tenant_id, kind, value) VALUES (?, 'planned', 1) ON CONFLICT (tenant_id, kind) DO UPDATE SET value = ap_counters.value + 1 RETURNING value", [tenant]);
  return `PL-${String(Number(row.value)).padStart(6, "0")}`;
}

/** The planned order a caller may see (404 otherwise); `action` also checks the caller may change it. */
export async function requirePlanned(db, tenant, ref, action = "read") {
  const key = String(ref ?? "").trim();
  const row = /^[0-9]+$/.test(key) ? await queryOneAsync(db, `${SELECT} WHERE o.id = ? AND o.tenant_id = ?`, [Number(key), tenant]) : await queryOneAsync(db, `${SELECT} WHERE o.number = ? AND o.tenant_id = ?`, [key.toUpperCase(), tenant]);
  if (!row || !(await canReadRecord(db, { tenantId: tenant, resource: R.runs, objectType: PLANNED_OBJECT, row }))) throw new HttpError(404, "Planned order not found");
  if (action !== "read") await guardRecord(db, { tenantId: tenant, resource: R.runs, action, objectType: PLANNED_OBJECT, row });
  return row;
}

export async function getPlannedOrder(db, tenantId, ref) {
  return publicPlanned(await requirePlanned(db, Number(tenantId), ref));
}

export async function listPlannedOrders(db, tenantId, { status, kind, item, run, q, page, pageSize } = {}) {
  const tenant = Number(tenantId);
  const clauses = ["o.tenant_id = ?"];
  const params = [tenant];
  if (status) { clauses.push("o.status = ?"); params.push(String(status).toUpperCase()); }
  if (kind) { clauses.push("o.kind = ?"); params.push(String(kind).toUpperCase()); }
  if (item) { clauses.push("lower(i.item_number) = lower(?)"); params.push(String(item).trim()); }
  if (run) { clauses.push("o.run_id = ?"); params.push(Number(run)); }
  if (q) { clauses.push("(o.number ILIKE ? OR i.item_number ILIKE ? OR i.name ILIKE ?)"); params.push(`%${String(q).trim()}%`, `%${String(q).trim()}%`, `%${String(q).trim()}%`); }
  const access = await listFilter(db, { tenantId: tenant, resource: R.runs, objectType: PLANNED_OBJECT, orgColumn: "o.organization_id", idColumn: "o.id" });
  if (access) { clauses.push(access.sql); params.push(...access.params); }
  const size = Math.min(500, Math.max(1, Number(pageSize) || 50));
  const pg = Math.max(1, Number(page) || 1);
  const where = clauses.join(" AND ");
  const total = Number((await queryOneAsync(db, `SELECT COUNT(*) AS c FROM ap_planned_orders o JOIN pdm_items i ON i.id = o.item_id WHERE ${where}`, params)).c);
  const rows = await queryAllAsync(db, `${SELECT} WHERE ${where} ORDER BY o.due_date, o.id LIMIT ? OFFSET ?`, [...params, size, (pg - 1) * size]);
  return { items: rows.map(publicPlanned), total, page: pg, page_size: size };
}

/** The orders of a single-level run (multi-level off): the stage 2 behaviour, with each order's pegging in the common shape. */
export async function computeSingle(db, tenant, scope, settings) {
  const cov = await runCoverage(db, tenant, scope);
  const itemKeys = [...new Set(cov.lines.map((l) => String(l.item).toLowerCase()))];
  const itemRows = itemKeys.length ? await queryAllAsync(db, `SELECT id, item_number FROM pdm_items WHERE tenant_id = ? AND lower(item_number) IN (${itemKeys.map(() => "?").join(",")})`, [tenant, ...itemKeys]) : [];
  const idOf = new Map(itemRows.map((r) => [r.item_number, Number(r.id)]));
  const stock = await stockByItem(db, tenant, [...idOf.values()]);
  const used = new Map(Object.entries(cov.stock_used || {}));
  const { byItem, vendors } = await loadParams(db, tenant, [...idOf.values()]);
  for (const [item, p] of Object.entries(byItem)) p.on_hand = Math.max(0, (stock.get(idOf.get(item)) || 0) - (used.get(item) || 0));
  const shorts = cov.lines.filter((l) => l.status === "SHORT" && l.shortfall > 0).map((l) => ({ demandId: l.demandId, number: l.number, item: l.item, shortfall: l.shortfall, due_date: l.due_date, priority: l.priority, variant: l.variant || "" }));
  // Nothing is exploded here, so only an item's own bill tells whether its variants are planned apart.
  const made = Object.entries(byItem).filter(([, p]) => p.supply === "MAKE").map(([item, p]) => ({ item_number: item, make_plan_code: p.make_plan_code }));
  const sensitive = new Set(made.length ? Object.entries((await loadBoms(db, tenant, made)).bom).filter(([, kids]) => kids.some((k) => k.variant)).map(([item]) => item) : []);
  const planned = plan({ today: cov.as_of, bucket: settings.bucket, lines: shorts.map((l) => ({ ...l, variant: sensitive.has(l.item) ? l.variant || "" : "" })), params: byItem });
  const orders = planned.orders.map((o, i) => ({ ...o, key: `O${i + 1}`, level: 0, parents: [], pegging: o.pegging.map((p) => ({ demandId: p.demandId, forecastId: null, number: p.number, quantity: p.quantity, kind: "DEMAND" })) }));
  return { today: cov.as_of, orders, skipped: planned.skipped, kpis: { ...planned.kpis, unplanned: 0, levels: orders.length ? 1 : 0 }, warnings: [], idOf, vendors, scopeItemNumbers: cov.lines.map((l) => l.item), seen: new Set(cov.lines.map((l) => Number(l.demandId))), multi: false, forecastLive: null, forecastPlanned: new Set() };
}

/** The orders of a multi-level run: all open demand is netted, only the lines in scope (and visible) are planned, forecast of the active version is added. */
export async function computeMulti(db, tenant, scope, settings) {
  const { problem, purchasing, shown, details } = await buildCoverageProblem(db, tenant, scope);
  const today = problem.today;
  const demand = problem.demand.map((d) => ({ ...d, plan: shown.has(d.id) }));
  const seed = new Map(problem.demand.map((d) => [d.item, Number(details.get(d.id).item_id)]));
  // Forecast is looked at by a run over everything (or one item), not by a run for one customer or a date range. `forecastLive` is every line of the active version;
  // `forecastPlanned` those this run read and may plan; proposals pegged to forecast are replaced only when the run replans them or the line is no longer live.
  let forecastLive = null;
  const forecastPlanned = new Set();
  if (!scope.customer && !scope.from && !scope.to) {
    forecastLive = new Set();
    // the planning settings' forecast version, or the default one ("Plan") when none is chosen, so a forecast typed without a version is planned
    const forecastVersion = planningForecastVersion(settings);
    if (settings.include_forecast) {
      for (const r of await queryAllAsync(db, "SELECT id FROM ap_forecast WHERE tenant_id = ? AND version = ?", [tenant, forecastVersion])) forecastLive.add(Number(r.id));
      const clauses = ["f.tenant_id = ?", "f.version = ?"];
      const params = [tenant, forecastVersion];
      if (scope.item) { clauses.push("lower(i.item_number) = lower(?)"); params.push(String(scope.item).trim()); }
      const rows = await queryAllAsync(db, `SELECT f.id, f.item_id, f.period_start, f.quantity, f.variant, f.organization_id, i.item_number FROM ap_forecast f JOIN pdm_items i ON i.id = f.item_id WHERE ${clauses.join(" AND ")} ORDER BY f.period_start, f.id`, params);
      const access = await listFilter(db, { tenantId: tenant, resource: R.demand, objectType: "ap_forecast", orgColumn: "f.organization_id", idColumn: "f.id" });
      const seeable = access ? new Set((await queryAllAsync(db, `SELECT f.id FROM ap_forecast f WHERE f.tenant_id = ? AND f.version = ? AND ${access.sql}`, [tenant, forecastVersion, ...access.params])).map((r) => Number(r.id))) : null;
      for (const r of rows) if (!seeable || seeable.has(Number(r.id))) forecastPlanned.add(Number(r.id));
      const wanted = forecastDemand({ today, bucket: settings.bucket, fenceDays: settings.forecast_fence_days, forecast: rows.map((r) => ({ id: Number(r.id), item: r.item_number, variant: r.variant || "", period_start: r.period_start, quantity: num(r.quantity) })), actual: problem.demand });
      const idByForecast = new Map(rows.map((r) => [Number(r.id), Number(r.item_id)]));
      wanted.forEach((f, k) => {
        seed.set(f.item, idByForecast.get(f.forecastId));
        demand.push({ id: -(k + 1), number: `Forecast ${f.period_start}`, item: f.item, quantity: f.quantity, due_date: f.due_date, priority: 3, kind: "FORECAST", variant: f.variant, forecastId: f.forecastId, plan: forecastPlanned.has(f.forecastId) });
      });
    }
  }
  // Firm make orders already decided still ask for their components.
  const plannedDemand = new Set(demand.filter((d) => d.plan && d.forecastId == null).map((d) => d.id));
  const firmRows = await queryAllAsync(db, "SELECT o.number, o.quantity, o.start_date, o.priority, o.variant, o.pegging_json, i.item_number FROM ap_planned_orders o JOIN pdm_items i ON i.id = o.item_id WHERE o.tenant_id = ? AND o.status = 'FIRM' AND o.kind = 'MAKE'", [tenant]);
  const firmDemandIds = [...new Set(firmRows.flatMap((f) => json(f.pegging_json, []).map((p) => Number(p.demand_id)).filter(Boolean)))];
  const openFirm = new Set(firmDemandIds.length ? (await queryAllAsync(db, `SELECT id FROM ap_demand WHERE tenant_id = ? AND status IN ('OPEN', 'PLANNED') AND id IN (${firmDemandIds.map(() => "?").join(",")})`, [tenant, ...firmDemandIds])).map((r) => Number(r.id)) : []);
  const firm = firmRows.map((f) => {
    const roots = json(f.pegging_json, []).map((p) => ({ demandId: p.demand_id ?? null, forecastId: p.forecast_id ?? null, number: p.number, quantity: num(p.quantity), kind: p.kind || "DEMAND" }));
    const outside = roots.some((r) => (r.demandId != null && openFirm.has(r.demandId) && !plannedDemand.has(r.demandId)) || (r.forecastId != null && forecastLive?.has(r.forecastId) && !forecastPlanned.has(r.forecastId)));
    return { key: f.number, item: f.item_number, variant: f.variant || "", quantity: num(f.quantity), start_date: f.start_date, priority: Number(f.priority), roots, plan: !outside };
  });
  for (const f of firm) if (!seed.has(f.item)) { const row = await queryOneAsync(db, "SELECT id FROM pdm_items WHERE tenant_id = ? AND item_number = ?", [tenant, f.item]); if (row) seed.set(f.item, Number(row.id)); }
  const buffer = (await getPlanningSettings(db, tenant)).no_date_buffer_days;
  const model = await loadModel(db, tenant, seed, { today, purchasing, settings, buffer });
  const result = mrp({ today, bucket: settings.bucket, demand, supply: model.supply, params: model.params, bom: model.bom, coproducts: model.coproducts, firm });
  for (const o of result.orders) for (const w of model.warnings[o.item] || []) if (!o.warnings.includes(w)) o.warnings.push(w);
  result.kpis.warnings = result.orders.reduce((t, o) => t + o.warnings.length, 0);
  return { today, orders: result.orders, skipped: result.skipped, kpis: result.kpis, warnings: result.warnings, at_risk: result.at_risk, purchase_used: result.purchase_used, idOf: model.items, vendors: model.vendors, scopeItemNumbers: demand.filter((d) => d.plan).map((d) => d.item), seen: plannedDemand, multi: true, forecastLive, forecastPlanned };
}

/**
 * A planning run: reads the open demand (and the forecast of the active version), plans what is short (level by level through the bills of materials unless
 * multi-level is off) and stores the proposals. It replaces the proposed (not firm or released) orders it supersedes: all of them for a run over everything, or
 * those of the items in scope, and only when the run replans all the demand they serve.
 */
export async function createPlanRun(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const scope = checkCoverageScope(body.scope);
  const name = String(body.name ?? "").trim().slice(0, 120) || `Plan ${nowIso()}`;
  const owner = defaultOwnerOrg(null);
  await guardCreate(db, { tenantId: tenant, resource: R.runs, ownerOrg: owner });
  const settings = await getSettings(db, tenant);
  const planned = settings.multi_level ? await computeMulti(db, tenant, scope, settings) : await computeSingle(db, tenant, scope, settings);
  const { idOf, vendors } = planned;
  const scopeItems = [...new Set(planned.scopeItemNumbers.map((n) => idOf.get(n)).filter((x) => x != null))];
  if (scope.item) {
    const wanted = await queryOneAsync(db, "SELECT id FROM pdm_items WHERE tenant_id = ? AND lower(item_number) = lower(?)", [tenant, String(scope.item).trim()]);
    if (wanted && !scopeItems.includes(Number(wanted.id))) scopeItems.push(Number(wanted.id));
  }

  const result = await transactionAsync(db, async () => {
    const made = await runAsync(db, "INSERT INTO ap_runs (tenant_id, name, kind, scope_json, settings_json, status, results_json, kpis_json, created_by) VALUES (?, ?, 'MRP', ?, ?, 'PROPOSED', ?, ?, ?)",
      [tenant, name, JSON.stringify(scope), JSON.stringify(settings), JSON.stringify({ skipped: planned.skipped, warnings: planned.warnings, as_of: planned.today }), JSON.stringify(planned.kpis), actor?.id ?? null]);
    const runId = Number(made.lastInsertId);
    // A proposal is replaced only when this run replans all of it: none of the demand it serves may be open yet outside what this run looked at (another
    // customer's lines, other dates, lines the planner may not see); forecast-rooted proposals only by a run that included the forecast.
    const clauses = ["tenant_id = ?", "status = 'PROPOSED'"];
    const params = [tenant];
    if (!planned.multi && Object.keys(scope).length) { // a multi-level run decides by what each proposal serves, not by its item
      if (!scopeItems.length) clauses.push("1 = 0");
      else { clauses.push(`item_id IN (${scopeItems.map(() => "?").join(",")})`); params.push(...scopeItems); }
    }
    const access = await listFilter(db, { tenantId: tenant, resource: R.runs, objectType: PLANNED_OBJECT, orgColumn: "organization_id", idColumn: "id", action: "update" });
    if (access) { clauses.push(access.sql); params.push(...access.params); }
    const candidates = await queryAllAsync(db, `SELECT id, pegging_json FROM ap_planned_orders WHERE ${clauses.join(" AND ")}`, params);
    const pegged = [...new Set(candidates.flatMap((c) => json(c.pegging_json, []).map((p) => (p.demand_id == null ? 0 : Number(p.demand_id))).filter(Boolean)))];
    const open = new Set(pegged.length ? (await queryAllAsync(db, `SELECT id FROM ap_demand WHERE tenant_id = ? AND status IN ('OPEN', 'PLANNED') AND id IN (${pegged.map(() => "?").join(",")})`, [tenant, ...pegged])).map((r) => Number(r.id)) : []);
    const okToReplace = (p) => (p.demand_id == null ? (p.forecast_id != null && planned.forecastLive ? planned.forecastPlanned.has(Number(p.forecast_id)) || !planned.forecastLive.has(Number(p.forecast_id)) : false) : !open.has(Number(p.demand_id)) || planned.seen.has(Number(p.demand_id)));
    const replaced = candidates.filter((c) => json(c.pegging_json, []).every(okToReplace)).map((c) => Number(c.id));
    for (let at = 0; at < replaced.length; at += 500) {
      const part = replaced.slice(at, at + 500);
      await runAsync(db, `UPDATE ap_planned_orders SET status = 'CANCELLED', notes = CASE WHEN notes = '' THEN ? ELSE notes || '; ' || ? END, updated_at = ? WHERE status = 'PROPOSED' AND id IN (${part.map(() => "?").join(",")})`, [`superseded by ${name}`, `superseded by ${name}`, nowIso(), ...part]);
    }
    const ids = [];
    // Numbers are taken in one step and the orders inserted in chunks: a run can propose thousands of orders.
    const counter = planned.orders.length ? await queryOneAsync(db, "INSERT INTO ap_counters (tenant_id, kind, value) VALUES (?, 'planned', ?) ON CONFLICT (tenant_id, kind) DO UPDATE SET value = ap_counters.value + ? RETURNING value", [tenant, planned.orders.length, planned.orders.length]) : null;
    const first = counter ? Number(counter.value) - planned.orders.length + 1 : 0;
    const numberOf = new Map(planned.orders.map((o, i) => [o.key, `PL-${String(first + i).padStart(6, "0")}`]));
    for (let at = 0; at < planned.orders.length; at += 200) {
      const chunk = planned.orders.slice(at, at + 200);
      const params = [];
      const values = chunk.map((o) => {
        params.push(tenant, owner, runId, numberOf.get(o.key), o.kind, idOf.get(o.item), o.quantity, o.start_date, o.due_date, o.priority, o.level, o.variant || "",
          JSON.stringify(o.pegging.map((p) => ({ demand_id: p.demandId ?? null, forecast_id: p.forecastId ?? null, number: p.number, quantity: p.quantity, kind: p.kind || "DEMAND" }))),
          JSON.stringify(o.parents.map((k) => (k.startsWith("#") ? k.slice(1) : numberOf.get(k))).filter(Boolean)), JSON.stringify(o.warnings), o.kind === "MAKE" ? o.plan_code : "", o.kind === "BUY" ? vendors.get(o.item) ?? null : null);
        return "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";
      });
      const inserted = await queryAllAsync(db, `INSERT INTO ap_planned_orders (tenant_id, organization_id, run_id, number, kind, item_id, quantity, start_date, due_date, priority, level, variant, pegging_json, parents_json, warnings_json, plan_code, vendor_id) VALUES ${values.join(", ")} RETURNING id`, params);
      ids.push(...inserted.map((r) => Number(r.id)));
    }
    return { runId, ids };
  });
  await applyCapacityWarnings(db, tenant, result.ids.filter((_, i) => planned.orders[i].kind === "MAKE"));
  await writeAuditAsync(db, { actor, action: "advanced_planning.plan.run", resourceType: "ap_run", resourceId: result.runId, ip, details: { name, ...planned.kpis } });
  await publishApEvent(db, { eventType: "ApPlannedOrderChanged", objectType: "ap_run", objectId: result.runId, tenantId: tenant, organizationId: owner, payload: { change: "planned", orders: planned.kpis.orders } }, actor);
  const run = await queryOneAsync(db, "SELECT * FROM ap_runs WHERE id = ?", [result.runId]);
  const orders = result.ids.length ? (await queryAllAsync(db, `${SELECT} WHERE o.id IN (${result.ids.map(() => "?").join(",")}) ORDER BY o.level, o.due_date, o.id`, result.ids)).map(publicPlanned) : [];
  return { run: { id: Number(run.id), name: run.name, kind: run.kind, status: run.status, kpis: json(run.kpis_json, {}), skipped: planned.skipped, warnings: planned.warnings, created_at: run.created_at }, orders };
}

const FIELDS = ["quantity", "start_date", "due_date", "priority", "notes", "status"];

export async function updatePlannedOrder(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requirePlanned(db, tenant, ref, "update");
  if (!["PROPOSED", "FIRM"].includes(row.status)) throw new HttpError(409, `A ${row.status.toLowerCase()} planned order cannot be changed`);
  const next = { quantity: num(row.quantity), start_date: row.start_date, due_date: row.due_date, priority: Number(row.priority), notes: row.notes, status: row.status };
  for (const k of FIELDS) if (body[k] !== undefined) next[k] = body[k];
  const quantity = Number(next.quantity);
  if (!Number.isFinite(quantity) || quantity <= 0 || quantity > 1e12) throw bad("quantity must be a number above zero");
  for (const k of ["start_date", "due_date"]) if (next[k] != null && next[k] !== "" && !validDate(next[k])) throw bad(`${k} must be a date like 2027-03-31`);
  if (next.start_date && next.due_date && next.start_date > next.due_date) throw bad("start_date must not be after due_date");
  const priority = Number(next.priority);
  if (!Number.isInteger(priority) || priority < 1 || priority > 5) throw bad("priority must be a whole number from 1 to 5");
  if (!["PROPOSED", "FIRM"].includes(next.status)) throw bad("status can only be set to PROPOSED or FIRM (release and cancel have their own actions)");
  const notes = String(next.notes ?? "").slice(0, 1000);
  const done = await runAsync(db, "UPDATE ap_planned_orders SET quantity = ?, start_date = ?, due_date = ?, priority = ?, notes = ?, status = ?, updated_at = ? WHERE id = ? AND status IN ('PROPOSED', 'FIRM')", [quantity, next.start_date || null, next.due_date || null, priority, notes, next.status, nowIso(), row.id]);
  if (!done.changes) throw new HttpError(409, `${row.number} was released or changed by someone else`);
  await applyCapacityWarnings(db, tenant, [row.id]);
  await refreshNeighbourWarnings(db, tenant, [row.start_date, next.start_date], [Number(row.id)]);
  await writeAuditAsync(db, { actor, action: "advanced_planning.plan.update", resourceType: PLANNED_OBJECT, resourceId: row.id, ip, details: { number: row.number, status: next.status, quantity } });
  await publishApEvent(db, { eventType: "ApPlannedOrderChanged", objectType: PLANNED_OBJECT, objectId: row.id, tenantId: tenant, organizationId: row.organization_id, payload: { number: row.number, change: "updated" } }, actor);
  return publicPlanned(await queryOneAsync(db, `${SELECT} WHERE o.id = ?`, [row.id]));
}

export async function cancelPlannedOrder(db, tenantId, ref, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requirePlanned(db, tenant, ref, "update");
  if (!["PROPOSED", "FIRM"].includes(row.status)) throw new HttpError(409, `A ${row.status.toLowerCase()} planned order cannot be cancelled`);
  const done = await runAsync(db, "UPDATE ap_planned_orders SET status = 'CANCELLED', updated_at = ? WHERE id = ? AND status IN ('PROPOSED', 'FIRM')", [nowIso(), row.id]);
  if (!done.changes) throw new HttpError(409, `${row.number} was released or changed by someone else`);
  await refreshNeighbourWarnings(db, tenant, [row.start_date], [Number(row.id)]);
  await writeAuditAsync(db, { actor, action: "advanced_planning.plan.cancel", resourceType: PLANNED_OBJECT, resourceId: row.id, ip, details: { number: row.number } });
  await publishApEvent(db, { eventType: "ApPlannedOrderChanged", objectType: PLANNED_OBJECT, objectId: row.id, tenantId: tenant, organizationId: row.organization_id, payload: { number: row.number, change: "cancelled" } }, actor);
  return publicPlanned(await queryOneAsync(db, `${SELECT} WHERE o.id = ?`, [row.id]));
}

// ── Capacity warnings ─────────────────────────────────────────────────────────

const CAPACITY_WARNING = /would be overloaded in the week of|has no capacity in the week of/;
const DAY = 86400000;
const ms = (date) => Date.parse(`${date}T00:00:00Z`);
const iso = (t) => new Date(t).toISOString().slice(0, 10);

async function routeMinutes(db, tenant, planCode, quantity, cache) {
  const key = String(planCode).toUpperCase();
  if (!cache.has(key)) {
    const plan = await queryOneAsync(db, "SELECT id FROM mes_process_plans WHERE tenant_id = ? AND upper(code) = ? AND status = 'RELEASED' ORDER BY revision DESC LIMIT 1", [tenant, key]);
    cache.set(key, plan ? await queryAllAsync(db, "SELECT node_id, setup_minutes, run_minutes_per_unit FROM mes_operations WHERE plan_id = ? AND node_id IS NOT NULL", [plan.id]) : []);
  }
  return cache.get(key).map((o) => [Number(o.node_id), num(o.setup_minutes) + num(o.run_minutes_per_unit) * quantity]);
}

/**
 * Warnings for make orders that would overload a work centre in the week they start: the minutes of the order's route, with those of every other open make order
 * and the released work orders already there, against the centre's available minutes. A warning only, never a block. Returns Map<orderId, string[]>.
 */
export async function capacityWarnings(db, tenantId, rows) {
  const tenant = Number(tenantId);
  const out = new Map();
  const mine = rows.filter((r) => r.kind === "MAKE" && r.start_date && r.plan_code && ["PROPOSED", "FIRM"].includes(r.status)).sort((a, b) => a.start_date.localeCompare(b.start_date));
  // The capacity view covers at most 400 days; orders further apart are looked at in windows.
  const windows = [];
  for (const r of mine) {
    const last = windows.at(-1);
    if (last && ms(r.start_date) - ms(last[0].start_date) <= 360 * DAY) last.push(r); else windows.push([r]);
  }
  const cache = new Map();
  const everyOpen = windows.length ? await queryAllAsync(db, "SELECT id, quantity, start_date, plan_code FROM ap_planned_orders WHERE tenant_id = ? AND kind = 'MAKE' AND status IN ('PROPOSED', 'FIRM') AND start_date IS NOT NULL AND plan_code <> ''", [tenant]) : [];
  for (const group of windows) {
    const from = group[0].start_date;
    const to = iso(ms(group.at(-1).start_date) + 8 * DAY);
    const view = await capacityView(db, tenant, { from, to, bucket: "week", includeDemand: false });
    const indexOf = (date) => view.buckets.findIndex((b) => b.start <= date && date < b.end);
    const planned = new Map();
    for (const o of everyOpen) {
      const i = indexOf(o.start_date);
      if (i < 0) continue;
      for (const [node, minutes] of await routeMinutes(db, tenant, o.plan_code, num(o.quantity), cache)) planned.set(`${node}:${i}`, (planned.get(`${node}:${i}`) || 0) + minutes);
    }
    for (const r of group) {
      const i = indexOf(r.start_date);
      const warnings = [];
      if (i >= 0) {
        for (const [node] of await routeMinutes(db, tenant, r.plan_code, num(r.quantity), cache)) {
          const centre = view.centres.find((c) => c.node_id === node);
          if (!centre) continue;
          const cell = centre.buckets[i];
          const load = Math.round(cell.load_minutes + (planned.get(`${node}:${i}`) || 0));
          const available = Math.round(cell.available_minutes);
          if (load > available) warnings.push(available === 0 ? `${centre.code} has no capacity in the week of ${view.buckets[i].start} (${load} minutes needed)` : `${centre.code} would be overloaded in the week of ${view.buckets[i].start} (${load} of ${available} minutes)`);
        }
      }
      out.set(Number(r.id), [...new Set(warnings)]);
    }
  }
  return out;
}

/** After orders change: recomputes the capacity warnings of the other open make orders that start within a week of the given dates. */
export async function refreshNeighbourWarnings(db, tenantId, dates, exceptIds = []) {
  const tenant = Number(tenantId);
  const days = dates.filter(Boolean).sort();
  if (!days.length) return;
  const rows = await queryAllAsync(db, "SELECT id FROM ap_planned_orders WHERE tenant_id = ? AND kind = 'MAKE' AND status IN ('PROPOSED', 'FIRM') AND plan_code <> '' AND start_date >= ? AND start_date <= ?", [tenant, iso(ms(days[0]) - 7 * DAY), iso(ms(days.at(-1)) + 7 * DAY)]);
  const ids = rows.map((r) => Number(r.id)).filter((id) => !exceptIds.includes(id));
  if (ids.length) await applyCapacityWarnings(db, tenant, ids);
}

/** Recomputes the capacity warnings of the given orders and stores them with the order's other warnings. */
export async function applyCapacityWarnings(db, tenantId, ids) {
  const tenant = Number(tenantId);
  if (!ids.length) return;
  const rows = await queryAllAsync(db, `SELECT * FROM ap_planned_orders WHERE tenant_id = ? AND id IN (${ids.map(() => "?").join(",")})`, [tenant, ...ids]);
  const warned = await capacityWarnings(db, tenant, rows);
  for (const r of rows) {
    const kept = json(r.warnings_json, []).filter((w) => !CAPACITY_WARNING.test(w));
    const next = JSON.stringify([...kept, ...(warned.get(Number(r.id)) || [])]);
    if (next !== r.warnings_json) await runAsync(db, "UPDATE ap_planned_orders SET warnings_json = ? WHERE id = ?", [next, r.id]);
  }
}

// ── Merge and split ───────────────────────────────────────────────────────────

const round4 = (x) => Math.round(x * 1e4) / 1e4;

/** Merges open orders of the same item and kind into the first one: quantities added, the earliest dates, the most urgent priority, the pegging combined. */
export async function mergePlannedOrders(db, tenantId, refs, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const list = [...new Set((Array.isArray(refs) ? refs : []).map((r) => String(r).trim().toUpperCase()).filter(Boolean))];
  if (list.length < 2) throw bad("Give at least two different planned orders to merge");
  const rows = [];
  for (const ref of list) { const r = await requirePlanned(db, tenant, ref, "update"); if (!rows.some((x) => x.id === r.id)) rows.push(r); }
  if (rows.length < 2) throw bad("Give at least two different planned orders to merge");
  for (const r of rows) if (!["PROPOSED", "FIRM"].includes(r.status)) throw new HttpError(409, `${r.number} is ${r.status.toLowerCase()} and cannot be merged`);
  if (new Set(rows.map((r) => `${r.item_id}:${r.kind}:${String(r.variant || "").toLowerCase()}`)).size > 1) throw bad("Only orders for the same item, the same kind (make or buy) and the same variant can be merged");
  const [keep, ...others] = rows;
  const dates = (k) => rows.map((r) => r[k]).filter(Boolean).sort();
  const pegging = new Map();
  for (const r of rows) for (const p of json(r.pegging_json, [])) { const k = `${p.kind || "DEMAND"}:${p.demand_id ?? ""}:${p.forecast_id ?? ""}`; pegging.set(k, { ...p, quantity: round4((pegging.get(k)?.quantity || 0) + num(p.quantity)) }); }
  const parents = [...new Set(rows.flatMap((r) => json(r.parents_json, [])))];
  const quantity = round4(rows.reduce((t, r) => t + num(r.quantity), 0));
  const notes = [...new Set(rows.map((r) => r.notes).filter(Boolean))].join("; ").slice(0, 1000);
  await transactionAsync(db, async () => {
    const kept = await runAsync(db, "UPDATE ap_planned_orders SET quantity = ?, start_date = ?, due_date = ?, priority = ?, pegging_json = ?, parents_json = ?, notes = ?, status = 'PROPOSED', updated_at = ? WHERE id = ? AND status IN ('PROPOSED', 'FIRM')",
      [quantity, dates("start_date")[0] || null, dates("due_date")[0] || null, Math.min(...rows.map((r) => Number(r.priority))), JSON.stringify([...pegging.values()]), JSON.stringify(parents), notes, nowIso(), keep.id]);
    if (!kept.changes) throw new HttpError(409, `${keep.number} was released or changed by someone else`);
    for (const o of others) {
      const gone = await runAsync(db, "UPDATE ap_planned_orders SET status = 'CANCELLED', notes = CASE WHEN notes = '' THEN ? ELSE notes || '; ' || ? END, updated_at = ? WHERE id = ? AND status IN ('PROPOSED', 'FIRM')", [`merged into ${keep.number}`, `merged into ${keep.number}`, nowIso(), o.id]);
      if (!gone.changes) throw new HttpError(409, `${o.number} was released or changed by someone else`);
      // Component orders that named the merged-away order now name the one that remains.
      for (const child of await queryAllAsync(db, "SELECT id, parents_json FROM ap_planned_orders WHERE tenant_id = ? AND parents_json::jsonb @> ?::jsonb", [tenant, JSON.stringify([o.number])])) {
        const next = [...new Set(json(child.parents_json, []).map((n) => (n === o.number ? keep.number : n)))];
        await runAsync(db, "UPDATE ap_planned_orders SET parents_json = ? WHERE id = ?", [JSON.stringify(next), child.id]);
      }
    }
  });
  await applyCapacityWarnings(db, tenant, [keep.id]);
  await refreshNeighbourWarnings(db, tenant, rows.map((r) => r.start_date), [Number(keep.id)]);
  await writeAuditAsync(db, { actor, action: "advanced_planning.plan.merge", resourceType: PLANNED_OBJECT, resourceId: keep.id, ip, details: { number: keep.number, merged: others.map((o) => o.number), quantity } });
  await publishApEvent(db, { eventType: "ApPlannedOrderChanged", objectType: PLANNED_OBJECT, objectId: keep.id, tenantId: tenant, organizationId: keep.organization_id, payload: { number: keep.number, change: "merged" } }, actor);
  return publicPlanned(await queryOneAsync(db, `${SELECT} WHERE o.id = ?`, [keep.id]));
}

/** Splits an open order in two: `quantity` goes to a new order, the rest stays; the pegging is divided in proportion (the remainder stays on the original). */
export async function splitPlannedOrder(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requirePlanned(db, tenant, ref, "update");
  if (!["PROPOSED", "FIRM"].includes(row.status)) throw new HttpError(409, `A ${row.status.toLowerCase()} planned order cannot be split`);
  const total = num(row.quantity);
  const part = Number(body.quantity);
  if (!Number.isFinite(part) || part <= 0 || part >= total) throw bad(`quantity must be above zero and below ${total}`);
  const moved = round4(part);
  if (moved <= 0 || moved >= total) throw bad(`quantity must be above zero and below ${total}`);
  const pegging = json(row.pegging_json, []);
  const toNew = pegging.map((p) => ({ ...p, quantity: round4(num(p.quantity) * moved / total) }));
  const toOld = pegging.map((p, i) => ({ ...p, quantity: round4(num(p.quantity) - toNew[i].quantity) }));
  const createdId = await transactionAsync(db, async () => {
    const number = await takeNumber(db, tenant);
    const ins = await runAsync(db, "INSERT INTO ap_planned_orders (tenant_id, organization_id, run_id, number, kind, item_id, quantity, uom, start_date, due_date, priority, status, level, variant, pegging_json, parents_json, warnings_json, plan_code, vendor_id, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PROPOSED', ?, ?, ?, ?, ?, ?, ?, ?)",
      [tenant, row.organization_id, row.run_id, number, row.kind, row.item_id, moved, row.uom, row.start_date, row.due_date, row.priority, row.level, row.variant || "", JSON.stringify(toNew), row.parents_json, row.warnings_json, row.plan_code, row.vendor_id, `split from ${row.number}`]);
    const cut = await runAsync(db, "UPDATE ap_planned_orders SET quantity = ?, pegging_json = ?, status = 'PROPOSED', updated_at = ? WHERE id = ? AND status IN ('PROPOSED', 'FIRM')", [round4(total - moved), JSON.stringify(toOld), nowIso(), row.id]);
    if (!cut.changes) throw new HttpError(409, `${row.number} was released or changed by someone else`);
    return Number(ins.lastInsertId);
  });
  await applyCapacityWarnings(db, tenant, [row.id, createdId]);
  await refreshNeighbourWarnings(db, tenant, [row.start_date], [Number(row.id), createdId]);
  await writeAuditAsync(db, { actor, action: "advanced_planning.plan.split", resourceType: PLANNED_OBJECT, resourceId: row.id, ip, details: { number: row.number, moved, created_id: createdId } });
  await publishApEvent(db, { eventType: "ApPlannedOrderChanged", objectType: PLANNED_OBJECT, objectId: row.id, tenantId: tenant, organizationId: row.organization_id, payload: { number: row.number, change: "split" } }, actor);
  return {
    original: publicPlanned(await queryOneAsync(db, `${SELECT} WHERE o.id = ?`, [row.id])),
    created: publicPlanned(await queryOneAsync(db, `${SELECT} WHERE o.id = ?`, [createdId])),
  };
}

// ── Pegging views ─────────────────────────────────────────────────────────────

const brief = (r) => ({ number: r.number, level: Number(r.level ?? 0), kind: r.kind, item: r.item_number, quantity: num(r.quantity), status: r.status, due_date: r.due_date });

async function visibleOrders(db, tenant, where, params) {
  const clauses = ["o.tenant_id = ?", "o.status <> 'CANCELLED'", where];
  const all = [tenant, ...params];
  const access = await listFilter(db, { tenantId: tenant, resource: R.runs, objectType: PLANNED_OBJECT, orgColumn: "o.organization_id", idColumn: "o.id" });
  if (access) { clauses.push(access.sql); all.push(...access.params); }
  return queryAllAsync(db, `${SELECT} WHERE ${clauses.join(" AND ")} ORDER BY o.level, o.due_date, o.id`, all);
}

/** From a demand line down: every open planned order, at every level, whose pegging names the line. */
export async function peggingForDemand(db, tenantId, ref) {
  const tenant = Number(tenantId);
  const d = await getDemand(db, tenant, ref);
  const rows = await visibleOrders(db, tenant, "o.pegging_json::jsonb @> ?::jsonb", [JSON.stringify([{ demand_id: d.id }])]);
  return { demand: { number: d.number, item: d.item, quantity: d.quantity, due_date: d.due_date }, orders: rows.map(brief) };
}

/** From a planned order: the demand and forecast it serves, the orders above it that asked for it, and the component orders it caused. */
export async function peggingForOrder(db, tenantId, ref) {
  const tenant = Number(tenantId);
  const row = await requirePlanned(db, tenant, ref);
  const parentNumbers = json(row.parents_json, []);
  const parents = parentNumbers.length ? await visibleOrders(db, tenant, `o.number IN (${parentNumbers.map(() => "?").join(",")})`, parentNumbers) : [];
  const children = await visibleOrders(db, tenant, "o.parents_json::jsonb @> ?::jsonb", [JSON.stringify([row.number])]);
  return { order: publicPlanned(row), roots: json(row.pegging_json, []), parents: parents.map(brief), children: children.map(brief) };
}
