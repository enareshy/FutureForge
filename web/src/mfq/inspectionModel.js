// Presentation helpers for the inspection screens (INC-21 stage 6).
//
// This is NOT the lifecycle authority. The server's planner decides whether a transition is allowed, what it needs and
// what it changes. The helpers here only (1) name the actions the approved lifecycle offers per status, as a fallback
// for records that do not carry the server's own `allowed_transitions`, (2) say which fields the edit form should
// enable, and (3) give early hints for counts and reasons using the same published rules, so a user sees a mistake
// before submitting. Every one of these is re-checked by the server, whose answer always wins.

export const MIN_REASON = 10;
export const MAX_TEXT = { title: 300, requirement_text: 4000, characteristic_ref: 120, reason: 2000 };

// What each action is called on screen and what it collects. `governed` actions need a reason and a confirmation.
export const ACTION_INFO = Object.freeze({
  start: { label: "Start inspection", results: null, governed: false },
  pass: { label: "Record pass", results: "pass", governed: false },
  fail: { label: "Record fail", results: "fail", governed: false },
  cancel: { label: "Cancel inspection", results: null, governed: true },
  waive: { label: "Waive inspection", results: null, governed: true },
  reopen: { label: "Reopen for correction", results: null, governed: true },
});

// The approved lifecycle, per status (used only when the record has no server-provided list).
export const STATUS_ACTIONS = Object.freeze({
  PLANNED: ["start", "cancel", "waive"],
  IN_PROGRESS: ["pass", "fail", "cancel", "waive"],
  PASSED: ["reopen"],
  FAILED: ["reopen"],
  WAIVED: [],
  CANCELLED: [],
});

/**
 * The actions to offer for a record. When the server supplied `allowed_transitions` (the transition response does) that
 * list is used as is: it already reflects the caller's permission. Otherwise the status table is used and permission is
 * only known when the user submits.
 * @returns {{actions:Array, source:"server"|"status"}}
 */
export function offeredActions(record) {
  if (!record) return { actions: [], source: "status" };
  const fromServer = Array.isArray(record.allowed_transitions);
  const names = fromServer ? record.allowed_transitions.map((t) => t.action) : STATUS_ACTIONS[record.status] || [];
  const actions = names.map((name) => ({ action: name, ...(ACTION_INFO[name] || { label: name, results: null, governed: true }) }));
  return { actions, source: fromServer ? "server" : "status" };
}

// Fields the edit form enables per status (Stage 3 rules). Other statuses are read-only.
export const EDITABLE_FIELDS = Object.freeze({
  PLANNED: ["inspection_type", "title", "requirement_text", "characteristic_ref", "product_object_id", "quality_issue_id", "sample_size", "passed_count", "failed_count"],
  IN_PROGRESS: ["title", "requirement_text", "quality_issue_id", "sample_size", "passed_count", "failed_count"],
});
export const isEditableStatus = (status) => Object.hasOwn(EDITABLE_FIELDS, status);
export const fieldEditable = (status, field) => (EDITABLE_FIELDS[status] || []).includes(field);

export function isMeaningfulText(text) {
  const t = (text ?? "").trim();
  return t.length >= MIN_REASON && /[\p{L}\p{N}]/u.test(t);
}

/** A count typed in a form: "" is not supplied (null); anything but a whole number of zero or more is invalid (NaN). */
export function parseCount(raw) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (s === "") return null;
  return /^\d+$/.test(s) && Number.isSafeInteger(Number(s)) ? Number(s) : NaN;
}

/**
 * Early hints for sample counts (create and routine edit). Returns a list of messages, empty when fine.
 * Same rule as the server: whole numbers, and passed + failed cannot exceed the sample size.
 */
export function validateCounts({ sample_size, passed_count, failed_count }) {
  const problems = [];
  const sample = parseCount(sample_size);
  const passed = parseCount(passed_count);
  const failed = parseCount(failed_count);
  for (const [label, value] of [["Sample size", sample], ["Passed count", passed], ["Failed count", failed]]) {
    if (Number.isNaN(value)) problems.push(`${label} must be a whole number of zero or more.`);
  }
  if (problems.length) return problems;
  if ((passed ?? 0) + (failed ?? 0) > (sample ?? 0)) problems.push("Passed plus failed cannot exceed the sample size.");
  return problems;
}

/**
 * Early hints for recording a result. `kind` is "pass" or "fail".
 * Pass: all three counts, a sample of at least 1, no failures, and passed + failed equal to the sample.
 * Fail: all three counts, and either a failed count of at least 1 or a meaningful finding note.
 */
export function validateResult(kind, { sample_size, passed_count, failed_count, finding_note }) {
  const problems = [];
  const sample = parseCount(sample_size);
  const passed = parseCount(passed_count);
  const failed = parseCount(failed_count);
  if ([sample, passed, failed].some((v) => v === null || Number.isNaN(v))) {
    return ["Enter the sample size, passed count and failed count as whole numbers."];
  }
  if (sample < 1) problems.push("The sample size must be at least 1.");
  if (passed + failed > sample) problems.push("Passed plus failed cannot exceed the sample size.");
  if (kind === "pass") {
    if (failed !== 0) problems.push("An inspection with failed items cannot pass.");
    else if (passed + failed !== sample) problems.push("Passed plus failed must equal the sample size for an inspection to pass.");
  } else if (failed < 1 && !isMeaningfulText(finding_note)) {
    problems.push(`A failed inspection needs a failed count of at least 1 or a finding note of at least ${MIN_REASON} characters.`);
  }
  return problems;
}

/** The body fields a result dialog sends: only what the server reads. */
export function resultBody(values) {
  const body = { sample_size: parseCount(values.sample_size), passed_count: parseCount(values.passed_count), failed_count: parseCount(values.failed_count) };
  const note = (values.finding_note ?? "").trim();
  if (note) body.finding_note = note;
  return body;
}
