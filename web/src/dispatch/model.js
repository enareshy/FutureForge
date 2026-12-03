// Pure helpers for the Dispatch page (FR-026): finished goods leaving for a customer. An order is what is to be made; a dispatch list is what is sent
// out, and one order can be sent in several lists. The server holds every rule (a unit on one list, a lot's quantity); this checks the obvious first.

export const STATUS_LABEL = { DRAFT: "Draft", READY: "Ready", DISPATCHED: "Dispatched", DELIVERED: "Delivered", CANCELLED: "Cancelled" };
export const STATUS_TONE = { DRAFT: "warn", READY: "info", DISPATCHED: "info", DELIVERED: "ok", CANCELLED: "muted" };

export function listQuery({ status = "", q = "", workOrder = "" } = {}) {
  const p = new URLSearchParams();
  if (status) p.set("status", status);
  if (q.trim()) p.set("q", q.trim());
  if (workOrder.trim()) p.set("work_order", workOrder.trim());
  const text = p.toString();
  return text ? `?${text}` : "";
}

/** What can be done to a list in this state. */
export function allowed(status) {
  return {
    edit: status === "DRAFT",
    addGoods: status === "DRAFT",
    release: status === "DRAFT",
    reopen: status === "READY",
    dispatch: status === "READY",
    deliver: status === "DISPATCHED",
    cancel: status === "DRAFT" || status === "READY",
    carrier: status === "DRAFT" || status === "READY" || status === "DISPATCHED",
  };
}

/**
 * The lines the person picked from an order's finished goods: serials by tick, lots by quantity. `picked` is { serials: {id: true}, lots: {id: "text"} }.
 * Returns { lines } or { errors }.
 */
export function buildLines(goods, picked = {}) {
  const errors = [];
  const lines = [];
  for (const s of goods?.serials || []) {
    if (picked.serials?.[s.id] && s.state === "FREE") lines.push({ serial_id: s.id });
  }
  for (const l of goods?.lots || []) {
    const raw = String(picked.lots?.[l.id] ?? "").trim();
    if (!raw) continue;
    const quantity = Number(raw);
    if (!Number.isFinite(quantity) || quantity <= 0) errors.push(`Quantity of lot ${l.lot_number} must be above 0.`);
    else if (quantity > l.free + 1e-9) errors.push(`Lot ${l.lot_number} has only ${l.free} ${l.uom} not yet on a list.`);
    else lines.push({ lot_id: l.id, quantity });
  }
  if (!errors.length && !lines.length) errors.push("Pick at least one unit or give a quantity of a lot.");
  return errors.length ? { errors } : { lines };
}

export function buildCreateBody(form, lines) {
  const body = { lines };
  for (const key of ["customer", "customer_ref", "ship_to", "carrier", "notes"]) {
    const value = String(form[key] || "").trim();
    if (value) body[key] = value;
  }
  if (form.planned_date) body.planned_date = form.planned_date;
  return body;
}

export function totalsRows(totals) {
  if (!totals) return [];
  return [
    ["Ordered", totals.ordered],
    ["Made", totals.made],
    ["On open lists", totals.on_open_lists],
    ["Dispatched", totals.dispatched],
    ["Free to list", totals.free],
    ["Still to make", totals.still_to_make],
  ];
}
