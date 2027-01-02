// Production execution (docs/MES_EXECUTION_PROPOSAL.md, step E1): an operator doing a work order operation, from Start to End.
//
//   - Every execution names the signed-in user as its operator. The operator must be the one assigned (booked) to the operation,
//     and the operation must be ready (machine, tools, operator); a supervisor may override, with a reason, and the override is audited.
//   - Start and End are stamped by the server, never by the device. An execution lasts at least one second. One operator has at
//     most one open execution (the database enforces it) and a machine is used by one open execution at a time.
//   - Quantities come with the End: accepted and rejected. An operation receives what the previous one accepted (the work order
//     quantity for the first); accepted plus rejected may not exceed what is left to account for. A REWORK execution works on what
//     was rejected; what it accepts counts towards the operation's accepted total and flows on to the next operation.
//   - The first start moves the work order to IN_PROGRESS; the last completed operation completes it.
// Executions follow the department rules as records of their own (`mes_operation_execution`, resource iam.mes-core.execution), so an
// operator needs only that permission, not the right to read or change work orders.
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { writeAuditAsync } from "../audit.js";
import { guardCreate, guardRecord, listFilter, resolveScope } from "../access-control/engine.js";
import { scopeDecision } from "../access-control/scope.js";
import { EVENT_CODES, EXECUTION_KINDS, EXECUTION_OPEN_LIMIT_HOURS, MES_CORE_RESOURCES, OBJECT_TYPES, SOURCE_MODULE } from "./constants.js";
import { executionNotFound, executionNotReady, executionState, invalidExecution, workOrderNotFound, operationNotFound } from "./errors.js";
import { publishMesEvent } from "./events.js";
import { effectiveCalendar } from "./calendar.js";
import { lockResources } from "./bookings.js";
import { readinessOf } from "./scheduling.js";
import { fromStore, parseInstant, toIso, toStore, windowsBetween } from "./time.js";
import { getWorkOrderRow } from "./work-orders.js";
import { captureProducedIdentities, finishSerials } from "./identities.js";
import { nonconformingCount, unmeasuredMandatory } from "./quality.js";
import { announceProgress } from "./progress.ts";
import { incompleteMandatory, stepsForOperation } from "./steps.js";
import { trackingModeOf } from "./tracking.js";
import { recordSignature, verifyOwnPassword } from "./signature.js";
import * as v from "./validation.js";

const RESOURCE = MES_CORE_RESOURCES.execution;
const OBJECT_TYPE = OBJECT_TYPES.execution;
const bad = (message, details) => invalidExecution(message, details);
const isId = (ref) => /^[0-9]+$/.test(String(ref).trim());
const EPSILON = 1e-9;
const SECOND = 1000;

/** `2h 05m`: hours and minutes are the unit people read; the raw minutes are in the response too. */
export function formatDuration(minutes) {
  const total = Math.max(0, Math.round(Number(minutes) || 0));
  return `${Math.floor(total / 60)}h ${String(total % 60).padStart(2, "0")}m`;
}

const openLimitHours = () => {
  const n = Number(process.env.MES_EXECUTION_OPEN_LIMIT_HOURS);
  return Number.isFinite(n) && n > 0 ? n : EXECUTION_OPEN_LIMIT_HOURS;
};

const minutesBetween = (startStore, endStore) => Math.round(((fromStore(endStore) - fromStore(startStore)) / 60000) * 100) / 100;

/** Minutes of pauses inside an execution (an open pause counts up to now), in total and the setup part of it. */
export function pauseMinutes(pauses, nowStore) {
  let paused = 0;
  let setup = 0;
  for (const p of pauses) {
    const m = Math.max(0, minutesBetween(p.started_at, p.ended_at || nowStore));
    paused += m;
    if (p.kind === "SETUP") setup += m;
  }
  return { paused: Math.round(paused * 100) / 100, setup: Math.round(setup * 100) / 100 };
}

function publicExecution(row, resources = [], now = new Date(), pauses = [], machine = null) {
  const open = row.status === "OPEN";
  const elapsed = open ? minutesBetween(row.started_at, toStore(now)) : minutesBetween(row.started_at, row.ended_at);
  const { paused, setup } = pauseMinutes(pauses, toStore(now));
  const minutes = Math.max(0, Math.round((elapsed - paused) * 100) / 100); // run time: elapsed time less the pauses
  return {
    id: Number(row.id),
    work_order_id: Number(row.work_order_id),
    work_order: row.wo_number,
    operation_id: Number(row.work_order_operation_id),
    operation: row.op_code,
    operation_name: row.op_name,
    kind: row.kind,
    status: row.status,
    operator: { user_id: Number(row.operator_user_id), username: row.operator_username, name: row.operator_name, resource_id: row.operator_resource_id == null ? null : Number(row.operator_resource_id) },
    started_at: toIso(fromStore(row.started_at)),
    ended_at: row.ended_at ? toIso(fromStore(row.ended_at)) : null,
    run_minutes: minutes,
    elapsed_minutes: elapsed,
    paused_minutes: paused,
    setup_minutes: setup,
    time_source: row.time_source || "SERVER",
    entry_reason: row.entry_reason || null,
    machine_counts: machine,
    paused: pauses.some((p) => !p.ended_at),
    pauses: pauses.length,
    duration: formatDuration(minutes),
    // Still open after the limit: probably a forgotten End. It is flagged, never closed on its own.
    overdue: open && minutes > openLimitHours() * 60,
    qty_accepted: row.qty_accepted == null ? null : Number(row.qty_accepted),
    qty_rejected: row.qty_rejected == null ? null : Number(row.qty_rejected),
    reject_reason: row.reject_reason || null,
    short_close_reason: row.short_close_reason || null,
    overridden: Boolean(row.override_reason),
    override_reason: row.override_reason || null,
    ended_by: row.ended_by == null ? null : Number(row.ended_by),
    notes: row.notes || null,
    resources,
    source_module: SOURCE_MODULE,
  };
}

const SELECT_EXECUTION = `
  SELECT e.*, w.number AS wo_number, o.code AS op_code, o.name AS op_name, u.username AS operator_username, u.display_name AS operator_name
  FROM mes_operation_executions e
  JOIN mes_work_orders w ON w.id = e.work_order_id
  JOIN mes_work_order_operations o ON o.id = e.work_order_operation_id
  JOIN users u ON u.id = e.operator_user_id`;

async function withResources(db, rows) {
  if (!rows.length) return [];
  const ids = rows.map((r) => Number(r.id));
  const used = await queryAllAsync(
    db,
    `SELECT x.execution_id, x.resource_type, r.code FROM mes_execution_resources x JOIN mes_resources r ON r.id = x.resource_id WHERE x.execution_id IN (${ids.map(() => "?").join(",")}) ORDER BY r.code`,
    ids
  );
  const pauses = await queryAllAsync(db, `SELECT execution_id, kind, started_at, ended_at FROM mes_execution_pauses WHERE execution_id IN (${ids.map(() => "?").join(",")})`, ids);
  const counts = await queryAllAsync(db, `SELECT execution_id, SUM(good) AS good, SUM(bad) AS bad FROM mes_machine_events WHERE kind = 'COUNT' AND execution_id IN (${ids.map(() => "?").join(",")}) GROUP BY execution_id`, ids);
  const now = new Date();
  return rows.map((row) => {
    const c = counts.find((x) => Number(x.execution_id) === Number(row.id));
    return publicExecution(row, used.filter((u) => Number(u.execution_id) === Number(row.id)).map((u) => ({ code: u.code, type: u.resource_type })), now, pauses.filter((p) => Number(p.execution_id) === Number(row.id)), c ? { good: Number(c.good), bad: Number(c.bad) } : null);
  });
}

// ── Finding the work order and the operation ─────────────────────────────────

/** The work order and operation, for a caller who may execute in the work order's department; anyone else gets "not found". */
async function locate(db, tenantId, woRef, opRef, { action = "create" } = {}) {
  const wo = await getWorkOrderRow(db, tenantId, woRef);
  if (!wo) throw workOrderNotFound(woRef);
  try {
    if (action === "create") await guardCreate(db, { tenantId, resource: RESOURCE, ownerOrg: wo.organization_id });
  } catch (error) {
    if (error.status === 403) throw workOrderNotFound(woRef);
    throw error;
  }
  const key = String(opRef ?? "").trim();
  const op = isId(key)
    ? await queryOneAsync(db, "SELECT * FROM mes_work_order_operations WHERE id = ? AND work_order_id = ? AND tenant_id = ?", [Number(key), wo.id, Number(tenantId)])
    : await queryOneAsync(db, "SELECT * FROM mes_work_order_operations WHERE code = ? AND work_order_id = ? AND tenant_id = ?", [key.toUpperCase(), wo.id, Number(tenantId)]);
  if (!op) throw operationNotFound(opRef);
  return { wo, op };
}

// ── Quantities ────────────────────────────────────────────────────────────────

async function totals(db, operationId) {
  const t = await queryOneAsync(
    db,
    `SELECT
       COALESCE(SUM(CASE WHEN kind = 'NORMAL' THEN qty_accepted END), 0) AS n_acc,
       COALESCE(SUM(CASE WHEN kind = 'NORMAL' THEN qty_rejected END), 0) AS n_rej,
       COALESCE(SUM(CASE WHEN kind = 'REWORK' THEN qty_accepted END), 0) AS r_acc,
       COALESCE(SUM(CASE WHEN kind = 'REWORK' THEN qty_rejected END), 0) AS r_rej
     FROM mes_operation_executions WHERE work_order_operation_id = ? AND status = 'ENDED'`,
    [Number(operationId)]
  );
  return { nAcc: Number(t.n_acc), nRej: Number(t.n_rej), rAcc: Number(t.r_acc), rRej: Number(t.r_rej) };
}

/**
 * Where an operation stands: what it received (the work order quantity for the first, what the previous operation accepted, rework
 * included, for the others), what is accepted and rejected, what is left to account for, and what awaits rework.
 */
export async function balanceOf(db, workOrder, op) {
  const previous = await queryOneAsync(db, "SELECT id FROM mes_work_order_operations WHERE work_order_id = ? AND sequence < ? ORDER BY sequence DESC LIMIT 1", [workOrder.id, op.sequence]);
  let received = Number(workOrder.quantity);
  if (previous) {
    const p = await totals(db, previous.id);
    received = p.nAcc + p.rAcc;
  }
  const t = await totals(db, op.id);
  const accounted = t.nAcc + t.nRej;
  const open = await queryOneAsync(db, "SELECT COUNT(*) AS c FROM mes_operation_executions WHERE work_order_operation_id = ? AND status = 'OPEN'", [op.id]);
  return {
    received,
    accepted: t.nAcc + t.rAcc,
    rejected: t.nRej,
    reworked_accepted: t.rAcc,
    available: Math.max(0, received - accounted),
    awaiting_rework: Math.max(0, t.nRej - t.rAcc - t.rRej),
    accounted_for: accounted >= received - EPSILON && received > 0,
    open_executions: Number(open.c),
    _accounted: accounted,
  };
}

const publicBalance = ({ _accounted, ...rest }) => rest;

// ── Who may override ──────────────────────────────────────────────────────────

export async function mayOverride(db, actor, tenantId, ownerOrg) {
  const scope = await resolveScope(db, actor, tenantId, MES_CORE_RESOURCES.supervision, "execute");
  return scopeDecision(scope, ownerOrg) === "allow";
}

function reasonOf(body, label = "override_reason") {
  const reason = v.text(body[label], { max: 500, label, fail: bad });
  return reason.length >= 3 ? reason : "";
}

// ── Start ─────────────────────────────────────────────────────────────────────

export async function startExecution(db, tenantId, woRef, opRef, body = {}, actor = null, ip = null, internal = {}) {
  const tenant = Number(tenantId);
  if (!actor?.id) throw bad("An operator must be signed in to start an operation");
  const { wo, op } = await locate(db, tenant, woRef, opRef);
  const kind = v.oneOf(body.kind ?? "NORMAL", EXECUTION_KINDS, { label: "kind", fail: bad });
  if (!["RELEASED", "IN_PROGRESS"].includes(wo.status)) throw executionState(`Work order ${wo.number} is ${wo.status.toLowerCase().replace("_", " ")}; only a released work order can be executed`, { status: wo.status });
  if (kind === "NORMAL" && !["PENDING", "IN_PROGRESS"].includes(op.status)) throw executionState(`The operation is ${op.status.toLowerCase().replace("_", " ")}`, { status: op.status });
  if (op.status === "SKIPPED") throw executionState("The operation was skipped");

  // The operator: the caller, and the operator resource assigned (booked) to this operation for them.
  const assigned = await queryOneAsync(
    db,
    `SELECT r.id FROM mes_resource_bookings b JOIN mes_resources r ON r.id = b.resource_id
     WHERE b.work_order_operation_id = ? AND b.kind = 'JOB' AND r.resource_type = 'OPERATOR' AND r.user_id = ? AND r.status = 'ACTIVE' LIMIT 1`,
    [op.id, actor.id]
  );
  // An operation nobody is booked for may be taken by any active operator (a small shop does not assign every job); one booked for someone else may not.
  const anyoneBooked = assigned ? null : await queryOneAsync(db, "SELECT 1 FROM mes_resource_bookings b JOIN mes_resources r ON r.id = b.resource_id WHERE b.work_order_operation_id = ? AND b.kind = 'JOB' AND r.resource_type = 'OPERATOR' LIMIT 1", [op.id]);
  const isOperator = assigned || anyoneBooked ? null : await queryOneAsync(db, "SELECT id FROM mes_resources WHERE tenant_id = ? AND resource_type = 'OPERATOR' AND user_id = ? AND status = 'ACTIVE' LIMIT 1", [tenant, actor.id]);
  const readiness = await readinessOf(db, tenant, wo, op);
  const blockers = [...readiness.blockers];
  if (!assigned && !isOperator) blockers.unshift("you are not assigned to this operation");

  let override = "";
  if (blockers.length) {
    if (!(await mayOverride(db, actor, tenant, wo.organization_id))) {
      throw executionNotReady(`The operation cannot be started: ${blockers.join("; ")}`, { blockers, hint: "a supervisor can override with a reason" });
    }
    override = reasonOf(body);
    if (!override) throw executionNotReady(`The operation is not ready (${blockers.join("; ")}); an override needs override_reason`, { blockers });
  }

  const balance = await balanceOf(db, wo, op);
  if (kind === "NORMAL" && balance.available <= EPSILON) throw executionState("There is no quantity left to execute: the previous operation has not accepted any more, or this one is fully accounted for", { balance: publicBalance(balance) });
  if (kind === "REWORK" && balance.awaiting_rework <= EPSILON) throw executionState("Nothing is awaiting rework on this operation", { balance: publicBalance(balance) });

  // The machine, tools and fixtures the operation is booked on are what this execution uses.
  const booked = await queryAllAsync(
    db,
    `SELECT DISTINCT r.id, r.code, r.resource_type FROM mes_resource_bookings b JOIN mes_resources r ON r.id = b.resource_id
     WHERE b.work_order_operation_id = ? AND b.kind = 'JOB' AND r.resource_type <> 'OPERATOR' ORDER BY r.id`,
    [op.id]
  );
  const ts = nowIso();
  const startedStore = internal.startedAt ? toStore(internal.startedAt) : ts; // only manual entry gives its own start time
  let id;
  try {
    id = await transactionAsync(db, async () => {
      await queryAllAsync(db, "SELECT id FROM mes_work_order_operations WHERE id = ? FOR UPDATE", [op.id]);
      await lockResources(db, booked.map((r) => r.id));
      if (booked.length) {
        const busy = await queryOneAsync(
          db,
          `SELECT r.code, e.id FROM mes_execution_resources x JOIN mes_operation_executions e ON e.id = x.execution_id JOIN mes_resources r ON r.id = x.resource_id
           WHERE e.status = 'OPEN' AND x.resource_id IN (${booked.map(() => "?").join(",")}) LIMIT 1`,
          booked.map((r) => r.id)
        );
        if (busy) throw executionState(`${busy.code} is in use by another open execution`, { resource: busy.code, execution_id: Number(busy.id) });
      }
      const created = await runAsync(
        db,
        `INSERT INTO mes_operation_executions (tenant_id, organization_id, work_order_id, work_order_operation_id, operator_user_id, operator_resource_id, kind, status, started_at, override_reason, notes, time_source, entry_reason, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?, ?, ?, ?, ?)`,
        [tenant, wo.organization_id, wo.id, op.id, actor.id, assigned?.id ?? null, kind, startedStore, override, v.text(body.notes, { max: 500, label: "notes", fail: bad }), internal.timeSource || "SERVER", internal.entryReason || "", ts]
      );
      const executionId = Number(created.lastInsertId);
      for (const r of booked) await runAsync(db, "INSERT INTO mes_execution_resources (tenant_id, execution_id, resource_id, resource_type) VALUES (?, ?, ?, ?)", [tenant, executionId, r.id, r.resource_type]);
      if (kind === "NORMAL" && op.status === "PENDING") await runAsync(db, "UPDATE mes_work_order_operations SET status = 'IN_PROGRESS', updated_at = ? WHERE id = ?", [ts, op.id]);
      if (wo.status === "RELEASED") await runAsync(db, "UPDATE mes_work_orders SET status = 'IN_PROGRESS', updated_at = ? WHERE id = ? AND status = 'RELEASED'", [ts, wo.id]);
      return executionId;
    });
  } catch (error) {
    if (v.isUniqueViolation(error)) throw executionState("You already have an open execution; end it before starting another");
    throw error;
  }
  const row = await queryOneAsync(db, `${SELECT_EXECUTION} WHERE e.id = ?`, [id]);
  await writeAuditAsync(db, { actor, action: override ? "mes.execution.start_override" : "mes.execution.start", resourceType: OBJECT_TYPE, resourceId: id, ip, details: { work_order: wo.number, operation: op.code, kind, override: override || undefined, blockers: override ? blockers : undefined, time_source: internal.timeSource || undefined, entry_reason: internal.entryReason || undefined } });
  await publishMesEvent(db, { eventType: EVENT_CODES.EXECUTION_STARTED, objectType: OBJECT_TYPE, objectId: id, tenantId: tenant, organizationId: wo.organization_id, payload: { work_order: wo.number, operation: op.code, kind, operator: actor.id } }, actor);
  await announceProgress(db, tenant, "started", { workOrderId: Number(wo.id), organizationId: wo.organization_id, workOrder: wo.number, operation: op.code, operationName: op.name, operator: Number(actor.id) }, { kind }, actor);
  if (wo.status === "RELEASED") await publishMesEvent(db, { eventType: EVENT_CODES.WORK_ORDER_STARTED, objectType: OBJECT_TYPES.workOrder, objectId: wo.id, tenantId: tenant, organizationId: wo.organization_id, payload: { number: wo.number } }, actor);
  return { execution: (await withResources(db, [row]))[0], balance: publicBalance(await balanceOf(db, wo, op)) };
}

// ── Manual entry ──────────────────────────────────────────────────────────────

const MANUAL_MAX_HOURS = 24;

/** Undo a Start that was made on the way to a manual entry that then failed: the execution goes, and the statuses it moved are put back. */
async function abandonStart(db, execution) {
  await runAsync(db, "DELETE FROM mes_operation_executions WHERE id = ? AND status = 'OPEN'", [execution.id]);
  const others = await queryOneAsync(db, "SELECT COUNT(*) AS c FROM mes_operation_executions WHERE work_order_operation_id = ?", [execution.operation_id]);
  if (Number(others.c) === 0) await runAsync(db, "UPDATE mes_work_order_operations SET status = 'PENDING' WHERE id = ? AND status = 'IN_PROGRESS'", [execution.operation_id]);
  const any = await queryOneAsync(db, "SELECT COUNT(*) AS c FROM mes_operation_executions WHERE work_order_id = ?", [execution.work_order_id]);
  if (Number(any.c) === 0) await runAsync(db, "UPDATE mes_work_orders SET status = 'RELEASED' WHERE id = ? AND status = 'IN_PROGRESS'", [execution.work_order_id]);
}

/**
 * Record an execution after the fact, from times the operator gives (a shop that works on paper, or a terminal that was down): started_at and
 * ended_at as instants with a zone, quantities as at End, and `entry_reason` saying why. The signed-in user is the operator, the same rules
 * apply as for a live Start and End (assignment, readiness, quantities), and the execution is marked MANUAL. Times may not be in the future,
 * the span is at most 24 hours, and it may not overlap another execution of the same operator or machine.
 */
export async function recordExecution(db, tenantId, woRef, opRef, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  if (!actor?.id) throw bad("An operator must be signed in to record an operation");
  let startedAt;
  let endedAt;
  try {
    startedAt = parseInstant(body.started_at, "started_at");
    endedAt = parseInstant(body.ended_at, "ended_at");
  } catch (error) {
    throw bad(error.message);
  }
  const now = new Date();
  if (endedAt <= startedAt) throw bad("ended_at must be after started_at");
  if (endedAt.getTime() > now.getTime() + 60_000) throw bad("An execution cannot end in the future");
  if (endedAt.getTime() - startedAt.getTime() > MANUAL_MAX_HOURS * 3_600_000) throw bad(`A manually entered execution is at most ${MANUAL_MAX_HOURS} hours; enter longer work as several`);
  const entryReason = reasonOf(body, "entry_reason");
  if (!entryReason) throw bad("Entering times by hand needs entry_reason: why they were not recorded as they happened");
  const { op } = await locate(db, tenant, woRef, opRef);
  const range = [toStore(endedAt), toStore(now), toStore(startedAt)];
  const mine = await queryOneAsync(db, "SELECT id FROM mes_operation_executions WHERE tenant_id = ? AND operator_user_id = ? AND started_at < ? AND COALESCE(ended_at, ?) > ? LIMIT 1", [tenant, actor.id, ...range]);
  if (mine) throw executionState("These times overlap another execution of yours", { execution_id: Number(mine.id) });
  const machines = await queryAllAsync(db, "SELECT DISTINCT b.resource_id FROM mes_resource_bookings b JOIN mes_resources r ON r.id = b.resource_id WHERE b.work_order_operation_id = ? AND b.kind = 'JOB' AND r.resource_type <> 'OPERATOR'", [op.id]);
  if (machines.length) {
    const busy = await queryOneAsync(
      db,
      `SELECT r.code, e.id FROM mes_execution_resources x JOIN mes_operation_executions e ON e.id = x.execution_id JOIN mes_resources r ON r.id = x.resource_id
       WHERE x.resource_id IN (${machines.map(() => "?").join(",")}) AND e.started_at < ? AND COALESCE(e.ended_at, ?) > ? LIMIT 1`,
      [...machines.map((m) => m.resource_id), ...range]
    );
    if (busy) throw executionState(`${busy.code} was used by another execution in that time`, { resource: busy.code, execution_id: Number(busy.id) });
  }
  const started = await startExecution(db, tenant, woRef, opRef, body, actor, ip, { startedAt, timeSource: "MANUAL", entryReason });
  try {
    return await endExecution(db, tenant, started.execution.id, body, actor, ip, { endedAt });
  } catch (error) {
    await abandonStart(db, { id: started.execution.id, operation_id: started.execution.operation_id, work_order_id: started.execution.work_order_id });
    throw error;
  }
}

// ── End ───────────────────────────────────────────────────────────────────────

const quantity = (value, label) => {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n) || n < 0) throw bad(`${label} must be a number of zero or more`);
  return n;
};

export async function endExecution(db, tenantId, executionId, body = {}, actor = null, ip = null, internal = {}) {
  const tenant = Number(tenantId);
  if (!actor?.id) throw bad("An operator must be signed in to end an operation");
  const row = await requireExecutionRow(db, tenant, executionId, "update");
  if (row.status !== "OPEN") throw executionState("The execution has already ended; a correction is a separate, signed amendment", { status: row.status });
  const wo = await queryOneAsync(db, "SELECT * FROM mes_work_orders WHERE id = ?", [row.work_order_id]);
  const op = await queryOneAsync(db, "SELECT * FROM mes_work_order_operations WHERE id = ?", [row.work_order_operation_id]);

  // The operator ends their own execution; a supervisor can end someone else's (a forgotten End), with a reason.
  let override = "";
  if (Number(row.operator_user_id) !== Number(actor.id)) {
    if (!(await mayOverride(db, actor, tenant, row.organization_id))) throw executionNotReady("Only the operator, or a supervisor, can end this execution", { operator: Number(row.operator_user_id) });
    override = reasonOf(body);
    if (!override) throw executionNotReady("Ending another operator's execution needs override_reason");
  }
  const accepted = quantity(body.accepted ?? body.qty_accepted, "accepted");
  const rejected = quantity(body.rejected ?? body.qty_rejected, "rejected");
  const rejectReason = v.text(body.reject_reason, { max: 500, label: "reject_reason", fail: bad });
  if (rejected > 0 && rejectReason.length < 3) throw bad("A rejected quantity needs reject_reason");

  const now = new Date();
  const ended = new Date(Math.max((internal.endedAt ?? now).getTime(), fromStore(row.started_at).getTime() + SECOND)); // an execution lasts at least a second
  const endedStore = toStore(ended);
  const notes = v.text(body.notes, { max: 500, label: "notes", fail: bad });
  // A kind of work that requires buyoff is signed by its operator at End: their own password, checked before anything is written.
  const kindRule = op.activity_kind ? await queryOneAsync(db, "SELECT requires_buyoff FROM mes_activity_kinds WHERE tenant_id = ? AND code = ?", [tenant, op.activity_kind]) : null;
  const buyoff = kindRule?.requires_buyoff === true;
  if (buyoff) {
    if (Number(row.operator_user_id) !== Number(actor.id)) throw executionNotReady(`${op.activity_kind} work is signed off by its operator at End; a supervisor cannot end it on their behalf`, { operator: Number(row.operator_user_id) });
    await verifyOwnPassword(db, actor, body.password);
  }
  const outcome = await transactionAsync(db, async () => {
    await queryAllAsync(db, "SELECT id FROM mes_work_order_operations WHERE id = ? FOR UPDATE", [op.id]);
    const balance = await balanceOf(db, wo, op);
    if (row.kind === "NORMAL" && accepted + rejected > balance.available + EPSILON) {
      throw bad(`Accepted plus rejected (${accepted + rejected}) is more than the ${balance.available} left to account for on this operation`, { balance: publicBalance(balance) });
    }
    if (row.kind === "REWORK" && accepted + rejected > balance.awaiting_rework + EPSILON) {
      throw bad(`Accepted plus rejected (${accepted + rejected}) is more than the ${balance.awaiting_rework} awaiting rework`, { balance: publicBalance(balance) });
    }
    // The operation completes when all its quantity is accounted for, or when the operator closes it short (with a reason).
    let complete = false;
    let shortReason = "";
    if (row.kind === "NORMAL") {
      const after = balance._accounted + accepted + rejected;
      const accountedAll = after >= balance.received - EPSILON && balance.received > 0;
      complete = body.complete === undefined ? accountedAll : body.complete === true;
      if (complete && balance.open_executions > 1) throw executionState("Other executions of this operation are still open; end them first", { open_executions: balance.open_executions - 1 });
      if (complete && !accountedAll) {
        shortReason = reasonOf(body, "short_close_reason");
        if (!shortReason) throw bad(`Closing the operation with ${balance.received - after} not accounted for needs short_close_reason`);
      }
    }
    // An operation with mandatory characteristics is completed only when each has been measured (FR-030).
    if (complete) {
      const missing = await unmeasuredMandatory(db, op);
      if (missing.length) throw executionState("Mandatory characteristics are not measured yet", { unmeasured: missing });
      // And when each mandatory work instruction step has been done (FR-015).
      const stepsLeft = await incompleteMandatory(db, op);
      if (stepsLeft.length) throw executionState("Mandatory work instruction steps are not completed yet", { steps_left: stepsLeft });
    }
    await runAsync(db, "UPDATE mes_execution_pauses SET ended_at = ? WHERE execution_id = ? AND ended_at IS NULL", [endedStore, row.id]); // ending while paused ends the pause
    // Merged in code, not in SQL: untyped parameters in a CASE are rejected by PostgreSQL.
    const overrideText = override ? (row.override_reason ? `${row.override_reason}; ${override}` : override) : row.override_reason;
    await runAsync(
      db,
      `UPDATE mes_operation_executions SET status = 'ENDED', ended_at = ?, ended_by = ?, qty_accepted = ?, qty_rejected = ?, reject_reason = ?, short_close_reason = ?, notes = ?, override_reason = ?
       WHERE id = ? AND status = 'OPEN'`,
      [endedStore, actor.id, accepted, rejected, rejectReason, shortReason, notes || row.notes, overrideText, row.id]
    );
    // At the operation that makes the item, what was accepted gets its serial numbers or lot (step E2); an error here rolls the End back.
    const identities = await captureProducedIdentities(db, tenant, { workOrder: wo, operation: op, executionId: row.id, accepted, body, actor });
    if (buyoff) await recordSignature(db, tenant, row, "OPERATOR", actor, "Signed at End", endedStore);
    let workOrderDone = false;
    if (complete) {
      await runAsync(db, "UPDATE mes_work_order_operations SET status = 'COMPLETED', updated_at = ? WHERE id = ?", [endedStore, op.id]);
      const left = await queryOneAsync(db, "SELECT COUNT(*) AS c FROM mes_work_order_operations WHERE work_order_id = ? AND status NOT IN ('COMPLETED', 'SKIPPED')", [wo.id]);
      if (Number(left.c) === 0) {
        await runAsync(db, "UPDATE mes_work_orders SET status = 'COMPLETED', updated_at = ? WHERE id = ? AND status = 'IN_PROGRESS'", [endedStore, wo.id]);
        workOrderDone = true;
        await finishSerials(db, wo.id);
      }
    }
    return { complete, workOrderDone, identities };
  });

  const updated = await queryOneAsync(db, `${SELECT_EXECUTION} WHERE e.id = ?`, [row.id]);
  await writeAuditAsync(db, { actor, action: override ? "mes.execution.end_override" : "mes.execution.end", resourceType: OBJECT_TYPE, resourceId: row.id, ip, details: { work_order: wo.number, operation: op.code, accepted, rejected, completed: outcome.complete, override: override || undefined } });
  await publishMesEvent(db, { eventType: EVENT_CODES.EXECUTION_ENDED, objectType: OBJECT_TYPE, objectId: row.id, tenantId: tenant, organizationId: row.organization_id, payload: { work_order: wo.number, operation: op.code, accepted, rejected } }, actor);
  if (outcome.complete) await publishMesEvent(db, { eventType: EVENT_CODES.OPERATION_COMPLETED, objectType: OBJECT_TYPES.workOrder, objectId: wo.id, tenantId: tenant, organizationId: wo.organization_id, payload: { number: wo.number, operation: op.code } }, actor);
  if (outcome.complete) await announceProgress(db, tenant, "done", { workOrderId: Number(wo.id), organizationId: wo.organization_id, workOrder: wo.number, operation: op.code, operationName: op.name, operator: actor?.id ? Number(actor.id) : null }, { accepted, rejected, work_order_done: Boolean(outcome.workOrderDone) }, actor);
  for (const s of outcome.identities.serials || []) await publishMesEvent(db, { eventType: EVENT_CODES.SERIAL_CREATED, objectType: OBJECT_TYPES.serial, objectId: s.id, tenantId: tenant, organizationId: wo.organization_id, payload: { serial: s.serial_number, work_order: wo.number } }, actor);
  for (const l of outcome.identities.lots || []) await publishMesEvent(db, { eventType: EVENT_CODES.LOT_CREATED, objectType: OBJECT_TYPES.lot, objectId: l.id, tenantId: tenant, organizationId: wo.organization_id, payload: { lot: l.lot_number, source: "PRODUCED", work_order: wo.number } }, actor);
  if (outcome.workOrderDone) {
    // The serials of the order are finished goods now.
    for (const s of await queryAllAsync(db, "SELECT id, serial_number, organization_id FROM mes_serials WHERE work_order_id = ? AND tenant_id = ?", [wo.id, tenant])) await publishMesEvent(db, { eventType: EVENT_CODES.SERIAL_UPDATED, objectType: OBJECT_TYPES.serial, objectId: s.id, tenantId: tenant, organizationId: s.organization_id, payload: { serial: s.serial_number, status: "FINISHED" } }, actor);
  }
  if (outcome.workOrderDone) await publishMesEvent(db, { eventType: EVENT_CODES.WORK_ORDER_COMPLETED, objectType: OBJECT_TYPES.workOrder, objectId: wo.id, tenantId: tenant, organizationId: wo.organization_id, payload: { number: wo.number } }, actor);
  const freshOp = await queryOneAsync(db, "SELECT * FROM mes_work_order_operations WHERE id = ?", [op.id]);
  const freshWo = await queryOneAsync(db, "SELECT * FROM mes_work_orders WHERE id = ?", [wo.id]);
  return {
    execution: (await withResources(db, [updated]))[0],
    balance: publicBalance(await balanceOf(db, freshWo, freshOp)),
    operation_status: freshOp.status,
    work_order_status: freshWo.status,
    serials: outcome.identities.serials,
    lots: outcome.identities.lots,
    // A rejection is a quality matter: the non-conformance itself comes with the quality additions (step E5).
    nonconforming_measurements: await nonconformingCount(db, row.id),
    non_conformance_suggested: rejected > 0 || (await nonconformingCount(db, row.id)) > 0,
  };
}

// ── Reading ───────────────────────────────────────────────────────────────────

async function requireExecutionRow(db, tenantId, id, action = "read") {
  const row = isId(id) ? await queryOneAsync(db, "SELECT * FROM mes_operation_executions WHERE id = ? AND tenant_id = ?", [Number(id), Number(tenantId)]) : null;
  if (!row) throw executionNotFound(id);
  await guardRecord(db, { tenantId, resource: RESOURCE, action, objectType: OBJECT_TYPE, row });
  return row;
}

export async function getExecution(db, tenantId, id) {
  const guarded = await requireExecutionRow(db, tenantId, id);
  const row = await queryOneAsync(db, `${SELECT_EXECUTION} WHERE e.id = ?`, [guarded.id]);
  return (await withResources(db, [row]))[0];
}

export async function listExecutions(db, tenantId, { status, overdue, operatorUserId, workOrder, operation, from, to, page, pageSize } = {}) {
  const clauses = ["e.tenant_id = ?"];
  const params = [Number(tenantId)];
  if (status) {
    clauses.push("e.status = ?");
    params.push(v.oneOf(status, ["OPEN", "ENDED"], { label: "status", fail: bad }));
  }
  if (operatorUserId) {
    clauses.push("e.operator_user_id = ?");
    params.push(Number(operatorUserId));
  }
  if (workOrder) {
    const wo = await getWorkOrderRow(db, tenantId, workOrder);
    clauses.push("e.work_order_id = ?");
    params.push(wo ? Number(wo.id) : 0);
  }
  if (operation) {
    clauses.push("o.code = ?");
    params.push(String(operation).trim().toUpperCase());
  }
  try {
    if (from) {
      clauses.push("COALESCE(e.ended_at, '9999-12-31 00:00:00') > ?");
      params.push(toStore(parseInstant(from, "from")));
    }
    if (to) {
      clauses.push("e.started_at < ?");
      params.push(toStore(parseInstant(to, "to")));
    }
  } catch (error) {
    throw bad(error.message);
  }
  if (String(overdue) === "true") {
    clauses.push("e.status = 'OPEN' AND e.started_at < ?");
    params.push(toStore(new Date(Date.now() - openLimitHours() * 3_600_000)));
  }
  const access = await listFilter(db, { tenantId, resource: RESOURCE, objectType: OBJECT_TYPE, orgColumn: "e.organization_id", idColumn: "e.id" });
  if (access) {
    clauses.push(access.sql);
    params.push(...access.params);
  }
  const where = `WHERE ${clauses.join(" AND ")}`;
  const { limit, offset } = v.pageOf({ page, pageSize });
  const total = Number((await queryOneAsync(db, `SELECT COUNT(*) AS c FROM mes_operation_executions e JOIN mes_work_order_operations o ON o.id = e.work_order_operation_id ${where}`, params))?.c || 0);
  const rows = await queryAllAsync(db, `${SELECT_EXECUTION} ${where} ORDER BY e.started_at DESC, e.id DESC LIMIT ? OFFSET ?`, [...params, limit, offset]);
  return { items: await withResources(db, rows), total, page: Math.floor(offset / limit) + 1, page_size: limit, source_module: SOURCE_MODULE };
}

/** The executions of one operation with where its quantities stand. */
export async function operationExecutions(db, tenantId, woRef, opRef) {
  const { wo, op } = await locate(db, tenantId, woRef, opRef, { action: "read" });
  const access = await listFilter(db, { tenantId, resource: RESOURCE, objectType: OBJECT_TYPE, orgColumn: "e.organization_id", idColumn: "e.id" });
  const rows = await queryAllAsync(
    db,
    `${SELECT_EXECUTION} WHERE e.work_order_operation_id = ?${access ? ` AND ${access.sql}` : ""} ORDER BY e.started_at, e.id`,
    [op.id, ...(access ? access.params : [])]
  );
  return { work_order: wo.number, operation: op.code, status: op.status, balance: publicBalance(await balanceOf(db, wo, op)), items: await withResources(db, rows) };
}

// ── The operator's work list ──────────────────────────────────────────────────

/**
 * What the signed-in operator has to do: the operations assigned (booked) to them on released work orders, soonest first, each with
 * its raw material (the consumed MBOM lines, with the quantity for this order), the machine, tools and work centre, the work
 * instructions, how many are left to make, and the execution they have open on it.
 */
export async function myWork(db, tenantId, actor) {
  const tenant = Number(tenantId);
  if (!actor?.id) throw bad("An operator must be signed in");
  const rows = await queryAllAsync(
    db,
    `SELECT DISTINCT o.id, o.planned_start FROM mes_work_order_operations o JOIN mes_work_orders w ON w.id = o.work_order_id
     LEFT JOIN mes_resource_bookings b ON b.work_order_operation_id = o.id AND b.kind = 'JOB'
     LEFT JOIN mes_resources r ON r.id = b.resource_id AND r.resource_type = 'OPERATOR' AND r.user_id = ? AND r.status = 'ACTIVE'
     LEFT JOIN mes_operation_executions e ON e.work_order_operation_id = o.id AND e.status = 'OPEN' AND e.operator_user_id = ?
     WHERE o.tenant_id = ? AND w.status IN ('RELEASED', 'IN_PROGRESS') AND o.status IN ('PENDING', 'IN_PROGRESS') AND (r.id IS NOT NULL OR e.id IS NOT NULL)
     ORDER BY o.planned_start NULLS LAST, o.id LIMIT 100`,
    [actor.id, actor.id, tenant]
  );
  const items = [];
  for (const { id } of rows) {
    const op = await queryOneAsync(db, "SELECT * FROM mes_work_order_operations WHERE id = ?", [id]);
    const wo = await queryOneAsync(db, "SELECT * FROM mes_work_orders WHERE id = ?", [op.work_order_id]);
    const plan = await queryOneAsync(db, "SELECT name, instructions, description, inspection_required FROM mes_operations WHERE id = ?", [op.plan_operation_id]);
    const node = op.node_id == null ? null : await queryOneAsync(db, "SELECT code, name FROM mes_factory_nodes WHERE id = ?", [op.node_id]);
    const materials = await queryAllAsync(
      db,
      `SELECT l.find_number, l.child_object_id, l.child_object_type, l.quantity, l.uom FROM mes_operation_materials m JOIN bom_lines l ON l.id = m.bom_line_id
       WHERE m.operation_id = ? ORDER BY l.sequence, l.id`,
      [op.plan_operation_id]
    );
    const booked = await queryAllAsync(
      db,
      `SELECT DISTINCT r.code, r.name, r.resource_type FROM mes_resource_bookings b JOIN mes_resources r ON r.id = b.resource_id WHERE b.work_order_operation_id = ? AND b.kind = 'JOB' ORDER BY r.resource_type, r.code`,
      [op.id]
    );
    const open = await queryOneAsync(db, `${SELECT_EXECUTION} WHERE e.work_order_operation_id = ? AND e.operator_user_id = ? AND e.status = 'OPEN'`, [op.id, actor.id]);
    const readiness = await readinessOf(db, tenant, wo, op);
    // What the shop-floor terminal needs to offer the right actions: what this operation makes, what it measures, and the rules of its kind of work.
    let produces = null;
    if (op.produces_item === true && wo.item_id != null) {
      const item = await queryOneAsync(db, "SELECT item_number, name FROM pdm_items WHERE id = ?", [wo.item_id]);
      const { mode, row } = await trackingModeOf(db, tenant, wo.item_id);
      produces = { item_number: item?.item_number ?? null, name: item?.name ?? null, mode, can_generate_serials: mode === "SERIAL" && Boolean(row?.serial_pattern), shelf_life_days: row?.shelf_life_days == null ? null : Number(row.shelf_life_days) };
    }
    const chars = await queryAllAsync(
      db,
      `SELECT c.*, (SELECT COUNT(*) FROM mes_measurements m WHERE m.characteristic_id = c.id AND m.work_order_operation_id = ?) AS measured
       FROM mes_characteristics c WHERE c.operation_id = ? ORDER BY c.id`,
      [op.id, op.plan_operation_id]
    );
    const kind = op.activity_kind ? await queryOneAsync(db, "SELECT code, name, requires_measurements, requires_buyoff FROM mes_activity_kinds WHERE tenant_id = ? AND code = ?", [tenant, op.activity_kind]) : null;
    items.push({
      activity_kind: kind ? { code: kind.code, name: kind.name, requires_measurements: kind.requires_measurements === true, requires_buyoff: kind.requires_buyoff === true } : null,
      produces,
      characteristics: chars.map((c) => ({ id: Number(c.id), ref: c.ref, zone: c.zone, description: c.description, nominal: c.nominal == null ? null : Number(c.nominal), min: Number(c.min_value), max: Number(c.max_value), uom: c.uom, mandatory: c.mandatory === true, measured: Number(c.measured) })),
      material: readiness.material,
      work_order: wo.number,
      work_order_name: wo.name,
      work_order_id: Number(wo.id),
      operation_id: Number(op.id),
      operation: op.code,
      operation_name: op.name,
      sequence: Number(op.sequence),
      status: op.status,
      priority: Number(wo.priority),
      due_date: wo.due_date || null,
      quantity: Number(wo.quantity),
      uom: wo.uom,
      planned_start: op.planned_start ? toIso(fromStore(op.planned_start)) : null,
      planned_end: op.planned_end ? toIso(fromStore(op.planned_end)) : null,
      planned_minutes: Number(op.planned_minutes),
      planned_duration: formatDuration(op.planned_minutes),
      work_centre: node ? { code: node.code, name: node.name } : null,
      machines_and_tools: booked.filter((r) => r.resource_type !== "OPERATOR").map((r) => ({ code: r.code, name: r.name, type: r.resource_type })),
      raw_material: materials.map((m) => ({ find_number: m.find_number, item: m.child_object_id, type: m.child_object_type, per_unit: Number(m.quantity), required: Number(m.quantity) * Number(wo.quantity), uom: m.uom })),
      instructions: { text: plan?.instructions || "", description: plan?.description || "", inspection_required: plan?.inspection_required === true || plan?.inspection_required === "t", steps: await stepsForOperation(db, op.plan_operation_id, op.id, open ? open.id : null) },
      balance: publicBalance(await balanceOf(db, wo, op)),
      ready: readiness.ready,
      blockers: readiness.blockers,
      open_execution: open ? (await withResources(db, [open]))[0] : null,
    });
  }
  return { operator: { user_id: Number(actor.id), username: actor.username ?? null }, items, total: items.length };
}

// ── Utilization ───────────────────────────────────────────────────────────────

async function availableMinutes(db, tenantId, nodeId, from, to) {
  if (nodeId == null) return null;
  const cal = await effectiveCalendar(db, tenantId, nodeId);
  if (!cal.shifts.length) return Math.round((to - from) / 60000);
  return windowsBetween(from, to, cal.shifts, cal.zone, cal.closed).reduce((sum, w) => sum + w.minutes, 0);
}

/**
 * Per operator: the time spent executing in the range (run time), the time their calendar offered, and the idle time between, with
 * utilization in percent. Setup time as a separate figure arrives with pauses (step E6). An operator with no activity shows 0.
 * Default range: the last seven days. Only operators the caller may read appear.
 */
const parseSkills = (raw) => {
  try {
    const list = JSON.parse(raw || "[]");
    return Array.isArray(list) ? list.map((s) => String(s).trim().toLowerCase()).filter(Boolean) : [];
  } catch {
    return [];
  }
};

export async function operatorUtilization(db, tenantId, { from, to } = {}) {
  const tenant = Number(tenantId);
  let end;
  let start;
  try {
    end = to ? parseInstant(to, "to") : new Date();
    start = from ? parseInstant(from, "from") : new Date(end.getTime() - 7 * 86_400_000);
  } catch (error) {
    throw bad(error.message);
  }
  if (end <= start) throw bad("to must be after from");
  if ((end - start) / 86_400_000 > 62) throw bad("The range may not be longer than 62 days");
  const access = await listFilter(db, { tenantId, resource: MES_CORE_RESOURCES.resources, objectType: OBJECT_TYPES.resource, orgColumn: "r.organization_id", idColumn: "r.id" });
  const machines = (await queryAllAsync(db, "SELECT code, name, skills_json FROM mes_resources WHERE tenant_id = ? AND resource_type = 'MACHINE' AND status = 'ACTIVE' ORDER BY code", [tenant]))
    .map((m) => ({ code: m.code, name: m.name, needs: parseSkills(m.skills_json) }))
    .filter((m) => m.needs.length > 0); // a machine that asks for no skill is open to everyone and is not listed against anyone
  const operators = await queryAllAsync(
    db,
    `SELECT r.id, r.code, r.name, r.user_id, r.node_id, r.skills_json, r.status AS resource_status, u.username FROM mes_resources r JOIN users u ON u.id = r.user_id
     WHERE r.tenant_id = ? AND r.resource_type = 'OPERATOR' AND r.status <> 'RETIRED'${access ? ` AND ${access.sql}` : ""} ORDER BY r.code`,
    [tenant, ...(access ? access.params : [])]
  );
  const executions = await queryAllAsync(
    db,
    `SELECT e.operator_user_id, e.started_at, COALESCE(e.ended_at, ?) AS ended_at, e.qty_accepted, e.qty_rejected, e.status, e.id, w.number AS wo_number, o.code AS op_code
     FROM mes_operation_executions e JOIN mes_work_orders w ON w.id = e.work_order_id JOIN mes_work_order_operations o ON o.id = e.work_order_operation_id
     WHERE e.tenant_id = ? AND e.started_at <= ? AND COALESCE(e.ended_at, ?) > ?`, // <=: times are stored to the second, so one that started in the same second as the end of the range counts
    [toStore(new Date()), tenant, toStore(end), toStore(new Date()), toStore(start)]
  );
  const ids = executions.map((e) => Number(e.id));
  const pauses = ids.length ? await queryAllAsync(db, `SELECT execution_id, kind, started_at, ended_at FROM mes_execution_pauses WHERE execution_id IN (${ids.map(() => "?").join(",")})`, ids) : [];
  const result = [];
  for (const operator of operators) {
    const mine = executions.filter((e) => Number(e.operator_user_id) === Number(operator.user_id));
    let run = 0;
    let paused = 0;
    let setup = 0;
    const overlap = (aStore, bStore) => {
      const s = Math.max(fromStore(aStore).getTime(), start.getTime());
      const f = Math.min(fromStore(bStore).getTime(), end.getTime());
      return f > s ? (f - s) / 60000 : 0;
    };
    for (const e of mine) run += overlap(e.started_at, e.ended_at);
    for (const p of pauses.filter((p) => mine.some((e) => Number(e.id) === Number(p.execution_id)))) {
      const m = overlap(p.started_at, p.ended_at || toStore(new Date()));
      paused += m;
      if (p.kind === "SETUP") setup += m;
    }
    run = Math.round((run - paused) * 100) / 100; // run time: executing, less the pauses
    paused = Math.round(paused * 100) / 100;
    setup = Math.round(setup * 100) / 100;
    const available = await availableMinutes(db, tenant, operator.node_id, start, end);
    const open = mine.find((e) => e.status === "OPEN");
    result.push({
      operator: { user_id: Number(operator.user_id), username: operator.username, resource: operator.code, name: operator.name },
      executions: mine.length,
      run_minutes: run,
      run: formatDuration(run),
      available_minutes: available,
      available: available == null ? null : formatDuration(available),
      paused_minutes: paused,
      setup_minutes: setup,
      setup: formatDuration(setup),
      idle_minutes: available == null ? null : Math.max(0, Math.round((available - run - paused) * 100) / 100),
      idle: available == null ? null : formatDuration(Math.max(0, available - run - paused)),
      utilization_percent: available ? Math.min(100, Math.round((run / available) * 1000) / 10) : available === 0 ? 0 : null,
      accepted: mine.reduce((s, e) => s + Number(e.qty_accepted || 0), 0),
      rejected: mine.reduce((s, e) => s + Number(e.qty_rejected || 0), 0),
      current: open ? { work_order: open.wo_number, operation: open.op_code, execution_id: Number(open.id) } : null,
      availability: operator.resource_status !== "ACTIVE" ? operator.resource_status : open ? "WORKING" : "AVAILABLE",
      skills: parseSkills(operator.skills_json),
      qualified_machines: machines.filter((m) => m.needs.every((s) => parseSkills(operator.skills_json).includes(s))).map((m) => m.code),
    });
  }
  return { from: toIso(start), to: toIso(end), operators: result, total: result.length, note: "Run time excludes pauses; setup time is the pauses of kind SETUP. Qualified machines are those whose required skills the operator has; a machine that asks for no skill is open to everyone and is not listed." };
}
