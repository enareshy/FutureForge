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
import { buildProblem, bookingsHash, fingerprintParts, normalizeProfile } from "./problem.js";
import { checkInlineProfile, checkScope } from "./profiles.js";
import { HttpError } from "../../../validation.js";
import { listFilter } from "../../access-control/engine.js";
import { MES_CORE_RESOURCES } from "../constants.js";

const json = (text, fallback) => v.parseJson(text, fallback);

const publicRun = (r) => ({
  id: Number(r.id), name: r.name, status: r.status, profile: json(r.profile_json, {}), scope: json(r.scope_json, {}), kpis: json(r.kpis_json, {}), proposal: json(r.proposal_json, {}),
  createdBy: r.created_by == null ? null : Number(r.created_by), createdAt: r.created_at, appliedAt: r.applied_at || null, appliedBy: r.applied_by == null ? null : Number(r.applied_by), applyResult: json(r.apply_result_json, {}),
});
const summary = (r) => { const { proposal, applyResult, ...rest } = publicRun(r); return rest; };

/** Which of these work order numbers the caller may act on (`read` to see, `update` to schedule). */
async function reachable(db, tenant, numbers, action) {
  const list = [...new Set(numbers)];
  if (!list.length) return new Set();
  const access = await listFilter(db, { tenantId: tenant, resource: MES_CORE_RESOURCES.workOrders, objectType: OBJECT_TYPES.workOrder, action, orgColumn: "organization_id", idColumn: "id" });
  const clauses = ["tenant_id = ?", `number IN (${list.map(() => "?").join(",")})`];
  const params = [tenant, ...list];
  if (access) { clauses.push(access.sql); params.push(...access.params); }
  return new Set((await queryAllAsync(db, `SELECT number FROM mes_work_orders WHERE ${clauses.join(" AND ")}`, params)).map((r) => r.number));
}

const numbersOf = (proposal) => [...new Set([...(proposal.placements || []).map((p) => p.workOrder), ...(proposal.unplaced || []).map((u) => u.workOrder), ...(proposal.workOrders || []).map((w) => w.number)])];

/** A caller sees a run only for the work orders they may read: another department's orders are left out of the proposal. */
async function visible(db, tenant, run) {
  const ok = await reachable(db, tenant, numbersOf(run.proposal), "read");
  const keep = (n) => ok.has(n);
  return { ...run, proposal: { ...run.proposal, placements: (run.proposal.placements || []).filter((p) => keep(p.workOrder)), unplaced: (run.proposal.unplaced || []).filter((u) => keep(u.workOrder)), workOrders: (run.proposal.workOrders || []).filter((w) => keep(w.number)) } };
}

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
  const checked = body.profileId != null ? null : checkInlineProfile(raw);
  const profile = normalizeProfile(checked ? { ...checked, solver: checked.solver } : { ...raw, options: raw.options || json(raw.options_json, {}) });
  // The saved profile's own scope applies, and what the planner asks for on this run overrides it.
  const saved = body.profileId != null ? json(raw.scope_json, {}) : checked.scope;
  const scope = checkScope({ ...saved, ...(body.scope && typeof body.scope === "object" && !Array.isArray(body.scope) ? body.scope : body.scope == null ? {} : (() => { throw invalidSchedule("scope must be an object such as { priorities: [1, 2] }"); })()) });
  const problem = await buildProblem(db, tenant, { scope, profile });
  const proposal = { ...(await solve(problem, profile)), now: problem.now, horizon: problem.horizon };
  const name = v.text(body.name || `${profile.name || "Run"} ${nowIso()}`, { max: 120, label: "name", fail: invalidSchedule });
  const made = await runAsync(db, "INSERT INTO mes_schedule_runs (tenant_id, name, profile_name, profile_json, scope_json, status, proposal_json, kpis_json, fingerprint, created_by) VALUES (?, ?, ?, ?, ?, 'PROPOSED', ?, ?, ?, ?)",
    [tenant, name, profile.name, JSON.stringify(profile), JSON.stringify(scope), JSON.stringify(proposal), JSON.stringify(proposal.kpis), JSON.stringify(await fingerprintParts(db, tenant, problem)), actor?.id ?? null]);
  await writeAuditAsync(db, { actor, action: "mes.planning.run.create", resourceType: "mes_schedule_run", resourceId: Number(made.lastInsertId), ip, details: { name, rule: profile.rule, direction: profile.direction, placed: proposal.placements.length, unplaced: proposal.unplaced.length } });
  return getRun(db, tenant, Number(made.lastInsertId));
}

export async function getRun(db, tenantId, id) {
  return visible(db, Number(tenantId), publicRun(await loadRow(db, tenantId, id)));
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
  const stored = json(row.fingerprint, { resources: [], bookings: "", workOrders: {} });
  // Applying is scheduling: the caller must be allowed to schedule every work order in the run.
  const wanted = [...new Set((proposal.placements || []).map((p) => p.workOrder))];
  const mayUpdate = await reachable(db, tenant, wanted, "update");
  if (wanted.some((n) => !mayUpdate.has(n))) throw new HttpError(403, "This run includes work orders you may not schedule");
  const stale = async (message) => { await runAsync(db, "UPDATE mes_schedule_runs SET status = 'STALE' WHERE id = ? AND status = 'PROPOSED'", [row.id]); throw scheduleConflict(message, { run: row.id }); };
  // A run is made for now: placements that already lie well in the past mean it has aged.
  const cutoff = Date.now() - 60 * 60000;
  if ((proposal.placements || []).some((p) => Date.parse(p.start) < cutoff)) await stale("The run is out of date: its first placements are already in the past; run it again");
  // The bookings of the resources the run considered, as they are now against when the run was made (the same for any caller); and each work order's operations.
  if ((await bookingsHash(db, tenant, stored.resources || [], stored.from || proposal.horizon?.from, stored.to || proposal.horizon?.to)) !== stored.bookings) await stale("The bookings changed since this run was made; run it again");
  const problem = await buildProblem(db, tenant, { scope: { ...json(row.scope_json, {}), workOrders: Object.keys(stored.workOrders || {}) }, profile, now: new Date(proposal.now) });
  const now = (await fingerprintParts(db, tenant, problem)).workOrders;
  const byWo = new Map();
  for (const p of proposal.placements || []) { if (!byWo.has(p.workOrder)) byWo.set(p.workOrder, []); byWo.get(p.workOrder).push(p); }
  const skipped = [];
  const valid = [];
  for (const [number, list] of byWo) {
    if (!(number in now)) { skipped.push({ workOrder: number, reason: "The work order is no longer released or no longer in scope" }); continue; }
    if (now[number] !== stored.workOrders[number]) { skipped.push({ workOrder: number, reason: "The work order's operations changed since the run was made" }); continue; }
    const withSeq = [];
    for (const p of list) withSeq.push({ ...p, sequence: Number((await queryOneAsync(db, "SELECT sequence FROM mes_work_order_operations WHERE id = ?", [p.operationId])).sequence) });
    valid.push({ number, ops: withSeq.sort((a, b) => a.sequence - b.sequence), first: Math.min(...withSeq.map((p) => Date.parse(p.start))) });
  }
  valid.sort((a, b) => a.first - b.first || a.number.localeCompare(b.number));
  // All or nothing for the work orders that are still valid: the bookings of every operation about to move are released first (so an urgent order can take a slot another
  // order of the run still holds), then each is scheduled through the normal path. Any refusal rolls the lot back, so a replan is never left half done.
  const applied = [];
  if (valid.length) {
    const opIds = valid.flatMap((w) => w.ops.map((p) => p.operationId));
    try {
      await transactionAsync(db, async () => {
        const marks = opIds.map(() => "?").join(",");
        await runAsync(db, `DELETE FROM mes_resource_bookings WHERE work_order_operation_id IN (${marks})`, opIds);
        await runAsync(db, `UPDATE mes_work_order_operations SET planned_start = NULL, planned_end = NULL WHERE id IN (${marks})`, opIds);
        for (const w of valid) {
          for (const p of w.ops) await scheduleOperation(db, tenant, w.number, p.operation, { start: p.start, end: p.end, resource_ids: p.resourceIds, allow_overlap: profile.allowOverlap === true }, actor, ip);
          applied.push(w.number);
        }
      });
    } catch (error) {
      throw scheduleConflict(`The run could not be applied and nothing was changed: ${String(error.message || error).slice(0, 300)}`, { run: row.id });
    }
  }
  const result = { applied, skipped };
  if (!applied.length) return { status: "PROPOSED", ...result }; // nothing was applied: the run stays a proposal
  await runAsync(db, "UPDATE mes_schedule_runs SET status = 'APPLIED', applied_at = ?, applied_by = ?, apply_result_json = ? WHERE id = ?", [nowIso(), actor?.id ?? null, JSON.stringify(result), row.id]);
  await writeAuditAsync(db, { actor, action: "mes.planning.run.apply", resourceType: "mes_schedule_run", resourceId: row.id, ip, details: { name: row.name, applied, skipped } });
  const first = await queryOneAsync(db, "SELECT id, organization_id FROM mes_work_orders WHERE tenant_id = ? AND number = ?", [tenant, applied[0]]);
  await publishMesEvent(db, { eventType: EVENT_CODES.SCHEDULE_RUN_APPLIED, objectType: OBJECT_TYPES.workOrder, objectId: first.id, tenantId: tenant, organizationId: first.organization_id, payload: { run_id: Number(row.id), name: row.name, applied, skipped } }, actor);
  return { status: "APPLIED", ...result };
}
