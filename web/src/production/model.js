import { localStamp } from "../ui/time.ts";
// Pure helpers for the production board. The server decides what is overdue, what progress is and what the as-built record says; these helpers
// only turn the answers into wording, grouping and the ranges the dispatch list asks for.

/** `2031-03-15 05:00` from an instant. */
export function whenLabel(iso) {
  return iso ? localStamp(iso) : "";
}

/** `2h 05m` from minutes. */
export function minutesLabel(minutes) {
  const total = Math.max(0, Math.round(Number(minutes) || 0));
  return `${Math.floor(total / 60)}h ${String(total % 60).padStart(2, "0")}m`;
}

/** What to say about a work order's due date. */
export function dueLabel(order) {
  if (!order?.due_date) return "No due date";
  return order.overdue ? `Overdue (was due ${order.due_date})` : `Due ${order.due_date}`;
}

export const STATUS_TONE = { RELEASED: "pending", IN_PROGRESS: "active", COMPLETED: "inactive", CANCELLED: "locked", DRAFT: "inactive", PENDING: "inactive", SKIPPED: "inactive" };
export const statusLabel = (status) => String(status || "").toLowerCase().replace("_", " ").replace(/^./, (c) => c.toUpperCase());

/** Where an operation is in the routing, for the chip on the board. */
export function stepState(operation, currentCode) {
  if (["COMPLETED", "SKIPPED"].includes(operation.status)) return "done";
  if (operation.working?.length) return "working";
  if (operation.code === currentCode) return "current";
  return "waiting";
}

/** The query for the board: only what the operator of the page asked for. */
export function wipQuery({ q, overdue, status } = {}) {
  const params = new URLSearchParams();
  if (q && q.trim()) params.set("q", q.trim());
  if (overdue) params.set("overdue", "true");
  if (status) params.set("status", status);
  const text = params.toString();
  return text ? `?${text}` : "";
}

/** The range the dispatch list is asked for: today, or the next seven days (UTC days, as the server's default). */
export function dispatchRange(mode, now = new Date()) {
  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const end = new Date(day.getTime() + (mode === "week" ? 7 : 1) * 86400000);
  return `?from=${day.toISOString()}&to=${end.toISOString()}`;
}

/** Group dispatch rows by the day they start, in order. */
export function groupByDay(items) {
  const days = new Map();
  for (const item of items || []) {
    const day = String(item.start || "").slice(0, 10);
    if (!days.has(day)) days.set(day, []);
    days.get(day).push(item);
  }
  return [...days.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([day, rows]) => ({ day, rows }));
}

/** How the as-built line reads: what was needed, used, and whether it matches. */
export const AS_BUILT_LABEL = { MATCH: "Matches", SHORT: "Short", OVER: "Over", NOT_USED: "Not used" };
export const AS_BUILT_TONE = { MATCH: "active", SHORT: "locked", OVER: "locked", NOT_USED: "inactive" };

// The configuration check (as built against the MBOM and its approved substitutes).
export const CHECK_LABEL = { VERIFIED: "Verified", DISCREPANCIES: "Discrepancies", INSUFFICIENT_DATA: "Not enough data", NO_BASELINE: "No MBOM" };
export const CHECK_TONE = { VERIFIED: "ok", DISCREPANCIES: "locked", INSUFFICIENT_DATA: "", NO_BASELINE: "" };

/** One discrepancy in words. */
export function discrepancyLabel(d) {
  if (d.kind === "UNAPPROVED_PART") return `${d.item} (${d.consumed}) went in but is neither in the MBOM nor an approved substitute`;
  const what = { MISSING: "not used", SHORT: "short", OVER: "too many" }[d.kind] || d.kind.toLowerCase();
  return `${d.item}: ${what} (${d.required} needed, ${d.consumed} used)`;
}

export const PHASE_LABEL = { PLANNING: "Planning", PRODUCTION: "Production", QUALITY: "Quality", COMPLETE: "Complete", CANCELLED: "Cancelled" };
export const DOCUMENT_KINDS = [["DRAWING", "Drawing"], ["SPECIFICATION", "Specification"], ["OTHER", "Other"]];

/** The header form as the body of a change: only what differs, dates checked (the end may not precede the start). */
export function headerChange(form, current) {
  const errors = [];
  const start = String(form.start_date || "").trim();
  const end = String(form.end_date || "").trim();
  if (start && end && end < start) errors.push("The end date must not precede the start date.");
  if (errors.length) return { errors };
  const body = {};
  const customer = String(form.customer || "").trim();
  if (customer !== (current.customer || "")) body.customer = customer;
  if (start !== (current.start_date || "")) body.start_date = start;
  if (end !== (current.end_date || "")) body.end_date = end;
  if (!Object.keys(body).length) return { errors: ["Nothing has changed."] };
  return { body };
}

/** A document link as typed: the item number of a document and what it is. */
export function documentBody(form) {
  const document = String(form.document || "").trim();
  if (!document) return { errors: ["Give the item number of the document."] };
  return { body: { document, kind: form.kind || "OTHER", ...(String(form.note || "").trim() ? { note: form.note.trim() } : {}) } };
}

/** A new work order as typed: a released plan, a quantity, and optional header fields. */
export function buildWorkOrderBody(form) {
  const errors = [];
  if (!String(form.plan || "").trim()) errors.push("Choose the process plan to make it from.");
  const quantity = Number(form.quantity);
  if (!(quantity > 0)) errors.push("Quantity must be above 0.");
  const priority = form.priority === "" || form.priority === undefined ? undefined : Number(form.priority);
  if (priority !== undefined && !(Number.isInteger(priority) && priority >= 1 && priority <= 5)) errors.push("Priority is from 1 (most urgent) to 5.");
  const start = String(form.start_date || "").trim();
  const end = String(form.end_date || "").trim();
  if (start && end && end < start) errors.push("The end date must not precede the start date.");
  if (errors.length) return { errors };
  const body = { plan: form.plan.trim(), quantity };
  for (const key of ["name", "customer", "reference", "due_date", "start_date", "end_date"]) if (String(form[key] || "").trim()) body[key] = form[key].trim();
  if (priority !== undefined) body.priority = priority;
  if (form.project_id != null && form.project_id !== "") body.project_id = Number(form.project_id);
  return { body };
}

/** What can be done to a work order in this status. */
export function orderActions(status) {
  return { release: status === "DRAFT", cancel: status === "DRAFT" || status === "RELEASED" };
}
