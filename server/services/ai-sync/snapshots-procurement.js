// Bounded snapshots of purchasing records for the AI platform: requisitions, purchase orders and vendor invoices. Explicit allowlists, like every snapshot:
// numbers, codes, dates, amounts in minor units, statuses and what each record points at. Never sent: notes, warnings, hold reasons, match details, tax
// numbers, TDS, payment and finance references, file references, the vendor portal's users or files, or anything a person typed free-form.
// The customer names its own purchasing statuses, so `status` is a fixed vocabulary taken from the status's kind (DRAFT, IN_APPROVAL, APPROVED, OPEN, DONE,
// CANCELLED) and the customer's wording travels as `status_label`.
import { queryAll, queryOne } from "../../db.js";

const MAX_LINES = 100;
const MAX_REFS = 200;
const REQUISITION_EVENTS = new Set(["ProcRequisitionSubmitted", "ProcRequisitionApproved", "ProcRequisitionDecided", "ProcRequisitionStepTaken"]);
const ORDER_EVENTS = new Set(["ProcOrderChanged", "ProcOrderApproved", "ProcOrderAcknowledged", "ProcOrderReceived", "ProcOrderStepTaken", "ProcOrderImported"]);
const INVOICE_EVENTS = new Set(["ProcInvoiceRouted", "ProcInvoiceChanged", "ProcInvoiceHandedOff", "ProcInvoicePaid"]);
const iso = (text) => (text ? `${String(text).replace(" ", "T")}Z` : null);
const KIND_TO_STATUS = { start: "DRAFT", working: "DRAFT", decision: "IN_APPROVAL", approved: "APPROVED", released: "OPEN", done: "DONE", "closed-negative": "CANCELLED" };

function workflowStatus(db, row) {
  const s = row.workflow_id == null ? null : queryOne(db, "SELECT label, kind FROM change_workflow_statuses WHERE workflow_id = ? AND code = ?", [row.workflow_id, row.status]);
  return { status: KIND_TO_STATUS[s?.kind] || "OPEN", status_label: s?.label || row.status || "" };
}

export function requisitionSnapshot(db, row) {
  const workOrder = row.work_order_id == null ? null : queryOne(db, "SELECT number FROM mes_work_orders WHERE id = ?", [row.work_order_id]);
  const lines = queryAll(db, "SELECT i.item_number, l.quantity, l.uom FROM proc_requisition_lines l JOIN pdm_items i ON i.id = l.item_id WHERE l.requisition_id = ? ORDER BY l.line_no LIMIT ?", [row.id, MAX_LINES]);
  return {
    id: row.id, organization_id: row.organization_id ?? null, number: row.number, title: row.title, ...workflowStatus(db, row), source_kind: row.source_kind, source_ref: row.source_ref || "",
    work_order: workOrder?.number ?? null, need_by: row.need_by || null, currency: row.currency, total_minor: Number(row.total_minor),
    lines: lines.map((l) => ({ item_number: l.item_number, quantity: Number(l.quantity), uom: l.uom })), updated_at: row.updated_at,
  };
}

export function purchaseOrderSnapshot(db, row) {
  const vendor = queryOne(db, "SELECT code FROM mes_vendors WHERE id = ?", [row.vendor_id]);
  const lines = queryAll(db, "SELECT i.item_number, l.quantity, l.received_quantity FROM proc_order_lines l JOIN pdm_items i ON i.id = l.item_id WHERE l.order_id = ? ORDER BY l.line_no LIMIT ?", [row.id, MAX_LINES]);
  const requisitions = queryAll(db, "SELECT DISTINCT r.number FROM proc_order_lines l JOIN proc_requisition_lines rl ON rl.id = l.requisition_line_id JOIN proc_requisitions r ON r.id = rl.requisition_id WHERE l.order_id = ? ORDER BY r.number LIMIT ?", [row.id, MAX_REFS]);
  const workOrders = queryAll(db, "SELECT DISTINCT w.number FROM proc_outside_ops oo JOIN proc_order_lines l ON l.id = oo.order_line_id JOIN mes_work_orders w ON w.id = oo.work_order_id WHERE l.order_id = ? ORDER BY w.number LIMIT ?", [row.id, MAX_REFS]);
  const lots = queryAll(db, "SELECT DISTINCT i.item_number, t.lot_number FROM mes_purchase_receipts r JOIN mes_lots t ON t.id = r.lot_id JOIN pdm_items i ON i.id = t.item_id WHERE r.order_id = ? ORDER BY i.item_number, t.lot_number LIMIT ?", [row.id, MAX_REFS]);
  return {
    id: row.id, organization_id: row.organization_id ?? null, number: row.number, ...workflowStatus(db, row), revision: Number(row.revision), vendor: vendor?.code ?? null, mode: row.mode, currency: row.currency,
    total_minor: Number(row.total_minor), source_kind: row.source_kind, sent_at: iso(row.sent_at), acknowledged_at: iso(row.acknowledged_at),
    requisitions: requisitions.map((r) => r.number), work_orders: workOrders.map((w) => w.number),
    received_lots: lots.map((l) => ({ item_number: l.item_number, lot_number: l.lot_number })),
    lines: lines.map((l) => ({ item_number: l.item_number, quantity: Number(l.quantity), received: Number(l.received_quantity) })), updated_at: row.updated_at,
  };
}

export function vendorInvoiceSnapshot(db, row) {
  const vendor = queryOne(db, "SELECT code FROM mes_vendors WHERE id = ?", [row.vendor_id]);
  const orders = queryAll(db, "SELECT DISTINCT o.number FROM proc_invoice_lines il JOIN proc_orders o ON o.id = il.order_id WHERE il.invoice_id = ? ORDER BY o.number LIMIT ?", [row.id, MAX_REFS]);
  return {
    id: row.id, organization_id: row.organization_id ?? null, number: row.number, status: row.status === "PAID" ? "DONE" : row.status === "CANCELLED" ? "CANCELLED" : "OPEN", status_label: row.status,
    vendor: vendor?.code ?? null, vendor_invoice_number: row.vendor_invoice_number, invoice_date: row.invoice_date, due_date: row.due_date || null, currency: row.currency, total_minor: Number(row.total_minor),
    match_status: row.match_status, on_hold: row.hold === true, paid_on: row.paid_on || null, orders: orders.map((o) => o.number), updated_at: row.updated_at,
  };
}

/** The snapshot for a purchasing event, or null (not one, a template, or the record has gone). */
export function procurementSnapshotFor(db, event) {
  const type = event.event_type_code;
  const tenantId = Number(event.tenant_id);
  const id = Number(event.source_object_id);
  const read = (table) => queryOne(db, `SELECT * FROM ${table} WHERE id = ? AND tenant_id = ?`, [id, tenantId]);
  if (REQUISITION_EVENTS.has(type)) {
    const row = read("proc_requisitions");
    return row && row.is_template !== true ? requisitionSnapshot(db, row) : null;
  }
  if (ORDER_EVENTS.has(type)) {
    const row = read("proc_orders");
    return row ? purchaseOrderSnapshot(db, row) : null;
  }
  if (INVOICE_EVENTS.has(type)) {
    const row = read("proc_invoices");
    return row ? vendorInvoiceSnapshot(db, row) : null;
  }
  return null;
}
