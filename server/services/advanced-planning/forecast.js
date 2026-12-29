// Forecast: what customers are expected to want, by version, item and period. A version is a named forecast (for example "2027 plan"); the planning run uses the
// active one (a setting). A period is the start of a time bucket (Monday for a week). Lines are entered on screen or imported from a file, and an import can be repeated
// safely; a dry run reports every row and saves nothing.
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { canReadRecord, defaultOwnerOrg, guardCreate, guardRecord, listFilter } from "../access-control/engine.js";
import { writeAuditAsync } from "../audit.js";
import { HttpError } from "../../validation.js";
import { ADVANCED_PLANNING_RESOURCES as R } from "./constants.js";
import { parseCsv } from "./csv.js";
import { validDate } from "./dates.js";
import { publishApEvent } from "./events.js";
import { getSettings } from "./settings.js";

export const FORECAST_OBJECT = "ap_forecast";
const bad = (message) => new HttpError(422, message);
const num = (x) => Number(x);
const DAY = 86400000;

/** The start of the bucket a date falls in: the date itself for a day bucket, the Monday for a week bucket. */
export function periodStart(date, bucket) {
  if (bucket !== "week") return date;
  const t = Date.parse(`${date}T00:00:00Z`);
  return new Date(t - ((new Date(t).getUTCDay() + 6) % 7) * DAY).toISOString().slice(0, 10);
}

const SELECT = "SELECT f.*, i.item_number, i.name AS item_name FROM ap_forecast f JOIN pdm_items i ON i.id = f.item_id";
const out = (r, change) => ({ id: Number(r.id), version: r.version, item: r.item_number, item_name: r.item_name, period_start: r.period_start, variant: r.variant || "", quantity: num(r.quantity), notes: r.notes, ...(change ? { change } : {}) });

/** Checks one line; returns the clean values or throws a 422 naming the field. */
// The forecast everyone plans with when no version is named: the version chosen in the planning settings, else "Plan".
export const DEFAULT_FORECAST_VERSION = "Plan";
export const planningForecastVersion = (settings) => String(settings?.forecast_version ?? "").trim() || DEFAULT_FORECAST_VERSION;

async function checkLine(db, tenant, body, bucket, settings = null) {
  // no version named: the planning one; a version given empty is a mistake, and refused
  const version = body.version === undefined || body.version === null ? planningForecastVersion(settings) : String(body.version).trim();
  if (!version) throw bad("version is required");
  if (version.length > 60) throw bad("version must be at most 60 characters");
  const key = String(body.item ?? "").trim();
  if (!key) throw bad("item is required");
  const item = await queryOneAsync(db, "SELECT id, item_number FROM pdm_items WHERE tenant_id = ? AND lower(item_number) = lower(?)", [tenant, key]);
  if (!item) throw bad(`item ${key} is not one of the customer's items`);
  const quantity = Number(body.quantity);
  if (body.quantity === undefined || body.quantity === null || body.quantity === "" || !Number.isFinite(quantity) || quantity < 0 || quantity > 1e12) throw bad("quantity must be a number of zero or more");
  const period = String(body.period ?? body.period_start ?? "").trim();
  if (!validDate(period)) throw bad("period must be a date like 2027-03-01");
  const notes = String(body.notes ?? "").slice(0, 500);
  const variant = String(body.variant ?? "").trim();
  if (variant.length > 40) throw bad("variant must be at most 40 characters");
  return { version, variant, item_id: Number(item.id), quantity: Math.round(quantity * 1e4) / 1e4, period_start: periodStart(period, bucket), notes };
}

async function requireLine(db, tenant, ref, action = "read") {
  const row = await queryOneAsync(db, `${SELECT} WHERE f.id = ? AND f.tenant_id = ?`, [Number(ref), tenant]);
  if (!row || !(await canReadRecord(db, { tenantId: tenant, resource: R.demand, objectType: FORECAST_OBJECT, row }))) throw new HttpError(404, "Forecast line not found");
  if (action !== "read") await guardRecord(db, { tenantId: tenant, resource: R.demand, action, objectType: FORECAST_OBJECT, row });
  return row;
}

async function upsert(db, tenant, values, actor, ip, dryRun = false) {
  const existing = await queryOneAsync(db, "SELECT * FROM ap_forecast WHERE tenant_id = ? AND version = ? AND item_id = ? AND period_start = ? AND lower(variant) = lower(?)", [tenant, values.version, values.item_id, values.period_start, values.variant]);
  if (existing) {
    const same = num(existing.quantity) === values.quantity && existing.notes === values.notes;
    if (same) return { id: Number(existing.id), change: "unchanged" };
    await requireLine(db, tenant, existing.id, "update"); // a dry run checks the rights a real run needs
    if (dryRun) return { id: Number(existing.id), change: "updated" };
    await runAsync(db, "UPDATE ap_forecast SET quantity = ?, notes = ?, updated_at = ? WHERE id = ?", [values.quantity, values.notes, nowIso(), existing.id]);
    return { id: Number(existing.id), change: "updated" };
  }
  const owner = defaultOwnerOrg(null);
  await guardCreate(db, { tenantId: tenant, resource: R.demand, ownerOrg: owner });
  if (dryRun) return { id: null, change: "created" };
  const made = await runAsync(db, "INSERT INTO ap_forecast (tenant_id, organization_id, version, item_id, period_start, variant, quantity, notes, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [tenant, owner, values.version, values.item_id, values.period_start, values.variant, values.quantity, values.notes, actor?.id ?? null]);
  return { id: Number(made.lastInsertId), change: "created" };
}

export async function saveForecastLine(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const settings = await getSettings(db, tenant);
  const values = await checkLine(db, tenant, body, settings.bucket, settings);
  const r = await upsert(db, tenant, values, actor, ip);
  const row = await queryOneAsync(db, `${SELECT} WHERE f.id = ?`, [r.id]);
  if (r.change !== "unchanged") {
    await writeAuditAsync(db, { actor, action: "advanced_planning.forecast.save", resourceType: FORECAST_OBJECT, resourceId: r.id, ip, details: { version: values.version, item: row.item_number, period: values.period_start, quantity: values.quantity, change: r.change } });
    await publishApEvent(db, { eventType: "ApForecastChanged", objectType: FORECAST_OBJECT, objectId: r.id, tenantId: tenant, organizationId: row.organization_id, payload: { version: values.version, change: r.change } }, actor);
  }
  return out(row, r.change);
}

export async function deleteForecastLine(db, tenantId, id, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireLine(db, tenant, id, "delete");
  await runAsync(db, "DELETE FROM ap_forecast WHERE id = ?", [row.id]);
  await writeAuditAsync(db, { actor, action: "advanced_planning.forecast.delete", resourceType: FORECAST_OBJECT, resourceId: row.id, ip, details: { version: row.version, item: row.item_number, period: row.period_start } });
  await publishApEvent(db, { eventType: "ApForecastChanged", objectType: FORECAST_OBJECT, objectId: row.id, tenantId: tenant, organizationId: row.organization_id, payload: { version: row.version, change: "deleted" } }, actor);
  return out(row, "deleted");
}

async function visible(db, tenant) {
  const access = await listFilter(db, { tenantId: tenant, resource: R.demand, objectType: FORECAST_OBJECT, orgColumn: "f.organization_id", idColumn: "f.id" });
  return access;
}

export async function listForecast(db, tenantId, { version, item, from, to, page, pageSize } = {}) {
  const tenant = Number(tenantId);
  const clauses = ["f.tenant_id = ?"];
  const params = [tenant];
  if (version) { clauses.push("f.version = ?"); params.push(String(version)); }
  if (item) { clauses.push("lower(i.item_number) = lower(?)"); params.push(String(item).trim()); }
  if (from) { clauses.push("f.period_start >= ?"); params.push(String(from)); }
  if (to) { clauses.push("f.period_start <= ?"); params.push(String(to)); }
  const access = await visible(db, tenant);
  if (access) { clauses.push(access.sql); params.push(...access.params); }
  const size = Math.min(500, Math.max(1, Number(pageSize) || 50));
  const pg = Math.max(1, Number(page) || 1);
  const where = clauses.join(" AND ");
  const total = Number((await queryOneAsync(db, `SELECT COUNT(*) AS c FROM ap_forecast f JOIN pdm_items i ON i.id = f.item_id WHERE ${where}`, params)).c);
  const rows = await queryAllAsync(db, `${SELECT} WHERE ${where} ORDER BY f.version, f.period_start, i.item_number LIMIT ? OFFSET ?`, [...params, size, (pg - 1) * size]);
  return { items: rows.map((r) => out(r)), total, page: pg, page_size: size };
}

export async function listForecastVersions(db, tenantId) {
  const tenant = Number(tenantId);
  const clauses = ["f.tenant_id = ?"];
  const params = [tenant];
  const access = await visible(db, tenant);
  if (access) { clauses.push(access.sql); params.push(...access.params); }
  const rows = await queryAllAsync(db, `SELECT f.version, COUNT(*) AS lines, MIN(f.period_start) AS first_period, MAX(f.period_start) AS last_period FROM ap_forecast f WHERE ${clauses.join(" AND ")} GROUP BY f.version ORDER BY f.version`, params);
  return rows.map((r) => ({ version: r.version, lines: Number(r.lines), first_period: r.first_period, last_period: r.last_period }));
}

// ── Import ────────────────────────────────────────────────────────────────────

const SYNONYMS = {
  item: ["item", "part", "part no", "part number", "item number", "item no", "sku", "material"],
  period: ["period", "date", "week", "month", "period start", "start", "bucket"],
  quantity: ["quantity", "qty", "forecast", "forecast qty", "demand"],
  version: ["version", "forecast version", "plan"],
  variant: ["variant", "variant code", "configuration", "option"],
  notes: ["notes", "note", "remarks", "comment"],
};
const norm = (s) => String(s ?? "").toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();

function bodiesFromCsv(text, mapping = {}) {
  const { rows } = parseCsv(text);
  if (!rows.length) throw bad("The file is empty");
  if (rows.length < 2) throw bad("The file has no rows below the header");
  if (rows.length - 1 > 20000) throw bad("A call may carry at most 20,000 rows");
  const header = rows[0].map(norm);
  const col = {};
  for (const field of Object.keys(SYNONYMS)) {
    const wanted = mapping[field] ? [norm(mapping[field])] : SYNONYMS[field];
    const at = header.findIndex((h) => wanted.includes(h));
    if (at >= 0) col[field] = at;
  }
  for (const need of ["item", "period", "quantity"]) if (col[need] === undefined) throw bad(`The file has no column for ${need} (looked for: ${(mapping[need] ? [mapping[need]] : SYNONYMS[need]).join(", ")}); name it in the mapping`);
  return rows.slice(1).map((r, i) => ({ row: i + 2, body: Object.fromEntries(Object.entries(col).map(([f, at]) => [f, String(r[at] ?? "").trim()]).filter(([, v]) => v !== "")) }));
}

/** @param input { format: "csv"|"json", text?, rows?, mapping?, version?, dryRun? } */
export async function importForecast(db, tenantId, input = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const dryRun = input.dryRun === true || input.dry_run === true;
  const settings = await getSettings(db, tenant);
  let rows;
  if (input.format === "csv") {
    if (typeof input.text !== "string" || !input.text.trim()) throw bad("The file is empty");
    rows = bodiesFromCsv(input.text, input.mapping || {});
  } else if (input.format === "json") {
    let list = input.rows;
    if (list === undefined && typeof input.text === "string") {
      try { list = JSON.parse(input.text); } catch { throw bad("The file is not valid JSON"); }
      if (list && !Array.isArray(list) && Array.isArray(list.rows)) list = list.rows;
    }
    if (!Array.isArray(list) || !list.length) throw bad("rows must be a non-empty list of forecast lines");
    if (list.length > 20000) throw bad("A call may carry at most 20,000 rows");
    rows = list.map((b, i) => ({ row: i + 1, body: b && typeof b === "object" && !Array.isArray(b) ? b : {} }));
  } else throw bad("format must be csv or json");

  const seen = new Map();
  const report = [];
  const summary = { created: 0, updated: 0, unchanged: 0, failed: 0 };
  for (const { row, body } of rows) {
    const fail = (message) => { summary.failed += 1; report.push({ row, status: "failed", message }); };
    try {
      const values = await checkLine(db, tenant, { ...body, version: body.version ?? input.version }, settings.bucket);
      const key = `${values.version}\u0000${values.item_id}\u0000${values.period_start}\u0000${values.variant.toLowerCase()}`;
      if (seen.has(key)) { fail(`duplicate of row ${seen.get(key)}: the same item and period twice in one file`); continue; }
      seen.set(key, row);
      const r = dryRun ? await upsert(db, tenant, values, actor, ip, true) : await transactionAsync(db, () => upsert(db, tenant, values, actor, ip));
      summary[r.change] += 1;
      report.push({ row, status: r.change });
    } catch (error) {
      fail(String(error.message || error).slice(0, 300));
    }
  }
  if (!dryRun) {
    await writeAuditAsync(db, { actor, action: "advanced_planning.forecast.import", resourceType: FORECAST_OBJECT, resourceId: null, ip, details: { total: rows.length, ...summary } });
    await publishApEvent(db, { eventType: "ApForecastChanged", objectType: FORECAST_OBJECT, objectId: null, tenantId: tenant, payload: { change: "imported", ...summary } }, actor);
  }
  return { dry_run: dryRun, total: rows.length, ...summary, rows: report };
}
