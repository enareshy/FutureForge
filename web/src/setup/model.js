// Pure helpers for the Setup page: shift calendars, activity kinds and stock locations. The server holds every rule (shifts may not overlap, a break is
// shorter than the shift, codes are unique); this checks the obvious mistakes first.

export const WEEKDAYS = [[1, "Mon"], [2, "Tue"], [3, "Wed"], [4, "Thu"], [5, "Fri"], [6, "Sat"], [7, "Sun"]];
const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;

export function buildShiftBody(form) {
  const errors = [];
  if (!String(form.code || "").trim()) errors.push("Give the shift a code.");
  if (!String(form.name || "").trim()) errors.push("Give the shift a name.");
  if (!form.weekdays?.length) errors.push("Choose the days of the week it runs.");
  if (!CLOCK.test(form.start_time || "") || !CLOCK.test(form.end_time || "")) errors.push("Start and end are times like 06:00.");
  else if (form.start_time === form.end_time) errors.push("A shift cannot start and end at the same time.");
  const brk = form.break_minutes === "" || form.break_minutes === undefined ? 0 : Number(form.break_minutes);
  if (!(Number.isInteger(brk) && brk >= 0)) errors.push("The break is a whole number of minutes.");
  if (errors.length) return { errors };
  return { body: { code: form.code.trim(), name: form.name.trim(), weekdays: [...form.weekdays].sort((a, b) => a - b), start_time: form.start_time, end_time: form.end_time, break_minutes: brk } };
}

/** `Mon-Fri` style text for the days of a shift. */
export function daysText(days) {
  const set = [...days].sort((a, b) => a - b);
  if (set.length === 7) return "Every day";
  if (set.length >= 3 && set.every((d, i) => i === 0 || d === set[i - 1] + 1)) return `${WEEKDAYS[set[0] - 1][1]}-${WEEKDAYS[set[set.length - 1] - 1][1]}`;
  return set.map((d) => WEEKDAYS[d - 1][1]).join(", ");
}

/** Length of a shift in hours, net of its break (a shift may pass midnight). */
export function shiftHours(s) {
  const [sh, sm] = s.start_time.split(":").map(Number);
  const [eh, em] = s.end_time.split(":").map(Number);
  const a = sh * 60 + sm;
  const b = eh * 60 + em;
  const gross = b > a ? b - a : b + 1440 - a;
  return Math.round(((gross - Number(s.break_minutes || 0)) / 60) * 10) / 10;
}

export function buildClosedBody(form) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(form.date || "")) return { errors: ["Choose the date the node is closed."] };
  return { body: { date: form.date, reason: String(form.reason || "").trim() } };
}

export function buildKindBody(form) {
  const errors = [];
  if (!String(form.code || "").trim()) errors.push("Give the kind a code.");
  if (!String(form.name || "").trim()) errors.push("Give the kind a name.");
  if (errors.length) return { errors };
  return { body: { code: form.code.trim(), name: form.name.trim(), description: String(form.description || "").trim(), requires_measurements: form.requires_measurements === true, requires_buyoff: form.requires_buyoff === true } };
}

export function buildLocationBody(form) {
  const errors = [];
  if (!String(form.code || "").trim()) errors.push("Give the location a code.");
  if (!String(form.name || "").trim()) errors.push("Give the location a name.");
  if (errors.length) return { errors };
  return { body: { code: form.code.trim(), name: form.name.trim(), ...(form.node_id ? { node_id: Number(form.node_id) } : {}) } };
}

/** What a kind demands, in words. */
export function kindRules(k) {
  const rules = [];
  if (k.requires_measurements) rules.push("every dimension measured");
  if (k.requires_buyoff) rules.push("signed off at the end");
  return rules.length ? `Requires ${rules.join(" and ")}` : "No extra rules";
}
