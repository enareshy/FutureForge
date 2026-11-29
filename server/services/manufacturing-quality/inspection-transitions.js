// Status-transition governance for quality inspections (INC-21, stage 1).
//
// Like transitions.js (INC-20) this module is PURE: from values the caller has already loaded it decides whether a
// transition is allowed and what it changes. It never reads identity or timestamps from the request input, never
// touches the database and never throws anything but `QualityRefusal`. Identity (`actorId`) and time (`now`) come
// from `facts`, which only the service layer supplies from the authenticated session and the server clock.
//
// It reuses the INC-20 building blocks (refusal type, version and reason rules, permission names) and adds the
// inspection-specific rules. Nothing in transitions.js is changed.
//
// Lifecycle (statuses are the existing six; no new status):
//   PLANNED -> IN_PROGRESS -> PASSED | FAILED
//   PLANNED | IN_PROGRESS -> CANCELLED | WAIVED            (governed: execute + meaningful reason)
//   PASSED | FAILED -> IN_PROGRESS                         (governed reopen for correction)
//   WAIVED, CANCELLED have no exit. FAILED cannot be waived.
import { INSPECTION_STATUSES } from "./constants.js";
import { GOVERNED, ROUTINE, QualityRefusal, REFUSAL, isMeaningfulReason, normalizeReason, normalizeVersion } from "./transitions.js";

/** Refusal reasons specific to inspections (the shared ones stay in REFUSAL). */
export const INSPECTION_REFUSAL = Object.freeze({
  INITIAL_STATE: "initial_state",
  RESULTS_INCOMPLETE: "results_incomplete",
  RESULTS_INCONSISTENT: "results_inconsistent",
  INVALID_INPUT: "invalid_input",
  ACTOR_REQUIRED: "actor_required",
});

/** Initial status on creation (approved decision 3). */
export const INSPECTION_INITIAL_STATUS = "PLANNED";
/** Statuses holding a recorded result; they can only be reopened. */
export const INSPECTION_RESULT_STATUSES = Object.freeze(["PASSED", "FAILED"]);
/** Statuses with no exit at all. */
export const INSPECTION_NO_EXIT_STATUSES = Object.freeze(["WAIVED", "CANCELLED"]);
/** Request fields the server owns and the planner never reads (the service strips them). */
export const INSPECTION_SERVER_FIELDS = Object.freeze(["status", "performed_by", "performed_at", "version", "created_by", "updated_by", "organization_id", "tenant_id"]);

// `results`: "none" | "pass" | "fail" - which completion rule applies. `reason`: "none" | "required".
export const INSPECTION_TRANSITIONS = Object.freeze({
  start: { from: ["PLANNED"], to: "IN_PROGRESS", permission: ROUTINE, reason: "none", results: "none" },
  pass: { from: ["IN_PROGRESS"], to: "PASSED", permission: ROUTINE, reason: "none", results: "pass" },
  fail: { from: ["IN_PROGRESS"], to: "FAILED", permission: ROUTINE, reason: "none", results: "fail" },
  cancel: { from: ["PLANNED", "IN_PROGRESS"], to: "CANCELLED", permission: GOVERNED, reason: "required", results: "none" },
  waive: { from: ["PLANNED", "IN_PROGRESS"], to: "WAIVED", permission: GOVERNED, reason: "required", results: "none" },
  reopen: { from: ["PASSED", "FAILED"], to: "IN_PROGRESS", permission: GOVERNED, reason: "required", results: "none", reopen: true },
});

const refuse = (status, message, reason, details) => new QualityRefusal(status, message, reason, details);
const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function requireObject(value, label) {
  if (value === undefined || value === null) return {};
  if (!isPlainObject(value)) throw refuse(400, `The ${label} must be an object`, INSPECTION_REFUSAL.INVALID_INPUT, { field: label });
  return value;
}

/** A count as a non-negative safe integer, from a number or a digit string. `undefined`/`null` mean "not supplied". */
function parseCount(raw, field) {
  if (raw === undefined || raw === null) return null;
  const n = typeof raw === "number" ? raw : typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  if (!Number.isSafeInteger(n) || n < 0) {
    throw refuse(400, `${field} must be a whole number of zero or more`, INSPECTION_REFUSAL.INVALID_INPUT, { field });
  }
  return n;
}

function checkConsistent({ sample, passed, failed }, { requireSample }) {
  if (sample !== null && sample < 1 && requireSample) {
    throw refuse(400, "The sample size must be at least 1", INSPECTION_REFUSAL.RESULTS_INCONSISTENT, { field: "sample_size" });
  }
  if ((passed ?? 0) + (failed ?? 0) > (sample ?? 0)) {
    throw refuse(400, "Passed plus failed cannot exceed the sample size", INSPECTION_REFUSAL.RESULTS_INCONSISTENT, { sample_size: sample, passed_count: passed, failed_count: failed });
  }
}

/**
 * Plans the creation of an inspection. Creation always yields PLANNED; any other requested status is refused.
 * Identity and time fields in the input are never used (listed in `ignored` so the service can strip them).
 * @param {object} p.input  the request body
 * @returns {{status:string, counts:{sample_size:?number,passed_count:?number,failed_count:?number}, ignored:string[]}}
 */
export function planInspectionCreation({ input } = {}) {
  const body = requireObject(input, "input");
  if (body.status !== undefined && body.status !== null && body.status !== "") {
    const requested = typeof body.status === "string" ? body.status.trim().toUpperCase() : null;
    if (requested !== INSPECTION_INITIAL_STATUS) {
      throw refuse(400, `An inspection is created as ${INSPECTION_INITIAL_STATUS}; use a status change to move it on`, INSPECTION_REFUSAL.INITIAL_STATE, { allowed: [INSPECTION_INITIAL_STATUS] });
    }
  }
  const counts = {
    sample_size: parseCount(body.sample_size, "sample_size"),
    passed_count: parseCount(body.passed_count, "passed_count"),
    failed_count: parseCount(body.failed_count, "failed_count"),
  };
  checkConsistent({ sample: counts.sample_size, passed: counts.passed_count, failed: counts.failed_count }, { requireSample: false });
  const ignored = INSPECTION_SERVER_FIELDS.filter((f) => Object.hasOwn(body, f) && f !== "status");
  return { status: INSPECTION_INITIAL_STATUS, counts, ignored };
}

/** Resolves the sample counts from what the caller supplied, falling back to the stored values. */
function resolveCounts(row, input) {
  const pick = (key) => {
    const supplied = parseCount(input[key], key);
    return supplied !== null ? supplied : parseCount(row[key], key);
  };
  return { sample: pick("sample_size"), passed: pick("passed_count"), failed: pick("failed_count") };
}

function planResults(kind, row, input) {
  const { sample, passed, failed } = resolveCounts(row, input);
  if (sample === null || passed === null || failed === null) {
    throw refuse(400, "The sample size, passed count and failed count are required to complete an inspection", INSPECTION_REFUSAL.RESULTS_INCOMPLETE, { fields: ["sample_size", "passed_count", "failed_count"] });
  }
  checkConsistent({ sample, passed, failed }, { requireSample: true });
  const detail = { sample_size: sample, passed_count: passed, failed_count: failed };
  if (kind === "pass") {
    if (failed !== 0) {
      throw refuse(400, "An inspection with failed items cannot pass", INSPECTION_REFUSAL.RESULTS_INCONSISTENT, { failed_count: failed });
    }
    if (passed + failed !== sample) {
      throw refuse(400, "Passed plus failed must equal the sample size for an inspection to pass", INSPECTION_REFUSAL.RESULTS_INCONSISTENT, { sample_size: sample, passed_count: passed, failed_count: failed });
    }
  } else {
    if (input.finding_note !== undefined && input.finding_note !== null && typeof input.finding_note !== "string") {
      throw refuse(400, "The finding note must be text", INSPECTION_REFUSAL.INVALID_INPUT, { field: "finding_note" });
    }
    const note = (input.finding_note ?? "").trim();
    if (failed < 1 && !isMeaningfulReason(note)) {
      throw refuse(400, "A failed inspection needs a failed count of at least 1 or a meaningful finding note", INSPECTION_REFUSAL.RESULTS_INCOMPLETE, { fields: ["failed_count", "finding_note"] });
    }
    if (note) detail.finding_note = note;
  }
  return { sample, passed, failed, detail };
}

/**
 * Plans a transition of an inspection.
 * @param {object} p.row     the persisted row (status, sample_size, passed_count, failed_count, performed_by, performed_at, version)
 * @param {string} p.action  name from INSPECTION_TRANSITIONS
 * @param {object} p.input   { version, reason, sample_size, passed_count, failed_count, finding_note } - nothing else is read
 * @param {object} p.facts   { actorId, now } supplied by the service from the session and the server clock
 * @returns {{action,from,to,permission,reason,version,patch,reopen,detail}}
 */
export function planInspectionTransition({ row, action, input, facts } = {}) {
  const body = requireObject(input, "input");
  const known = requireObject(facts, "facts");
  if (!isPlainObject(row) || typeof row.status !== "string" || !INSPECTION_STATUSES.includes(row.status)) {
    throw refuse(409, "This inspection has an unrecognised status", REFUSAL.INVALID_STATE, { current: isPlainObject(row) ? String(row.status) : null });
  }
  const model = typeof action === "string" && Object.hasOwn(INSPECTION_TRANSITIONS, action) ? INSPECTION_TRANSITIONS[action] : null;
  if (!model) throw refuse(400, "Unknown inspection action", REFUSAL.UNKNOWN_ACTION, { allowed: Object.keys(INSPECTION_TRANSITIONS) });
  if (!model.from.includes(row.status)) {
    if (action === "waive" && row.status === "FAILED") {
      throw refuse(409, "A failed inspection cannot be waived; reopen it to retest, or handle the failure through a quality issue", REFUSAL.INVALID_STATE, { current: row.status, action });
    }
    throw refuse(409, `This inspection is ${row.status}; "${action}" is not possible from there`, REFUSAL.INVALID_STATE, { current: row.status, action });
  }
  const version = normalizeVersion(body.version);
  const reason = normalizeReason(body.reason, { required: model.reason === "required" });
  const patch = { status: model.to };
  const detail = {};

  if (action === "start") {
    if (!Number.isSafeInteger(known.actorId) || known.actorId < 1) {
      throw refuse(500, "The acting user is required to start an inspection", INSPECTION_REFUSAL.ACTOR_REQUIRED, null);
    }
    Object.assign(patch, { performed_by: known.actorId, performed_at: null });
  }
  if (model.results === "pass" || model.results === "fail") {
    if (typeof known.now !== "string" || !known.now) {
      throw refuse(500, "The server time is required to complete an inspection", INSPECTION_REFUSAL.ACTOR_REQUIRED, null);
    }
    const r = planResults(model.results, row, body);
    Object.assign(patch, { sample_size: r.sample, passed_count: r.passed, failed_count: r.failed, performed_at: known.now });
    if (row.performed_by == null && Number.isSafeInteger(known.actorId) && known.actorId > 0) patch.performed_by = known.actorId;
    Object.assign(detail, r.detail);
  }
  if (model.reopen) {
    // The result being corrected is preserved in the history row; the counts stay in place for correction.
    detail.previous = {
      status: row.status,
      sample_size: row.sample_size ?? null,
      passed_count: row.passed_count ?? null,
      failed_count: row.failed_count ?? null,
      performed_by: row.performed_by ?? null,
      performed_at: row.performed_at ?? null,
    };
    patch.performed_at = null;
  }
  return { action, from: row.status, to: model.to, permission: model.permission, reason, version, patch, reopen: !!model.reopen, detail };
}

/**
 * The actions the caller could attempt on this inspection, given its state and the caller's permissions.
 * Guidance only; the service enforces independently. Governed actions are not listed without `execute`.
 */
export function allowedInspectionTransitions(record, { canUpdate = false, canExecute = false } = {}) {
  const out = [];
  if (!isPlainObject(record)) return out;
  for (const [name, model] of Object.entries(INSPECTION_TRANSITIONS)) {
    if (!model.from.includes(record.status)) continue;
    if (!(model.permission === GOVERNED ? canExecute : canUpdate)) continue;
    out.push({
      action: name,
      to: model.to,
      permission: model.permission,
      requires_reason: model.reason === "required",
      requires_results: model.results !== "none",
    });
  }
  return out;
}
