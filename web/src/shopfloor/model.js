// Pure helpers for the shop-floor terminal. Nothing here decides what is allowed: the server checks assignment, readiness, quantities
// and permissions on every call. These helpers only turn what the server sent into what the operator sees, and turn what the operator
// typed into the request body, checking the obvious mistakes (a missing serial number, a rejection with no reason) before the call so the
// operator is told at once, in plain words, instead of after a round trip.

/** `2h 05m`: hours and minutes are what people read. */
export function formatMinutes(minutes) {
  const total = Math.max(0, Math.round(Number(minutes) || 0));
  return `${Math.floor(total / 60)}h ${String(total % 60).padStart(2, "0")}m`;
}

/** Run time of an open execution: the time since it started, less the pauses (an open pause counts up to now). */
export function runMinutes(execution, now = new Date()) {
  if (!execution) return 0;
  if (execution.paused) return Number(execution.run_minutes) || 0; // while paused the run time stands still
  const started = Date.parse(execution.started_at);
  if (!Number.isFinite(started)) return Number(execution.run_minutes) || 0;
  const elapsed = Math.max(0, (now.getTime() - started) / 60000);
  const paused = Number(execution.paused_minutes) || 0;
  return Math.max(0, Math.round((elapsed - paused) * 100) / 100);
}

/** What the card of an operation shows: running, paused, ready or blocked. */
export function stateOf(item) {
  const open = item?.open_execution;
  if (open) return open.paused ? "paused" : "running";
  return item?.ready ? "ready" : "blocked";
}

export const STATE_LABEL = { running: "Running", paused: "Paused", ready: "Ready to start", blocked: "Not ready" };
export const PAUSE_KINDS = [
  ["SETUP", "Setting up"],
  ["WAITING_MATERIAL", "Waiting for material"],
  ["WAITING_MACHINE", "Waiting for the machine"],
  ["BREAK", "Break"],
  ["MAINTENANCE", "Maintenance"],
  ["OTHER", "Other"],
];

/** Setup and break have a default reason on the server; the others need one. */
export const pauseNeedsReason = (kind) => !["SETUP", "BREAK"].includes(kind);

/** Mandatory characteristics that nothing has measured yet (the operation cannot be completed until they are). */
export function unmeasured(item) {
  return (item?.characteristics || []).filter((c) => c.mandatory && !(Number(c.measured) > 0)).map((c) => c.ref);
}

/** Split serial numbers typed or scanned, one per line or separated by commas or spaces. */
export function parseSerials(text) {
  return [...new Set(String(text || "").split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean))];
}

/** Lots typed as `NUMBER=QUANTITY`, one per line. */
export function parseLots(text) {
  return String(text || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [number, quantity] = line.split(/[=:]/).map((s) => s.trim());
      return { lot_number: number, quantity: Number(quantity) };
    });
}

const num = (value) => (value === "" || value === null || value === undefined ? 0 : Number(value));

/**
 * The body of End from what the operator filled in, or the list of things to fix first.
 * form: { accepted, rejected, reject_reason, serials (text), generate (bool), lots (text), password, complete (bool), short_reason, notes }
 */
export function buildEndBody(form, item) {
  const errors = [];
  const accepted = num(form.accepted);
  const rejected = num(form.rejected);
  if (![accepted, rejected].every((n) => Number.isFinite(n) && n >= 0)) errors.push("Accepted and rejected must be numbers of zero or more.");
  const body = { accepted, rejected };
  if (rejected > 0) {
    if (String(form.reject_reason || "").trim().length < 3) errors.push("Say why the rejected pieces were rejected.");
    body.reject_reason = String(form.reject_reason || "").trim();
  }
  const produces = item?.produces;
  if (produces && accepted > 0) {
    if (produces.mode === "SERIAL") {
      if (!Number.isInteger(accepted)) errors.push("Units with serial numbers are whole: accepted must be a whole number.");
      if (form.generate) body.generate_serials = true;
      else {
        const serials = parseSerials(form.serials);
        if (serials.length !== accepted) errors.push(`${accepted} accepted need ${accepted} serial number${accepted === 1 ? "" : "s"}; ${serials.length} entered.`);
        body.serials = serials;
      }
    } else if (produces.mode === "LOT" && String(form.lots || "").trim()) {
      const lots = parseLots(form.lots);
      const total = lots.reduce((s, l) => s + (Number.isFinite(l.quantity) ? l.quantity : 0), 0);
      if (lots.some((l) => !l.lot_number || !(l.quantity > 0))) errors.push("Each lot needs a number and a quantity, like PAL-1=40.");
      else if (Math.abs(total - accepted) > 1e-9) errors.push(`The lots add up to ${total}, but ${accepted} were accepted.`);
      body.lots = lots;
    }
  }
  if (form.complete) {
    body.complete = true;
    const short = String(form.short_reason || "").trim();
    const balance = item?.balance || {};
    const left = Number(balance.available || 0) - accepted - rejected;
    if (left > 1e-9) {
      if (short.length < 3) errors.push(`${left} will not be accounted for: say why you are closing the operation short.`);
      body.short_close_reason = short;
    }
  }
  const missing = form.complete ? unmeasured(item) : [];
  if (missing.length) errors.push(`Measure ${missing.join(", ")} before completing the operation.`);
  if (item?.activity_kind?.requires_buyoff) {
    if (!form.password) errors.push("This work is signed off at the end: enter your password.");
    body.password = form.password;
  }
  if (String(form.notes || "").trim()) body.notes = String(form.notes).trim();
  return errors.length ? { errors } : { body };
}

/** A datetime-local value (the operator's own clock) as an instant with a zone. */
export function localToIso(value) {
  const t = Date.parse(value);
  return Number.isFinite(t) ? new Date(t).toISOString() : "";
}

/** The body of a manual entry, or what to fix. */
export function buildManualBody(form, item) {
  const errors = [];
  const started = localToIso(form.started_at);
  const ended = localToIso(form.ended_at);
  if (!started || !ended) errors.push("Enter when the work started and when it ended.");
  else if (Date.parse(ended) <= Date.parse(started)) errors.push("It must end after it started.");
  else if (Date.parse(ended) > Date.now() + 60000) errors.push("It cannot end in the future.");
  else if (Date.parse(ended) - Date.parse(started) > 24 * 3600 * 1000) errors.push("At most 24 hours in one entry; enter longer work as several.");
  if (String(form.entry_reason || "").trim().length < 3) errors.push("Say why the times were not recorded as they happened.");
  const end = buildEndBody(form, item);
  if (end.errors) errors.push(...end.errors);
  if (errors.length) return { errors };
  return { body: { ...end.body, started_at: started, ended_at: ended, entry_reason: String(form.entry_reason).trim() } };
}

/** Where a measurement falls against its limits, for the colour and wording next to the input. */
export function judge(characteristic, value) {
  if (value === "" || value === null || value === undefined || !Number.isFinite(Number(value))) return null;
  const n = Number(value);
  return n >= characteristic.min && n <= characteristic.max ? "ok" : "out";
}

/** How much of a material the BOM says the rest of this operation needs: per unit times what is still to make (the whole order when the balance is not known). */
export function suggestedQuantity(item, material) {
  const m = (item?.raw_material || []).find((x) => x.item === material);
  if (!m) return null;
  const left = Number(item?.balance?.available ?? item?.quantity);
  const q = Number(m.per_unit) * (Number.isFinite(left) ? left : 0);
  return q > 0 ? Math.round(q * 1000) / 1000 : null;
}

/** The first step still not done that holds the ones after it (steps are done in order once one is marked not done). */
export function heldStep(steps) {
  return (steps || []).find((s) => s.not_done && !s.done) || null;
}

/** The raw material of an operation as options for what to record: the items it consumes. */
export function materialItems(item) {
  return [...new Set((item?.raw_material || []).map((m) => m.item))];
}
