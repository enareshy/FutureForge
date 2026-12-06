// Scheduling profiles: what a planning administrator saves so a planner can run the same kind of schedule again (rule, direction, horizon, what to keep, how to treat
// material, and optionally a scope). A starter set is created once per customer; it can be edited and deleted like any other.
import { queryAllAsync, queryOneAsync, runAsync } from "../../../db-async.js";
import { nowIso } from "../../../db.js";
import { writeAuditAsync } from "../../audit.js";
import { invalidSchedule, scheduleConflict, scheduleRunNotFound } from "../errors.js";
import * as v from "../validation.js";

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

function check(body, current = null) {
  const pick = (k, alt) => (body[k] !== undefined ? body[k] : alt !== undefined ? alt : current ? current[k] : undefined);
  const name = v.text(pick("name"), { max: 80, label: "name", required: true, fail: invalidSchedule });
  const oneOf = (value, set, label) => { if (!set.includes(value)) throw invalidSchedule(`${label} must be one of ${set.join(", ")}`); return value; };
  const rule = oneOf(pick("rule") ?? "EDD", RULES, "rule");
  const direction = oneOf(pick("direction") ?? "FORWARD", DIRECTIONS, "direction");
  const mode = oneOf(pick("mode") ?? "KEEP", MODES, "mode");
  const material = oneOf(pick("material") ?? "WARN", MATERIALS, "material");
  const horizon = Number(pick("horizon_days", body.horizonDays) ?? (current ? current.horizon_days : 60));
  if (!Number.isInteger(horizon) || horizon < 1 || horizon > 365) throw invalidSchedule("horizon_days must be a whole number of days from 1 to 365");
  const scope = pick("scope", current ? v.parseJson(current.scope_json, {}) : {});
  if (scope == null || typeof scope !== "object" || Array.isArray(scope)) throw invalidSchedule("scope must be an object such as { priorities: [1, 2] }");
  const options = pick("options", current ? v.parseJson(current.options_json, {}) : {});
  if (options == null || typeof options !== "object" || Array.isArray(options)) throw invalidSchedule("options must be an object such as { allow_overlap: true }");
  return { name, rule, direction, mode, material, horizon, scope, options };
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
