// Small helpers for the purchase order screen: money, line input turned into the API's shape, and the order's totals shown while typing.
import { exponent, formatMoney, toMajor, toMinor } from "./currency.js";

/** "1,250.00 INR", "300 JPY": the currency decides the decimals. */
export const money = formatMoney;

export const EMPTY_ORDER_LINE = { kind: "ITEM", item: "", description: "", quantity: "1", uom: "EA", price: "", tax_code: "", due_date: "", wo: "", op: "" };

/** Lines as typed (prices in major units) into the API body (minor units). */
export function toLines(lines) {
  return lines.map((l) => ({
    kind: l.kind,
    ...(l.kind === "ITEM" ? { item: l.item } : {}),
    description: l.description,
    quantity: Number(l.quantity),
    uom: l.uom || "EA",
    // The price goes as typed (major units); the order's own currency makes it minor units on the server.
    unit_price: l.price === "" ? 0 : Number(l.price),
    ...(l.tax_code ? { tax_code: l.tax_code } : {}),
    ...(l.due_date ? { due_date: l.due_date } : {}),
    ...(l.kind === "ITEM" && l.wo && l.op ? { outside: { work_order: l.wo, operation: l.op } } : {}),
  }));
}

export function fromOrder(order) {
  return (order.lines || []).map((l) => ({ kind: l.kind, item: l.item_number || "", description: l.description || "", quantity: String(l.quantity), uom: l.uom, price: String(toMajor(l.unit_price_minor, order.currency)), tax_code: l.tax_code || "", due_date: l.schedules?.[0]?.due_date || "", wo: l.outside?.work_order || "", op: l.outside?.operation || "" }));
}

/** The subtotal of lines as typed, for the running total under the form. */
export function typedSubtotal(lines, currency = "") {
  return lines.reduce((sum, l) => sum + Math.round(Number(l.quantity || 0) * (l.price === "" ? 0 : toMinor(l.price, currency))), 0);
}

/**
 * Rows pasted from a spreadsheet (tab separated) or typed as CSV, as line fields in the given column order. A single value with no tab, comma or
 * line break is not rows: null, so the field takes the paste as usual.
 */
export function parsePastedLines(text, columns = ["item", "quantity", "price", "due_date"]) {
  const raw = String(text || "");
  if (!/[\t\n,]/.test(raw.trim())) return null;
  const rows = raw.split(/\r?\n/).map((r) => r.trim()).filter(Boolean);
  return rows.map((r) => {
    const cells = (r.includes("\t") ? r.split("\t") : r.split(",")).map((c) => c.trim());
    return Object.fromEntries(columns.map((c, i) => [c, cells[i] ?? ""]));
  });
}

const csvCell = (v) => {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** Orders as a CSV file a spreadsheet opens: amounts in major units, with the currency in its own column. */
export function ordersToCsv(rows) {
  const head = ["Number", "Vendor code", "Vendor", "Status", "Total", "Currency", "Next delivery"];
  const body = rows.map((o) => [o.number, o.vendor_code, o.vendor_name, o.status_label || o.status, toMajor(o.total_minor || 0, o.currency).toFixed(exponent(o.currency)), o.currency, o.next_due || ""]);
  return [head, ...body].map((r) => r.map(csvCell).join(",")).join("\r\n");
}

/** What stops an order from being saved, in words the person can act on. The server checks again; this only saves a round trip. */
export function orderProblems({ vendor, lines }) {
  const out = [];
  if (!vendor) out.push("Choose a vendor.");
  if (!lines?.length) out.push("Add at least one line.");
  (lines || []).forEach((l, i) => {
    if (l.kind === "SERVICE" ? !String(l.description || "").trim() : !String(l.item || "").trim()) out.push(`Line ${i + 1}: ${l.kind === "SERVICE" ? "describe the service" : "name the item"}.`);
    if (!(Number(l.quantity) > 0)) out.push(`Line ${i + 1}: the quantity must be more than 0.`);
  });
  return out;
}

/** The milestones of an order (Created to Closed), each done, current (the first not reached) or still to come. A step that happened shows as done even when an earlier one was skipped
 * (goods received on an order nobody acknowledged). */
export function orderMilestones(order) {
  const lines = order.lines || [];
  const received = lines.length > 0 && lines.every((l) => Number(l.received_quantity || 0) >= Number(l.quantity || 0));
  const reached = [true, Boolean(order.approved_at), Boolean(order.sent_at), Boolean(order.acknowledged_at), received, Boolean(order.closed_at)];
  const labels = ["Created", "Approved", "Sent", "Acknowledged", "Received", "Closed"];
  const next = reached.findIndex((r) => !r);
  return labels.map((label, i) => ({ label, state: reached[i] ? "done" : i === next ? "current" : "todo" }));
}
