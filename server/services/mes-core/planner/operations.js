// Per-operation planning views: the material outlook, and the lock that keeps an operation where it is when a run replans.
import { queryOneAsync, runAsync } from "../../../db-async.js";
import { nowIso } from "../../../db.js";
import { writeAuditAsync } from "../../audit.js";
import { invalidSchedule, operationNotFound } from "../errors.js";
import { requireWorkOrder } from "../work-orders.js";
import { materialOutlook } from "./material.js";

async function load(db, tenantId, opId, action) {
  const op = /^[0-9]+$/.test(String(opId)) ? await queryOneAsync(db, "SELECT * FROM mes_work_order_operations WHERE id = ? AND tenant_id = ?", [Number(opId), Number(tenantId)]) : null;
  if (!op) throw operationNotFound(opId);
  const wo = await requireWorkOrder(db, tenantId, op.work_order_id, { action }); // the work order's own access rules apply
  return { op, wo };
}

export async function operationMaterial(db, tenantId, opId) {
  const { op, wo } = await load(db, tenantId, opId, "read");
  return materialOutlook(db, tenantId, wo, op);
}

export async function setOperationLock(db, tenantId, opId, locked, actor = null, ip = null) {
  if (typeof locked !== "boolean") throw invalidSchedule("locked must be true or false");
  const { op, wo } = await load(db, tenantId, opId, "update");
  await runAsync(db, "UPDATE mes_work_order_operations SET locked = ?, updated_at = ? WHERE id = ?", [locked, nowIso(), op.id]);
  await writeAuditAsync(db, { actor, action: locked ? "mes.planning.operation.lock" : "mes.planning.operation.unlock", resourceType: "mes_work_order", resourceId: wo.id, ip, details: { work_order: wo.number, operation: op.code } });
  return { id: Number(op.id), workOrder: wo.number, operation: op.code, locked };
}
