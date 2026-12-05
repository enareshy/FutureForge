// Small helpers for the purchase order screen: money, line input turned into the API's shape, and the order's totals shown while typing.
export const money = (minor, currency) => `${(Number(minor || 0) / 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency || ""}`.trim();

export const EMPTY_ORDER_LINE = { kind: "ITEM", item: "", description: "", quantity: "1", uom: "EA", price: "", tax_code: "", due_date: "", wo: "", op: "" };

/** Lines as typed (prices in major units) into the API body (minor units). */
export function toLines(lines) {
  return lines.map((l) => ({
    kind: l.kind,
    ...(l.kind === "ITEM" ? { item: l.item } : {}),
    description: l.description,
    quantity: Number(l.quantity),
    uom: l.uom || "EA",
    unit_price_minor: l.price === "" ? 0 : Math.round(Number(l.price) * 100),
    ...(l.tax_code ? { tax_code: l.tax_code } : {}),
    ...(l.due_date ? { due_date: l.due_date } : {}),
    ...(l.kind === "ITEM" && l.wo && l.op ? { outside: { work_order: l.wo, operation: l.op } } : {}),
  }));
}

export function fromOrder(order) {
  return (order.lines || []).map((l) => ({ kind: l.kind, item: l.item_number || "", description: l.description || "", quantity: String(l.quantity), uom: l.uom, price: String(l.unit_price_minor / 100), tax_code: l.tax_code || "", due_date: l.schedules?.[0]?.due_date || "", wo: l.outside?.work_order || "", op: l.outside?.operation || "" }));
}

/** The subtotal of lines as typed, for the running total under the form. */
export function typedSubtotal(lines) {
  return lines.reduce((sum, l) => sum + Math.round(Number(l.quantity || 0) * (l.price === "" ? 0 : Math.round(Number(l.price) * 100))), 0);
}
