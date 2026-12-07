// Scheduling profiles: what a planning administrator saves so a planner can run the same kind of schedule again (rule, direction, horizon, what to keep, how to treat
// material, and optionally a scope). A starter set is created once per customer; it can be edited and deleted like any other.
import { queryAllAsync, queryOneAsync, runAsync } from "../../../db-async.js";
import { nowIso } from "../../../db.js";
import { writeAuditAsync } from "../../audit.js";
import { invalidSchedule, scheduleConflict, scheduleRunNotFound } from "../errors.js";
import * as v from "../validation.js";
import { hasSolver } from "./index.js";

export const RULES = ["EDD", "PRIORITY", "CRITICAL_RATIO", "SPT", "LPT", "FIFO"];
export const DIRECTIONS = ["FORWARD", "BACKWARD", "BACKWARD_THEN_FORWARD"];
export const MODES = ["KEEP", "REPLAN"];
export const MATERIALS = ["IGNORE", "WARN", "WAIT"];

const STARTERS = [
  { name: "Due date, forward", rule: "EDD", direction: "FORWARD", mode: "KEEP", material: "WARN" },
  { name: "Due date, backward", rule: "EDD", direction: "BACKWARD_THEN_FORWARD", mode: "KEEP", material: "WARN" },
  { name: "Priority first", rule: "PRIORITY", direction: "FORWARD", mode: "KEEP", material: "WARN" },
  { name: "Full replan, wait for material", rule: "EDD", direction: "FORWARD", mode: "REPLAN", material: "WAIT" },
];

const publicProfile = (r) => ({
  id: Number(r.id), name: r.name, rule: r.rule, direction: r.direction, horizonDays: Number(r.horizon_days), mode: r.mode, material: r.material,
  scope: v.parseJson(r.scope_json, {}), options: v.parseJson(r.options_json, {}), isStarter: r.is_starter === true, updatedAt: r.updated_at,
});

export async function ensureStarterProfiles(db, tenantId) {
  const tenant = Number(tenantId);
  const flag = await queryOneAsync(db, "SELECT starters_created FROM mes_planning_settings WHERE tenant_id = ?", [tenant]);
  if (flag?.starters_created === true) return;
  for (const s of STARTERS) {
    await runAsync(db, "INSERT INTO mes_schedule_profiles (tenant_id, name, rule, direction, horizon_days, mode, material, is_starter) VALUES (?, ?, ?, ?, 60, ?, ?, true) ON CONFLICT (tenant_id, name) DO NOTHING", [tenant, s.name, s.rule, s.direction, s.mode, s.material]);
  }
  await runAsync(db, "INSERT INTO mes_planning_settings (tenant_id, starters_created, updated_at) VALUES (?, true, ?) ON CONFLICT (tenant_id) DO UPDATE SET starters_created = true", [tenant, nowIso()]);
}

export async function listProfiles(db, tenantId) {
  await ensureStarterProfiles(db, tenantId);
  const rows = await queryAllAsync(db, "SELECT * FROM mes_schedule_profiles WHERE tenant_id = ? ORDER BY is_starter DESC, name", [Number(tenantId)]);
  return { items: rows.map(publicProfile) };
}

/** The scope of a run or profile: only these keys, each of the right kind. Returns the clean scope or throws a 422. */
export function checkScope(scope) {
  if (scope == null) return {};
  if (typeof scope !== "object" || Array.isArray(scope)) throw invalidSchedule("scope must be an object such as { priorities: [1, 2] }");
  const out = {};
  for (const [k, val] of Object.entries(scope)) {
    if (k === "workOrders") {
      if (!Array.isArray(val) || val.length > 500 || val.some((x) => typeof x !== "string" || !x.trim() || x.length > 40)) throw invalidSchedule("scope.workOrders must be a list of work order numbers");
      out.workOrders = val.map((x) => x.trim());
    } else if (k === "priorities") {
      if (!Array.isArray(val) || val.some((x) => !Number.isInteger(x) || x < 1 || x > 5)) throw invalidSchedule("scope.priorities must be a list of priorities from 1 to 5");
      out.priorities = val;
    } else if (k === "nodeId") {
      if (!Number.isInteger(val) || val < 1) throw invalidSchedule("scope.nodeId must be the id of a factory node");
      out.nodeId = val;
    } else if (k === "status") {
      if (!Array.isArray(val) || val.some((x) => !["RELEASED", "IN_PROGRESS"].includes(x))) throw invalidSchedule("scope.status must be a list of RELEASED or IN_PROGRESS");
      out.status = val;
    } else throw invalidSchedule(`scope.${k} is not a known filter (workOrders, priorities, nodeId, status)`);
  }
  return out;
}

function check(body, current = null) {
  const pick = (k, alt) => (body[k] !== undefined ? body[k] : alt !== undefined ? alt : current ? current[k] : undefined);
  const name = v.text(pick("name") ?? (body.__optionalName ? "Run" : undefined), { max: 80, label: "name", required: true, fail: invalidSchedule });
  const oneOf = (value, set, label) => { if (!set.includes(value)) throw invalidSchedule(`${label} must be one of ${set.join(", ")}`); return value; };
  const rule = oneOf(pick("rule") ?? "EDD", RULES, "rule");
  const direction = oneOf(pick("direction") ?? "FORWARD", DIRECTIONS, "direction");
  const mode = oneOf(pick("mode") ?? "KEEP", MODES, "mode");
  const material = oneOf(pick("material") ?? "WARN", MATERIALS, "material");
  const horizon = Number(pick("horizon_days", body.horizonDays) ?? (current ? current.horizon_days : 60));
  if (!Number.isInteger(horizon) || horizon < 1 || horizon > 365) throw invalidSchedule("horizon_days must be a whole number of days from 1 to 365");
  const scope = checkScope(pick("scope", current ? v.parseJson(current.scope_json, {}) : {}));
  const options = pick("options", current ? v.parseJson(current.options_json, {}) : {});
  if (options == null || typeof options !== "object" || Array.isArray(options)) throw invalidSchedule("options must be an object such as { allow_overlap: true }");
  if (options.solver !== undefined && !hasSolver(options.solver)) throw invalidSchedule("options.solver must be one of the known solvers (list, optimise, cpsat)");
  if (options.time_limit_seconds !== undefined && !(Number.isFinite(Number(options.time_limit_seconds)) && Number(options.time_limit_seconds) >= 1 && Number(options.time_limit_seconds) <= 30)) throw invalidSchedule("options.time_limit_seconds must be a number from 1 to 30");
  if (options.max_evaluations !== undefined && !(Number.isInteger(Number(options.max_evaluations)) && Number(options.max_evaluations) >= 0 && Number(options.max_evaluations) <= 5000)) throw invalidSchedule("options.max_evaluations must be a whole number from 0 to 5000");
  if (options.weights !== undefined && (typeof options.weights !== "object" || options.weights === null || Array.isArray(options.weights) || Object.values(options.weights).some((x) => !(Number.isFinite(Number(x)) && Number(x) >= 0)))) throw invalidSchedule("options.weights must be an object of numbers from 0, such as { changeover: 2 }");
  return { name, rule, direction, mode, material, horizon, scope, options };
}

/** Validates a profile given inline to a run exactly as a saved one is; returns the fields as stored. */
export function checkInlineProfile(body = {}) {
  const c = check({ ...body, __optionalName: true });
  if (body.solver !== undefined && !hasSolver(body.solver)) throw invalidSchedule(`solver must be one of the known solvers`);
  return { name: c.name, rule: c.rule, direction: c.direction, mode: c.mode, material: c.material, horizon_days: c.horizon, scope: c.scope, options: c.options, ...(body.solver ? { solver: String(body.solver) } : {}) };
}

export async function createProfile(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  await ensureStarterProfiles(db, tenant);
  const p = check(body);
  if (await queryOneAsync(db, "SELECT id FROM mes_schedule_profiles WHERE tenant_id = ? AND name = ?", [tenant, p.name])) throw scheduleConflict(`A profile named ${p.name} already exists`);
  const made = await runAsync(db, "INSERT INTO mes_schedule_profiles (tenant_id, organization_id, name, rule, direction, horizon_days, mode, material, scope_json, options_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [tenant, actor?.organization_id ?? null, p.name, p.rule, p.direction, p.horizon, p.mode, p.material, JSON.stringify(p.scope), JSON.stringify(p.options)]);
  await writeAuditAsync(db, { actor, action: "mes.planning.profile.create", resourceType: "mes_schedule_profile", resourceId: Number(made.lastInsertId), ip, details: { name: p.name } });
  return publicProfile(await queryOneAsync(db, "SELECT * FROM mes_schedule_profiles WHERE id = ?", [Number(made.lastInsertId)]));
}

async function requireProfile(db, tenant, id) {
  const row = await queryOneAsync(db, "SELECT * FROM mes_schedule_profiles WHERE id = ? AND tenant_id = ?", [Number(id), Number(tenant)]);
  if (!row) throw scheduleRunNotFound(`profile ${id}`);
  return row;
}

export async function updateProfile(db, tenantId, id, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireProfile(db, tenant, id);
  const p = check(body, row);
  if (p.name !== row.name && (await queryOneAsync(db, "SELECT id FROM mes_schedule_profiles WHERE tenant_id = ? AND name = ? AND id <> ?", [tenant, p.name, row.id]))) throw scheduleConflict(`A profile named ${p.name} already exists`);
  await runAsync(db, "UPDATE mes_schedule_profiles SET name = ?, rule = ?, direction = ?, horizon_days = ?, mode = ?, material = ?, scope_json = ?, options_json = ?, updated_at = ? WHERE id = ?", [p.name, p.rule, p.direction, p.horizon, p.mode, p.material, JSON.stringify(p.scope), JSON.stringify(p.options), nowIso(), row.id]);
  await writeAuditAsync(db, { actor, action: "mes.planning.profile.update", resourceType: "mes_schedule_profile", resourceId: row.id, ip, details: { name: p.name } });
  return publicProfile(await queryOneAsync(db, "SELECT * FROM mes_schedule_profiles WHERE id = ?", [row.id]));
}

export async function deleteProfile(db, tenantId, id, actor = null, ip = null) {
  const row = await requireProfile(db, tenantId, id);
  await runAsync(db, "DELETE FROM mes_schedule_profiles WHERE id = ?", [row.id]);
  await writeAuditAsync(db, { actor, action: "mes.planning.profile.delete", resourceType: "mes_schedule_profile", resourceId: row.id, ip, details: { name: row.name } });
  return { deleted: true, id: Number(row.id) };
}
