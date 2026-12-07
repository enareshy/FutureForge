// The scheduling problem, read from the database into plain JSON (docs/superpowers/specs/2026-12-06-mes-detailed-planning-design.md). A solver is given only this
// and the profile, so a different solver can replace the first one without touching the database code. Instants are ISO strings; calendars stay as shift definitions.
import { createHash } from "node:crypto";
import { queryAllAsync } from "../../../db-async.js";
import { listFilter } from "../../access-control/engine.js";
import { MES_CORE_RESOURCES, OBJECT_TYPES } from "../constants.js";
import { effectiveCalendar } from "../calendar.js";
import { subtreeIds } from "../factory.js";
import { fromStore, toIso } from "../time.js";
import * as v from "../validation.js";
import { createAllocationLedger, materialOutlook } from "./material.js";

const iso = (text) => (text ? toIso(fromStore(text)) : null);
const FROZEN_STATUSES = new Set(["IN_PROGRESS", "COMPLETED", "SKIPPED"]);

export const normalizeProfile = (p = {}) => ({
  name: p.name || "",
  rule: p.rule || "EDD",
  direction: p.direction || "FORWARD",
  mode: p.mode || "KEEP",
  material: p.material || "WARN",
  horizonDays: Number(p.horizon_days ?? p.horizonDays ?? 60),
  solver: p.solver || (p.options && p.options.solver) || "list",
  timeLimitSeconds: p.options && p.options.time_limit_seconds != null ? Number(p.options.time_limit_seconds) : undefined,
  maxEvaluations: p.options && p.options.max_evaluations != null ? Number(p.options.max_evaluations) : undefined,
  weights: p.options && p.options.weights ? p.options.weights : undefined,
  allowOverlap: (p.options && p.options.allow_overlap === true) || p.allowOverlap === true,
});

/**
 * @param scope { workOrders?: string[], priorities?: number[], nodeId?: number } narrows the operations; a caller sees only work orders they may read.
 */
export async function buildProblem(db, tenantId, { scope = {}, profile = {}, now = new Date() } = {}) {
  const tenant = Number(tenantId);
  const prof = normalizeProfile(profile);
  const horizon = { from: now.toISOString(), to: new Date(now.getTime() + prof.horizonDays * 86400000).toISOString() };

  const statuses = Array.isArray(scope.status) && scope.status.length ? scope.status.filter((s) => ["RELEASED", "IN_PROGRESS"].includes(s)) : ["RELEASED", "IN_PROGRESS"];
  const clauses = ["w.tenant_id = ?", `w.status IN (${statuses.map(() => "?").join(", ")})`];
  const params = [tenant, ...statuses];
  if (Array.isArray(scope.workOrders) && scope.workOrders.length) { clauses.push(`w.number IN (${scope.workOrders.map(() => "?").join(",")})`); params.push(...scope.workOrders.map((n) => String(n).trim().toUpperCase())); }
  if (Array.isArray(scope.priorities) && scope.priorities.length) { clauses.push(`w.priority IN (${scope.priorities.map(() => "?").join(",")})`); params.push(...scope.priorities.map(Number)); }
  // A run is applied through scheduling, which needs the right to update the work order: only those are planned.
  const access = await listFilter(db, { tenantId: tenant, resource: MES_CORE_RESOURCES.workOrders, objectType: OBJECT_TYPES.workOrder, action: "update", orgColumn: "w.organization_id", idColumn: "w.id" });
  if (access) { clauses.push(access.sql); params.push(...access.params); }
  let inScopeNodes = null;
  if (scope.nodeId != null) inScopeNodes = new Set(await subtreeIds(db, tenant, Number(scope.nodeId)));

  const rows = await queryAllAsync(
    db,
    `SELECT o.*, (SELECT po.setup_group FROM mes_operations po WHERE po.id = o.plan_operation_id) AS setup_group, w.number AS wo_number, w.priority, w.due_date, w.released_at, w.quantity AS wo_quantity, w.status AS wo_status, w.id AS wo_id
       FROM mes_work_order_operations o JOIN mes_work_orders w ON w.id = o.work_order_id
      WHERE ${clauses.join(" AND ")} ORDER BY w.number, o.sequence`,
    params
  );
  let kept = rows;
  if (inScopeNodes) {
    const woInScope = new Set(rows.filter((r) => r.node_id != null && inScopeNodes.has(Number(r.node_id))).map((r) => Number(r.wo_id)));
    kept = rows.filter((r) => woInScope.has(Number(r.wo_id)));
  }

  // Needs, and who can meet them.
  const subtreeCache = new Map();
  const subtree = async (nodeId) => {
    if (nodeId == null) return null;
    if (!subtreeCache.has(nodeId)) subtreeCache.set(nodeId, new Set(await subtreeIds(db, tenant, nodeId)));
    return subtreeCache.get(nodeId);
  };
  const active = await queryAllAsync(db, "SELECT id, code, resource_type, node_id, skills_json FROM mes_resources WHERE tenant_id = ? AND status = 'ACTIVE'", [tenant]);
  // Scheduling reads each resource it books, so a resource the caller may not read is never proposed (its bookings still count as busy time).
  const raccess = await listFilter(db, { tenantId: tenant, resource: MES_CORE_RESOURCES.resources, objectType: OBJECT_TYPES.resource, orgColumn: "organization_id", idColumn: "id" });
  const readable = raccess ? new Set((await queryAllAsync(db, `SELECT id FROM mes_resources WHERE tenant_id = ? AND ${raccess.sql}`, [tenant, ...raccess.params])).map((r) => Number(r.id))) : null;
  const resources = new Map();
  const operations = [];
  const ledger = createAllocationLedger();
  const order = [...kept].sort((a, b) => (a.due_date || "9999").localeCompare(b.due_date || "9999") || Number(a.priority) - Number(b.priority) || a.wo_number.localeCompare(b.wo_number) || Number(a.sequence) - Number(b.sequence));
  const material = new Map();
  for (const r of order) {
    if (r.status !== "PENDING" || r.locked === true) continue;
    const wo = { id: r.wo_id, quantity: r.wo_quantity };
    const outlook = await materialOutlook(db, tenant, wo, r, { asOf: now, ledger });
    material.set(Number(r.id), outlook);
  }
  const allCandidates = new Set(); // every resource that could meet a need, readable or not: all of their bookings are busy time
  const candidatesOf = (n, skill, scopeNodes) => (n.resource_id != null ? active.filter((a) => Number(a.id) === Number(n.resource_id)) : active.filter((a) => a.resource_type === n.resource_type && (!skill || parsedSkills.get(Number(a.id)).includes(skill)) && (scopeNodes == null || a.node_id == null || scopeNodes.has(Number(a.node_id)))));
  const needCache = new Map(); // routings repeat: the needs of a plan operation, and who can meet them, are worked out once
  const parsedSkills = new Map(active.map((a) => [Number(a.id), v.parseJson(a.skills_json, []).map((s) => String(s).toLowerCase())]));
  for (const r of kept) {
    const cacheKey = `${r.plan_operation_id}:${r.node_id}`;
    if (!needCache.has(cacheKey)) {
      const needs = await queryAllAsync(db, "SELECT resource_id, resource_type, skill, quantity FROM mes_operation_resources WHERE operation_id = ? ORDER BY id", [r.plan_operation_id]);
      const scopeNodes = await subtree(r.node_id == null ? null : Number(r.node_id));
      needCache.set(cacheKey, needs.map((n) => {
        const skill = String(n.skill || "").toLowerCase();
        const eligible = (n.resource_id != null
          ? active.filter((a) => Number(a.id) === Number(n.resource_id))
          : active.filter((a) => a.resource_type === n.resource_type && (!skill || parsedSkills.get(Number(a.id)).includes(skill)) && (scopeNodes == null || a.node_id == null || scopeNodes.has(Number(a.node_id))))).filter((a) => readable == null || readable.has(Number(a.id)));
        for (const a of candidatesOf(n, skill, scopeNodes)) allCandidates.add(Number(a.id));
        for (const a of eligible) resources.set(Number(a.id), { id: Number(a.id), code: a.code, type: a.resource_type, skills: parsedSkills.get(Number(a.id)), nodeId: a.node_id == null ? null : Number(a.node_id) });
        return { type: n.resource_type, resourceId: n.resource_id == null ? null : Number(n.resource_id), skill: skill || null, quantity: Number(n.quantity), eligibleIds: eligible.map((a) => Number(a.id)) };
      }));
    }
    const outNeeds = needCache.get(cacheKey).map((n) => ({ ...n, eligibleIds: [...n.eligibleIds] }));
    const outlook = material.get(Number(r.id));
    const dates = outlook ? outlook.lines.filter((l) => l.availableBy).map((l) => l.availableBy).sort() : [];
    operations.push({
      id: Number(r.id), workOrderId: Number(r.wo_id), workOrderNumber: r.wo_number, sequence: Number(r.sequence), code: r.code, setupGroup: r.setup_group || "",
      plannedMinutes: Number(r.planned_minutes), nodeId: r.node_id == null ? null : Number(r.node_id), needs: outNeeds,
      dueDate: r.due_date ? `${r.due_date}T23:59:59Z` : null, priority: Number(r.priority), releaseAt: iso(r.released_at),
      frozen: FROZEN_STATUSES.has(r.status) || r.locked === true || r.wo_status === 'IN_PROGRESS', status: r.status, // the existing scheduling rules only allow released work orders to be (re)scheduled
     
      plannedStart: iso(r.planned_start), plannedEnd: iso(r.planned_end),
      materialReadyAt: dates.length ? `${dates.at(-1)}T00:00:00Z` : null, materialStatus: outlook ? outlook.status : "not_checked",
      materialNote: outlook && outlook.notes.length ? outlook.notes.join("; ") : "",
    });
  }

  const calendars = {};
  for (const o of operations) {
    if (o.nodeId == null || calendars[o.nodeId]) continue;
    const c = await effectiveCalendar(db, tenant, o.nodeId);
    calendars[o.nodeId] = { shifts: c.shifts, zone: c.zone, closed: [...c.closed] };
  }
  const resourceIds = [...new Set([...resources.keys(), ...allCandidates])];
  const opIds = operations.map((o) => o.id);
  const bookingClauses = [];
  // Bookings are loaded well past the horizon: an operation that starts inside it can run on beyond it.
  const bookingsTo = new Date(Date.parse(horizon.to) + 120 * 86400000).toISOString();
  const bookingParams = [tenant, bookingsTo, horizon.from.slice(0, 19).replace("T", " ")];
  if (resourceIds.length) { bookingClauses.push(`resource_id IN (${resourceIds.map(() => "?").join(",")})`); bookingParams.push(...resourceIds); }
  if (opIds.length) { bookingClauses.push(`work_order_operation_id IN (${opIds.map(() => "?").join(",")})`); bookingParams.push(...opIds); }
  const bookings = bookingClauses.length
    ? (await queryAllAsync(db, `SELECT id, resource_id, work_order_operation_id, kind, start_at, end_at FROM mes_resource_bookings WHERE tenant_id = ? AND start_at < ? AND end_at > ? AND (${bookingClauses.join(" OR ")}) ORDER BY start_at, id`, [tenant, bookingsTo.slice(0, 19).replace("T", " "), bookingParams[2], ...bookingParams.slice(3)]))
        .map((b) => ({ id: Number(b.id), resourceId: Number(b.resource_id), start: iso(b.start_at), end: iso(b.end_at), kind: b.kind, operationId: b.work_order_operation_id == null ? null : Number(b.work_order_operation_id) }))
    : [];
  // The setup group of every operation booked on these machines, whether or not it is part of this problem: the previous group matters even when that work order is not being planned.
  const known = new Set(operations.map((o) => o.id));
  const outside = [...new Set(bookings.map((b) => b.operationId).filter((id) => id != null && !known.has(id)))];
  const bookedGroups = {};
  if (outside.length) for (const r of await queryAllAsync(db, `SELECT o.id, (SELECT po.setup_group FROM mes_operations po WHERE po.id = o.plan_operation_id) AS setup_group FROM mes_work_order_operations o WHERE o.tenant_id = ? AND o.id IN (${outside.map(() => "?").join(",")})`, [tenant, ...outside])) if (r.setup_group) bookedGroups[Number(r.id)] = r.setup_group;
  const changeovers = (await queryAllAsync(db, "SELECT node_id, from_group, to_group, minutes FROM mes_changeovers WHERE tenant_id = ?", [tenant])).map((c) => ({ nodeId: c.node_id == null ? null : Number(c.node_id), from: c.from_group, to: c.to_group, minutes: Number(c.minutes) }));
  return { now: now.toISOString(), horizon, profile: prof, changeovers, bookedGroups, operations, resources: [...resources.values()].sort((a, b) => a.id - b.id), calendars, bookings, bookingResourceIds: resourceIds.sort((a, b) => a - b), bookingsTo };
}

/** Hash of the bookings of the given resources from `from` to `to`: the same answer for any caller, whatever they may read. */
export async function bookingsHash(db, tenantId, resourceIds, from, to) {
  const ids = [...new Set(resourceIds.map(Number))].sort((a, b) => a - b);
  const rows = ids.length
    ? await queryAllAsync(db, `SELECT id, resource_id, start_at, end_at FROM mes_resource_bookings WHERE tenant_id = ? AND start_at < ? AND end_at > ? AND resource_id IN (${ids.map(() => "?").join(",")}) ORDER BY id`, [Number(tenantId), String(to).slice(0, 19).replace("T", " "), String(from).slice(0, 19).replace("T", " "), ...ids])
    : [];
  return createHash("sha256").update(JSON.stringify(rows.map((r) => [Number(r.id), Number(r.resource_id), r.start_at, r.end_at]))).digest("hex");
}

/** What a run was based on, in parts: the bookings of the resources it considered, and one hash per work order, so a changed work order skips only itself on apply. */
export async function fingerprintParts(db, tenantId, problem) {
  const h = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const byWo = {};
  for (const o of problem.operations) (byWo[o.workOrderNumber] ||= []).push([o.id, o.status, o.plannedStart, o.plannedEnd, o.frozen]);
  return {
    resources: problem.bookingResourceIds, from: problem.horizon.from, to: problem.bookingsTo,
    bookings: await bookingsHash(db, tenantId, problem.bookingResourceIds, problem.horizon.from, problem.bookingsTo),
    workOrders: Object.fromEntries(Object.entries(byWo).map(([n, ops]) => [n, h(ops.sort((a, b) => a[0] - b[0]))])),
  };
}

/** A hash of what a run was based on: the operations' status and times and the bookings. A different hash means the schedule changed since. */
export function fingerprintOf(problem) {
  const ops = problem.operations.map((o) => [o.id, o.status, o.plannedStart, o.plannedEnd, o.frozen]).sort((a, b) => a[0] - b[0]);
  const bookings = problem.bookings.map((b) => [b.id, b.resourceId, b.start, b.end]).sort((a, b) => a[0] - b[0]);
  return createHash("sha256").update(JSON.stringify({ ops, bookings })).digest("hex");
}
