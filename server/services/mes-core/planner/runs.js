// Schedule runs: a run is a stored proposal (and a what-if). It changes nothing until it is applied, and applying goes through scheduleOperation, so every rule, audit
// entry and event of a manual schedule applies. A run is refused as stale when the bookings changed since it was made; a work order that changed (or was cancelled)
// is skipped with the reason while the others are applied.
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../../db-async.js";
import { nowIso } from "../../../db.js";
import { writeAuditAsync } from "../../audit.js";
import { EVENT_CODES, OBJECT_TYPES } from "../constants.js";
import { invalidSchedule, scheduleConflict, scheduleRunNotFound } from "../errors.js";
import { publishMesEvent } from "../events.js";
import { scheduleOperation } from "../scheduling.js";
import * as v from "../validation.js";
import { solve } from "./index.js";
import { buildProblem, fingerprintParts, normalizeProfile } from "./problem.js";

const json = (text, fallback) => v.parseJson(text, fallback);

const publicRun = (r) => ({
  id: Number(r.id), name: r.name, status: r.status, profile: json(r.profile_json, {}), scope: json(r.scope_json, {}), kpis: json(r.kpis_json, {}), proposal: json(r.proposal_json, {}),
  createdBy: r.created_by == null ? null : Number(r.created_by), createdAt: r.created_at, appliedAt: r.applied_at || null, appliedBy: r.applied_by == null ? null : Number(r.applied_by), applyResult: json(r.apply_result_json, {}),
});
const summary = (r) => { const { proposal, applyResult, ...rest } = publicRun(r); return rest; };

async function loadRow(db, tenant, id) {
  const row = await queryOneAsync(db, "SELECT * FROM mes_schedule_runs WHERE id = ? AND tenant_id = ?", [Number(id), Number(tenant)]);
  if (!row) throw scheduleRunNotFound(id);
  return row;
}

async function resolveProfile(db, tenant, body) {
  if (body.profileId != null) {
    const row = await queryOneAsync(db, "SELECT * FROM mes_schedule_profiles WHERE id = ? AND tenant_id = ?", [Number(body.profileId), tenant]);
    if (!row) throw scheduleRunNotFound(`profile ${body.profileId}`);
    return { ...row, options: json(row.options_json, {}) };
  }
  if (body.profile && typeof body.profile === "object") return body.profile;
  throw invalidSchedule("Give a profile (profile) or a saved profile (profileId)");
}

export async function createRun(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const raw = await resolveProfile(db, tenant, body);
  const profile = normalizeProfile({ ...raw, options: raw.options || json(raw.options_json, {}) });
  const scope = body.scope && typeof body.scope === "object" ? body.scope : {};
  const problem = await buildProblem(db, tenant, { scope, profile });
  const proposal = { ...solve(problem, profile), now: problem.now, horizon: problem.horizon };
  const name = v.text(body.name || `${profile.name || "Run"} ${nowIso()}`, { max: 120, label: "name", fail: invalidSchedule });
  const made = await runAsync(db, "INSERT INTO mes_schedule_runs (tenant_id, name, profile_name, profile_json, scope_json, status, proposal_json, kpis_json, fingerprint, created_by) VALUES (?, ?, ?, ?, ?, 'PROPOSED', ?, ?, ?, ?)",
    [tenant, name, profile.name, JSON.stringify(profile), JSON.stringify(scope), JSON.stringify(proposal), JSON.stringify(proposal.kpis), JSON.stringify(fingerprintParts(problem)), actor?.id ?? null]);
  await writeAuditAsync(db, { actor, action: "mes.planning.run.create", resourceType: "mes_schedule_run", resourceId: Number(made.lastInsertId), ip, details: { name, rule: profile.rule, direction: profile.direction, placed: proposal.placements.length, unplaced: proposal.unplaced.length } });
  return getRun(db, tenant, Number(made.lastInsertId));
}

export async function getRun(db, tenantId, id) {
  return publicRun(await loadRow(db, tenantId, id));
}

export async function listRuns(db, tenantId, { status, limit = 50 } = {}) {
  const clauses = ["tenant_id = ?"];
  const params = [Number(tenantId)];
  if (status) { clauses.push("status = ?"); params.push(String(status).toUpperCase()); }
  const rows = await queryAllAsync(db, `SELECT * FROM mes_schedule_runs WHERE ${clauses.join(" AND ")} ORDER BY id DESC LIMIT ?`, [...params, Math.min(200, Math.max(1, Number(limit) || 50))]);
  return { items: rows.map(summary) };
}

export async function compareRuns(db, tenantId, ids = []) {
  const list = [...new Set((Array.isArray(ids) ? ids : String(ids).split(",")).map(Number).filter(Number.isInteger))];
  if (list.length < 2) throw invalidSchedule("Give at least two runs to compare");
  const runs = [];
  for (const id of list) { const r = summary(await loadRow(db, tenantId, id)); runs.push({ id: r.id, name: r.name, status: r.status, profile: r.profile, kpis: r.kpis }); }
  return { runs };
}

export async function discardRun(db, tenantId, id, actor = null, ip = null) {
  const row = await loadRow(db, tenantId, id);
  if (!["PROPOSED", "STALE"].includes(row.status)) throw scheduleConflict(`The run is ${row.status.toLowerCase()} and cannot be discarded`, { status: row.status });
  await runAsync(db, "UPDATE mes_schedule_runs SET status = 'DISCARDED' WHERE id = ?", [row.id]);
  await writeAuditAsync(db, { actor, action: "mes.planning.run.discard", resourceType: "mes_schedule_run", resourceId: row.id, ip, details: { name: row.name } });
  return getRun(db, tenantId, id);
}

export async function applyRun(db, tenantId, id, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await loadRow(db, tenant, id);
  if (row.status !== "PROPOSED") throw scheduleConflict(`The run is ${row.status.toLowerCase()} and cannot be applied`, { status: row.status });
  const proposal = json(row.proposal_json, {});
  const profile = json(row.profile_json, {});
  const stored = json(row.fingerprint, { bookings: "", workOrders: {} });
  // The problem as it was when the run was made (same start, scope and profile), now, so the two fingerprints are comparable.
  const problem = await buildProblem(db, tenant, { scope: json(row.scope_json, {}), profile, now: new Date(proposal.now) });
  const now = fingerprintParts(problem);
  if (now.bookings !== stored.bookings) {
    await runAsync(db, "UPDATE mes_schedule_runs SET status = 'STALE' WHERE id = ?", [row.id]);
    throw scheduleConflict("The bookings changed since this run was made; run it again", { run: row.id });
  }
  const byWo = new Map();
  for (const p of proposal.placements || []) { if (!byWo.has(p.workOrder)) byWo.set(p.workOrder, []); byWo.get(p.workOrder).push(p); }
  const applied = [];
  const skipped = [];
  for (const [number, list] of byWo) {
    if (!(number in now.workOrders)) { skipped.push({ workOrder: number, reason: "The work order is no longer released or no longer in scope" }); continue; }
    if (now.workOrders[number] !== stored.workOrders[number]) { skipped.push({ workOrder: number, reason: "The work order's operations changed since the run was made" }); continue; }
    const withSeq = [];
    for (const p of list) withSeq.push({ ...p, sequence: Number((await queryOneAsync(db, "SELECT sequence FROM mes_work_order_operations WHERE id = ?", [p.operationId])).sequence) });
    withSeq.sort((a, b) => a.sequence - b.sequence);
    try {
      await transactionAsync(db, async () => {
        for (const p of withSeq) await scheduleOperation(db, tenant, number, p.operation, { start: p.start, end: p.end, resource_ids: p.resourceIds, allow_overlap: profile.allowOverlap === true }, actor, ip);
      });
      applied.push(number);
    } catch (error) {
      skipped.push({ workOrder: number, reason: String(error.message || error).slice(0, 300) });
    }
  }
  const result = { applied, skipped };
  await runAsync(db, "UPDATE mes_schedule_runs SET status = 'APPLIED', applied_at = ?, applied_by = ?, apply_result_json = ? WHERE id = ?", [nowIso(), actor?.id ?? null, JSON.stringify(result), row.id]);
  await writeAuditAsync(db, { actor, action: "mes.planning.run.apply", resourceType: "mes_schedule_run", resourceId: row.id, ip, details: { name: row.name, applied, skipped } });
  if (applied.length) {
    const first = await queryOneAsync(db, "SELECT id, organization_id FROM mes_work_orders WHERE tenant_id = ? AND number = ?", [tenant, applied[0]]);
    await publishMesEvent(db, { eventType: EVENT_CODES.SCHEDULE_RUN_APPLIED, objectType: OBJECT_TYPES.workOrder, objectId: first.id, tenantId: tenant, organizationId: first.organization_id, payload: { run_id: Number(row.id), name: row.name, applied, skipped } }, actor);
  }
  return { status: "APPLIED", ...result };
}
