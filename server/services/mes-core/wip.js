// Work in progress (the production board): the work orders that are released or running with where each stands, so a supervisor sees the floor
// at a glance. One answer per order: progress, the operation it is at, and for every operation what it received, accepted and rejected and who is
// working on it now. Only the work orders the caller may read appear.
import { queryAllAsync, queryOneAsync } from "../../db-async.js";
import { listFilter } from "../access-control/engine.js";
import { MES_CORE_RESOURCES as R, OBJECT_TYPES, SOURCE_MODULE, WORK_ORDER_STATUSES } from "./constants.js";
import { invalidExecution } from "./errors.js";
import { balanceOf } from "./execution.js";
import { phaseOf } from "./work-orders.js";
import { fromStore, toIso } from "./time.js";
import * as v from "./validation.js";

const today = () => new Date().toISOString().slice(0, 10);
const FINISHED = ["COMPLETED", "SKIPPED"];

export async function wipBoard(db, tenantId, { status, q, overdue, page, pageSize } = {}) {
  const tenant = Number(tenantId);
  const clauses = ["w.tenant_id = ?"];
  const params = [tenant];
  const statuses = status ? [v.oneOf(String(status).toUpperCase(), WORK_ORDER_STATUSES, { label: "status", fail: (m) => invalidExecution(m) })] : ["RELEASED", "IN_PROGRESS"];
  clauses.push(`w.status IN (${statuses.map(() => "?").join(",")})`);
  params.push(...statuses);
  if (q) {
    clauses.push("(w.number ILIKE ? OR w.name ILIKE ? OR w.reference ILIKE ?)");
    const like = `%${String(q).trim()}%`;
    params.push(like, like, like);
  }
  if (String(overdue) === "true") {
    clauses.push("w.due_date <> '' AND w.due_date < ?");
    params.push(today());
  }
  const access = await listFilter(db, { tenantId, resource: R.workOrders, objectType: OBJECT_TYPES.workOrder, orgColumn: "w.organization_id", idColumn: "w.id" });
  if (access) {
    clauses.push(access.sql);
    params.push(...access.params);
  }
  const { limit, offset } = v.pageOf({ page, pageSize });
  const where = clauses.join(" AND ");
  const total = Number((await queryOneAsync(db, `SELECT COUNT(*) AS c FROM mes_work_orders w WHERE ${where}`, params))?.c || 0);
  const orders = await queryAllAsync(db, `SELECT w.* FROM mes_work_orders w WHERE ${where} ORDER BY (w.due_date = ''), w.due_date, w.priority, w.number LIMIT ? OFFSET ?`, [...params, limit, offset]);

  const items = [];
  const now = new Date();
  for (const wo of orders) {
    const ops = await queryAllAsync(db, "SELECT * FROM mes_work_order_operations WHERE work_order_id = ? ORDER BY sequence", [wo.id]);
    const open = await queryAllAsync(
      db,
      `SELECT e.id, e.work_order_operation_id, e.started_at, u.display_name AS operator,
              EXISTS (SELECT 1 FROM mes_execution_pauses p WHERE p.execution_id = e.id AND p.ended_at IS NULL) AS paused,
              (SELECT string_agg(r.code, ', ' ORDER BY r.code) FROM mes_execution_resources x JOIN mes_resources r ON r.id = x.resource_id WHERE x.execution_id = e.id AND x.resource_type = 'MACHINE') AS machines
       FROM mes_operation_executions e JOIN users u ON u.id = e.operator_user_id WHERE e.work_order_id = ? AND e.status = 'OPEN' ORDER BY e.id`,
      [wo.id]
    );
    const operations = [];
    for (const op of ops) {
      const b = await balanceOf(db, wo, op);
      operations.push({
        code: op.code,
        name: op.name,
        sequence: Number(op.sequence),
        status: op.status,
        planned_start: op.planned_start ? toIso(fromStore(op.planned_start)) : null,
        planned_end: op.planned_end ? toIso(fromStore(op.planned_end)) : null,
        received: b.received,
        accepted: b.accepted,
        rejected: b.rejected,
        available: b.available,
        awaiting_rework: b.awaiting_rework,
        working: open
          .filter((e) => Number(e.work_order_operation_id) === Number(op.id))
          .map((e) => ({ execution_id: Number(e.id), operator: e.operator, machines: e.machines || "", started_at: toIso(fromStore(e.started_at)), paused: e.paused === true, minutes: Math.max(0, Math.round((now - fromStore(e.started_at)) / 60000)) })),
      });
    }
    const last = operations[operations.length - 1];
    const current = operations.find((o) => !FINISHED.includes(o.status)) || null;
    const quantity = Number(wo.quantity);
    items.push({
      id: Number(wo.id),
      number: wo.number,
      name: wo.name,
      status: wo.status,
      phase: await phaseOf(db, wo),
      customer: wo.customer || null,
      priority: Number(wo.priority),
      due_date: wo.due_date || null,
      overdue: Boolean(wo.due_date) && wo.due_date < today(),
      quantity,
      uom: wo.uom,
      progress_percent: last && quantity > 0 ? Math.min(100, Math.round((last.accepted / quantity) * 1000) / 10) : 0,
      current_operation: current ? current.code : null,
      working_now: open.length,
      operations,
    });
  }
  const summary = await queryOneAsync(
    db,
    `SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE w.status = 'IN_PROGRESS') AS running, COUNT(*) FILTER (WHERE w.due_date <> '' AND w.due_date < ?) AS overdue
     FROM mes_work_orders w WHERE ${where}`,
    [today(), ...params]
  );
  const working = await queryOneAsync(db, `SELECT COUNT(*) AS c FROM mes_operation_executions e JOIN mes_work_orders w ON w.id = e.work_order_id WHERE e.status = 'OPEN' AND ${where}`, params);
  return {
    items,
    total,
    summary: { orders: Number(summary.total), in_progress: Number(summary.running), overdue: Number(summary.overdue), working_now: Number(working.c) },
    page: Math.floor(offset / limit) + 1,
    page_size: limit,
    source_module: SOURCE_MODULE,
  };
}
