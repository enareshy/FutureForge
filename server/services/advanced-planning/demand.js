// Demand: what customers want and by when. A demand line is entered on screen, imported from a file or sent by an API; the planning workbench nets it against stock, work in
// progress and purchase orders. Demand never changes anything in MES or Procurement.
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { canReadRecord, defaultOwnerOrg, guardCreate, guardRecord, listFilter } from "../access-control/engine.js";
import { writeAuditAsync } from "../audit.js";
import { HttpError } from "../../validation.js";
import { ADVANCED_PLANNING_RESOURCES as R } from "./constants.js";
import { publishApEvent } from "./events.js";
import { getSettings } from "./settings.js";
import { projectForCreate } from "../projects/projects.js";
import { projectFilter } from "../projects/refs.js";
import { linkUsedProducts } from "../projects/products.js";

export const DEMAND_OBJECT = "ap_demand";
const bad = (message) => new HttpError(422, message);
const today = () => new Date().toISOString().slice(0, 10);
import { validDate } from "./dates.js";
const num = (x) => Number(x);

const SELECT = "SELECT d.*, i.item_number, i.name AS item_name, pr.number AS project_number, pr.name AS project_name FROM ap_demand d JOIN pdm_items i ON i.id = d.item_id LEFT JOIN projects pr ON pr.id = d.project_id";
const out = (r, warnings = []) => ({
  id: Number(r.id), number: r.number, source: r.source, external_ref: r.external_ref, line_ref: r.line_ref, customer: r.customer, item: r.item_number, item_name: r.item_name,
  quantity: num(r.quantity), uom: r.uom, due_date: r.due_date, priority: Number(r.priority), status: r.status, notes: r.notes, variant: r.variant || "", created_at: r.created_at, updated_at: r.updated_at,
  project: r.project_id == null ? null : { id: Number(r.project_id), number: r.project_number, name: r.project_name },
  ...(warnings.length ? { warnings } : {}),
});

export async function nextDemandNumber(db, tenantId) {
  const s = await getSettings(db, tenantId);
  const row = await queryOneAsync(db, "SELECT value FROM ap_counters WHERE tenant_id = ? AND kind = 'demand'", [Number(tenantId)]);
  return `${s.number_prefix}-${String(Number(row?.value || 0) + 1).padStart(s.number_digits, "0")}`;
}

async function takeNumber(db, tenant) {
  const s = await getSettings(db, tenant);
  const row = await queryOneAsync(db, "INSERT INTO ap_counters (tenant_id, kind, value) VALUES (?, 'demand', 1) ON CONFLICT (tenant_id, kind) DO UPDATE SET value = ap_counters.value + 1 RETURNING value", [tenant]);
  return `${s.number_prefix}-${String(Number(row.value)).padStart(s.number_digits, "0")}`;
}

/** Checks the fields of a demand body; returns clean values (and warnings) or throws a 422 naming the field. `current` is the stored row for an update. */
export async function checkDemandBody(db, tenant, body, current = null) {
  const pick = (k, cur) => (body[k] !== undefined ? body[k] : current ? cur : undefined);
  const itemKey = String(pick("item", current?.item_number) ?? "").trim();
  if (!itemKey) throw bad("item is required");
  const item = await queryOneAsync(db, "SELECT id, item_number FROM pdm_items WHERE tenant_id = ? AND lower(item_number) = lower(?)", [tenant, itemKey]);
  if (!item) throw bad(`item ${itemKey} is not one of the customer's items`);
  const quantity = Number(pick("quantity", current?.quantity));
  if (!Number.isFinite(quantity) || quantity <= 0 || quantity > 1e12) throw bad("quantity must be a number above zero");
  const due = pick("due_date", current?.due_date);
  if (!validDate(due)) throw bad("due_date must be a date like 2027-03-31");
  const priority = Number(pick("priority", current?.priority) ?? 3);
  if (!Number.isInteger(priority) || priority < 1 || priority > 5) throw bad("priority must be a whole number from 1 (most urgent) to 5");
  const text = (k, max, cur) => { const v = String(pick(k, cur) ?? "").trim(); if (v.length > max) throw bad(`${k} is too long (${max} characters at most)`); return v; };
  const externalRef = text("external_ref", 80, current?.external_ref);
  const lineRef = text("line_ref", 40, current?.line_ref);
  if (externalRef && !lineRef) throw bad("line_ref is required with an external_ref (the pair identifies the order line)");
  const warnings = String(due) < today() ? ["due date is in the past"] : [];
  return { values: { item_id: Number(item.id), quantity, due_date: String(due), priority, customer: text("customer", 200, current?.customer), external_ref: externalRef, line_ref: lineRef, uom: text("uom", 20, current?.uom) || "EA", notes: text("notes", 2000, current?.notes), variant: text("variant", 40, current?.variant) }, warnings };
}

async function requireRow(db, tenant, ref, action = "read") {
  const key = String(ref ?? "").trim();
  const row = /^[0-9]+$/.test(key) ? await queryOneAsync(db, `${SELECT} WHERE d.id = ? AND d.tenant_id = ?`, [Number(key), tenant]) : await queryOneAsync(db, `${SELECT} WHERE d.number = ? AND d.tenant_id = ?`, [key.toUpperCase(), tenant]);
  if (!row || !(await canReadRecord(db, { tenantId: tenant, resource: R.demand, objectType: DEMAND_OBJECT, row }))) throw new HttpError(404, "Demand not found");
  if (action !== "read") await guardRecord(db, { tenantId: tenant, resource: R.demand, action, objectType: DEMAND_OBJECT, row });
  return row;
}

export async function createDemand(db, tenantId, body = {}, actor = null, ip = null, { source = "MANUAL" } = {}) {
  const tenant = Number(tenantId);
  const { values, warnings } = await checkDemandBody(db, tenant, body);
  const projectId = await projectForCreate(db, tenant, body, { kind: "customer order" }); // the contract the order is for
  const owner = defaultOwnerOrg(null);
  await guardCreate(db, { tenantId: tenant, resource: R.demand, ownerOrg: owner });
  const id = await transactionAsync(db, async () => {
    const number = await takeNumber(db, tenant);
    const made = await runAsync(db, "INSERT INTO ap_demand (tenant_id, organization_id, number, source, external_ref, line_ref, customer, item_id, quantity, uom, due_date, priority, notes, variant, created_by, project_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [tenant, owner, number, source, values.external_ref, values.line_ref, values.customer, values.item_id, values.quantity, values.uom, values.due_date, values.priority, values.notes, values.variant, actor?.id ?? null, projectId]);
    return Number(made.lastInsertId);
  });
  await linkUsedProducts(db, tenant, projectId, [values.item_id], actor); // an order for another project's product: this project uses it
  const row = await queryOneAsync(db, `${SELECT} WHERE d.id = ?`, [id]);
  await writeAuditAsync(db, { actor, action: "advanced_planning.demand.create", resourceType: DEMAND_OBJECT, resourceId: id, ip, details: { number: row.number, item: row.item_number, quantity: num(row.quantity), source } });
  await publishApEvent(db, { eventType: "ApDemandChanged", objectType: DEMAND_OBJECT, objectId: id, tenantId: tenant, organizationId: owner, payload: { number: row.number, change: "created" } }, actor);
  return out(row, warnings);
}

export async function getDemand(db, tenantId, ref) {
  return out(await requireRow(db, Number(tenantId), ref));
}

export async function updateDemand(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireRow(db, tenant, ref, "update");
  if (row.status === "CANCELLED") throw new HttpError(409, "A cancelled demand cannot be changed");
  const { values, warnings } = await checkDemandBody(db, tenant, body, row);
  await runAsync(db, "UPDATE ap_demand SET external_ref = ?, line_ref = ?, customer = ?, item_id = ?, quantity = ?, uom = ?, due_date = ?, priority = ?, notes = ?, variant = ?, updated_at = ? WHERE id = ?",
    [values.external_ref, values.line_ref, values.customer, values.item_id, values.quantity, values.uom, values.due_date, values.priority, values.notes, values.variant, nowIso(), row.id]);
  const fresh = await queryOneAsync(db, `${SELECT} WHERE d.id = ?`, [row.id]);
  await writeAuditAsync(db, { actor, action: "advanced_planning.demand.update", resourceType: DEMAND_OBJECT, resourceId: row.id, ip, details: { number: row.number } });
  await publishApEvent(db, { eventType: "ApDemandChanged", objectType: DEMAND_OBJECT, objectId: row.id, tenantId: tenant, organizationId: row.organization_id, payload: { number: row.number, change: "updated" } }, actor);
  return out(fresh, warnings);
}

export async function cancelDemand(db, tenantId, ref, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireRow(db, tenant, ref, "update");
  if (row.status === "CANCELLED") throw new HttpError(409, "The demand is already cancelled");
  await runAsync(db, "UPDATE ap_demand SET status = 'CANCELLED', updated_at = ? WHERE id = ?", [nowIso(), row.id]);
  await writeAuditAsync(db, { actor, action: "advanced_planning.demand.cancel", resourceType: DEMAND_OBJECT, resourceId: row.id, ip, details: { number: row.number } });
  await publishApEvent(db, { eventType: "ApDemandChanged", objectType: DEMAND_OBJECT, objectId: row.id, tenantId: tenant, organizationId: row.organization_id, payload: { number: row.number, change: "cancelled" } }, actor);
  return out(await queryOneAsync(db, `${SELECT} WHERE d.id = ?`, [row.id]));
}

export async function listDemand(db, tenantId, { status, item, customer, from, to, q, project, page, pageSize } = {}) {
  const tenant = Number(tenantId);
  const clauses = ["d.tenant_id = ?"];
  const params = [tenant];
  if (status) { clauses.push("d.status = ?"); params.push(String(status).toUpperCase()); }
  if (item) { clauses.push("lower(i.item_number) = lower(?)"); params.push(String(item).trim()); }
  if (customer) { clauses.push("d.customer ILIKE ?"); params.push(`%${String(customer).trim()}%`); }
  if (from) { clauses.push("d.due_date >= ?"); params.push(String(from)); }
  if (to) { clauses.push("d.due_date <= ?"); params.push(String(to)); }
  if (q) { clauses.push("(d.number ILIKE ? OR d.external_ref ILIKE ? OR d.customer ILIKE ? OR i.item_number ILIKE ? OR i.name ILIKE ?)"); const like = `%${String(q).trim()}%`; params.push(like, like, like, like, like); }
  const byProject = await projectFilter(db, tenant, project, "d.project_id");
  if (byProject) { clauses.push(byProject.sql); params.push(...byProject.params); }
  const access = await listFilter(db, { tenantId: tenant, resource: R.demand, objectType: DEMAND_OBJECT, orgColumn: "d.organization_id", idColumn: "d.id" });
  if (access) { clauses.push(access.sql); params.push(...access.params); }
  const size = Math.min(500, Math.max(1, Number(pageSize) || 50));
  const pg = Math.max(1, Number(page) || 1);
  const from_ = "FROM ap_demand d JOIN pdm_items i ON i.id = d.item_id";
  const total = Number((await queryOneAsync(db, `SELECT COUNT(*) AS c ${from_} WHERE ${clauses.join(" AND ")}`, params)).c);
  const rows = await queryAllAsync(db, `${SELECT} WHERE ${clauses.join(" AND ")} ORDER BY d.due_date, d.priority, d.id LIMIT ? OFFSET ?`, [...params, size, (pg - 1) * size]);
  return { items: rows.map((r) => out(r)), total, page: pg, page_size: size };
}
