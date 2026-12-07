// The finite placement check: would a planned make order fit on the machines? The MES scheduling problem is read as it stands (released work orders, bookings, calendars),
// the open make orders of planning are added to it as if released, and the scheduler's own solver places them; what comes back for the checked order is where it would run
// and when it would finish. Read-only: nothing is booked or created, and the answer is advice (the order is released as it is).
import { queryAllAsync, queryOneAsync } from "../../db-async.js";
import { listFilter } from "../access-control/engine.js";
import { HttpError } from "../../validation.js";
import { effectiveCalendar } from "../mes-core/calendar.js";
import { subtreeIds } from "../mes-core/factory.js";
import { solve } from "../mes-core/planner/index.js";
import { buildProblem } from "../mes-core/planner/problem.js";
import { fromStore, toIso } from "../mes-core/time.js";
import { MES_CORE_RESOURCES, OBJECT_TYPES } from "../mes-core/constants.js";
import { ADVANCED_PLANNING_RESOURCES as R } from "./constants.js";
import { PLANNED_OBJECT, publicPlanned, requirePlanned } from "./planned-orders.js";

const DAY = 86400000;
const num = (x) => Number(x ?? 0);
const iso = (text) => (text ? toIso(fromStore(text)) : null);
const parseSkills = (text) => { try { return JSON.parse(text || "[]").map((s) => String(s).toLowerCase()); } catch { return []; } };

export async function checkSchedule(db, tenantId, ref) {
  const tenant = Number(tenantId);
  const row = await requirePlanned(db, tenant, ref);
  if (row.kind !== "MAKE" || !["PROPOSED", "FIRM"].includes(row.status)) throw new HttpError(409, "Only an open make order can be checked against the machines");
  const now = new Date();
  const dueEnd = row.due_date ? Date.parse(`${row.due_date}T23:59:59Z`) : null;
  const horizonDays = Math.min(365, Math.max(60, Math.ceil(((dueEnd ?? now.getTime() + 60 * DAY) - now.getTime()) / DAY) + 90));
  const problem = await buildProblem(db, tenant, { profile: { rule: "EDD", direction: "FORWARD", mode: "KEEP", material: "IGNORE", horizon_days: horizonDays }, now });

  // The open make orders of planning compete for the same machines; the checked one is always included.
  const access = await listFilter(db, { tenantId: tenant, resource: R.runs, objectType: PLANNED_OBJECT, orgColumn: "o.organization_id", idColumn: "o.id" });
  const params = [tenant];
  const clauses = ["o.tenant_id = ?", "o.kind = 'MAKE'", "o.status IN ('PROPOSED', 'FIRM')", "o.plan_code <> ''", "o.id <> ?"];
  params.push(Number(row.id));
  if (access) { clauses.push(access.sql); params.push(...access.params); }
  const others = await queryAllAsync(db, `SELECT o.id, o.number, o.quantity, o.priority, o.start_date, o.due_date, o.plan_code FROM ap_planned_orders o WHERE ${clauses.join(" AND ")} ORDER BY o.due_date, o.id LIMIT 300`, params);
  const orders = [{ id: Number(row.id), number: row.number, quantity: row.quantity, priority: row.priority, start_date: row.start_date, due_date: row.due_date, plan_code: row.plan_code }, ...others];

  // As in MES scheduling, a machine the caller may not read is never proposed.
  const raccess = await listFilter(db, { tenantId: tenant, resource: MES_CORE_RESOURCES.resources, objectType: OBJECT_TYPES.resource, orgColumn: "organization_id", idColumn: "id" });
  const active = await queryAllAsync(db, `SELECT id, code, resource_type, node_id, skills_json FROM mes_resources WHERE tenant_id = ? AND status = 'ACTIVE'${raccess ? ` AND ${raccess.sql}` : ""}`, raccess ? [tenant, ...raccess.params] : [tenant]);
  const subtrees = new Map();
  const subtree = async (nodeId) => { if (!subtrees.has(nodeId)) subtrees.set(nodeId, new Set(await subtreeIds(db, tenant, nodeId))); return subtrees.get(nodeId); };
  const routes = new Map();
  const routeOf = async (code) => {
    const key = String(code).toUpperCase();
    if (!routes.has(key)) {
      const plan = await queryOneAsync(db, "SELECT id FROM mes_process_plans WHERE tenant_id = ? AND upper(code) = ? AND status = 'RELEASED' ORDER BY revision DESC LIMIT 1", [tenant, key]);
      routes.set(key, plan ? await queryAllAsync(db, "SELECT id, sequence, code, node_id, setup_minutes, run_minutes_per_unit FROM mes_operations WHERE plan_id = ? ORDER BY sequence", [plan.id]) : []);
    }
    return routes.get(key);
  };
  const needsOf = new Map();
  const needsFor = async (op) => {
    if (!needsOf.has(op.id)) {
      const scope = op.node_id == null ? null : await subtree(Number(op.node_id));
      const rows = await queryAllAsync(db, "SELECT resource_id, resource_type, skill, quantity FROM mes_operation_resources WHERE operation_id = ? ORDER BY id", [op.id]);
      needsOf.set(op.id, rows.map((n) => { // no needs: placed on the calendar with nothing booked, exactly as MES places it
        const skill = String(n.skill || "").toLowerCase();
        const eligible = active.filter((a) => (n.resource_id != null ? Number(a.id) === Number(n.resource_id) : a.resource_type === n.resource_type && (!skill || parseSkills(a.skills_json).includes(skill))) && (scope == null || a.node_id == null || scope.has(Number(a.node_id))));
        return { type: n.resource_type, resourceId: n.resource_id == null ? null : Number(n.resource_id), skill: skill || null, quantity: Number(n.quantity), eligibleIds: eligible.map((a) => Number(a.id)) };
      }));
    }
    return needsOf.get(op.id).map((n) => ({ ...n, eligibleIds: [...n.eligibleIds] }));
  };

  const operations = [...problem.operations];
  const resources = new Map(problem.resources.map((r) => [r.id, r]));
  const calendars = { ...problem.calendars };
  const mine = [];
  let k = 0;
  for (const o of orders) {
    const route = await routeOf(o.plan_code);
    for (const op of route) {
      k += 1;
      const needs = await needsFor(op);
      for (const n of needs) for (const id of n.eligibleIds) { const a = active.find((x) => Number(x.id) === id); resources.set(id, { id, code: a.code, type: a.resource_type, skills: parseSkills(a.skills_json), nodeId: a.node_id == null ? null : Number(a.node_id) }); }
      if (op.node_id != null && !calendars[op.node_id]) { const c = await effectiveCalendar(db, tenant, Number(op.node_id)); calendars[op.node_id] = { shifts: c.shifts, zone: c.zone, closed: [...c.closed] }; }
      const virtual = {
        id: -k, workOrderId: -Number(o.id), workOrderNumber: o.number, sequence: Number(op.sequence), code: op.code, plannedMinutes: num(op.setup_minutes) + num(op.run_minutes_per_unit) * num(o.quantity),
        nodeId: op.node_id == null ? null : Number(op.node_id), needs, dueDate: o.due_date ? `${o.due_date}T23:59:59Z` : null, priority: Number(o.priority), releaseAt: null,
        frozen: false, status: "PENDING", plannedStart: null, plannedEnd: null, materialReadyAt: null, materialStatus: "not_checked", materialNote: "",
      };
      const notBefore = o.start_date && o.start_date > now.toISOString().slice(0, 10) ? `${o.start_date}T00:00:00Z` : null;
      if (notBefore && op === route[0]) {
        // The solver places from now; a finished predecessor ending at the planned start keeps the order from running before it.
        operations.push({ id: -k - 1000000, workOrderId: -Number(o.id), workOrderNumber: o.number, sequence: 0, code: "START", plannedMinutes: 0, nodeId: null, needs: [], dueDate: null, priority: Number(o.priority), releaseAt: null, frozen: true, status: "COMPLETED", plannedStart: notBefore, plannedEnd: notBefore, materialReadyAt: null, materialStatus: "not_checked", materialNote: "" });
      }
      operations.push(virtual);
      if (Number(o.id) === Number(row.id)) mine.push(virtual);
    }
  }
  if (!mine.length) return { order: publicPlanned(row), fits: false, start: null, finish: null, due_date: row.due_date, late_by_days: 0, operations: [], notes: ["the make route has no released operations"] };

  // Bookings of the machines added to the picture (those already in it were read with the problem).
  const known = new Set(problem.bookingResourceIds);
  const added = [...resources.keys()].filter((id) => !known.has(id));
  const bookings = [...problem.bookings];
  if (added.length) {
    const rows = await queryAllAsync(db, `SELECT id, resource_id, work_order_operation_id, kind, start_at, end_at FROM mes_resource_bookings WHERE tenant_id = ? AND start_at < ? AND end_at > ? AND resource_id IN (${added.map(() => "?").join(",")})`, [tenant, problem.bookingsTo.slice(0, 19).replace("T", " "), problem.horizon.from.slice(0, 19).replace("T", " "), ...added]);
    for (const b of rows) bookings.push({ id: Number(b.id), resourceId: Number(b.resource_id), start: iso(b.start_at), end: iso(b.end_at), kind: b.kind, operationId: b.work_order_operation_id == null ? null : Number(b.work_order_operation_id) });
  }
  const solved = await solve({ ...problem, operations, resources: [...resources.values()].sort((a, b) => a.id - b.id), calendars, bookings });
  const mineIds = new Set(mine.map((o) => o.id));
  const placed = solved.placements.filter((p) => mineIds.has(p.operationId)).sort((a, b) => a.start.localeCompare(b.start));
  const notes = solved.unplaced.filter((u) => mineIds.has(u.operationId)).map((u) => `${u.operation}: ${u.reason}`);
  const complete = placed.length === mine.length;
  const finish = complete ? placed.at(-1).end : null;
  const late = complete && dueEnd != null && Date.parse(finish) > dueEnd;
  const codeOf = new Map([...resources.values()].map((r) => [r.id, r.code]));
  return {
    order: publicPlanned(row), fits: complete && !late, start: placed[0]?.start ?? null, finish, due_date: row.due_date,
    late_by_days: late ? Math.ceil((Date.parse(finish) - dueEnd) / DAY) : 0,
    operations: placed.map((p) => ({ code: p.operation, start: p.start, end: p.end, resources: p.resourceIds.map((id) => codeOf.get(id)).filter(Boolean) })),
    notes: complete ? [] : notes.length ? notes : ["it could not be placed within the planning horizon"],
  };
}
