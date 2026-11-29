// Status-transition governance for quality issues and corrective actions (INC-20).
//
// This module is PURE: it decides, from values the caller has already loaded, whether a transition is allowed and
// what it changes. It never reads the request body for identity, never touches the database and never throws
// anything but `QualityRefusal`. The synchronous and asynchronous service paths, the legacy PUT routes and the
// `allowed_transitions` guidance all use this one definition, so they cannot drift apart.
//
// A refusal carries a machine `reason` (used in the denied audit event) and a stable HTTP status. Refusals never
// contain another person's identity or the content of a record.
import { HttpError } from "../../validation.js";
import { ISSUE_DISPOSITIONS } from "./constants.js";

export const REASON_MIN = 10;
export const REASON_MAX = 2000;

/** True for a reason that says something: at least REASON_MIN characters and at least one letter or digit. */
export function isMeaningfulReason(text) {
  return typeof text === "string" && text.trim().length >= REASON_MIN && /[\p{L}\p{N}]/u.test(text);
}
export const GOVERNED = "execute"; // closing, reopening, cancelling, verifying
export const ROUTINE = "update"; // everything else

export class QualityRefusal extends HttpError {
  constructor(status, message, reason, details = null) {
    super(status, message, { code: `QUALITY_${String(reason).toUpperCase()}`, reason, ...(details || {}) });
    this.reason = reason;
  }
}

export const REFUSAL = Object.freeze({
  UNKNOWN_ACTION: "unknown_action",
  INVALID_STATE: "invalid_state",
  VERSION_REQUIRED: "version_required",
  REASON_REQUIRED: "reason_required",
  DISPOSITION_REQUIRED: "disposition_required",
  EFFECTIVENESS_REQUIRED: "effectiveness_required",
  INVESTIGATION_REQUIRED: "investigation_required",
  ACTIONS_UNFINISHED: "actions_unfinished",
  ACTION_REQUIRED: "action_required",
  OWNER_REQUIRED: "owner_required",
  OWNER_INELIGIBLE: "owner_ineligible",
  SEPARATION_OF_DUTIES: "separation_of_duties",
  SEPARATION_UNVERIFIABLE: "separation_unverifiable",
  IMMUTABLE: "immutable",
  PERMISSION: "permission",
});

const HIGH = new Set(["HIGH", "CRITICAL"]);
const LOW = new Set(["LOW", "MEDIUM"]);

// ── Declarative models ──────────────────────────────────────────────────────────────────────────
// `from` lists the statuses an action may start in; `to` is the resulting status. `permission` is the existing
// permission the caller needs on the object's resource. `reason`: "none" | "required" | "severity" (required for
// HIGH and CRITICAL issues only).

export const ISSUE_TRANSITIONS = Object.freeze({
  start_investigation: { from: ["OPEN"], to: "INVESTIGATING", permission: ROUTINE, reason: "none" },
  contain: { from: ["OPEN", "INVESTIGATING"], to: "CONTAINED", permission: ROUTINE, reason: "none" },
  resume_investigation: { from: ["CONTAINED"], to: "INVESTIGATING", permission: ROUTINE, reason: "required" },
  resolve: { from: ["OPEN", "INVESTIGATING", "CONTAINED"], to: "RESOLVED", permission: ROUTINE, reason: "none", needsDisposition: true },
  close: { from: ["RESOLVED"], to: "CLOSED", permission: GOVERNED, reason: "severity", needsLinkedActionsFinished: true, independent: "resolver" },
  reopen: { from: ["RESOLVED", "CLOSED"], to: "INVESTIGATING", permission: GOVERNED, reason: "required", reopen: true },
  cancel: { from: ["OPEN", "INVESTIGATING", "CONTAINED"], to: "CANCELLED", permission: GOVERNED, reason: "required" },
});

export const ACTION_TRANSITIONS = Object.freeze({
  start: { from: ["OPEN"], to: "IN_PROGRESS", permission: ROUTINE, reason: "none", needsOwner: true },
  implement: { from: ["IN_PROGRESS"], to: "IMPLEMENTED", permission: ROUTINE, reason: "none" },
  return_to_work: { from: ["IMPLEMENTED"], to: "IN_PROGRESS", permission: ROUTINE, reason: "required", needsOwner: true },
  verify: { from: ["IMPLEMENTED"], to: "VERIFIED", permission: GOVERNED, reason: "none", needsEffectiveness: true, independent: "implementer" },
  close: { from: ["VERIFIED"], to: "CLOSED", permission: GOVERNED, reason: "none" },
  reopen: { from: ["VERIFIED", "CLOSED"], to: "IN_PROGRESS", permission: GOVERNED, reason: "required", reopen: true, needsOwner: true },
  cancel: { from: ["OPEN", "IN_PROGRESS"], to: "CANCELLED", permission: GOVERNED, reason: "required" },
});

export const ISSUE_TERMINAL = Object.freeze(["CANCELLED"]);
export const ACTION_TERMINAL = Object.freeze(["CANCELLED"]);
export const ISSUE_FINISHED_ACTIONS = Object.freeze(["VERIFIED", "CLOSED", "CANCELLED"]);
export const ISSUE_ACTIVE = Object.freeze(["OPEN", "INVESTIGATING", "CONTAINED"]);
export const ACTION_OPEN = Object.freeze(["OPEN", "IN_PROGRESS"]);
/** Initial status on creation (D8). */
export const INITIAL_STATUS = Object.freeze({ issue: "OPEN", action: "OPEN" });

// Legacy PUT carries a target status, not an action name. The (from -> to) pair identifies the action uniquely.
export function actionForIssueMove(from, to) {
  if (from === to) return null;
  const match = Object.entries(ISSUE_TRANSITIONS).filter(([, t]) => t.to === to && t.from.includes(from));
  return match.length === 1 ? match[0][0] : null;
}

export function actionForActionMove(from, to, effectiveness = "") {
  if (from === to) return null;
  // Verifying as NOT_EFFECTIVE sends the action back to work; the caller still names VERIFIED.
  const target = to === "VERIFIED" && effectiveness === "NOT_EFFECTIVE" ? "VERIFIED" : to;
  const match = Object.entries(ACTION_TRANSITIONS).filter(([, t]) => t.to === target && t.from.includes(from));
  return match.length === 1 ? match[0][0] : null;
}

// ── Validation helpers ──────────────────────────────────────────────────────────────────────────

export function normalizeVersion(raw) {
  const n = Number(raw);
  if (raw === undefined || raw === null || raw === "" || !Number.isInteger(n) || n < 1) {
    throw new QualityRefusal(400, "The current version is required to change a status", REFUSAL.VERSION_REQUIRED, { field: "version" });
  }
  return n;
}

export function normalizeReason(raw, { required, label = "reason" }) {
  if (raw !== undefined && raw !== null && typeof raw !== "string") {
    throw new QualityRefusal(400, `The ${label} must be text`, REFUSAL.REASON_REQUIRED, { field: "reason" });
  }
  const text = (raw ?? "").trim();
  if (text.length > REASON_MAX) {
    throw new QualityRefusal(400, `The ${label} must be at most ${REASON_MAX} characters`, REFUSAL.REASON_REQUIRED, { field: "reason", max: REASON_MAX });
  }
  if (required && !isMeaningfulReason(text)) {
    throw new QualityRefusal(400, `A meaningful ${label} is required for this change`, REFUSAL.REASON_REQUIRED, { field: "reason" });
  }
  return text;
}

const refuse = (status, message, reason, details) => new QualityRefusal(status, message, reason, details);

function checkState(model, name, current, kind) {
  if (!model) throw refuse(400, `Unknown ${kind} action`, REFUSAL.UNKNOWN_ACTION, { allowed: [] });
  if (!model.from.includes(current)) {
    throw refuse(409, `This ${kind} is ${current}; "${name}" is not possible from there`, REFUSAL.INVALID_STATE, { current, action: name });
  }
}

function reasonRequired(model, severity) {
  return model.reason === "required" || (model.reason === "severity" && HIGH.has(severity));
}

// ── Planners ────────────────────────────────────────────────────────────────────────────────────

/**
 * Plans a transition of a quality issue.
 * @param {object} p
 * @param {object} p.issue            the persisted row (status, severity, disposition, version)
 * @param {string} p.action           name from ISSUE_TRANSITIONS
 * @param {object} p.input            { version, reason, disposition }
 * @param {object} p.facts            { actorId, linkedActions:[{status}], resolverUserId, separationOfDuties }
 */
export function planIssueTransition({ issue, action, input = {}, facts = {} }) {
  const model = ISSUE_TRANSITIONS[action];
  checkState(model, action, issue.status, "issue");
  const version = normalizeVersion(input.version);
  // D2: HIGH and CRITICAL issues must be investigated before they are resolved.
  if (action === "resolve" && issue.status === "OPEN" && !LOW.has(issue.severity)) {
    throw refuse(409, `A ${issue.severity} issue must be investigated before it can be resolved`, REFUSAL.INVESTIGATION_REQUIRED, { severity: issue.severity });
  }
  const reason = normalizeReason(input.reason, { required: reasonRequired(model, issue.severity), label: action === "close" ? "closure comment" : "reason" });
  const patch = { status: model.to };
  if (model.needsDisposition) {
    const supplied = input.disposition === undefined ? issue.disposition || "" : String(input.disposition ?? "").trim().toUpperCase();
    if (!supplied || !ISSUE_DISPOSITIONS.includes(supplied)) {
      throw refuse(400, "A resolved issue requires a disposition", REFUSAL.DISPOSITION_REQUIRED, { allowed: ISSUE_DISPOSITIONS.filter(Boolean) });
    }
    patch.disposition = supplied;
  }
  if (model.needsLinkedActionsFinished) {
    const linked = facts.linkedActions || [];
    const unfinished = linked.filter((a) => !ISSUE_FINISHED_ACTIONS.includes(a.status));
    if (unfinished.length) {
      throw refuse(409, `${unfinished.length} linked corrective action(s) are not finished`, REFUSAL.ACTIONS_UNFINISHED, { unfinished: unfinished.length });
    }
    if (HIGH.has(issue.severity) && !linked.some((a) => a.status !== "CANCELLED")) {
      throw refuse(409, `A ${issue.severity} issue needs at least one corrective action before it can be closed`, REFUSAL.ACTION_REQUIRED, { severity: issue.severity });
    }
  }
  if (model.independent === "resolver" && facts.separationOfDuties !== false) {
    // Fail closed: when nobody on record resolved the issue (it predates the status history and no event names
    // the actor), separation of duties cannot be shown to hold, so the close is refused rather than waved through.
    if (facts.resolverUserId == null) {
      throw refuse(409, "Who resolved this issue is not on record, so separation of duties cannot be checked. Reopen and resolve it again, or ask an administrator to switch the rule off for this tenant", REFUSAL.SEPARATION_UNVERIFIABLE, { rule: "closer_differs_from_resolver" });
    }
    if (Number(facts.resolverUserId) === Number(facts.actorId)) {
      throw refuse(403, "The person who resolved this issue cannot also close it", REFUSAL.SEPARATION_OF_DUTIES, { rule: "closer_differs_from_resolver" });
    }
  }
  return { action, from: issue.status, to: model.to, permission: model.permission, reason, version, patch, reopen: !!model.reopen, detail: {} };
}

/**
 * Plans a transition of a corrective action.
 * @param {object} p.action_  the persisted row
 * @param {object} p.input    { version, reason, effectiveness }
 * @param {object} p.facts    { actorId, ownerEligible, implementerUserId, separationOfDuties }
 */
export function planActionTransition({ row, action, input = {}, facts = {} }) {
  const model = ACTION_TRANSITIONS[action];
  checkState(model, action, row.status, "corrective action");
  const version = normalizeVersion(input.version);
  const reason = normalizeReason(input.reason, { required: reasonRequired(model, null) });
  let to = model.to;
  const patch = {};
  const detail = {};
  if (model.needsOwner) {
    if (row.owner_user_id == null) throw refuse(409, "An owner is required before this action can be worked", REFUSAL.OWNER_REQUIRED, null);
    if (!facts.ownerEligible) throw refuse(409, "The owner is not an active user of this organization", REFUSAL.OWNER_INELIGIBLE, null);
  }
  const now = facts.now;
  if (action === "implement") {
    Object.assign(patch, { implemented_at: now, effectiveness: "", verified_at: null, verified_by: null });
  }
  if (action === "verify") {
    const effectiveness = String(input.effectiveness ?? "").trim().toUpperCase();
    if (effectiveness !== "EFFECTIVE" && effectiveness !== "NOT_EFFECTIVE") {
      throw refuse(400, "Verification needs an effectiveness of EFFECTIVE or NOT_EFFECTIVE", REFUSAL.EFFECTIVENESS_REQUIRED, { allowed: ["EFFECTIVE", "NOT_EFFECTIVE"] });
    }
    if (facts.separationOfDuties !== false) {
      if (facts.implementerUserId == null) {
        throw refuse(409, "Who implemented this action is not on record, so separation of duties cannot be checked. Return it to work and implement it again, or ask an administrator to switch the rule off for this tenant", REFUSAL.SEPARATION_UNVERIFIABLE, { rule: "verifier_differs_from_implementer" });
      }
      if (Number(facts.implementerUserId) === Number(facts.actorId)) {
        throw refuse(403, "The person who implemented this action cannot also verify it", REFUSAL.SEPARATION_OF_DUTIES, { rule: "verifier_differs_from_implementer" });
      }
    }
    detail.effectiveness = effectiveness;
    Object.assign(patch, { effectiveness, verified_at: now, verified_by: facts.actorId });
    if (effectiveness === "NOT_EFFECTIVE") {
      // D10: a failed verification sends the action back to work; the result and who recorded it are kept.
      if (!isMeaningfulReason(reason)) {
        throw refuse(400, "A meaningful reason is required when verification finds the action not effective", REFUSAL.REASON_REQUIRED, { field: "reason" });
      }
      if (row.owner_user_id == null) throw refuse(409, "An owner is required before this action can be worked", REFUSAL.OWNER_REQUIRED, null);
      if (!facts.ownerEligible) throw refuse(409, "The owner is not an active user of this organization", REFUSAL.OWNER_INELIGIBLE, null);
      to = "IN_PROGRESS";
    }
  }
  patch.status = to;
  const recorded = action === "verify" && detail.effectiveness === "NOT_EFFECTIVE" ? "verify_not_effective" : action;
  return { action: recorded, requested: action, from: row.status, to, permission: model.permission, reason, version, patch, reopen: !!model.reopen, detail };
}

// ── Allowed transitions (guidance for the UI; the services enforce independently) ──────────────

/**
 * The actions the caller could attempt on this record, given its state and the caller's permissions. Nothing the
 * caller lacks permission for is listed (governed actions are not shown to users without `execute`).
 */
export function allowedTransitions(kind, record, { canUpdate = false, canExecute = false } = {}) {
  const models = kind === "issue" ? ISSUE_TRANSITIONS : ACTION_TRANSITIONS;
  const out = [];
  for (const [name, model] of Object.entries(models)) {
    if (!model.from.includes(record.status)) continue;
    const allowed = model.permission === GOVERNED ? canExecute : canUpdate;
    if (!allowed) continue;
    if (kind === "issue" && name === "resolve" && record.status === "OPEN" && !LOW.has(record.severity)) continue; // D2
    const entry = {
      action: name,
      to: model.to,
      permission: model.permission,
      requires_reason: reasonRequired(model, record.severity),
      requires_disposition: !!model.needsDisposition,
      requires_effectiveness: !!model.needsEffectiveness,
    };
    if (model.needsOwner && record.owner_user_id == null) entry.blocked_reason = "An owner must be assigned first";
    out.push(entry);
  }
  return out;
}
