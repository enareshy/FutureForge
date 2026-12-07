// Saved coverage runs: a snapshot of the workbench's answer the planner chooses to keep, so two views of the plan (before and after a change of supply, or of demand) can be compared.
// A saved run is a record of what coverage said then; it changes nothing anywhere.
import { queryAllAsync, queryOneAsync, runAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { HttpError } from "../../validation.js";
import { writeAuditAsync } from "../audit.js";
import { onlyLines, runCoverage, visibleDemandIds } from "./coverage-data.js";
import { publishApEvent } from "./events.js";
import { getSettings } from "./settings.js";

const bad = (message) => new HttpError(422, message);
const json = (text, fallback) => { try { return JSON.parse(text); } catch { return fallback; } };
import { validDate } from "./dates.js";

/** The coverage filters a run or the workbench accepts: item, customer, from, to. */
export function checkCoverageScope(scope) {
  if (scope == null) return {};
  if (typeof scope !== "object" || Array.isArray(scope)) throw bad("scope must be an object such as { item: \"ITEM-1\" }");
  const out = {};
  for (const [k, v] of Object.entries(scope)) {
    if (v === undefined || v === null || v === "") continue;
    if (k === "item" || k === "customer") { if (typeof v !== "string" || v.length > 200) throw bad(`scope.${k} must be text`); out[k] = v.trim(); }
    else if (k === "from" || k === "to") { if (!validDate(v)) throw bad(`scope.${k} must be a date like 2027-03-31`); out[k] = String(v); }
    else throw bad(`scope.${k} is not a known filter (item, customer, from, to)`);
  }
  return out;
}

const summary = (r) => ({ id: Number(r.id), name: r.name, kind: r.kind, status: r.status, scope: json(r.scope_json, {}), kpis: json(r.kpis_json, {}), created_by: r.created_by == null ? null : Number(r.created_by), created_at: r.created_at });
const full = (r) => ({ ...summary(r), settings: json(r.settings_json, {}), results: json(r.results_json, {}) });

async function load(db, tenant, id) {
  const row = /^[0-9]+$/.test(String(id)) ? await queryOneAsync(db, "SELECT * FROM ap_runs WHERE id = ? AND tenant_id = ?", [Number(id), tenant]) : null;
  if (!row) throw new HttpError(404, "Run not found");
  return row;
}

export async function createRun(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const scope = checkCoverageScope(body.scope);
  const name = String(body.name ?? "").trim().slice(0, 120) || `Coverage ${nowIso()}`;
  const results = await runCoverage(db, tenant, scope);
  const made = await runAsync(db, "INSERT INTO ap_runs (tenant_id, name, kind, scope_json, settings_json, status, results_json, kpis_json, created_by) VALUES (?, ?, 'COVERAGE', ?, ?, 'SAVED', ?, ?, ?)",
    [tenant, name, JSON.stringify(scope), JSON.stringify(await getSettings(db, tenant)), JSON.stringify(results), JSON.stringify(results.kpis), actor?.id ?? null]);
  const id = Number(made.lastInsertId);
  await writeAuditAsync(db, { actor, action: "advanced_planning.run.create", resourceType: "ap_run", resourceId: id, ip, details: { name, kpis: results.kpis } });
  await publishApEvent(db, { eventType: "ApRunCreated", objectType: "ap_run", objectId: id, tenantId: tenant, payload: { name, kind: "COVERAGE" } }, actor);
  return full(await load(db, tenant, id));
}

export async function listRuns(db, tenantId, { status, limit = 50, kind = "COVERAGE" } = {}) {
  const clauses = ["tenant_id = ?", "kind = ?"];
  const params = [Number(tenantId), String(kind || "COVERAGE").toUpperCase()];
  if (status) { clauses.push("status = ?"); params.push(String(status).toUpperCase()); }
  const rows = await queryAllAsync(db, `SELECT * FROM ap_runs WHERE ${clauses.join(" AND ")} ORDER BY id DESC LIMIT ?`, [...params, Math.min(200, Math.max(1, Number(limit) || 50))]);
  return { items: rows.map(summary) };
}

// A saved run keeps every line it saw; a reader gets only the lines the department rules let them see now.
async function redacted(db, tenant, run) {
  const results = run.results;
  if (!results?.lines) return run;
  const visible = await visibleDemandIds(db, tenant, {});
  const { lines, kpis } = onlyLines(results, visible);
  return { ...run, results: { ...results, lines, kpis } };
}

export async function getRun(db, tenantId, id) {
  return redacted(db, Number(tenantId), full(await load(db, Number(tenantId), id)));
}

export async function discardRun(db, tenantId, id, actor = null, ip = null) {
  const row = await load(db, Number(tenantId), id);
  if (row.status !== "SAVED") throw new HttpError(409, `The run is ${row.status.toLowerCase()} and cannot be discarded`);
  await runAsync(db, "UPDATE ap_runs SET status = 'DISCARDED' WHERE id = ?", [row.id]);
  await writeAuditAsync(db, { actor, action: "advanced_planning.run.discard", resourceType: "ap_run", resourceId: row.id, ip, details: { name: row.name } });
  return redacted(db, Number(tenantId), full(await load(db, Number(tenantId), id)));
}

export async function compareRuns(db, tenantId, ids = []) {
  const list = [...new Set((Array.isArray(ids) ? ids : String(ids).split(",")).map((x) => (String(x).trim() === "" ? NaN : Number(x))).filter(Number.isInteger))];
  if (list.length < 2) throw bad("Give at least two runs to compare");
  const runs = [];
  for (const id of list) { const r = summary(await load(db, Number(tenantId), id)); runs.push({ id: r.id, name: r.name, status: r.status, scope: r.scope, kpis: r.kpis, created_at: r.created_at }); }
  return { runs };
}
