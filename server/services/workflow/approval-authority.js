// Who may decide a workflow approval - one pure rule set shared by the synchronous and asynchronous decision
// paths, the approval lists and My Work, so they cannot disagree.
//
// Inputs are facts the server has already loaded (the approval row, the authenticated actor, the instance's
// initiator, the workflow's self-approval switch, the delegations between the approver and the actor). Nothing
// here reads the request body for identity, and nothing here consults platform-administrator status: an
// administrator is only ever an approver by being the assigned approver or an active delegate.
import { queryAll, queryOne, nowIso } from "../../db.js";
import { queryAllAsync, queryOneAsync } from "../../db-async.js";
import { safeParse } from "./validation.js";
import { HttpError } from "../../validation.js";

export const DECISIONS = Object.freeze({ APPROVE: "approve", REJECT: "reject", REQUEST_CHANGES: "request_changes" });

// Machine reasons used in the denied audit event and in `cannot_decide_reason`. They never name another user.
export const AUTHORITY_DENIAL = Object.freeze({
  NO_ACTOR: "no_actor",
  CROSS_TENANT: "cross_tenant",
  NOT_PENDING: "not_pending",
  UNASSIGNED: "unassigned",
  NOT_APPROVER: "not_approver",
  SELF_APPROVAL: "self_approval",
  DELEGATE_IS_INITIATOR: "delegate_is_initiator",
  DELEGATOR_IS_INITIATOR: "delegator_is_initiator",
});

export const AUTHORITY_MESSAGE = Object.freeze({
  [AUTHORITY_DENIAL.NO_ACTOR]: "Sign in to decide this approval",
  [AUTHORITY_DENIAL.CROSS_TENANT]: "Approval not found",
  [AUTHORITY_DENIAL.NOT_PENDING]: "This approval has already been decided",
  [AUTHORITY_DENIAL.UNASSIGNED]: "You are not the assigned approver for this step",
  [AUTHORITY_DENIAL.NOT_APPROVER]: "You are not the assigned approver for this step",
  [AUTHORITY_DENIAL.SELF_APPROVAL]: "You cannot approve a workflow that you started",
  [AUTHORITY_DENIAL.DELEGATE_IS_INITIATOR]: "You cannot approve a workflow that you started",
  [AUTHORITY_DENIAL.DELEGATOR_IS_INITIATOR]: "You cannot approve on behalf of someone who started this workflow",
});

const num = (v) => (v === null || v === undefined || v === "" ? null : Number(v));
const same = (a, b) => num(a) !== null && num(a) === num(b);

/** The workflow's self-approval switch. Only the JSON boolean `true` enables it; anything else is disabled (D-F). */
export function selfApprovalEnabled(startNodeConfig) {
  const config = typeof startNodeConfig === "string" ? safeParse(startNodeConfig, {}) : startNodeConfig;
  return !!config && typeof config === "object" && config.allow_self_approval === true;
}

/** True when `delegation` lets `actorId` act for `approverId` in `tenantId` at `now` (fixed-width UTC text). */
export function delegationActive(delegation, { approverId, actorId, tenantId, now }) {
  if (!delegation || delegation.status !== "active") return false;
  if (!same(delegation.from_user_id, approverId) || !same(delegation.to_user_id, actorId)) return false;
  if (!same(delegation.tenant_id, tenantId)) return false;
  if (delegation.starts_at && String(delegation.starts_at) > now) return false;
  if (delegation.ends_at && String(delegation.ends_at) < now) return false;
  return true;
}

/**
 * Decides whether `actor` may record `decision` on `approval`.
 * @returns {{allowed: boolean, reason: string|null, via: "direct"|"delegation"|null, ...audit facts}}
 */
export function evaluateApprovalAuthority({
  decision,
  approval,
  actor,
  initiatorId = null,
  selfApprovalAllowed = false,
  delegations = [],
  now = nowIso(),
} = {}) {
  const facts = {
    original_approver_id: num(approval?.approver_id),
    acting_user_id: num(actor?.id),
    initiator_id: num(initiatorId),
    self_approval_allowed: selfApprovalAllowed === true,
    approver_is_initiator: same(approval?.approver_id, initiatorId),
    delegation_id: null,
    via: null,
  };
  const deny = (reason) => ({ allowed: false, reason, ...facts, via: null });

  if (!actor || num(actor.id) === null) return deny(AUTHORITY_DENIAL.NO_ACTOR);
  if (!approval) return deny(AUTHORITY_DENIAL.NOT_APPROVER);
  if (num(actor.tenant_id) !== null && num(approval.tenant_id) !== null && num(actor.tenant_id) !== num(approval.tenant_id)) {
    return deny(AUTHORITY_DENIAL.CROSS_TENANT);
  }
  if (num(approval.approver_id) === null) return deny(AUTHORITY_DENIAL.UNASSIGNED);

  const restricted = decision === DECISIONS.APPROVE; // D-D: only approving is restricted
  // The status check comes last so that someone with no authority learns nothing about an approval's state.
  const pending = approval.status === "pending";

  if (same(approval.approver_id, actor.id)) {
    if (restricted && facts.approver_is_initiator && !facts.self_approval_allowed) return deny(AUTHORITY_DENIAL.SELF_APPROVAL);
    if (!pending) return deny(AUTHORITY_DENIAL.NOT_PENDING);
    return { allowed: true, reason: null, ...facts, via: "direct" };
  }

  const delegation = (delegations || []).find((d) =>
    delegationActive(d, { approverId: approval.approver_id, actorId: actor.id, tenantId: approval.tenant_id, now })
  );
  if (!delegation) return deny(AUTHORITY_DENIAL.NOT_APPROVER);
  if (restricted) {
    // A delegate never approves their own submission (independent of the switch) and never approves on behalf of
    // the person who started the workflow (D-E).
    if (same(actor.id, initiatorId)) return deny(AUTHORITY_DENIAL.DELEGATE_IS_INITIATOR);
    if (facts.approver_is_initiator) return deny(AUTHORITY_DENIAL.DELEGATOR_IS_INITIATOR);
  }
  if (!pending) return deny(AUTHORITY_DENIAL.NOT_PENDING);
  return { allowed: true, reason: null, ...facts, via: "delegation", delegation_id: num(delegation.id) };
}

// ── Loaders ─────────────────────────────────────────────────────────────────────────────────────

const INSTANCE_SQL = "SELECT id, version_id, started_by, tenant_id, status FROM workflow_instances WHERE id = ?";
const START_SQL = "SELECT config_json FROM workflow_nodes WHERE version_id = ? AND type = 'start' ORDER BY id LIMIT 1";
const DELEGATION_SQL =
  "SELECT id, from_user_id, to_user_id, starts_at, ends_at, status, tenant_id FROM workflow_delegations WHERE from_user_id = ? AND to_user_id = ? AND tenant_id = ? AND status = 'active'";

function context(instance, startNode) {
  return { initiatorId: num(instance?.started_by), selfApprovalAllowed: selfApprovalEnabled(startNode?.config_json) };
}

export function loadAuthorityFacts(db, approval, actor) {
  const instance = queryOne(db, INSTANCE_SQL, [Number(approval.instance_id)]);
  const startNode = instance ? queryOne(db, START_SQL, [Number(instance.version_id)]) : null;
  const delegations = num(approval.approver_id) && num(actor?.id)
    ? queryAll(db, DELEGATION_SQL, [Number(approval.approver_id), Number(actor.id), Number(approval.tenant_id)])
    : [];
  return { ...context(instance, startNode), delegations };
}

export async function loadAuthorityFactsAsync(db, approval, actor) {
  const instance = await queryOneAsync(db, INSTANCE_SQL, [Number(approval.instance_id)]);
  const startNode = instance ? await queryOneAsync(db, START_SQL, [Number(instance.version_id)]) : null;
  const delegations = num(approval.approver_id) && num(actor?.id)
    ? await queryAllAsync(db, DELEGATION_SQL, [Number(approval.approver_id), Number(actor.id), Number(approval.tenant_id)])
    : [];
  return { ...context(instance, startNode), delegations };
}

export function authorizeApproval(db, { decision, approval, actor }) {
  return evaluateApprovalAuthority({ decision, approval, actor, ...loadAuthorityFacts(db, approval, actor) });
}

export async function authorizeApprovalAsync(db, { decision, approval, actor }) {
  return evaluateApprovalAuthority({ decision, approval, actor, ...(await loadAuthorityFactsAsync(db, approval, actor)) });
}

// Batched facts for lists / My Work: one query per kind, not per row.
function listContext(instances, startNodes, delegations) {
  const startByVersion = new Map(startNodes.map((n) => [Number(n.version_id), n]));
  const instanceById = new Map(instances.map((i) => [Number(i.id), i]));
  return (approval, actor) => {
    const instance = instanceById.get(Number(approval.instance_id));
    return {
      ...context(instance, instance ? startByVersion.get(Number(instance.version_id)) : null),
      delegations: delegations.filter((d) => same(d.from_user_id, approval.approver_id) && same(d.to_user_id, actor.id)),
    };
  };
}

const ids = (rows, key) => [...new Set(rows.map((r) => num(r[key])).filter((v) => v !== null))];
const marks = (list) => list.map(() => "?").join(", ");

/** Annotates approval rows with `can_decide` / `cannot_decide_reason`. Rows are public approvals (id, status, ...). */
export async function annotateApprovalsAsync(db, rows, actor, tenantId) {
  if (!rows.length) return rows;
  const instIds = ids(rows, "instance_id");
  const instances = instIds.length
    ? await queryAllAsync(db, `SELECT id, version_id, started_by FROM workflow_instances WHERE tenant_id = ? AND id IN (${marks(instIds)})`, [Number(tenantId), ...instIds])
    : [];
  const versionIds = ids(instances, "version_id");
  const startNodes = versionIds.length
    ? await queryAllAsync(db, `SELECT version_id, config_json FROM workflow_nodes WHERE type = 'start' AND version_id IN (${marks(versionIds)})`, versionIds)
    : [];
  const approverIds = ids(rows, "approver_id");
  const delegations = approverIds.length
    ? await queryAllAsync(
        db,
        `SELECT id, from_user_id, to_user_id, starts_at, ends_at, status, tenant_id FROM workflow_delegations
          WHERE to_user_id = ? AND tenant_id = ? AND status = 'active' AND from_user_id IN (${marks(approverIds)})`,
        [Number(actor.id), Number(tenantId), ...approverIds]
      )
    : [];
  const factsFor = listContext(instances, startNodes, delegations);
  return rows.map((row) => annotate(row, actor, factsFor));
}

export function annotateApprovals(db, rows, actor, tenantId) {
  if (!rows.length) return rows;
  const instIds = ids(rows, "instance_id");
  const instances = instIds.length
    ? queryAll(db, `SELECT id, version_id, started_by FROM workflow_instances WHERE tenant_id = ? AND id IN (${marks(instIds)})`, [Number(tenantId), ...instIds])
    : [];
  const versionIds = ids(instances, "version_id");
  const startNodes = versionIds.length
    ? queryAll(db, `SELECT version_id, config_json FROM workflow_nodes WHERE type = 'start' AND version_id IN (${marks(versionIds)})`, versionIds)
    : [];
  const approverIds = ids(rows, "approver_id");
  const delegations = approverIds.length
    ? queryAll(
        db,
        `SELECT id, from_user_id, to_user_id, starts_at, ends_at, status, tenant_id FROM workflow_delegations
          WHERE to_user_id = ? AND tenant_id = ? AND status = 'active' AND from_user_id IN (${marks(approverIds)})`,
        [Number(actor.id), Number(tenantId), ...approverIds]
      )
    : [];
  const factsFor = listContext(instances, startNodes, delegations);
  return rows.map((row) => annotate(row, actor, factsFor));
}

function annotate(row, actor, factsFor) {
  // `can_decide` answers "may this person APPROVE?" the strictest case; reject / request-changes are never
  // stricter, so a false here can still allow rejecting. `can_reject` carries that distinction.
  const facts = factsFor(row, actor);
  const approve = evaluateApprovalAuthority({ decision: DECISIONS.APPROVE, approval: row, actor, ...facts });
  const reject = evaluateApprovalAuthority({ decision: DECISIONS.REJECT, approval: row, actor, ...facts });
  return {
    ...row,
    can_decide: approve.allowed,
    can_reject: reject.allowed,
    cannot_decide_reason: approve.allowed ? null : approve.reason,
    decide_via: approve.allowed ? approve.via : reject.allowed ? reject.via : null,
  };
}

// ── Reassignment (pure) ─────────────────────────────────────────────────────────────────────────

// Dedicated, parentless resource: no grant on `iam.workflow.approvals` or any ancestor reaches it, so neither
// approvers nor platform / IAM administrators hold it implicitly (D-C).
export const REASSIGN_RESOURCE = "iam.workflow.approval-reassignment";
export const REASSIGN_REASON_MIN = 10;
export const REASSIGN_REASON_MAX = 1000;

/**
 * Validates a reassignment and returns what to write. Throws HttpError (with `details.code`) otherwise.
 * `replacementEligible` is the caller's lookup of whether the replacement may decide approvals here.
 */
export function planReassignment({ approval, actor, replacement, replacementEligible, initiatorId = null, selfApprovalAllowed = false, reason } = {}) {
  const fail = (status, message, code) => {
    throw new HttpError(status, message, { code });
  };
  if (!approval || !actor) fail(404, "Approval not found", "WORKFLOW_REASSIGN_INVALID");
  if (approval.status !== "pending") fail(409, `Approval is already ${approval.status}`, "WORKFLOW_REASSIGN_NOT_PENDING");
  const text = typeof reason === "string" ? reason.trim() : "";
  if (text.length < REASSIGN_REASON_MIN) fail(400, `A reason of at least ${REASSIGN_REASON_MIN} characters is required`, "WORKFLOW_REASSIGN_REASON");
  if (text.length > REASSIGN_REASON_MAX) fail(400, `The reason must be at most ${REASSIGN_REASON_MAX} characters`, "WORKFLOW_REASSIGN_REASON");
  // One generic message for every problem with the person, so the response does not reveal who exists elsewhere.
  const invalid = () => fail(400, "The replacement approver is not valid for this approval", "WORKFLOW_REASSIGN_INVALID_TARGET");
  if (!replacement || num(replacement.id) === null) invalid();
  if (replacement.status !== "active") invalid();
  if (num(replacement.tenant_id) !== num(approval.tenant_id)) invalid();
  if (same(replacement.id, approval.approver_id)) fail(400, "That person is already the assigned approver", "WORKFLOW_REASSIGN_SAME");
  if (same(replacement.id, actor.id)) fail(400, "You cannot assign an approval to yourself", "WORKFLOW_REASSIGN_SELF");
  if (!replacementEligible) invalid();
  // D-G: while self-approval is off, the person who started the workflow must not become its approver.
  if (!selfApprovalAllowed && same(replacement.id, initiatorId)) {
    fail(409, "The person who started this workflow cannot be its approver", "WORKFLOW_SELF_APPROVAL");
  }
  return { replacement_id: num(replacement.id), reason: text };
}
