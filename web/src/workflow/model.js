// Customer wording for workflow tasks, approvals and instances, from the statuses the workflow API returns.
// Unknown statuses are shown title-cased rather than guessed at.

const INSTANCE = {
  running: "In progress",
  completed: "Completed",
  failed: "Failed",
  cancelled: "Cancelled",
  paused: "Paused",
  pending: "Not started",
  rejected: "Rejected",
};
const APPROVAL = {
  pending: "Waiting for a decision",
  approved: "Approved",
  rejected: "Rejected",
  changes_requested: "Changes requested",
  request_changes: "Changes requested",
  cancelled: "Cancelled",
  skipped: "Skipped",
};
const TASK = {
  pending: "Not started",
  assigned: "Assigned",
  in_progress: "In progress",
  completed: "Completed",
  cancelled: "Cancelled",
  escalated: "Escalated",
};

export function titleCase(code) {
  return String(code || "").replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());
}

export const instanceStatusText = (s) => INSTANCE[s] || titleCase(s);
export const approvalStatusText = (s) => APPROVAL[s] || titleCase(s);
export const taskStatusText = (s) => TASK[s] || titleCase(s);

/** The decision as the person made it, in words. */
export function decisionText(decision) {
  return { approve: "Approved", approved: "Approved", reject: "Rejected", rejected: "Rejected", request_changes: "Changes requested" }[decision] || titleCase(decision);
}

/**
 * Can this person decide this approval? `mineIds` is the set of approval ids the server returned for
 * scope=mine, which already includes approvals delegated to them. `null` means we couldn't find out:
 * the buttons are then left available and the server remains the judge (it also enforces the
 * self-approval rules and says why in its answer).
 */
export function canDecide(approval, mineIds) {
  if (approval.status !== "pending") return false;
  // The server evaluates the same rules it enforces and says what this person may do; prefer that answer.
  if (typeof approval.can_decide === "boolean" || typeof approval.can_reject === "boolean") {
    return approval.can_decide === true || approval.can_reject === true;
  }
  if (!mineIds) return true;
  return mineIds.has(approval.id);
}

/**
 * Which decisions to offer. Approving can be refused where rejecting or asking for changes is not (a person who
 * started the workflow may not approve it, but may still reject it), so the two are separate. Without the
 * server's flags both follow `canDecide`.
 */
export function offeredDecisions(approval, mineIds) {
  if (approval.status !== "pending") return { approve: false, reject: false };
  if (typeof approval.can_decide === "boolean" || typeof approval.can_reject === "boolean") {
    return { approve: approval.can_decide === true, reject: approval.can_reject === true };
  }
  const allowed = canDecide(approval, mineIds);
  return { approve: allowed, reject: allowed };
}

const REFUSAL_TEXT = {
  self_approval: "You started this workflow, so you cannot approve it. You can still reject it or ask for changes.",
  delegate_is_initiator: "You started this workflow, so you cannot approve it, even on someone else's behalf.",
  delegator_is_initiator: "The person you cover for started this workflow, so you cannot approve it for them.",
};

/** Why approving is not offered, in words; empty when there is nothing specific to say. */
export function approvalRefusalText(approval) {
  return REFUSAL_TEXT[approval.cannot_decide_reason] || "";
}

export function waitingFor(approval) {
  return approval.approver_username ? `Waiting for ${approval.approver_username}` : "Waiting for another approver";
}

const parseUtc = (value) => {
  if (!value) return null;
  const text = String(value).replace(" ", "T");
  const t = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(text) ? text : `${text}Z`);
  return Number.isFinite(t) ? t : null;
};

/** Status of a delegation from its recorded status and dates (the same window the server applies to approvals). */
export function delegationStatus(row, now = Date.now()) {
  if (row.status === "revoked") return { label: "Revoked", tone: "inactive" };
  if (row.status !== "active") return { label: titleCase(row.status), tone: "inactive" };
  const start = parseUtc(row.starts_at);
  const end = parseUtc(row.ends_at);
  if (start !== null && start > now) return { label: "Not started yet", tone: "" };
  if (end !== null && end < now) return { label: "Expired", tone: "inactive" };
  return { label: "Active", tone: "active" };
}
