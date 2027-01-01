// Assigning jobs to operators. An operator's work list (and Next job at home) shows the operations booked to them; scheduling books the machines a
// plan names, never a person, so a supervisor assigns the person here. Assigning books the operator (a JOB booking) for the operation's time: its
// planned time when it is scheduled, else from now for its planned minutes. The machine bookings stay. Assigning again moves the job to the new
// operator; an operator already booked in that time is refused, naming the job that holds them. Rights: those of scheduling (the work order's update).
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";
import { writeAuditAsync } from "../audit.js";
import { EVENT_CODES, OBJECT_TYPES } from "./constants.js";
import { bookingConflict, invalidSchedule, operationNotFound, scheduleConflict, workOrderState } from "./errors.js";
import { publishMesEvent } from "./events.js";
import { findConflicts, insertBooking, lockResources } from "./bookings.js";
import { requireResource } from "./resources.js";
import { requireWorkOrder } from "./work-orders.js";
import { fromStore, toIso, toStore } from "./time.js";

const OPEN_ORDERS = ["RELEASED", "IN_PROGRESS"];

async function requireOperationOf(db, tenant, wo, ref) {
  const key = String(ref ?? "").trim();
  const row = /^[0-9]+$/.test(key)
    ? await queryOneAsync(db, "SELECT * FROM mes_work_order_operations WHERE id = ? AND work_order_id = ? AND tenant_id = ?", [Number(key), wo.id, tenant])
    : await queryOneAsync(db, "SELECT * FROM mes_work_order_operations WHERE code = ? AND work_order_id = ? AND tenant_id = ?", [key.toUpperCase(), wo.id, tenant]);
  if (!row) throw operationNotFound(ref);
  return row;
}

async function operatorOf(db, opId) {
  return queryOneAsync(
    db,
    `SELECT b.id AS booking_id, b.start_at, b.end_at, r.id, r.code, r.name, r.user_id FROM mes_resource_bookings b JOIN mes_resources r ON r.id = b.resource_id
      WHERE b.work_order_operation_id = ? AND b.kind = 'JOB' AND r.resource_type = 'OPERATOR' ORDER BY b.id LIMIT 1`,
    [opId]
  );
}

const personOf = (r) => (r ? { id: Number(r.id), code: r.code, name: r.name } : null);

/** The job's time: its planned time when scheduled, else from now for its planned minutes. */
function windowOf(op) {
  if (op.planned_start && op.planned_end) return { start: fromStore(op.planned_start), end: fromStore(op.planned_end) };
  const start = new Date(Math.ceil(Date.now() / 60000) * 60000);
  return { start, end: new Date(start.getTime() + Math.max(1, Number(op.planned_minutes) || 0) * 60000) };
}

export async function assignOperator(db, tenantId, workOrderRef, opRef, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const wo = await requireWorkOrder(db, tenant, workOrderRef, { action: "update" });
  if (!OPEN_ORDERS.includes(wo.status)) throw workOrderState(`Jobs of a ${wo.status.toLowerCase().replace("_", " ")} work order cannot be assigned; release it first`, { status: wo.status });
  const op = await requireOperationOf(db, tenant, wo, opRef);
  if (op.status !== "PENDING") throw scheduleConflict(`The operation is ${op.status.toLowerCase().replace("_", " ")}; only a job not started yet can be assigned`, { status: op.status });
  if (body.operator == null || body.operator === "") throw invalidSchedule("Choose the operator");
  const person = await requireResource(db, tenant, body.operator);
  if (person.resource_type !== "OPERATOR") throw invalidSchedule(`${person.code} is not an operator`, { resource: person.code });
  if (person.status !== "ACTIVE") throw invalidSchedule(`${person.code} is ${String(person.status).toLowerCase().replace("_", " ")}`, { resource: person.code });

  const { start, end } = windowOf(op);
  const before = await operatorOf(db, op.id);
  await transactionAsync(db, async () => {
    await lockResources(db, [person.id]);
    // one operator per job: the one it had gives way
    await runAsync(db, "DELETE FROM mes_resource_bookings WHERE work_order_operation_id = ? AND kind = 'JOB' AND resource_id IN (SELECT id FROM mes_resources WHERE resource_type = 'OPERATOR')", [op.id]);
    const conflicts = await findConflicts(db, tenant, person.id, toStore(start), toStore(end), { ignoreOperationId: op.id });
    if (conflicts.length) {
      const held = conflicts[0].work_order_operation_id
        ? await queryOneAsync(db, "SELECT w.number, o.code FROM mes_work_order_operations o JOIN mes_work_orders w ON w.id = o.work_order_id WHERE o.id = ?", [conflicts[0].work_order_operation_id])
        : null;
      throw bookingConflict(`${person.name || person.code} is already booked then${held ? ` (${held.number} ${held.code})` : ` (${String(conflicts[0].kind).toLowerCase()})`}; nothing was changed`, conflicts);
    }
    await insertBooking(db, { tenantId: tenant, resourceId: person.id, operationId: op.id, kind: "JOB", startStore: toStore(start), endStore: toStore(end), notes: "assigned", actor });
  });
  await writeAuditAsync(db, { actor, action: "mes.operation.assign", resourceType: OBJECT_TYPES.workOrder, resourceId: wo.id, ip, details: { work_order: wo.number, operation: op.code, operator: person.code, was: before?.code ?? null } });
  await publishMesEvent(db, { eventType: EVENT_CODES.RESOURCE_BOOKED, objectType: OBJECT_TYPES.resource, objectId: person.id, tenantId: tenant, organizationId: person.organization_id, payload: { resource: person.code, kind: "JOB", work_order: wo.number, operation: op.code, start: toIso(start), end: toIso(end) } }, actor);
  return { work_order: wo.number, operation: op.code, operator: personOf(person), was: personOf(before), booking: { start: toIso(start), end: toIso(end) } };
}

export async function unassignOperator(db, tenantId, workOrderRef, opRef, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const wo = await requireWorkOrder(db, tenant, workOrderRef, { action: "update" });
  const op = await requireOperationOf(db, tenant, wo, opRef);
  const before = await operatorOf(db, op.id);
  if (!before) return { work_order: wo.number, operation: op.code, operator: null };
  await runAsync(db, "DELETE FROM mes_resource_bookings WHERE id = ?", [before.booking_id]);
  await writeAuditAsync(db, { actor, action: "mes.operation.unassign", resourceType: OBJECT_TYPES.workOrder, resourceId: wo.id, ip, details: { work_order: wo.number, operation: op.code, operator: before.code } });
  await publishMesEvent(db, { eventType: EVENT_CODES.RESOURCE_BOOKING_REMOVED, objectType: OBJECT_TYPES.resource, objectId: before.id, tenantId: tenant, payload: { resource: before.code, kind: "JOB", work_order: wo.number, operation: op.code } }, actor);
  return { work_order: wo.number, operation: op.code, operator: null, was: personOf(before) };
}

/** The board: the open jobs (not started operations of released work orders) with their operator, and the active operators with their job count. */
export async function assignmentBoard(db, tenantId, { limit = 200 } = {}) {
  const tenant = Number(tenantId);
  const jobs = await queryAllAsync(
    db,
    `SELECT o.id, o.code, o.name, o.planned_start, o.planned_end, o.planned_minutes, w.number AS work_order, w.name AS work_order_name, w.due_date, w.priority,
            n.name AS work_centre,
            (SELECT string_agg(DISTINCT m.code, ', ') FROM mes_resource_bookings mb JOIN mes_resources m ON m.id = mb.resource_id WHERE mb.work_order_operation_id = o.id AND mb.kind = 'JOB' AND m.resource_type <> 'OPERATOR') AS machines,
            r.id AS op_id, r.code AS op_code, r.name AS op_name
       FROM mes_work_order_operations o JOIN mes_work_orders w ON w.id = o.work_order_id
       LEFT JOIN mes_factory_nodes n ON n.id = o.node_id
       LEFT JOIN LATERAL (SELECT rr.id, rr.code, rr.name FROM mes_resource_bookings bb JOIN mes_resources rr ON rr.id = bb.resource_id
                           WHERE bb.work_order_operation_id = o.id AND bb.kind = 'JOB' AND rr.resource_type = 'OPERATOR' ORDER BY bb.id LIMIT 1) r ON TRUE
      WHERE o.tenant_id = ? AND w.status IN ('RELEASED', 'IN_PROGRESS') AND o.status = 'PENDING'
      ORDER BY o.planned_start NULLS LAST, w.due_date NULLS LAST, w.number, o.sequence LIMIT ?`,
    [tenant, Math.min(500, Math.max(1, Number(limit) || 200))]
  );
  const operators = await queryAllAsync(
    db,
    `SELECT r.id, r.code, r.name, u.display_name AS person,
            (SELECT count(*) FROM mes_resource_bookings b JOIN mes_work_order_operations o ON o.id = b.work_order_operation_id
              WHERE b.resource_id = r.id AND b.kind = 'JOB' AND o.status IN ('PENDING', 'IN_PROGRESS')) AS jobs
       FROM mes_resources r LEFT JOIN users u ON u.id = r.user_id
      WHERE r.tenant_id = ? AND r.resource_type = 'OPERATOR' AND r.status = 'ACTIVE' ORDER BY r.name, r.code`,
    [tenant]
  );
  return {
    jobs: jobs.map((j) => ({
      operation_id: Number(j.id), work_order: j.work_order, work_order_name: j.work_order_name, operation: j.code, name: j.name,
      work_centre: j.work_centre ?? null, machines: j.machines ?? "", due_date: j.due_date ?? null, priority: j.priority == null ? null : Number(j.priority),
      planned_start: j.planned_start ? toIso(fromStore(j.planned_start)) : null, planned_minutes: Number(j.planned_minutes) || 0,
      operator: j.op_id == null ? null : { id: Number(j.op_id), code: j.op_code, name: j.op_name },
    })),
    operators: operators.map((o) => ({ id: Number(o.id), code: o.code, name: o.name, person: o.person ?? null, jobs: Number(o.jobs) })),
  };
}
