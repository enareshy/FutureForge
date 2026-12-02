// Pure helpers for the planner's schedule view. The server owns scheduling (the calendar decides the end, a taken resource refuses the whole
// request, the routing order is enforced); these helpers only place bars on a time axis, turn a drag into a new start, and shape the request.
// Times are shown and typed in the planner's own clock and sent as instants.

const MIN = 60000;
export const VIEWS = { day: { label: "Day", days: 1, pxPerMinute: 1.6, stepMinutes: 15, tickMinutes: 60 }, week: { label: "Week", days: 7, pxPerMinute: 0.12, stepMinutes: 60, tickMinutes: 1440 } };

const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);

/** The window shown: from the start of the anchor day, for a day or a week, in the planner's own clock. */
export function rangeFor(view, anchor = new Date()) {
  const from = startOfDay(anchor);
  return { from, to: addDays(from, VIEWS[view].days) };
}

/** Move the window by a day or a week (`dir` is 1 or -1), or back to today (`dir` 0). */
export function shiftAnchor(anchor, view, dir) {
  return dir === 0 ? new Date() : addDays(anchor, dir * VIEWS[view].days);
}

/** The query the dispatch list takes for a window. */
export const rangeQuery = (range) => `?from=${range.from.toISOString()}&to=${range.to.toISOString()}`;

/** Where a bar sits on the axis (clipped to the window), and whether it runs past either edge. */
export function barGeometry(item, range, pxPerMinute) {
  const start = Date.parse(item.start);
  const end = Date.parse(item.end);
  const from = range.from.getTime();
  const to = range.to.getTime();
  const left = (Math.max(start, from) - from) / MIN;
  const right = (Math.min(end, to) - from) / MIN;
  return { left: left * pxPerMinute, width: Math.max(6, (right - left) * pxPerMinute), startsBefore: start < from, endsAfter: end > to };
}

export const axisWidth = (range, pxPerMinute) => ((range.to.getTime() - range.from.getTime()) / MIN) * pxPerMinute;

/** Tick marks along the axis with a label each. */
export function ticks(range, view) {
  const { tickMinutes } = VIEWS[view];
  const out = [];
  for (let t = range.from.getTime(); t < range.to.getTime(); t += tickMinutes * MIN) {
    const d = new Date(t);
    out.push({ minute: (t - range.from.getTime()) / MIN, label: view === "day" ? `${String(d.getHours()).padStart(2, "0")}:00` : d.toLocaleDateString(undefined, { weekday: "short", day: "numeric" }) });
  }
  return out;
}

/** Only a pending operation can be moved; one that has started or finished is history. */
export const canMove = (item) => item?.status === "PENDING";

/** The lanes of the chart: one per resource (with no work they still show, so free capacity is visible), each with the bars booked to it. */
export function lanesFor(items, resources, { type = "" } = {}) {
  const lanes = (resources || [])
    .filter((r) => !type || r.resource_type === type)
    .map((r) => ({ id: Number(r.id), code: r.code, name: r.name, type: r.resource_type, bars: [] }));
  const byId = new Map(lanes.map((l) => [l.id, l]));
  for (const item of items || []) for (const res of item.resources || []) byId.get(Number(res.id))?.bars.push(item);
  return lanes.sort((a, b) => a.type.localeCompare(b.type) || a.code.localeCompare(b.code));
}

/** Snap a number of minutes to the step of the view. */
export const snapMinutes = (minutes, step) => Math.round(minutes / step) * step;

/** A drag of `dx` pixels as the new start of the item (an instant), snapped, or null when it comes to no movement. */
export function movedStart(item, dx, pxPerMinute, stepMinutes) {
  const delta = snapMinutes(dx / pxPerMinute, stepMinutes);
  if (!delta) return null;
  return new Date(Date.parse(item.start) + delta * MIN).toISOString();
}

const pad = (n) => String(n).padStart(2, "0");
/** An instant as the value of a datetime-local input (the planner's own clock). */
export function toLocalInput(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
/** A datetime-local value as an instant. */
export function fromLocalInput(value) {
  const t = Date.parse(value);
  return Number.isFinite(t) ? new Date(t).toISOString() : "";
}

/** The request body for placing or moving an operation, or what to fix first. */
export function buildScheduleBody({ start, resourceIds, allowOverlap }) {
  const errors = [];
  const iso = fromLocalInput(start);
  if (!iso) errors.push("Choose when it starts.");
  if (!resourceIds?.length) errors.push("Choose at least one resource to book.");
  if (errors.length) return { errors };
  return { body: { start: iso, resource_ids: [...resourceIds].map(Number), ...(allowOverlap ? { allow_overlap: true } : {}) } };
}

export const WARNINGS = {
  start_outside_shift: "It starts outside the work centre's shift.",
  overlaps_next_operation: "It runs into the next operation of the order.",
};

/** What a refused schedule or move means, in the planner's words. */
export function conflictText(error) {
  const conflicts = error?.details?.conflicts;
  if (Array.isArray(conflicts) && conflicts.length) {
    return conflicts.map((c) => `${c.resource_code || "A resource"} is already booked${c.work_order ? ` by ${c.work_order} ${c.operation || ""}`.trimEnd() : ""} (${String(c.start || "").slice(0, 16).replace("T", " ")} to ${String(c.end || "").slice(0, 16).replace("T", " ")}).`).join(" ");
  }
  return "";
}

/** Resources a need can be filled from: the ones of its type, active. */
export const choicesFor = (resources, need) => (resources || []).filter((r) => r.status !== "RETIRED" && (!need?.resource_type || r.resource_type === need.resource_type));
