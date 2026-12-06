// Scheduling work order operations, job readiness and the dispatch list.
//
// Scheduling an operation gives it a start and an end and books the resources it needs for that interval, all or nothing: a
// resource that is taken, in maintenance or out of service refuses the whole request and nothing changes. The end is computed from
// the operation's planned minutes through the shift calendar of its work centre (so a job started on Friday afternoon continues on
// Monday) unless the caller gives one. Scheduling again moves the operation (its own bookings are replaced). An operation may not
// start before the operations ahead of it end, unless `allow_overlap` says the routing may overlap.
// Scheduling follows the work order (its update right) and needs only the right to read the resources it books.
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { writeAuditAsync } from "../audit.js";
import { listFilter } from "../access-control/engine.js";
import { EVENT_CODES, MES_CORE_RESOURCES, OBJECT_TYPES } from "./constants.js";
import { bookingConflict, invalidSchedule, operationNotFound, scheduleConflict, workOrderState } from "./errors.js";
import { publishMesEvent } from "./events.js";
import { effectiveCalendar, parseRange } from "./calendar.js";
import { findConflicts, insertBooking, lockResources, publicBooking } from "./bookings.js";
import { requireNode, subtreeIds } from "./factory.js";
import { requireResource } from "./resources.js";
import { publicWorkOrderOperation, requireWorkOrder } from "./work-orders.js";
import { addWorkingMinutes, fromStore, insideWindows, parseInstant, toIso, toStore } from "./time.js";
import { materialReadiness } from "./inventory.js";
import { materialOutlook } from "./planner/material.js";
import * as v from "./validation.js";

const bad = (message, details) => invalidSchedule(message, details);
const isId = (ref) => /^[0-9]+$/.test(String(ref).trim());
const SELECT_BOOKING = `
  SELECT b.*, r.code AS resource_code, r.resource_type, r.skills_json, r.status AS resource_status
  FROM mes_resource_bookings b JOIN mes_resources r ON r.id = b.resource_id`;

async function requireOperationOf(db, tenantId, workOrder, ref) {
  const key = String(ref ?? "").trim();
  const row = isId(key)
    ? await queryOneAsync(db, "SELECT * FROM mes_work_order_operations WHERE id = ? AND work_order_id = ? AND tenant_id = ?", [Number(key), workOrder.id, Number(tenantId)])
    : await queryOneAsync(db, "SELECT * FROM mes_work_order_operations WHERE code = ? AND work_order_id = ? AND tenant_id = ?", [key.toUpperCase(), workOrder.id, Number(tenantId)]);
  if (!row) throw operationNotFound(ref);
  return row;
}

const scheduled = (op) => ({ ...publicWorkOrderOperation(op), planned_start: op.planned_start ? toIso(fromStore(op.planned_start)) : null, planned_end: op.planned_end ? toIso(fromStore(op.planned_end)) : null });

/** The named resources an operation's plan asks for: the default set to book. */
async function namedNeeds(db, planOperationId) {
  const rows = await queryAllAsync(db, "SELECT resource_id FROM mes_operation_resources WHERE operation_id = ? AND resource_id IS NOT NULL ORDER BY id", [planOperationId]);
  return rows.map((r) => Number(r.resource_id));
}

export async function scheduleOperation(db, tenantId, workOrderRef, opRef, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const wo = await requireWorkOrder(db, tenant, workOrderRef, { action: "update" });
  if (!["DRAFT", "RELEASED"].includes(wo.status)) throw workOrderState(`A ${wo.status.toLowerCase().replace("_", " ")} work order cannot be scheduled`, { status: wo.status });
  const op = await requireOperationOf(db, tenant, wo, opRef);
  if (op.status !== "PENDING") throw scheduleConflict(`The operation is ${op.status.toLowerCase().replace("_", " ")}; only a pending operation can be scheduled`, { status: op.status });

  let start;
  try {
    start = parseInstant(body.start, "start");
  } catch (error) {
    throw bad(error.message);
  }
  const cal = op.node_id != null ? await effectiveCalendar(db, tenant, op.node_id) : { shifts: [], zone: "UTC", closed: new Set(), source_node: null };
  const minutes = Number(op.planned_minutes);
  let end;
  if (body.end !== undefined && body.end !== null && body.end !== "") {
    try {
      end = parseInstant(body.end, "end");
    } catch (error) {
      throw bad(error.message);
    }
    if (end <= start) throw bad("end must be after start");
  } else {
    end = addWorkingMinutes(start, Math.max(minutes, 1), cal.shifts, cal.zone, cal.closed);
    if (!end) throw bad("The work centre's calendar has no working time to finish the operation within 120 days of the start");
  }
  const warnings = [];
  if (!insideWindows(start, cal.shifts, cal.zone, cal.closed)) warnings.push("start_outside_shift");

  // The operations ahead end before this one starts (unless the routing may overlap).
  const ahead = await queryOneAsync(db, "SELECT MAX(planned_end) AS e FROM mes_work_order_operations WHERE work_order_id = ? AND sequence < ? AND planned_end IS NOT NULL", [wo.id, op.sequence]);
  if (ahead?.e && toStore(start) < ahead.e && body.allow_overlap !== true) {
    throw scheduleConflict("The operation would start before the operations ahead of it end", { starts: toIso(start), previous_ends: toIso(fromStore(ahead.e)), hint: "move it later, or pass allow_overlap: true" });
  }
  const after = await queryOneAsync(db, "SELECT MIN(planned_start) AS s FROM mes_work_order_operations WHERE work_order_id = ? AND sequence > ? AND planned_start IS NOT NULL", [wo.id, op.sequence]);
  if (after?.s && toStore(end) > after.s) warnings.push("overlaps_next_operation");

  // The resources to book: those given, or the ones named in the plan.
  const ids = Array.isArray(body.resource_ids) ? body.resource_ids.map(Number) : await namedNeeds(db, op.plan_operation_id);
  if (ids.some((id) => !Number.isInteger(id) || id < 1)) throw bad("resource_ids must be a list of resource ids");
  const unique = [...new Set(ids)];
  const resources = [];
  for (const id of unique) {
    const resource = await requireResource(db, tenant, id);
    if (resource.status !== "ACTIVE") throw bad(`Resource ${resource.code} is ${resource.status.toLowerCase().replace("_", " ")} and cannot be booked`, { resource: resource.code, status: resource.status });
    resources.push(resource);
  }

  await transactionAsync(db, async () => {
    await lockResources(db, resources.map((r) => r.id));
    await runAsync(db, "DELETE FROM mes_resource_bookings WHERE work_order_operation_id = ?", [op.id]);
    const conflicts = [];
    for (const resource of resources) conflicts.push(...(await findConflicts(db, tenant, resource.id, toStore(start), toStore(end))));
    if (conflicts.length) throw bookingConflict("A resource is already booked in that time; nothing was changed", conflicts);
    for (const resource of resources) {
      await insertBooking(db, { tenantId: tenant, resourceId: resource.id, operationId: op.id, kind: "JOB", startStore: toStore(start), endStore: toStore(end), actor });
    }
    await runAsync(db, "UPDATE mes_work_order_operations SET planned_start = ?, planned_end = ?, updated_at = ? WHERE id = ?", [toStore(start), toStore(end), nowIso(), op.id]);
  });

  await writeAuditAsync(db, { actor, action: "mes.operation.schedule", resourceType: OBJECT_TYPES.workOrder, resourceId: wo.id, ip, details: { work_order: wo.number, operation: op.code, start: toIso(start), end: toIso(end), resources: resources.map((r) => r.code), warnings } });
  await publishMesEvent(db, { eventType: EVENT_CODES.OPERATION_SCHEDULED, objectType: OBJECT_TYPES.workOrder, objectId: wo.id, tenantId: tenant, organizationId: wo.organization_id, payload: { work_order: wo.number, operation: op.code, start: toIso(start), end: toIso(end) } }, actor);
  const row = await queryOneAsync(db, "SELECT * FROM mes_work_order_operations WHERE id = ?", [op.id]);
  const bookings = await queryAllAsync(db, `${SELECT_BOOKING} WHERE b.work_order_operation_id = ? ORDER BY r.code`, [op.id]);
  return { operation: scheduled(row), bookings: bookings.map(publicBooking), warnings, calendar: { node: cal.source_node, time_zone: cal.zone, always_working: cal.shifts.length === 0 }, readiness: await readinessOf(db, tenant, wo, row) };
}

export async function unscheduleOperation(db, tenantId, workOrderRef, opRef, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const wo = await requireWorkOrder(db, tenant, workOrderRef, { action: "update" });
  const op = await requireOperationOf(db, tenant, wo, opRef);
  if (op.status !== "PENDING") throw scheduleConflict(`The operation is ${op.status.toLowerCase().replace("_", " ")}; it cannot be unscheduled`, { status: op.status });
  await transactionAsync(db, async () => {
    await runAsync(db, "DELETE FROM mes_resource_bookings WHERE work_order_operation_id = ?", [op.id]);
    await runAsync(db, "UPDATE mes_work_order_operations SET planned_start = NULL, planned_end = NULL, updated_at = ? WHERE id = ?", [nowIso(), op.id]);
  });
  await writeAuditAsync(db, { actor, action: "mes.operation.unschedule", resourceType: OBJECT_TYPES.workOrder, resourceId: wo.id, ip, details: { work_order: wo.number, operation: op.code } });
  await publishMesEvent(db, { eventType: EVENT_CODES.OPERATION_UNSCHEDULED, objectType: OBJECT_TYPES.workOrder, objectId: wo.id, tenantId: tenant, organizationId: wo.organization_id, payload: { work_order: wo.number, operation: op.code } }, actor);
  return scheduled(await queryOneAsync(db, "SELECT * FROM mes_work_order_operations WHERE id = ?", [op.id]));
}

// ── Readiness ─────────────────────────────────────────────────────────────────

/**
 * Whether an operation has what it needs: for each requirement of the plan (a named resource, or a type with a quantity and
 * perhaps a skill) the resources booked to it. Material is not checked yet (inventory comes with production execution) and says so.
 */
export async function readinessOf(db, tenantId, workOrder, op) {
  const needs = await queryAllAsync(
    db,
    "SELECT n.*, r.code AS resource_code FROM mes_operation_resources n LEFT JOIN mes_resources r ON r.id = n.resource_id WHERE n.operation_id = ? ORDER BY n.id",
    [op.plan_operation_id]
  );
  const booked = await queryAllAsync(db, `${SELECT_BOOKING} WHERE b.work_order_operation_id = ? ORDER BY r.code`, [op.id]);
  const pool = booked.map((b) => ({ id: Number(b.resource_id), code: b.resource_code, type: b.resource_type, skills: v.parseJson(b.skills_json, []).map((s) => String(s).toLowerCase()) }));
  const taken = new Set();
  const checks = [];
  for (const need of needs.filter((n) => n.resource_id != null)) {
    const match = pool.find((p) => p.id === Number(need.resource_id));
    if (match) taken.add(match.id);
    checks.push({ type: need.resource_type, resource_code: need.resource_code, required: 1, assigned: match ? 1 : 0, ready: Boolean(match) });
  }
  for (const need of needs.filter((n) => n.resource_id == null)) {
    const skill = String(need.skill || "").toLowerCase();
    const matches = pool.filter((p) => !taken.has(p.id) && p.type === need.resource_type && (!skill || p.skills.includes(skill))).slice(0, Number(need.quantity));
    matches.forEach((m) => taken.add(m.id));
    checks.push({ type: need.resource_type, skill: need.skill || undefined, required: Number(need.quantity), assigned: matches.length, ready: matches.length >= Number(need.quantity) });
  }
  const blockers = [];
  if (!["RELEASED", "IN_PROGRESS"].includes(workOrder.status)) blockers.push(`work order is ${workOrder.status.toLowerCase().replace("_", " ")}, not released`);
  if (!op.planned_start) blockers.push("operation is not scheduled");
  for (const c of checks) if (!c.ready) blockers.push(`${c.type.toLowerCase()}${c.resource_code ? ` ${c.resource_code}` : ""}${c.skill ? ` (${c.skill})` : ""}: ${c.assigned} of ${c.required} assigned`);
  const material = await materialReadiness(db, tenantId, workOrder, op);
  material.outlook = await materialOutlook(db, tenantId, workOrder, op); // what purchasing has on the way; the blockers below stay about issued material (Start enforcement)
  for (const m of material.lines.filter((l) => !l.ok)) blockers.push(`material ${m.item}: ${m.issued} of ${m.required} issued to the work order`);
  const group = (types) => {
    const rows = checks.filter((c) => types.includes(c.type));
    return rows.length ? { status: rows.every((c) => c.ready) ? "ready" : "not_ready", requirements: rows.length } : { status: "not_required", requirements: 0 };
  };
  return {
    ready: blockers.length === 0,
    blockers,
    operator: group(["OPERATOR"]),
    machine: group(["MACHINE"]),
    tool: group(["TOOL", "FIXTURE", "GAUGE"]),
    material,
    requirements: checks,
  };
}

export async function operationReadiness(db, tenantId, workOrderRef, opRef) {
  const wo = await requireWorkOrder(db, tenantId, workOrderRef);
  const op = await requireOperationOf(db, tenantId, wo, opRef);
  return { work_order: wo.number, operation: op.code, ...(await readinessOf(db, tenantId, wo, op)) };
}

// ── Dispatch list ─────────────────────────────────────────────────────────────

/**
 * The operations to run in a time range (default: today, UTC): released work orders' pending or running operations whose scheduled
 * interval overlaps it, by start time, then work order priority and number. Filter by work centre (and everything below it) or by a
 * resource booked to the operation. Only work orders the caller may read appear.
 */
export async function dispatchList(db, tenantId, { from, to, nodeId, resourceId } = {}) {
  const range = parseRange(from, to, { defaultDays: 1, fail: bad });
  const clauses = ["w.tenant_id = ?", "o.status IN ('RELEASED', 'IN_PROGRESS')", "w.status IN ('PENDING', 'IN_PROGRESS')", "w.planned_start IS NOT NULL", "w.planned_start < ?", "w.planned_end > ?"];
  const params = [Number(tenantId), toStore(range.to), toStore(range.from)];
  if (nodeId !== undefined && nodeId !== null && nodeId !== "") {
    const node = await requireNode(db, tenantId, nodeId);
    const ids = await subtreeIds(db, tenantId, node.id);
    clauses.push(`w.node_id IN (${ids.map(() => "?").join(",")})`);
    params.push(...ids);
  }
  if (resourceId !== undefined && resourceId !== null && resourceId !== "") {
    const resource = await requireResource(db, tenantId, resourceId);
    clauses.push("EXISTS (SELECT 1 FROM mes_resource_bookings b WHERE b.work_order_operation_id = w.id AND b.resource_id = ?)");
    params.push(resource.id);
  }
  const access = await listFilter(db, { tenantId, resource: MES_CORE_RESOURCES.workOrders, objectType: OBJECT_TYPES.workOrder, orgColumn: "o.organization_id", idColumn: "o.id" });
  if (access) {
    clauses.push(access.sql);
    params.push(...access.params);
  }
  const rows = await queryAllAsync(
    db,
    `SELECT w.*, o.number AS wo_number, o.name AS wo_name, o.priority, o.quantity, o.uom, o.due_date, o.status AS wo_status, n.code AS node_code
     FROM mes_work_order_operations w JOIN mes_work_orders o ON o.id = w.work_order_id LEFT JOIN mes_factory_nodes n ON n.id = w.node_id
     WHERE ${clauses.join(" AND ")} ORDER BY w.planned_start, o.priority, o.number, w.sequence LIMIT 1000`,
    params
  );
  const bookings = rows.length
    ? await queryAllAsync(db, `${SELECT_BOOKING} WHERE b.work_order_operation_id IN (${rows.map(() => "?").join(",")}) ORDER BY r.code`, rows.map((r) => Number(r.id)))
    : [];
  return {
    from: toIso(range.from),
    to: toIso(range.to),
    items: rows.map((r) => ({
      work_order: r.wo_number,
      work_order_name: r.wo_name,
      work_order_id: Number(r.work_order_id),
      operation_id: Number(r.id),
      operation: r.code,
      operation_name: r.name,
      sequence: Number(r.sequence),
      work_centre: r.node_code,
      start: toIso(fromStore(r.planned_start)),
      end: toIso(fromStore(r.planned_end)),
      planned_minutes: Number(r.planned_minutes),
      quantity: Number(r.quantity),
      uom: r.uom,
      priority: Number(r.priority),
      due_date: r.due_date || null,
      status: r.status,
      resources: bookings.filter((b) => Number(b.work_order_operation_id) === Number(r.id)).map((b) => ({ id: Number(b.resource_id), code: b.resource_code, type: b.resource_type })),
    })),
    total: rows.length,
  };
}

// ── The queue of operations still to schedule ─────────────────────────────────

/**
 * Pending operations of released work orders that have no start yet, most urgent first (priority, due date, number, sequence), each with what its
 * plan asks for: the named resources (booked by default) and the others by type and skill. Only work orders the caller may read appear.
 */
export async function unscheduledQueue(db, tenantId, { limit = 200 } = {}) {
  const clauses = ["o.tenant_id = ?", "w.status = 'RELEASED'", "o.status = 'PENDING'", "o.planned_start IS NULL"];
  const params = [Number(tenantId)];
  const access = await listFilter(db, { tenantId, resource: MES_CORE_RESOURCES.workOrders, objectType: OBJECT_TYPES.workOrder, orgColumn: "w.organization_id", idColumn: "w.id" });
  if (access) {
    clauses.push(access.sql);
    params.push(...access.params);
  }
  const rows = await queryAllAsync(
    db,
    `SELECT o.*, w.number AS wo_number, w.name AS wo_name, w.priority, w.quantity, w.uom, w.due_date, n.code AS node_code
     FROM mes_work_order_operations o JOIN mes_work_orders w ON w.id = o.work_order_id LEFT JOIN mes_factory_nodes n ON n.id = o.node_id
     WHERE ${clauses.join(" AND ")} ORDER BY w.priority, (w.due_date = ''), w.due_date, w.number, o.sequence LIMIT ?`,
    [...params, Math.min(Math.max(Number(limit) || 200, 1), 500)]
  );
  const items = [];
  for (const r of rows) {
    const needs = await queryAllAsync(db, "SELECT n.*, res.code AS resource_code FROM mes_operation_resources n LEFT JOIN mes_resources res ON res.id = n.resource_id WHERE n.operation_id = ? ORDER BY n.id", [r.plan_operation_id]);
    items.push({
      work_order: r.wo_number,
      work_order_name: r.wo_name,
      operation_id: Number(r.id),
      operation: r.code,
      operation_name: r.name,
      sequence: Number(r.sequence),
      work_centre: r.node_code,
      planned_minutes: Number(r.planned_minutes),
      quantity: Number(r.quantity),
      uom: r.uom,
      priority: Number(r.priority),
      due_date: r.due_date || null,
      default_resource_ids: needs.filter((n) => n.resource_id != null).map((n) => Number(n.resource_id)),
      needs: needs.map((n) => ({ resource_type: n.resource_type, resource_id: n.resource_id == null ? null : Number(n.resource_id), resource_code: n.resource_code ?? null, skill: n.skill || null, quantity: Number(n.quantity) })),
    });
  }
  return { items, total: items.length };
}
