// In transit (D6): a delivery of an order that has left the supplier. It is a status of the order's delivery schedule (shipped_at, carrier, tracking, expected_at),
// set by the buyer or by the supplier's shipping notice. Planning counts a shipped delivery as supply on its expected date (mes-core/planner/material.js).
import { queryAllAsync, queryOneAsync, runAsync } from "../../db-async.js";
import { publishProcurementEvent } from "./events.js";
import { ORDER_OBJECT } from "./constants.js";

const EPS = 1e-6;
const nowText = () => new Date().toISOString();

/**
 * Marks the deliveries of order lines as shipped. `entries` is [{ line_no, quantity?, due_date? }]: with a due_date that delivery is the one; otherwise the
 * line's open, not yet shipped deliveries are taken in date order until `quantity` (the whole line when none is given) is covered.
 * `info` is { shipped_at?, expected_at?, carrier?, tracking_ref? }. Returns what was marked.
 */
export async function shipLines(db, tenant, order, entries, info = {}, actor = null) {
  const marked = [];
  for (const e of entries) {
    const line = await queryOneAsync(db, "SELECT id, quantity FROM proc_order_lines WHERE order_id = ? AND line_no = ?", [order.id, Number(e.line_no)]);
    if (!line) continue;
    const open = await queryAllAsync(db, "SELECT id, due_date, confirmed_date, quantity, received_quantity FROM proc_order_schedules WHERE order_line_id = ? AND shipped_at IS NULL AND quantity - received_quantity > ? ORDER BY COALESCE(confirmed_date, due_date), id", [line.id, EPS]);
    let left = e.quantity != null ? Number(e.quantity) : Infinity;
    for (const s of open) {
      if (e.due_date && s.due_date !== e.due_date) continue;
      if (left <= EPS) break;
      const outstanding = Number(s.quantity) - Number(s.received_quantity);
      const expected = info.expected_at || s.confirmed_date || s.due_date;
      await runAsync(db, "UPDATE proc_order_schedules SET shipped_at = ?, carrier = ?, tracking_ref = ?, expected_on = ?, shipped_by = ? WHERE id = ?", [info.shipped_at || nowText(), String(info.carrier || "").slice(0, 100), String(info.tracking_ref || "").slice(0, 100), expected, actor?.id ?? null, s.id]);
      marked.push({ line_no: Number(e.line_no), due_date: s.due_date, quantity: outstanding, expected_at: expected, carrier: String(info.carrier || "") });
      left -= outstanding;
    }
  }
  if (marked.length) {
    await publishProcurementEvent(db, { eventType: "ProcOrderChanged", objectType: ORDER_OBJECT, objectId: order.id, tenantId: tenant, organizationId: order.organization_id ?? null, payload: { number: order.number, vendor: order.vendor_code ?? "", action: "shipped", event: "po.shipped", shipped: marked } }, actor);
  }
  return marked;
}
