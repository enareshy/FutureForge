// Pure helpers for the stock page: turn what was typed into request bodies, and check the obvious mistakes first. The server decides everything
// else (stock on hand, availability, expiry, permissions).

const num = (v) => (v === "" || v === null || v === undefined ? NaN : Number(v));

/** Lines of a request typed as `ITEM=QUANTITY`, one per line. */
export function parseRequestLines(text) {
  return String(text || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      const [item, quantity] = line.split(/[=:]/).map((s) => s.trim());
      return { item, quantity: Number(quantity) };
    });
}

export function buildRequestBody(form) {
  const errors = [];
  if (!String(form.work_order || "").trim()) errors.push("Choose the work order the material is for.");
  const lines = parseRequestLines(form.lines);
  if (!lines.length) errors.push("List what you need, one item per line, like NUT-M8=12.");
  else if (lines.some((l) => !l.item || !(l.quantity > 0))) errors.push("Each line needs an item and a quantity above 0, like NUT-M8=12.");
  if (errors.length) return { errors };
  return { body: { work_order: form.work_order.trim(), purpose: String(form.purpose || "").trim(), lines } };
}

/** A receipt or adjustment. `signed` allows a negative quantity (an adjustment takes stock out). */
export function buildStockBody(form, { signed = false } = {}) {
  const errors = [];
  if (!String(form.item || "").trim()) errors.push("Enter the item.");
  if (!String(form.location || "").trim()) errors.push("Choose the location.");
  const quantity = num(form.quantity);
  if (!Number.isFinite(quantity) || quantity === 0 || (!signed && quantity < 0)) errors.push(signed ? "The quantity must be a number other than 0 (negative takes stock out)." : "The quantity must be a number above 0.");
  if (signed && String(form.reason || "").trim().length < 3) errors.push("Say why the stock is being corrected.");
  if (errors.length) return { errors };
  const body = { item: form.item.trim(), location: form.location.trim(), quantity };
  if (String(form.lot_number || "").trim()) body.lot_number = form.lot_number.trim();
  if (String(form.serial_number || "").trim()) body.serial_number = form.serial_number.trim();
  if (String(form.reason || "").trim()) body.reason = form.reason.trim();
  return { body };
}

/** An issue against a request: one line per item with where it comes from. */
export function buildIssueBody(rows) {
  const errors = [];
  const lines = [];
  for (const row of rows) {
    if (!(num(row.quantity) > 0)) continue; // a line left empty is not issued
    if (!String(row.location || "").trim()) errors.push(`Choose where ${row.item} comes from.`);
    const line = { item: row.item, location: row.location.trim(), quantity: num(row.quantity) };
    if (String(row.lot_number || "").trim()) line.lot_number = row.lot_number.trim();
    if (String(row.serial_number || "").trim()) line.serial_number = row.serial_number.trim();
    if (String(row.expiry_override_reason || "").trim()) line.expiry_override_reason = row.expiry_override_reason.trim();
    lines.push(line);
  }
  if (!lines.length) errors.push("Enter a quantity for at least one line.");
  return errors.length ? { errors } : { body: { lines } };
}

export function stockQuery({ item, location, lot, q } = {}) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries({ item, location, lot, q })) if (value && String(value).trim()) params.set(key, String(value).trim());
  const text = params.toString();
  return text ? `?${text}` : "";
}

export const REQUEST_TONE = { SUBMITTED: "pending", APPROVED: "active", FULFILLED: "inactive", REJECTED: "locked", CANCELLED: "locked" };
export const requestLabel = (s) => String(s || "").toLowerCase().replace(/^./, (c) => c.toUpperCase());
/** What can be done to a request in each state. */
export const REQUEST_ACTIONS = { SUBMITTED: ["approve", "reject", "cancel"], APPROVED: ["issue", "cancel"], FULFILLED: [], REJECTED: [], CANCELLED: [] };
