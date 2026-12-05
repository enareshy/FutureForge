// Outside processing (docs/PROCUREMENT_PHASE5.md): a vendor does an operation of a work order (heat treatment, plating).
//   1. The order line names the work order operation (orders.js, or "order from operation").
//   2. sendMaterial: the parts leave stock (a stock adjustment that names the order and the work order) and are counted as "at the vendor".
//   3. returnParts: the parts that come back are received against the order line like any delivery, and what the vendor accepted and spoiled is recorded as the
//      operation's result, so the next operation sees its quantity. The operation completes when everything is accounted for, or is closed short with a reason.
// Limits only warn (more sent than the operation has, more back than was sent, material sent before the order is approved); the work order's own accounting
// (accepted plus rejected never above what the operation has to account for) is integrity and is refused.
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { invalidProcurement, procurementConflict } from "../mes-core/errors.js";
import { EVENT_CODES, OBJECT_TYPES } from "../mes-core/constants.js";
import { balanceOf } from "../mes-core/execution.js";
import { publishMesEvent } from "../mes-core/events.js";
import { finishSerials } from "../mes-core/identities.js";
import { adjustStock } from "../mes-core/inventory.js";
import { fromStore, toStore } from "../mes-core/time.js";
import * as v from "../mes-core/validation.js";
import { PROCUREMENT_RESOURCES as PR, ORDER_OBJECT } from "./constants.js";
import { workflowForRowAsync } from "../change/process.js";
import { getOrder, loadLines, receive, recordHistory, requireRow, syncReceiving } from "./orders.js";
import { publishProcurementEvent } from "./events.js";
import { listFilter } from "../access-control/engine.js";

const bad = (message, details) => invalidProcurement(message, details);
const conflict = (message, details) => procurementConflict(message, details);
const EPS = 1e-6;
const round4 = (n) => Math.round(Number(n) * 10000) / 10000;
const today = () => new Date().toISOString().slice(0, 10);

async function outsideLine(db, tenant, row, lineNo) {
  const lines = await loadLines(db, row.id);
  const line = lines.find((l) => l.line_no === Number(lineNo));
  if (!line) throw bad(`Line ${lineNo} is not on this order`);
  if (!line.outside) throw bad(`Line ${line.line_no} is not for outside processing`);
  const link = await queryOneAsync(db, "SELECT * FROM proc_outside_ops WHERE id = ?", [line.outside.id]);
  const wo = await queryOneAsync(db, "SELECT * FROM mes_work_orders WHERE id = ?", [link.work_order_id]);
  const op = await queryOneAsync(db, "SELECT * FROM mes_work_order_operations WHERE id = ?", [link.work_order_operation_id]);
  return { line, link, wo, op };
}

const quantityOf = (value, label, { allowZero = false } = {}) => {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n) || n < 0 || (!allowZero && n === 0)) throw bad(`${label} must be a number above zero`);
  return round4(n);
};

/** Parts leave for the vendor. */
export async function sendMaterial(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireRow(db, tenant, ref, { action: "update", resource: PR.receipts });
  const { line, link, wo, op } = await outsideLine(db, tenant, row, body.line);
  const quantity = quantityOf(body.quantity, "quantity");
  const lot = v.text(body.lot_number, { max: 100, label: "lot_number", fail: bad });
  const location = v.text(body.location, { max: 100, label: "location", required: true, fail: bad });
  const warnings = [];
  if (!row.approved_at && row.mode !== "ERP") warnings.push(`Purchase order ${row.number} is not approved yet`);
  const balance = await balanceOf(db, wo, op);
  const sentOnOp = Number((await queryOneAsync(db, "SELECT COALESCE(SUM(m.quantity), 0) AS q FROM proc_outside_moves m JOIN proc_outside_ops o ON o.id = m.outside_op_id WHERE o.work_order_operation_id = ? AND m.direction = 'OUT'", [op.id])).q);
  const backOnOp = Number((await queryOneAsync(db, "SELECT COALESCE(SUM(m.quantity + m.rejected), 0) AS q FROM proc_outside_moves m JOIN proc_outside_ops o ON o.id = m.outside_op_id WHERE o.work_order_operation_id = ? AND m.direction = 'IN'", [op.id])).q);
  if (sentOnOp - backOnOp + quantity > balance.available + EPS) warnings.push(`${round4(sentOnOp - backOnOp + quantity)} would be at vendors for operation ${op.code}, which has ${balance.available} to process`);
  if (line.outside.sent + quantity > line.quantity + EPS) warnings.push(`${round4(line.outside.sent + quantity)} sent against ${line.quantity} on the order line`);
  await transactionAsync(db, async () => {
    await adjustStock(db, tenant, { item: line.item_number, lot_number: lot || undefined, location, quantity: -quantity, reason: `Sent to ${row.vendor_code} on ${row.number} for ${wo.number} ${op.code}` }, actor, ip);
    await runAsync(db, "INSERT INTO proc_outside_moves (tenant_id, outside_op_id, direction, lot_number, quantity, location_code, note, by_user) VALUES (?, ?, 'OUT', ?, ?, ?, ?, ?)", [tenant, link.id, lot, quantity, location, v.text(body.note, { max: 500, label: "note", fail: bad }), actor?.id ?? null]);
    if (op.status === "PENDING") await runAsync(db, "UPDATE mes_work_order_operations SET status = 'IN_PROGRESS', updated_at = ? WHERE id = ?", [nowIso(), op.id]);
    if (wo.status === "RELEASED") await runAsync(db, "UPDATE mes_work_orders SET status = 'IN_PROGRESS', updated_at = ? WHERE id = ? AND status = 'RELEASED'", [nowIso(), wo.id]);
    await recordHistory(db, { tenantId: tenant, entityId: row.id, entityRef: row.number, action: "OUTSIDE_SENT", status: row.status, actor, ip, details: { line: line.line_no, work_order: wo.number, operation: op.code, lot, quantity, warnings } });
  });
  await publishProcurementEvent(db, { eventType: "ProcOutsideSent", objectType: ORDER_OBJECT, objectId: row.id, tenantId: tenant, organizationId: row.organization_id, payload: { number: row.number, vendor: row.vendor_code, work_order: wo.number, operation: op.code, item: line.item_number, lot, quantity } }, actor);
  return { ...(await getOrder(db, tenant, row.id, actor)), outside_warnings: warnings };
}

/** Records what the vendor did with one batch as the operation's result, and completes the operation when everything is accounted for. */
async function recordOperationResult(db, tenant, { wo, op, link, accepted, rejected, rejectReason, complete, shortReason, orderNumber, actor }) {
  const fresh = await queryOneAsync(db, "SELECT * FROM mes_work_orders WHERE id = ?", [wo.id]);
  const freshOp = await queryOneAsync(db, "SELECT * FROM mes_work_order_operations WHERE id = ?", [op.id]);
  const balance = await balanceOf(db, fresh, freshOp);
  if (accepted + rejected > balance.available + EPS) throw conflict(`Accepted plus rejected (${round4(accepted + rejected)}) is more than the ${balance.available} left to account for on operation ${op.code} of ${wo.number}`, { available: balance.available });
  const first = await queryOneAsync(db, "SELECT MIN(created_at) AS t FROM proc_outside_moves WHERE outside_op_id = ? AND direction = 'OUT'", [link.id]);
  const now = new Date();
  const started = first?.t ? fromStore(first.t) : new Date(now.getTime() - 1000);
  const ended = new Date(Math.max(now.getTime(), started.getTime() + 1000));
  const after = balance._accounted + accepted + rejected;
  const accountedAll = after >= balance.received - EPS && balance.received > 0;
  const done = complete === undefined ? accountedAll : complete === true;
  if (done && !accountedAll && shortReason.length < 3) throw bad(`Closing the operation with ${round4(balance.received - after)} not accounted for needs short_close_reason`);
  await runAsync(
    db,
    `INSERT INTO mes_operation_executions (tenant_id, organization_id, work_order_id, work_order_operation_id, operator_user_id, kind, status, started_at, ended_at, ended_by, qty_accepted, qty_rejected, reject_reason, short_close_reason, notes, time_source, entry_reason, created_at)
     VALUES (?, ?, ?, ?, ?, 'NORMAL', 'ENDED', ?, ?, ?, ?, ?, ?, ?, ?, 'MANUAL', ?, ?)`,
    [tenant, wo.organization_id, wo.id, op.id, actor.id, toStore(started), toStore(ended), actor.id, accepted, rejected, rejectReason, done && !accountedAll ? shortReason : "", `Done outside on ${orderNumber}`, `Outside processing on ${orderNumber}`, nowIso()]
  );
  let workOrderDone = false;
  if (done) {
    await runAsync(db, "UPDATE mes_work_order_operations SET status = 'COMPLETED', updated_at = ? WHERE id = ?", [toStore(ended), op.id]);
    const left = await queryOneAsync(db, "SELECT COUNT(*) AS c FROM mes_work_order_operations WHERE work_order_id = ? AND status NOT IN ('COMPLETED', 'SKIPPED')", [wo.id]);
    if (Number(left.c) === 0) {
      await runAsync(db, "UPDATE mes_work_orders SET status = 'COMPLETED', updated_at = ? WHERE id = ? AND status = 'IN_PROGRESS'", [toStore(ended), wo.id]);
      workOrderDone = true;
      await finishSerials(db, wo.id);
    }
  } else if (freshOp.status === "PENDING") {
    await runAsync(db, "UPDATE mes_work_order_operations SET status = 'IN_PROGRESS', updated_at = ? WHERE id = ?", [nowIso(), op.id]);
  }
  return { done, workOrderDone, balance: await balanceOf(db, await queryOneAsync(db, "SELECT * FROM mes_work_orders WHERE id = ?", [wo.id]), await queryOneAsync(db, "SELECT * FROM mes_work_order_operations WHERE id = ?", [op.id])) };
}

/** Parts come back: the good ones are received against the line, the spoiled ones are written down, the operation is brought up to date. */
export async function returnParts(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  if (!actor?.id) throw bad("A user must be signed in");
  const row = await requireRow(db, tenant, ref, { action: "update", resource: PR.receipts });
  const { line, link, wo, op } = await outsideLine(db, tenant, row, body.line);
  const accepted = quantityOf(body.accepted, "accepted", { allowZero: true });
  const rejected = quantityOf(body.rejected, "rejected", { allowZero: true });
  if (accepted + rejected <= 0) throw bad("Say how many came back: accepted, rejected or both");
  const rejectReason = v.text(body.reject_reason, { max: 500, label: "reject_reason", fail: bad });
  if (rejected > 0 && rejectReason.length < 3) throw bad("Parts the vendor spoiled need reject_reason");
  if (accepted > 0 && !v.text(body.lot_number, { max: 100, label: "lot_number", fail: bad })) throw bad("The parts that came back need a lot number (lot_number)");
  const shortReason = v.text(body.short_close_reason, { max: 500, label: "short_close_reason", fail: bad });
  const warnings = [];
  if (accepted + rejected > line.outside.at_vendor + EPS) warnings.push(`${round4(accepted + rejected)} came back, but only ${line.outside.at_vendor} were at the vendor`);
  let outcome;
  await transactionAsync(db, async () => {
    await runAsync(db, "INSERT INTO proc_outside_moves (tenant_id, outside_op_id, direction, lot_number, quantity, rejected, reject_reason, location_code, note, by_user) VALUES (?, ?, 'IN', ?, ?, ?, ?, ?, ?, ?)", [tenant, link.id, body.lot_number || "", accepted, rejected, rejectReason, body.location || "", v.text(body.note, { max: 500, label: "note", fail: bad }), actor.id]);
    if (accepted > 0) await receive(db, tenant, row.id, { line: line.line_no, quantity: accepted, lot_number: body.lot_number, location: body.location, note: body.note, expires_on: body.expires_on }, actor, ip);
    else await syncReceiving(db, tenant, row, await workflowForRowAsync(db, tenant, "purchase_order", row), actor, ip);
    outcome = await recordOperationResult(db, tenant, { wo, op, link, accepted, rejected, rejectReason, complete: body.complete, shortReason, orderNumber: row.number, actor });
    await recordHistory(db, { tenantId: tenant, entityId: row.id, entityRef: row.number, action: "OUTSIDE_RETURNED", status: row.status, actor, ip, details: { line: line.line_no, work_order: wo.number, operation: op.code, accepted, rejected, reject_reason: rejectReason, operation_completed: outcome.done, warnings } });
  });
  await publishProcurementEvent(db, { eventType: "ProcOutsideReturned", objectType: ORDER_OBJECT, objectId: row.id, tenantId: tenant, organizationId: row.organization_id, payload: { number: row.number, vendor: row.vendor_code, work_order: wo.number, operation: op.code, accepted, rejected } }, actor);
  if (outcome.done) await publishMesEvent(db, { eventType: EVENT_CODES.OPERATION_COMPLETED, objectType: OBJECT_TYPES.workOrder, objectId: wo.id, tenantId: tenant, organizationId: wo.organization_id, payload: { number: wo.number, operation: op.code } }, actor);
  if (outcome.workOrderDone) await publishMesEvent(db, { eventType: EVENT_CODES.WORK_ORDER_COMPLETED, objectType: OBJECT_TYPES.workOrder, objectId: wo.id, tenantId: tenant, organizationId: wo.organization_id, payload: { number: wo.number } }, actor);
  return {
    ...(await getOrder(db, tenant, row.id, actor)), outside_warnings: warnings,
    operation: { work_order: wo.number, code: op.code, completed: outcome.done, work_order_completed: outcome.workOrderDone, available: outcome.balance.available, accepted: outcome.balance.accepted, rejected: outcome.balance.rejected },
    non_conformance_suggested: rejected > 0,
  };
}

/** What is out at vendors, order line by order line: sent, back, rejected, still there, and when it is due. */
export async function listOutside(db, tenantId, { workOrder, view } = {}) {
  const tenant = Number(tenantId);
  const clauses = ["oo.tenant_id = ?"];
  const params = [tenant];
  if (workOrder) {
    clauses.push("w.number = ?");
    params.push(String(workOrder).trim().toUpperCase());
  }
  const access = await listFilter(db, { tenantId: tenant, resource: PR.orders, objectType: ORDER_OBJECT, orgColumn: "o.organization_id", idColumn: "o.id" });
  if (access) {
    clauses.push(access.sql);
    params.push(...access.params);
  }
  const rows = await queryAllAsync(
    db,
    `SELECT oo.id, o.number AS order_number, o.status, o.closed_at, vd.code AS vendor_code, vd.name AS vendor_name, l.line_no, l.quantity AS ordered, i.item_number, w.number AS wo_number, op.code AS op_code, op.name AS op_name, op.status AS op_status,
            COALESCE((SELECT SUM(quantity) FROM proc_outside_moves m WHERE m.outside_op_id = oo.id AND m.direction = 'OUT'), 0) AS sent,
            COALESCE((SELECT SUM(quantity) FROM proc_outside_moves m WHERE m.outside_op_id = oo.id AND m.direction = 'IN'), 0) AS back_ok,
            COALESCE((SELECT SUM(rejected) FROM proc_outside_moves m WHERE m.outside_op_id = oo.id AND m.direction = 'IN'), 0) AS back_bad,
            (SELECT MIN(COALESCE(s.confirmed_date, s.due_date)) FROM proc_order_schedules s WHERE s.order_line_id = l.id AND s.received_quantity < s.quantity) AS next_due
       FROM proc_outside_ops oo JOIN proc_order_lines l ON l.id = oo.order_line_id JOIN proc_orders o ON o.id = l.order_id JOIN mes_vendors vd ON vd.id = o.vendor_id
       JOIN pdm_items i ON i.id = l.item_id JOIN mes_work_orders w ON w.id = oo.work_order_id JOIN mes_work_order_operations op ON op.id = oo.work_order_operation_id
      WHERE ${clauses.join(" AND ")} ORDER BY w.number, op.sequence, l.line_no LIMIT 500`,
    params
  );
  let items = rows.map((r) => {
    const atVendor = round4(Number(r.sent) - Number(r.back_ok) - Number(r.back_bad));
    return {
      order: r.order_number, status: r.status, vendor: r.vendor_code, vendor_name: r.vendor_name, line_no: Number(r.line_no), item: r.item_number, work_order: r.wo_number, operation: r.op_code, operation_name: r.op_name, operation_status: r.op_status,
      ordered: Number(r.ordered), sent: Number(r.sent), returned_good: Number(r.back_ok), returned_rejected: Number(r.back_bad), at_vendor: atVendor, next_due: r.next_due || null, late: Boolean(r.next_due && r.next_due < today() && atVendor > EPS),
    };
  });
  if (view === "at_vendor") items = items.filter((i) => i.at_vendor > EPS);
  else if (view === "late") items = items.filter((i) => i.late);
  else if (view) throw bad("view must be at_vendor or late");
  return { items };
}

