// Resource bookings and capacity.
//
// A booking holds a resource for a half-open interval [start, end): a JOB (an operation of a work order, made only by scheduling),
// MAINTENANCE or UNAVAILABLE (made by hand). Two bookings of one resource never overlap; touching ones do not conflict. The check
// and the insert run in one transaction that first locks the resource rows (SELECT ... FOR UPDATE, in id order, so concurrent
// schedulers cannot deadlock), so two requests for the same resource and time cannot both succeed.
// A booking follows its resource: read with the resource's read right; a hand-made booking needs its update right.
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { writeAuditAsync } from "../audit.js";
import { BOOKING_KINDS, EVENT_CODES, MANUAL_BOOKING_KINDS, OBJECT_TYPES } from "./constants.js";
import { bookingConflict, bookingNotFound, invalidBooking } from "./errors.js";
import { publishMesEvent } from "./events.js";
import { effectiveCalendar, parseRange } from "./calendar.js";
import { requireResource } from "./resources.js";
import { fromStore, parseInstant, toIso, toStore, windowsOfDay, overlapMinutes } from "./time.js";
import * as v from "./validation.js";

const bad = (message, details) => invalidBooking(message, details);
const MAX_BOOKING_DAYS = 366;

export const publicBooking = (row) => ({
  id: Number(row.id),
  resource_id: Number(row.resource_id),
  resource_code: row.resource_code ?? undefined,
  kind: row.kind,
  start: toIso(fromStore(row.start_at)),
  end: toIso(fromStore(row.end_at)),
  work_order_operation_id: row.work_order_operation_id == null ? null : Number(row.work_order_operation_id),
  work_order: row.work_order_number ?? undefined,
  operation: row.operation_code ?? undefined,
  notes: row.notes,
  created_by: row.created_by == null ? null : Number(row.created_by),
  created_at: row.created_at,
});

const SELECT_BOOKING = `
  SELECT b.*, r.code AS resource_code, o.code AS operation_code, w.number AS work_order_number
  FROM mes_resource_bookings b
  JOIN mes_resources r ON r.id = b.resource_id
  LEFT JOIN mes_work_order_operations o ON o.id = b.work_order_operation_id
  LEFT JOIN mes_work_orders w ON w.id = o.work_order_id`;

/** Lock the resource rows for the rest of the transaction (in id order). Call inside `transactionAsync`. */
export async function lockResources(db, ids) {
  const sorted = [...new Set(ids.map(Number))].sort((a, b) => a - b);
  if (!sorted.length) return;
  await queryAllAsync(db, `SELECT id FROM mes_resources WHERE id IN (${sorted.map(() => "?").join(",")}) ORDER BY id FOR UPDATE`, sorted);
}

/** Bookings of a resource that overlap [startStore, endStore). `ignoreOperationId` leaves out the bookings of one operation (a move). */
export async function findConflicts(db, tenantId, resourceId, startStore, endStore, { ignoreOperationId = null } = {}) {
  // The clause for a move is added only when needed: an untyped NULL parameter ("? IS NULL") cannot be typed by PostgreSQL.
  const clauses = ["b.tenant_id = ?", "b.resource_id = ?", "b.start_at < ?", "b.end_at > ?"];
  const params = [Number(tenantId), Number(resourceId), endStore, startStore];
  if (ignoreOperationId != null) {
    clauses.push("(b.work_order_operation_id IS NULL OR b.work_order_operation_id <> ?)");
    params.push(Number(ignoreOperationId));
  }
  const rows = await queryAllAsync(db, `${SELECT_BOOKING} WHERE ${clauses.join(" AND ")} ORDER BY b.start_at`, params);
  return rows.map(publicBooking);
}

export async function insertBooking(db, { tenantId, resourceId, operationId = null, kind, startStore, endStore, notes = "", actor = null }) {
  const result = await runAsync(
    db,
    "INSERT INTO mes_resource_bookings (tenant_id, resource_id, work_order_operation_id, kind, start_at, end_at, notes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [Number(tenantId), Number(resourceId), operationId, kind, startStore, endStore, notes, actor?.id ?? null, nowIso()]
  );
  return Number(result.lastInsertId);
}

export async function listBookings(db, tenantId, resourceRef, { from, to, kind } = {}) {
  const resource = await requireResource(db, tenantId, resourceRef);
  const range = parseRange(from, to, { defaultDays: 31, fail: bad });
  const clauses = ["b.tenant_id = ?", "b.resource_id = ?", "b.start_at < ?", "b.end_at > ?"];
  const params = [Number(tenantId), resource.id, toStore(range.to), toStore(range.from)];
  if (kind) {
    clauses.push("b.kind = ?");
    params.push(v.oneOf(kind, BOOKING_KINDS, { label: "kind", fail: bad }));
  }
  const rows = await queryAllAsync(db, `${SELECT_BOOKING} WHERE ${clauses.join(" AND ")} ORDER BY b.start_at`, params);
  return { resource_id: Number(resource.id), resource_code: resource.code, from: toIso(range.from), to: toIso(range.to), items: rows.map(publicBooking), total: rows.length };
}

/** A hand-made booking: maintenance or unavailability. Rejected with 409 and the conflicting bookings when the resource is taken. */
export async function createBooking(db, tenantId, resourceRef, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const resource = await requireResource(db, tenant, resourceRef, { action: "update" });
  if (resource.status === "RETIRED") throw bad("A retired resource cannot be booked");
  const kind = v.oneOf(body.kind ?? "MAINTENANCE", MANUAL_BOOKING_KINDS, { label: "kind (JOB bookings are made by scheduling an operation)", fail: bad });
  let start;
  let end;
  try {
    start = parseInstant(body.start, "start");
    end = parseInstant(body.end, "end");
  } catch (error) {
    throw bad(error.message);
  }
  if (end <= start) throw bad("end must be after start");
  if ((end - start) / 86_400_000 > MAX_BOOKING_DAYS) throw bad(`A booking may not be longer than ${MAX_BOOKING_DAYS} days`);
  const notes = v.text(body.notes, { max: 500, label: "notes", fail: bad });
  const id = await transactionAsync(db, async () => {
    await lockResources(db, [resource.id]);
    const conflicts = await findConflicts(db, tenant, resource.id, toStore(start), toStore(end));
    if (conflicts.length) throw bookingConflict(`${resource.code} is already booked in that time`, conflicts);
    return insertBooking(db, { tenantId: tenant, resourceId: resource.id, kind, startStore: toStore(start), endStore: toStore(end), notes, actor });
  });
  const row = await queryOneAsync(db, `${SELECT_BOOKING} WHERE b.id = ?`, [id]);
  await writeAuditAsync(db, { actor, action: "mes.booking.create", resourceType: OBJECT_TYPES.resource, resourceId: resource.id, ip, details: { resource: resource.code, kind, start: toIso(start), end: toIso(end) } });
  await publishMesEvent(db, { eventType: EVENT_CODES.RESOURCE_BOOKED, objectType: OBJECT_TYPES.resource, objectId: resource.id, tenantId: tenant, organizationId: resource.organization_id, payload: { resource: resource.code, kind, start: toIso(start), end: toIso(end) } }, actor);
  return publicBooking(row);
}

export async function deleteBooking(db, tenantId, resourceRef, bookingId, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const resource = await requireResource(db, tenant, resourceRef, { action: "update" });
  const row = await queryOneAsync(db, "SELECT * FROM mes_resource_bookings WHERE id = ? AND resource_id = ? AND tenant_id = ?", [Number(bookingId), resource.id, tenant]);
  if (!row) throw bookingNotFound(bookingId);
  if (row.kind === "JOB") throw invalidBooking("A job booking belongs to a scheduled operation; unschedule the operation instead", { kind: "JOB" });
  await runAsync(db, "DELETE FROM mes_resource_bookings WHERE id = ?", [row.id]);
  await writeAuditAsync(db, { actor, action: "mes.booking.delete", resourceType: OBJECT_TYPES.resource, resourceId: resource.id, ip, details: { resource: resource.code, kind: row.kind, start: row.start_at, end: row.end_at } });
  await publishMesEvent(db, { eventType: EVENT_CODES.RESOURCE_BOOKING_REMOVED, objectType: OBJECT_TYPES.resource, objectId: resource.id, tenantId: tenant, organizationId: resource.organization_id, payload: { resource: resource.code, kind: row.kind } }, actor);
  return { deleted: true, id: Number(row.id) };
}

/**
 * Capacity of a resource per day over a range: the working time its calendar gives (the calendar of the factory node it stands at),
 * what jobs use, what maintenance or unavailability blocks, and what is free. Days are the local days of the node's time zone
 * (UTC days when the calendar has no shifts: then the resource is available around the clock).
 */
export async function resourceCapacity(db, tenantId, resourceRef, { from, to } = {}) {
  const resource = await requireResource(db, tenantId, resourceRef);
  if (resource.node_id == null) throw bad("The resource stands at no factory node, so it has no calendar; place it at a node first");
  const range = parseRange(from, to, { fail: bad });
  const cal = await effectiveCalendar(db, tenantId, resource.node_id);
  const bookings = await queryAllAsync(db, "SELECT * FROM mes_resource_bookings WHERE resource_id = ? AND start_at < ? AND end_at > ? ORDER BY start_at", [resource.id, toStore(range.to), toStore(range.from)]);
  const always = cal.shifts.length === 0;

  // Working windows by day label, clipped to the range. Local days are visited from one day before to one day after the range
  // so that shifts running past midnight, and zones ahead of or behind UTC, are not missed.
  const byDate = new Map();
  const dayMs = 86_400_000;
  const startDay = Date.UTC(range.from.getUTCFullYear(), range.from.getUTCMonth(), range.from.getUTCDate()) - dayMs;
  for (let t = startDay; t <= range.to.getTime() + dayMs; t += dayMs) {
    const label = new Date(t).toISOString().slice(0, 10);
    const windows = always
      ? [{ shift: "24H", date: label, start: new Date(t), end: new Date(t + dayMs) }]
      : windowsOfDay(label, cal.shifts, cal.zone, cal.closed);
    for (const w of windows) {
      const start = new Date(Math.max(w.start, range.from));
      const stop = new Date(Math.min(w.end, range.to));
      if (stop <= start) continue;
      if (!byDate.has(label)) byDate.set(label, []);
      byDate.get(label).push({ shift: w.shift, start, end: stop, minutes: Math.round((stop - start) / 60000) });
    }
  }
  const days = [...byDate.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([date, windows]) => {
      let job = 0;
      let blocked = 0;
      for (const w of windows) {
        for (const b of bookings) {
          const minutes = overlapMinutes(w.start, w.end, fromStore(b.start_at), fromStore(b.end_at));
          if (b.kind === "JOB") job += minutes;
          else blocked += minutes;
        }
      }
      const available = windows.reduce((sum, w) => sum + w.minutes, 0);
      return {
        date,
        windows: windows.map((w) => ({ shift: w.shift, start: toIso(w.start), end: toIso(w.end), minutes: w.minutes })),
        available_minutes: available,
        job_minutes: job,
        blocked_minutes: blocked,
        free_minutes: Math.max(0, available - job - blocked),
      };
    });
  const total = (key) => days.reduce((sum, d) => sum + d[key], 0);
  return {
    resource_id: Number(resource.id),
    resource_code: resource.code,
    calendar_node: cal.source_node,
    time_zone: cal.zone,
    always_working: always,
    from: toIso(range.from),
    to: toIso(range.to),
    days,
    totals: { available_minutes: total("available_minutes"), job_minutes: total("job_minutes"), blocked_minutes: total("blocked_minutes"), free_minutes: total("free_minutes") },
  };
}
