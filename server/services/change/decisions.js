// Change Board (CCB) decision rules, shared by the synchronous and asynchronous service paths so they cannot
// drift apart. Pure functions: nothing here reads the database or the request beyond the values passed in.
//
// Before this module a decision was "APPROVED, or else REJECTED": a missing, mistyped or unsupported value
// silently rejected the change. Now:
//   * the decision must be one of an explicit set for the object kind, otherwise HTTP 400 and nothing changes;
//   * a rejection (and, for orders, a return to draft) must carry a meaningful reason;
//   * the person who requested a change cannot decide it. There is no administrator exception.
//
// Supported decisions
//   Change request (ECR)  APPROVED, REJECTED          (RETURNED is refused: the ECR lifecycle has no way back to DRAFT)
//   Change order (ECO)    APPROVED, REJECTED, RETURNED (RETURNED is the existing IN_REVIEW -> DRAFT transition)
import { invalidDecision, decisionReasonRequired, selfDecision } from "./errors.js";

export const REQUEST_DECISIONS = Object.freeze(["APPROVED", "REJECTED"]);
export const ORDER_DECISIONS = Object.freeze(["APPROVED", "REJECTED", "RETURNED"]);
export const REASON_REQUIRED = Object.freeze(["REJECTED", "RETURNED"]);
export const REASON_MIN = 3;
export const REASON_MAX = 2000;

// Order decision -> the lifecycle state it moves the order to, using the existing transition table.
const ORDER_TARGET = Object.freeze({ APPROVED: "APPROVED", REJECTED: "REJECTED", RETURNED: "DRAFT" });
const ORDER_EVENT = Object.freeze({ APPROVED: "ChangeOrderApproved", REJECTED: "ChangeOrderRejected", RETURNED: "ChangeOrderReturned" });

function normalizeDecision(raw, allowed, kind) {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw invalidDecision(`A decision is required: one of ${allowed.join(", ")}`, { allowed });
  }
  const value = raw.trim().toUpperCase();
  if (!allowed.includes(value)) {
    if (kind === "request" && value === "RETURNED") {
      throw invalidDecision("A change request cannot be returned for changes. Approve or reject it", { allowed });
    }
    throw invalidDecision(`Unsupported decision. Use one of ${allowed.join(", ")}`, { allowed });
  }
  return value;
}

/** True for a reason that says something: at least REASON_MIN characters and at least one letter or digit. */
export function isMeaningfulReason(text) {
  return typeof text === "string" && text.trim().length >= REASON_MIN && /[\p{L}\p{N}]/u.test(text);
}

function normalizeReason(raw, decision) {
  if (raw !== undefined && raw !== null && typeof raw !== "string") {
    throw invalidDecision("The reason must be text", { field: "reason" });
  }
  const text = (raw ?? "").trim();
  if (text.length > REASON_MAX) {
    throw invalidDecision(`The reason must be at most ${REASON_MAX} characters`, { field: "reason", max: REASON_MAX });
  }
  if (REASON_REQUIRED.includes(decision) && !isMeaningfulReason(text)) throw decisionReasonRequired(decision);
  return text;
}

/** Validates a CCB decision on a change request. Throws HTTP 400 before anything is read or written. */
export function planRequestDecision(rawDecision, rawReason) {
  const decision = normalizeDecision(rawDecision, REQUEST_DECISIONS, "request");
  return { decision, target: decision, reason: normalizeReason(rawReason, decision) };
}

/** Validates a CCB decision on a change order. Throws HTTP 400 before anything is read or written. */
export function planOrderDecision(rawDecision, rawReason) {
  const decision = normalizeDecision(rawDecision, ORDER_DECISIONS, "order");
  return {
    decision,
    target: ORDER_TARGET[decision],
    eventType: ORDER_EVENT[decision],
    reason: normalizeReason(rawReason, decision),
  };
}

/**
 * Separation of duties. `subjects` are the user ids recorded against the change when it was raised
 * (requested_by, created_by, and for an order the requester of the change request it came from). If the
 * authenticated actor is any of them the decision is refused. There is deliberately no role-based exception.
 * Callers with no actor (seeders, internal jobs) have no identity to compare and are not restricted here;
 * every HTTP route is authenticated.
 * Returns true when the actor is barred.
 */
export function isBarredRequester(actor, subjects = []) {
  if (!actor || actor.id == null) return false;
  const id = Number(actor.id);
  return subjects.some((s) => s != null && Number(s) === id);
}

export function assertNotRequester(actor, subjects) {
  if (isBarredRequester(actor, subjects)) throw selfDecision();
}
