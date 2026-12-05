// Small helpers for the purchase order screen: money, line input turned into the API's shape, and the order's totals shown while typing.
import { formatMoney, toMajor, toMinor } from "./currency.js";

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
