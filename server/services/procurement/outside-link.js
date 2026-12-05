// The link between a purchase order line and the work order operation the vendor performs. Kept apart from orders.js so the order code can
// validate a link without importing the outside processing steps (which import the order code).
import { queryOneAsync } from "../../db-async.js";
import { invalidProcurement, procurementConflict } from "../mes-core/errors.js";
import { getWorkOrderRow } from "../mes-core/work-orders.js";

const bad = (message, details) => invalidProcurement(message, details);

/** { work_order, operation } as typed in -> the ids to store, or a thrown problem. The operation may be given by its code or its sequence. */
export async function resolveOutside(db, tenant, outside, at = "Line") {
  const wo = await getWorkOrderRow(db, tenant, outside.work_order);
  if (!wo) throw bad(`${at}: work order ${outside.work_order} does not exist`);
  if (!["RELEASED", "IN_PROGRESS"].includes(wo.status)) throw procurementConflict(`${at}: work order ${wo.number} is ${wo.status.toLowerCase().replace("_", " ")}; outside processing is for a released work order`, { status: wo.status });
  const key = String(outside.operation ?? "").trim();
  const op = await queryOneAsync(db, "SELECT * FROM mes_work_order_operations WHERE work_order_id = ? AND (code = ? OR sequence = ?)", [wo.id, key, /^[0-9]+$/.test(key) ? Number(key) : -1]);
  if (!op) throw bad(`${at}: work order ${wo.number} has no operation "${key}"`);
  if (["COMPLETED", "SKIPPED"].includes(op.status)) throw procurementConflict(`${at}: operation ${op.code} of ${wo.number} is already ${op.status.toLowerCase()}`, { status: op.status });
  if (op.produces_item) throw bad(`${at}: operation ${op.code} makes the item's lot or serial numbers, so it has to be done in the plant, not outside`);
  return { work_order_id: Number(wo.id), operation_id: Number(op.id), work_order: wo, operation: op };
}
