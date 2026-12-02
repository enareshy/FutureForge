// Shift calendars. A node (usually the site) carries shifts: recurring local wall-clock windows in the node's time zone, with an
// unpaid break, plus closed dates (holidays). A work centre or resource uses the calendar of the nearest node, itself or above,
// that has active shifts; its time zone is the nearest one set on the node or above (default UTC); closed dates are collected from
// the whole chain, so a holiday set on the site closes every line below it. The arithmetic is in time.js.
//
// A calendar belongs to its node: reading follows the node's read right, changing it the node's update right.
import { queryAllAsync, queryOneAsync, runAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { writeAuditAsync } from "../audit.js";
import { EVENT_CODES, MAX_RANGE_DAYS, OBJECT_TYPES } from "./constants.js";
import { calendarConflict, invalidCalendar } from "./errors.js";
import { publishMesEvent } from "./events.js";
import { requireNode } from "./factory.js";
import { isClock, parseInstant, parseWeekdays, toIso, windowsBetween } from "./time.js";
import * as v from "./validation.js";

const bad = (message, details) => invalidCalendar(message, details);
const isId = (ref) => /^[0-9]+$/.test(String(ref).trim());

export const publicShift = (row) => ({
  id: Number(row.id),
  node_id: Number(row.node_id),
  code: row.code,
  name: row.name,
  weekdays: parseWeekdays(row.weekdays),
  start_time: row.start_time,
  end_time: row.end_time,
  break_minutes: Number(row.break_minutes),
  status: row.status,
});

/** Range of instants from query values, default the next `defaultDays` days from now, at most MAX_RANGE_DAYS long. */
export function parseRange(from, to, { now = new Date(), defaultDays = 7, fail = bad } = {}) {
  let start;
  let end;
  try {
    start = from ? parseInstant(from, "from") : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    end = to ? parseInstant(to, "to") : new Date(start.getTime() + defaultDays * 86_400_000);
  } catch (error) {
    throw fail(error.message);
  }
  if (end <= start) throw fail("to must be after from");
  if ((end - start) / 86_400_000 > MAX_RANGE_DAYS) throw fail(`The range may not be longer than ${MAX_RANGE_DAYS} days`);
  return { from: start, to: end };
}

// ── Shifts ────────────────────────────────────────────────────────────────────

function normalizeShift(body, current = null) {
  const pick = (key) => (body[key] !== undefined ? body[key] : current ? current[key] : undefined);
  const rawDays = pick("weekdays");
  const days = Array.isArray(rawDays) ? rawDays.map(Number) : parseWeekdays(rawDays);
  if (!days.length || days.some((d) => !Number.isInteger(d) || d < 1 || d > 7)) throw bad("weekdays must list days from 1 (Monday) to 7 (Sunday)");
  const start = String(pick("start_time") ?? "").trim();
  const end = String(pick("end_time") ?? "").trim();
  if (!isClock(start) || !isClock(end)) throw bad("start_time and end_time must be HH:MM (24 hours)");
  if (start === end) throw bad("A shift cannot start and end at the same time");
  const gross = (() => {
    const [sh, sm] = start.split(":").map(Number);
    const [eh, em] = end.split(":").map(Number);
    const s = sh * 60 + sm;
    const e = eh * 60 + em;
    return e > s ? e - s : e + 1440 - s;
  })();
  const breakMinutes = v.wholeNumber(pick("break_minutes") ?? 0, { label: "break_minutes", min: 0, max: 1440, fail: bad });
  if (breakMinutes >= gross) throw bad("The break must be shorter than the shift");
  const status = v.oneOf(pick("status") ?? "ACTIVE", ["ACTIVE", "INACTIVE"], { label: "status", fail: bad });
  return {
    name: v.text(pick("name"), { max: 100, label: "name", required: true, fail: bad }),
    weekdays: [...new Set(days)].sort((a, b) => a - b).join(","),
    start_time: start,
    end_time: end,
    break_minutes: breakMinutes,
    status,
  };
}

// Two active shifts of a node may not overlap on any day (they would count the same hours twice). Checked over a sample fortnight.
function assertNoOverlap(candidate, others) {
  const sample = [candidate, ...others].map((s) => ({ ...s, weekdays: s.weekdays }));
  const from = new Date(Date.UTC(2027, 0, 3)); // a Sunday; the range covers every weekday and the overnight tails
  const to = new Date(Date.UTC(2027, 0, 17));
  const windows = windowsBetween(from, to, sample, "UTC").sort((a, b) => a.start - b.start);
  for (let i = 1; i < windows.length; i += 1) {
    if (windows[i].start < windows[i - 1].end && windows[i].shift !== windows[i - 1].shift) {
      throw calendarConflict(`Shift ${windows[i].shift} overlaps shift ${windows[i - 1].shift}`, { shifts: [windows[i - 1].shift, windows[i].shift] });
    }
  }
}

export async function listShifts(db, tenantId, nodeRef) {
  const node = await requireNode(db, tenantId, nodeRef);
  const rows = await queryAllAsync(db, "SELECT * FROM mes_shifts WHERE node_id = ? ORDER BY start_time, code", [node.id]);
  return { node_id: Number(node.id), items: rows.map(publicShift), total: rows.length };
}

async function shiftRow(db, nodeId, ref) {
  const key = String(ref ?? "").trim();
  const row = isId(key)
    ? await queryOneAsync(db, "SELECT * FROM mes_shifts WHERE id = ? AND node_id = ?", [Number(key), nodeId])
    : await queryOneAsync(db, "SELECT * FROM mes_shifts WHERE code = ? AND node_id = ?", [key.toUpperCase(), nodeId]);
  if (!row) throw invalidCalendar(`Shift ${ref} not found at this node`, { ref: String(ref) });
  return row;
}

async function changed(db, tenantId, node, change, actor, ip, details = {}) {
  await writeAuditAsync(db, { actor, action: `mes.calendar.${change}`, resourceType: OBJECT_TYPES.node, resourceId: node.id, ip, details: { node: node.code, ...details } });
  await publishMesEvent(db, { eventType: EVENT_CODES.CALENDAR_CHANGED, objectType: OBJECT_TYPES.node, objectId: node.id, tenantId, organizationId: node.organization_id, payload: { node: node.code, change } }, actor);
}

export async function addShift(db, tenantId, nodeRef, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const node = await requireNode(db, tenant, nodeRef, { action: "update" });
  const code = v.code(body.code, { fail: bad });
  const input = normalizeShift(body);
  if (await queryOneAsync(db, "SELECT id FROM mes_shifts WHERE node_id = ? AND code = ?", [node.id, code])) throw calendarConflict(`Shift ${code} already exists at this node`, { code });
  if (input.status === "ACTIVE") {
    const others = await queryAllAsync(db, "SELECT * FROM mes_shifts WHERE node_id = ? AND status = 'ACTIVE'", [node.id]);
    assertNoOverlap({ code, ...input }, others);
  }
  const ts = nowIso();
  const result = await runAsync(
    db,
    "INSERT INTO mes_shifts (tenant_id, node_id, code, name, weekdays, start_time, end_time, break_minutes, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [tenant, node.id, code, input.name, input.weekdays, input.start_time, input.end_time, input.break_minutes, input.status, ts, ts]
  );
  const row = await queryOneAsync(db, "SELECT * FROM mes_shifts WHERE id = ?", [Number(result.lastInsertId)]);
  await changed(db, tenant, node, "shift_add", actor, ip, { shift: code });
  return publicShift(row);
}

export async function updateShift(db, tenantId, nodeRef, shiftRef, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const node = await requireNode(db, tenant, nodeRef, { action: "update" });
  const row = await shiftRow(db, node.id, shiftRef);
  if (body.code !== undefined && String(body.code).trim().toUpperCase() !== row.code) throw bad("The code of a shift cannot be changed");
  const input = normalizeShift(body, row);
  if (input.status === "ACTIVE") {
    const others = await queryAllAsync(db, "SELECT * FROM mes_shifts WHERE node_id = ? AND status = 'ACTIVE' AND id <> ?", [node.id, row.id]);
    assertNoOverlap({ code: row.code, ...input }, others);
  }
  await runAsync(db, "UPDATE mes_shifts SET name = ?, weekdays = ?, start_time = ?, end_time = ?, break_minutes = ?, status = ?, updated_at = ? WHERE id = ?", [input.name, input.weekdays, input.start_time, input.end_time, input.break_minutes, input.status, nowIso(), row.id]);
  await changed(db, tenant, node, "shift_update", actor, ip, { shift: row.code });
  return publicShift(await queryOneAsync(db, "SELECT * FROM mes_shifts WHERE id = ?", [row.id]));
}

export async function deleteShift(db, tenantId, nodeRef, shiftRef, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const node = await requireNode(db, tenant, nodeRef, { action: "update" });
  const row = await shiftRow(db, node.id, shiftRef);
  await runAsync(db, "DELETE FROM mes_shifts WHERE id = ?", [row.id]);
  await changed(db, tenant, node, "shift_delete", actor, ip, { shift: row.code });
  return { deleted: true, id: Number(row.id) };
}

// ── Closed dates ──────────────────────────────────────────────────────────────

export async function listExceptions(db, tenantId, nodeRef) {
  const node = await requireNode(db, tenantId, nodeRef);
  const rows = await queryAllAsync(db, "SELECT date, reason FROM mes_calendar_exceptions WHERE node_id = ? ORDER BY date", [node.id]);
  return { node_id: Number(node.id), items: rows, total: rows.length };
}

export async function addException(db, tenantId, nodeRef, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const node = await requireNode(db, tenant, nodeRef, { action: "update" });
  const date = v.dateText(body.date, { label: "date", fail: bad });
  if (!date) throw bad("date is required (YYYY-MM-DD)");
  const reason = v.text(body.reason, { max: 200, label: "reason", fail: bad });
  if (await queryOneAsync(db, "SELECT id FROM mes_calendar_exceptions WHERE node_id = ? AND date = ?", [node.id, date])) throw calendarConflict(`${date} is already closed at this node`, { date });
  await runAsync(db, "INSERT INTO mes_calendar_exceptions (tenant_id, node_id, date, reason, created_at) VALUES (?, ?, ?, ?, ?)", [tenant, node.id, date, reason, nowIso()]);
  await changed(db, tenant, node, "closed_add", actor, ip, { date });
  return { node_id: Number(node.id), date, reason };
}

export async function removeException(db, tenantId, nodeRef, date, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const node = await requireNode(db, tenant, nodeRef, { action: "update" });
  const day = v.dateText(date, { label: "date", fail: bad });
  const row = await queryOneAsync(db, "SELECT id FROM mes_calendar_exceptions WHERE node_id = ? AND date = ?", [node.id, day]);
  if (!row) throw invalidCalendar(`${day} is not a closed date at this node`, { date: day });
  await runAsync(db, "DELETE FROM mes_calendar_exceptions WHERE id = ?", [row.id]);
  await changed(db, tenant, node, "closed_remove", actor, ip, { date: day });
  return { deleted: true, date: day };
}

// ── The calendar a node works to ──────────────────────────────────────────────

/**
 * The effective calendar of a node: its shifts (those of the nearest node, self or above, with active shifts), the time zone, and
 * every closed date of the chain. No access check: scheduling uses the calendar of a work centre the caller reached through a plan.
 */
export async function effectiveCalendar(db, tenantId, nodeId) {
  const chain = await queryAllAsync(
    db,
    `WITH RECURSIVE chain AS (
       SELECT id, parent_id, code, time_zone, 0 AS depth FROM mes_factory_nodes WHERE id = ? AND tenant_id = ?
       UNION ALL
       SELECT n.id, n.parent_id, n.code, n.time_zone, c.depth + 1 FROM mes_factory_nodes n JOIN chain c ON n.id = c.parent_id WHERE n.tenant_id = ?
     ) SELECT * FROM chain ORDER BY depth`,
    [Number(nodeId), Number(tenantId), Number(tenantId)]
  );
  if (!chain.length) return { node_id: Number(nodeId), source_node: null, zone: "UTC", shifts: [], closed: new Set() };
  const ids = chain.map((c) => Number(c.id));
  const marks = ids.map(() => "?").join(",");
  const shifts = await queryAllAsync(db, `SELECT * FROM mes_shifts WHERE node_id IN (${marks}) AND status = 'ACTIVE' ORDER BY start_time`, ids);
  const owner = chain.find((c) => shifts.some((s) => Number(s.node_id) === Number(c.id))) || null;
  const closed = await queryAllAsync(db, `SELECT date FROM mes_calendar_exceptions WHERE node_id IN (${marks})`, ids);
  return {
    node_id: Number(nodeId),
    source_node: owner ? owner.code : null,
    zone: chain.find((c) => c.time_zone)?.time_zone || "UTC",
    shifts: owner ? shifts.filter((s) => Number(s.node_id) === Number(owner.id)) : [],
    closed: new Set(closed.map((c) => c.date)),
  };
}

/** What a node works to over a range: the windows (UTC) the calendar produces, and where the calendar comes from. */
export async function calendarView(db, tenantId, nodeRef, { from, to } = {}) {
  const node = await requireNode(db, tenantId, nodeRef);
  const range = parseRange(from, to);
  const cal = await effectiveCalendar(db, tenantId, node.id);
  const windows = windowsBetween(range.from, range.to, cal.shifts, cal.zone, cal.closed);
  return {
    node_id: Number(node.id),
    calendar_node: cal.source_node,
    time_zone: cal.zone,
    from: toIso(range.from),
    to: toIso(range.to),
    closed_dates: [...cal.closed].sort(),
    always_working: cal.shifts.length === 0, // no shifts anywhere above: work is planned around the clock
    windows: windows.map((w) => ({ shift: w.shift, date: w.date, start: toIso(w.start), end: toIso(w.end), minutes: w.minutes })),
    total_minutes: windows.reduce((sum, w) => sum + w.minutes, 0),
  };
}

