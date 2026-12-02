// Time arithmetic for scheduling. Pure (no database, no clock), so it is tested on its own.
//
// Instants are stored as UTC text "YYYY-MM-DD HH:MM:SS" (sortable, like every timestamp of the platform) and exchanged as ISO 8601.
// A shift is a recurring local wall-clock window ("Mon-Fri 06:00-14:00") at a factory node, in that node's time zone; this file
// turns shifts into concrete UTC windows for a date range, honouring daylight saving, shifts that run past midnight, closed
// dates and the unpaid break (taken from the end of the shift), and adds working minutes by walking those windows.
const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;

/** An instant from ISO 8601 (with Z or an offset) or "YYYY-MM-DD HH:MM[:SS]" (read as UTC). Throws a plain Error when invalid. */
export function parseInstant(value, label = "time") {
  const raw = String(value ?? "").trim();
  if (!raw) throw new Error(`${label} is required`);
  // Only the space form defaults to UTC; an ISO "T" form must say its zone.
  const plain = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})(:\d{2})?$/.exec(raw);
  const text = plain ? `${plain[1]}T${plain[2]}${plain[3] || ":00"}Z` : raw;
  if (!plain && !/(Z|[+-]\d{2}:?\d{2})$/i.test(text)) throw new Error(`${label} must carry a time zone (Z or +hh:mm) or be given as YYYY-MM-DD HH:MM in UTC`);
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) throw new Error(`${label} is not a valid date and time`);
  return date;
}

const pad = (n, width = 2) => String(n).padStart(width, "0");
export const toStore = (date) => `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`;
export const toIso = (date) => `${toStore(date).replace(" ", "T")}Z`;
export const fromStore = (text) => (text ? new Date(`${String(text).replace(" ", "T")}Z`) : null);
export const isoOfStore = (text) => (text ? toIso(fromStore(text)) : null);

export const ZONE_PATTERN = /^[A-Za-z_]+(\/[A-Za-z0-9_+-]+)*$|^UTC$/;

// Offset of a zone from UTC at an instant, in minutes (east positive). Intl gives the local wall clock; the difference to UTC is the offset.
const formatters = new Map();
function formatter(zone) {
  if (!formatters.has(zone)) {
    formatters.set(zone, new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }));
  }
  return formatters.get(zone);
}
export function zoneOffsetMinutes(date, zone) {
  if (!zone || zone === "UTC") return 0;
  const parts = Object.fromEntries(formatter(zone).formatToParts(date).map((p) => [p.type, p.value]));
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return Math.round((asUtc - Math.floor(date.getTime() / 1000) * 1000) / MINUTE_MS);
}

/**
 * The UTC instant at which the wall clock of `zone` reads y-m-d hh:mm. At a daylight-saving gap (the hour that does not exist) the
 * clock is taken as if the change had not happened yet; at a repeated hour the first occurrence is used.
 */
export function localToUtc(y, m, d, hh, mm, zone) {
  const guess = Date.UTC(y, m - 1, d, hh, mm, 0);
  if (!zone || zone === "UTC") return new Date(guess);
  let offset = zoneOffsetMinutes(new Date(guess), zone);
  let result = guess - offset * MINUTE_MS;
  const check = zoneOffsetMinutes(new Date(result), zone);
  if (check !== offset) {
    // The guess was on the other side of a change: use the offset valid at the result and re-check once.
    offset = check;
    result = guess - offset * MINUTE_MS;
  }
  return new Date(result);
}

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
export const isClock = (value) => HHMM.test(String(value));
const minutesOfClock = (value) => {
  const m = HHMM.exec(String(value));
  return +m[1] * 60 + +m[2];
};

/** ISO weekday of a calendar date (1 = Monday ... 7 = Sunday). */
export function isoWeekday(y, m, d) {
  const wd = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return wd === 0 ? 7 : wd;
}

export const parseWeekdays = (value) =>
  String(value ?? "")
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n >= 1 && n <= 7);

const dateParts = (text) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  return { y: +m[1], m: +m[2], d: +m[3] };
};
const addDays = (text, days) => {
  const { y, m, d } = dateParts(text);
  const date = new Date(Date.UTC(y, m - 1, d + days));
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
};

/**
 * Concrete working windows of one local calendar day. `shifts`: [{ code, weekdays: "1,2,3,4,5", start_time, end_time, break_minutes }].
 * A shift whose end is not after its start runs past midnight into the next local day. The unpaid break is taken from the end of the
 * window. A closed date has no windows (a shift that began the evening before still finishes).
 */
export function windowsOfDay(dateText, shifts, zone, closed = new Set()) {
  if (closed.has(dateText)) return [];
  const { y, m, d } = dateParts(dateText);
  const weekday = isoWeekday(y, m, d);
  const windows = [];
  for (const shift of shifts) {
    if (!parseWeekdays(shift.weekdays).includes(weekday)) continue;
    const startMin = minutesOfClock(shift.start_time);
    const endMin = minutesOfClock(shift.end_time);
    const overnight = endMin <= startMin;
    const start = localToUtc(y, m, d, Math.floor(startMin / 60), startMin % 60, zone);
    const endDay = overnight ? addDays(dateText, 1) : dateText;
    const e = dateParts(endDay);
    const end = localToUtc(e.y, e.m, e.d, Math.floor(endMin / 60), endMin % 60, zone);
    const gross = Math.round((end - start) / MINUTE_MS);
    const breakMinutes = Math.min(Math.max(0, Number(shift.break_minutes) || 0), gross);
    const effectiveEnd = new Date(end.getTime() - breakMinutes * MINUTE_MS);
    if (effectiveEnd > start) windows.push({ shift: shift.code, date: dateText, start, end: effectiveEnd, minutes: Math.round((effectiveEnd - start) / MINUTE_MS), break_minutes: breakMinutes });
  }
  return windows.sort((a, b) => a.start - b.start);
}

/** The local calendar date (YYYY-MM-DD) of an instant in a zone. */
export function localDate(date, zone) {
  const shifted = new Date(date.getTime() + zoneOffsetMinutes(date, zone) * MINUTE_MS);
  return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}`;
}

/** Windows that overlap [from, to), clipped to it, in time order. Looks one day either side so overnight shifts are not missed. */
export function windowsBetween(from, to, shifts, zone, closed = new Set()) {
  const out = [];
  const first = addDays(localDate(from, zone), -1);
  const last = addDays(localDate(to, zone), 1);
  for (let day = first; day <= last; day = addDays(day, 1)) {
    for (const w of windowsOfDay(day, shifts, zone, closed)) {
      if (w.end <= from || w.start >= to) continue;
      const start = new Date(Math.max(w.start, from));
      const end = new Date(Math.min(w.end, to));
      out.push({ ...w, start, end, minutes: Math.round((end - start) / MINUTE_MS) });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

/**
 * The instant at which `minutes` of working time, started at `start`, are used up. With no shifts the work runs around the clock
 * (elapsed time). Returns null when the calendar has not enough working time within `horizonDays`.
 */
export function addWorkingMinutes(start, minutes, shifts, zone, closed = new Set(), horizonDays = 120) {
  if (!(minutes > 0)) return new Date(start);
  if (!shifts.length) return new Date(start.getTime() + minutes * MINUTE_MS);
  let remaining = minutes;
  const limit = new Date(start.getTime() + horizonDays * DAY_MS);
  let cursor = new Date(start);
  while (cursor < limit) {
    const chunkEnd = new Date(Math.min(cursor.getTime() + 14 * DAY_MS, limit.getTime()));
    for (const w of windowsBetween(cursor, chunkEnd, shifts, zone, closed)) {
      const available = (w.end - w.start) / MINUTE_MS;
      if (available >= remaining) return new Date(w.start.getTime() + remaining * MINUTE_MS);
      remaining -= available;
    }
    cursor = chunkEnd;
  }
  return null;
}

/** Whether an instant lies inside one of the windows (start inclusive, end exclusive). */
export function insideWindows(instant, shifts, zone, closed = new Set()) {
  if (!shifts.length) return true;
  const from = new Date(instant.getTime() - DAY_MS);
  const to = new Date(instant.getTime() + DAY_MS);
  return windowsBetween(from, to, shifts, zone, closed).some((w) => w.start <= instant && instant < w.end);
}

/** Minutes two half-open intervals share. */
export function overlapMinutes(aStart, aEnd, bStart, bEnd) {
  const start = Math.max(aStart.getTime(), bStart.getTime());
  const end = Math.min(aEnd.getTime(), bEnd.getTime());
  return end > start ? (end - start) / MINUTE_MS : 0;
}

/** Half-open intervals [aStart, aEnd) and [bStart, bEnd) overlap when each starts before the other ends (touching is not overlapping). */
export const overlaps = (aStart, aEnd, bStart, bEnd) => aStart < bEnd && bStart < aEnd;
