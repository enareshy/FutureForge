// The outbound half of EDI, kept free of the portal so purchase-order sending can use it without a circular import. A vendor with an active EDI partner record gets an
// order document (850 or JSON) in its outbox when the order is sent; the vendor's system collects it with its key (edi.js). Nothing here sends anything over a network.
import { queryAllAsync, queryOneAsync, runAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { build850 } from "./edi-x12.js";
import { toMajor } from "./currency.js";

export const partnerOf = (db, tenant, vendorId) => queryOneAsync(db, "SELECT * FROM proc_edi_partners WHERE tenant_id = ? AND vendor_id = ?", [tenant, vendorId]);

export async function nextControl(db, tenant) {
  const n = await queryOneAsync(db, "SELECT COALESCE(MAX(control_number), 0) + 1 AS n FROM proc_edi_documents WHERE tenant_id = ?", [tenant]);
  return Number(n.n);
}

/** The order as the vendor's system should see it: lines with major-unit prices and their open delivery dates. */
export async function orderDocument(db, tenant, orderId) {
  const o = await queryOneAsync(db, "SELECT o.*, vd.name AS vendor_name, vd.code AS vendor_code, og.name AS customer_name FROM proc_orders o JOIN mes_vendors vd ON vd.id = o.vendor_id LEFT JOIN organizations og ON og.id = o.tenant_id WHERE o.id = ? AND o.tenant_id = ?", [orderId, tenant]);
  if (!o) return null;
  const lines = await queryAllAsync(db, "SELECT l.id, l.line_no, l.description, l.quantity, l.uom, l.unit_price_minor, i.item_number FROM proc_order_lines l LEFT JOIN pdm_items i ON i.id = l.item_id WHERE l.order_id = ? ORDER BY l.line_no", [orderId]);
  const due = await queryAllAsync(db, "SELECT order_line_id, MIN(due_date) AS due FROM proc_order_schedules WHERE order_line_id IN (SELECT id FROM proc_order_lines WHERE order_id = ?) GROUP BY order_line_id", [orderId]);
  const dueOf = new Map(due.map((d) => [Number(d.order_line_id), d.due]));
  return {
    number: o.number, revision: Number(o.revision ?? 0), date: String(o.approved_at || o.created_at || nowIso()).slice(0, 10), currency: o.currency, vendor: o.vendor_code, vendor_name: o.vendor_name, customer_name: o.customer_name || "Customer",
    lines: lines.map((l) => ({ line_no: Number(l.line_no), item: l.item_number || "", description: l.description || "", quantity: Number(l.quantity), uom: l.uom, unit_price: toMajor(l.unit_price_minor, o.currency), due_date: dueOf.get(Number(l.id)) || null })),
  };
}

/** Puts the order into the partner's outbox (once per revision); returns the stored document, or null when the vendor has no active partner record. */
export async function queueOrder(db, tenantId, orderId, { force = false } = {}) {
  const tenant = Number(tenantId);
  const order = await orderDocument(db, tenant, orderId);
  if (!order) return null;
  const vendor = await queryOneAsync(db, "SELECT id FROM mes_vendors WHERE tenant_id = ? AND code = ?", [tenant, order.vendor]);
  const partner = vendor ? await partnerOf(db, tenant, vendor.id) : null;
  if (!partner || partner.status !== "ACTIVE" || (!force && partner.send_orders !== true)) return null;
  const ref = `${order.number}#${order.revision}`;
  const have = await queryOneAsync(db, "SELECT id FROM proc_edi_documents WHERE tenant_id = ? AND vendor_id = ? AND direction = 'OUT' AND doc_type = '850' AND record_ref = ? AND status <> 'REJECTED'", [tenant, partner.vendor_id, ref]);
  if (have && !force) return null;
  const control = await nextControl(db, tenant);
  const content = partner.format === "JSON"
    ? JSON.stringify({ type: "purchase_order", control, ...order }, null, 2)
    : build850(order, { sender: partner.our_id || "CUSTOMER", receiver: partner.their_id || order.vendor }, control);
  const made = await runAsync(db, "INSERT INTO proc_edi_documents (tenant_id, vendor_id, direction, doc_type, format, control_number, record_ref, status, content) VALUES (?, ?, 'OUT', '850', ?, ?, ?, 'GENERATED', ?)", [tenant, partner.vendor_id, partner.format, control, ref, content]);
  return queryOneAsync(db, "SELECT * FROM proc_edi_documents WHERE id = ?", [Number(made.lastInsertId)]);
}
