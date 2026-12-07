// Planned orders: what a planning run proposes to make or buy, and the review of it (edit, firm, cancel). A planning run reads the coverage of the open demand, plans
// what is short, and stores the proposals; nothing outside this module changes until a planner releases one (release.js). Firm orders count as supply in coverage.
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { canReadRecord, defaultOwnerOrg, guardCreate, guardRecord, listFilter } from "../access-control/engine.js";
import { writeAuditAsync } from "../audit.js";
import { HttpError } from "../../validation.js";
import { ADVANCED_PLANNING_RESOURCES as R } from "./constants.js";
import { runCoverage, stockByItem } from "./coverage-data.js";
import { validDate } from "./dates.js";
import { publishApEvent } from "./events.js";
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
  start_date: r.start_date, due_date: r.due_date, priority: Number(r.priority), status: r.status, vendor: r.vendor_code || "", plan_code: r.plan_code, notes: r.notes,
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

async function planningParams(db, tenant, itemIds, freeStock) {
  const out = {};
  if (!itemIds.length) return { byItem: out, vendors: new Map() };
  const marks = itemIds.map(() => "?").join(",");
  const rows = await queryAllAsync(db, `SELECT i.id AS item_id, i.item_number, p.supply, p.make_plan_code, p.lead_time_days, p.min_lot, p.lot_multiple, p.safety_stock, p.yield_percent, p.preferred_vendor_id, v.code AS vendor_code
      FROM pdm_items i LEFT JOIN ap_item_params p ON p.item_id = i.id AND p.tenant_id = i.tenant_id LEFT JOIN mes_vendors v ON v.id = p.preferred_vendor_id WHERE i.tenant_id = ? AND i.id IN (${marks})`, [tenant, ...itemIds]);
  const vendors = new Map();
  for (const r of rows) {
    if (r.supply == null) continue; // no parameters: the engine plans it with a warning
    out[r.item_number] = { supply: r.supply, make_plan_code: r.make_plan_code, lead_time_days: num(r.lead_time_days), min_lot: num(r.min_lot), lot_multiple: num(r.lot_multiple), safety_stock: num(r.safety_stock), yield_percent: num(r.yield_percent), vendor: r.vendor_code || "", on_hand: freeStock.get(Number(r.item_id)) || 0 };
    if (r.preferred_vendor_id != null) vendors.set(r.item_number, Number(r.preferred_vendor_id));
  }
  return { byItem: out, vendors };
}

/**
 * A planning run: reads the coverage of the open demand in scope, plans what is short and stores the proposals. It replaces the proposed (not firm or released)
 * orders it supersedes: all of them for a run over everything, or those of the items in scope.
 */
export async function createPlanRun(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const scope = checkCoverageScope(body.scope);
  const name = String(body.name ?? "").trim().slice(0, 120) || `Plan ${nowIso()}`;
  const owner = defaultOwnerOrg(null);
  await guardCreate(db, { tenantId: tenant, resource: R.runs, ownerOrg: owner });
  const settings = await getSettings(db, tenant);
  const cov = await runCoverage(db, tenant, scope);
  const itemKeys = [...new Set(cov.lines.map((l) => String(l.item).toLowerCase()))];
  const itemRows = itemKeys.length ? await queryAllAsync(db, `SELECT id, item_number FROM pdm_items WHERE tenant_id = ? AND lower(item_number) IN (${itemKeys.map(() => "?").join(",")})`, [tenant, ...itemKeys]) : [];
  const idOf = new Map(itemRows.map((r) => [r.item_number, Number(r.id)]));
  const stock = await stockByItem(db, tenant, [...idOf.values()]);
  const used = new Map();
  for (const l of cov.lines) for (const c of l.covered) if (c.source === "STOCK") used.set(l.item, (used.get(l.item) || 0) + num(c.quantity));
  const free = new Map([...idOf].map(([item, id]) => [id, Math.max(0, (stock.get(id) || 0) - (used.get(item) || 0))]));
  const { byItem, vendors } = await planningParams(db, tenant, [...idOf.values()], free);
  const shorts = cov.lines.filter((l) => l.status === "SHORT" && l.shortfall > 0).map((l) => ({ demandId: l.demandId, number: l.number, item: l.item, shortfall: l.shortfall, due_date: l.due_date, priority: l.priority }));
  const planned = plan({ today: cov.as_of, bucket: settings.bucket, lines: shorts, params: byItem });
  const scopeItems = [...new Set(cov.lines.map((l) => idOf.get(l.item)).filter((x) => x != null))];

  const result = await transactionAsync(db, async () => {
    const made = await runAsync(db, "INSERT INTO ap_runs (tenant_id, name, kind, scope_json, settings_json, status, results_json, kpis_json, created_by) VALUES (?, ?, 'MRP', ?, ?, 'PROPOSED', ?, ?, ?)",
      [tenant, name, JSON.stringify(scope), JSON.stringify(settings), JSON.stringify({ skipped: planned.skipped, as_of: cov.as_of }), JSON.stringify(planned.kpis), actor?.id ?? null]);
    const runId = Number(made.lastInsertId);
    const clauses = ["tenant_id = ?", "status = 'PROPOSED'"];
    const params = [tenant];
    if (Object.keys(scope).length) {
      if (!scopeItems.length) clauses.push("1 = 0");
      else { clauses.push(`item_id IN (${scopeItems.map(() => "?").join(",")})`); params.push(...scopeItems); }
    }
    const access = await listFilter(db, { tenantId: tenant, resource: R.runs, objectType: PLANNED_OBJECT, orgColumn: "organization_id", idColumn: "id", action: "update" });
    if (access) { clauses.push(access.sql); params.push(...access.params); }
    await runAsync(db, `UPDATE ap_planned_orders SET status = 'CANCELLED', notes = CASE WHEN notes = '' THEN ? ELSE notes || '; ' || ? END, updated_at = ? WHERE ${clauses.join(" AND ")}`, [`superseded by ${name}`, `superseded by ${name}`, nowIso(), ...params]);
    const ids = [];
    for (const o of planned.orders) {
      const number = await takeNumber(db, tenant);
      const ins = await runAsync(db, "INSERT INTO ap_planned_orders (tenant_id, organization_id, run_id, number, kind, item_id, quantity, start_date, due_date, priority, pegging_json, warnings_json, plan_code, vendor_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [tenant, owner, runId, number, o.kind, idOf.get(o.item), o.quantity, o.start_date, o.due_date, o.priority, JSON.stringify(o.pegging.map((p) => ({ demand_id: p.demandId, number: p.number, quantity: p.quantity }))), JSON.stringify(o.warnings), o.kind === "MAKE" ? o.plan_code : "", o.kind === "BUY" ? vendors.get(o.item) ?? null : null]);
      ids.push(Number(ins.lastInsertId));
    }
    return { runId, ids };
  });
  await writeAuditAsync(db, { actor, action: "advanced_planning.plan.run", resourceType: "ap_run", resourceId: result.runId, ip, details: { name, ...planned.kpis } });
  await publishApEvent(db, { eventType: "ApPlannedOrderChanged", objectType: PLANNED_OBJECT, objectId: result.runId, tenantId: tenant, organizationId: owner, payload: { change: "planned", orders: planned.kpis.orders } }, actor);
  const run = await queryOneAsync(db, "SELECT * FROM ap_runs WHERE id = ?", [result.runId]);
  const orders = result.ids.length ? (await queryAllAsync(db, `${SELECT} WHERE o.id IN (${result.ids.map(() => "?").join(",")}) ORDER BY o.due_date, o.id`, result.ids)).map(publicPlanned) : [];
  return { run: { id: Number(run.id), name: run.name, kind: run.kind, status: run.status, kpis: json(run.kpis_json, {}), skipped: planned.skipped, created_at: run.created_at }, orders };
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
  await runAsync(db, "UPDATE ap_planned_orders SET quantity = ?, start_date = ?, due_date = ?, priority = ?, notes = ?, status = ?, updated_at = ? WHERE id = ?", [quantity, next.start_date || null, next.due_date || null, priority, notes, next.status, nowIso(), row.id]);
  await writeAuditAsync(db, { actor, action: "advanced_planning.plan.update", resourceType: PLANNED_OBJECT, resourceId: row.id, ip, details: { number: row.number, status: next.status, quantity } });
  await publishApEvent(db, { eventType: "ApPlannedOrderChanged", objectType: PLANNED_OBJECT, objectId: row.id, tenantId: tenant, organizationId: row.organization_id, payload: { number: row.number, change: "updated" } }, actor);
  return publicPlanned(await queryOneAsync(db, `${SELECT} WHERE o.id = ?`, [row.id]));
}

export async function cancelPlannedOrder(db, tenantId, ref, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requirePlanned(db, tenant, ref, "update");
  if (!["PROPOSED", "FIRM"].includes(row.status)) throw new HttpError(409, `A ${row.status.toLowerCase()} planned order cannot be cancelled`);
  await runAsync(db, "UPDATE ap_planned_orders SET status = 'CANCELLED', updated_at = ? WHERE id = ?", [nowIso(), row.id]);
  await writeAuditAsync(db, { actor, action: "advanced_planning.plan.cancel", resourceType: PLANNED_OBJECT, resourceId: row.id, ip, details: { number: row.number } });
  await publishApEvent(db, { eventType: "ApPlannedOrderChanged", objectType: PLANNED_OBJECT, objectId: row.id, tenantId: tenant, organizationId: row.organization_id, payload: { number: row.number, change: "cancelled" } }, actor);
  return publicPlanned(await queryOneAsync(db, `${SELECT} WHERE o.id = ?`, [row.id]));
}
