import { queryAll, queryOne, run, nowIso } from "../../db.js";
import { visibleClause } from "./access.js";
import { queryAllAsync, queryOneAsync, runAsync } from "../../db-async.js";
import { HttpError, pagination } from "../../validation.js";
import { writeAudit, writeAuditAsync } from "../audit.js";
import { assertReadable } from "../metadata/scope.js";
import { APPROVAL_DECISIONS, safeParse } from "./validation.js";
import { recordEvent, recordEventAsync } from "./events.js";
import { usersForAssignee, usersForAssigneeAsync } from "./routing.js";
import { stepsFor, stepsForAsync } from "../lifecycle/approvals.js";
import { dispatch, dispatchAsync } from "./notifications.js";
import { advance, advanceAsync } from "./engine.js";
import { checkPermission, checkPermissionAsync } from "../authorization.js";
import {
  AUTHORITY_DENIAL,
  AUTHORITY_MESSAGE,
  REASSIGN_RESOURCE,
  annotateApprovals,
  annotateApprovalsAsync,
  authorizeApproval,
  authorizeApprovalAsync,
  loadAuthorityFacts,
  loadAuthorityFactsAsync,
  planReassignment,
} from "./approval-authority.js";

// Approval nodes. Approver definitions are the same lifecycle `approval_rules`
// and `approval_rule_steps` used by release approval, so there is a single
// source of truth for who approves what.

export function publicApproval(row) {
  if (!row) return null;
  return {
    id: row.id,
    instance_id: row.instance_id,
    task_id: row.task_id ?? null,
    node_id: row.node_id ?? null,
    node_key: row.node_key,
    approval_rule_id: row.approval_rule_id ?? null,
    step_id: row.step_id ?? null,
    step_code: row.step_code || "",
    sequence: row.sequence,
    parallel: row.parallel === 1,
    approver_type: row.approver_type || "",
    approver_id: row.approver_id ?? null,
    approver_username: row.approver_username ?? null,
    status: row.status,
    decided_by: row.decided_by ?? null,
    decided_username: row.decided_username ?? null,
    decided_at: row.decided_at || null,
    comment: row.comment || "",
    tenant_id: row.tenant_id,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

const APPROVAL_SELECT = `
  SELECT a.*, u.username AS approver_username, du.username AS decided_username
  FROM workflow_approvals a
  LEFT JOIN users u ON u.id = a.approver_id
  LEFT JOIN users du ON du.id = a.decided_by
`;

export function getRuleRow(db, id) {
  return queryOne(db, "SELECT * FROM approval_rules WHERE id = ?", [Number(id)]);
}

export function resolveApprovalRule(db, { ruleId, ruleCode }, tenantId) {
  if (ruleId) {
    const row = getRuleRow(db, ruleId);
    if (row) return row;
  }
  if (ruleCode) {
    return queryOne(
      db,
      `SELECT * FROM approval_rules WHERE code = ? AND status = 'active' AND (tenant_id IS NULL OR tenant_id = ?) ORDER BY tenant_id IS NULL LIMIT 1`,
      [String(ruleCode), Number(tenantId ?? 0)]
    );
  }
  return null;
}

// Creates one approval row per resolved approver for an approval node.
export function createApprovalsForNode(db, { instance, instanceNode, node, actor = null }) {
  const config = safeParse(node.config_json, {});
  const rule = resolveApprovalRule(db, { ruleId: config.approval_rule_id, ruleCode: config.approval_rule_code }, instance.tenant_id);
  if (!rule) {
    return { rule: null, approvals: [], auto: true };
  }
  const steps = stepsFor(db, rule.id);
  if (!steps.length) {
    return { rule, approvals: [], auto: true };
  }
  const ts = nowIso();
  const created = [];
  for (const step of steps) {
    const approvers = usersForAssignee(
      db,
      { assignee_type: step.approver_type, assignee_id: step.approver_id },
      instance.tenant_id,
      instance.organization_id || 0
    );
    if (!approvers.length) {
      throw new HttpError(409, `No eligible approvers resolved for approval step ${step.code}`);
    }
    for (const approver of approvers) {
      const result = run(
        db,
        `INSERT INTO workflow_approvals
          (instance_id, task_id, node_id, node_key, approval_rule_id, step_id, step_code, sequence, parallel,
           approver_type, approver_id, status, tenant_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
        [
          instance.id,
          null,
          node.id,
          node.node_key,
          rule.id,
          step.id,
          step.code,
          step.sequence,
          step.parallel ? 1 : 0,
          step.approver_type,
          approver.id,
          instance.tenant_id,
          ts,
          ts,
        ]
      );
      const row = queryOne(db, `${APPROVAL_SELECT} WHERE a.id = ?`, [result.lastInsertId]);
      created.push(row);
      dispatch(db, {
        instance,
        channel: "in_app",
        recipientType: "user",
        recipientId: approver.id,
        recipientRef: approver.username || "",
        subject: `Approval requested: ${instance.title}`,
        body: `A workflow approval step "${step.name}" needs your decision.`,
        payload: { approval_id: row.id, instance_id: instance.id, step: step.code },
        tenantId: instance.tenant_id,
      });
    }
  }
  recordEvent(db, {
    instanceId: instance.id,
    nodeKey: node.node_key,
    eventType: "approval.requested",
    actorId: actor?.id ?? null,
    message: `Approval requested for ${rule.code}`,
    details: { rule_id: rule.id, approvals: created.length },
    tenantId: instance.tenant_id,
  });
  return { rule, approvals: created, auto: false };
}

function evaluateCompletion(db, rule, instanceNodeId, instanceId, nodeId) {
  if (!rule) return true;
  const steps = stepsFor(db, rule.id);
  for (const step of steps) {
    const rows = queryAll(
      db,
      "SELECT status FROM workflow_approvals WHERE instance_id = ? AND node_id = ? AND step_code = ?",
      [instanceId, nodeId, step.code]
    );
    if (!rows.length) continue;
    const approved = rows.filter((r) => r.status === "approved").length;
    if (step.approval_mode === "any") {
      if (approved < 1) return false;
    } else if (step.approval_mode === "min") {
      if (approved < Math.max(1, step.min_approvals)) return false;
    } else if (!rows.every((r) => r.status === "approved")) {
      return false;
    }
  }
  const total = queryOne(
    db,
    "SELECT COUNT(*) AS c FROM workflow_approvals WHERE instance_id = ? AND node_id = ? AND status = 'approved'",
    [instanceId, nodeId]
  ).c;
  return total >= Math.max(1, Number(rule.min_approvals) || 1);
}

function assertStepOpen(db, rule, instanceId, nodeId, approval) {
  if (rule?.sequential !== 1) return;
  const steps = stepsFor(db, rule.id);
  for (const step of steps) {
    if (step.sequence === approval.sequence) return;
    const rows = queryAll(db, "SELECT status FROM workflow_approvals WHERE instance_id = ? AND node_id = ? AND step_code = ?", [
      instanceId,
      nodeId,
      step.code,
    ]);
    if (!rows.length) continue;
    const approved = rows.filter((r) => r.status === "approved").length;
    const satisfied =
      step.approval_mode === "any" ? approved >= 1 : step.approval_mode === "min" ? approved >= Math.max(1, step.min_approvals) : rows.every((r) => r.status === "approved");
    if (!satisfied) throw new HttpError(409, "A previous approval step is still pending", { blocked_by: step.code });
  }
}

// ── Decision authority (shared by the sync and async paths) ─────────────────────────────────────

function denialError(approval, authority) {
  if (authority.reason === AUTHORITY_DENIAL.NOT_PENDING) return new HttpError(409, `Approval is already ${approval.status}`);
  const code = authority.reason === AUTHORITY_DENIAL.SELF_APPROVAL || authority.reason === AUTHORITY_DENIAL.DELEGATE_IS_INITIATOR || authority.reason === AUTHORITY_DENIAL.DELEGATOR_IS_INITIATOR
    ? "WORKFLOW_SELF_APPROVAL"
    : "WORKFLOW_NOT_APPROVER";
  return new HttpError(403, AUTHORITY_MESSAGE[authority.reason] || "You are not the assigned approver for this step", { code });
}

function denialAudit(approval, decision, authority, actor, ip) {
  return {
    actor,
    action: `workflow.approval.${decision}.denied`,
    resourceType: "workflow_approval",
    resourceId: approval.id,
    // The reason is a rule name; it never carries another person's identity or the approval content.
    details: { instance_id: approval.instance_id, decision, reason: authority.reason, original_approver_id: authority.original_approver_id, acting_user_id: authority.acting_user_id },
    ip,
  };
}

function decisionDetails(approval, decision, comment, authority) {
  return {
    approval_id: approval.id,
    instance_id: approval.instance_id,
    decision,
    comment,
    original_approver_id: authority.original_approver_id,
    acting_user_id: authority.acting_user_id,
    via: authority.via,
    delegation_id: authority.delegation_id,
    initiator_id: authority.initiator_id,
    approver_is_initiator: authority.approver_is_initiator,
    self_approval_allowed: authority.self_approval_allowed,
  };
}

const LOST_RACE = "This approval was already decided or reassigned";

const DELEGATE_NOTICE = {
  subject: "Your delegate decided an approval",
  body: "An approval assigned to you was decided on your behalf by your delegate.",
};

// D-H. Tells the original approver that a delegate decided. Best effort: the decision is already recorded and
// must stand, so a delivery failure is only noted (without content) and never thrown.
function notifyDelegatedDecision(db, { approval, instance, decision, authority }) {
  if (authority.via !== "delegation") return;
  try {
    dispatch(db, {
      instance,
      channel: "in_app",
      recipientType: "user",
      recipientId: approval.approver_id,
      recipientRef: "",
      subject: DELEGATE_NOTICE.subject,
      body: DELEGATE_NOTICE.body,
      payload: { approval_id: approval.id, instance_id: approval.instance_id, decision, acting_user_id: authority.acting_user_id },
      tenantId: approval.tenant_id,
    });
  } catch {
    try {
      recordEvent(db, {
        instanceId: approval.instance_id,
        nodeKey: approval.node_key,
        eventType: "approval.delegate_notification_failed",
        actorId: authority.acting_user_id,
        message: "The original approver could not be notified of a delegated decision",
        details: { approval_id: approval.id, decision },
        tenantId: approval.tenant_id,
      });
    } catch {
      /* nothing safe left to do */
    }
  }
}

async function notifyDelegatedDecisionAsync(db, { approval, instance, decision, authority }) {
  if (authority.via !== "delegation") return;
  try {
    await dispatchAsync(db, {
      instance,
      channel: "in_app",
      recipientType: "user",
      recipientId: approval.approver_id,
      recipientRef: "",
      subject: DELEGATE_NOTICE.subject,
      body: DELEGATE_NOTICE.body,
      payload: { approval_id: approval.id, instance_id: approval.instance_id, decision, acting_user_id: authority.acting_user_id },
      tenantId: approval.tenant_id,
    });
  } catch {
    try {
      await recordEventAsync(db, {
        instanceId: approval.instance_id,
        nodeKey: approval.node_key,
        eventType: "approval.delegate_notification_failed",
        actorId: authority.acting_user_id,
        message: "The original approver could not be notified of a delegated decision",
        details: { approval_id: approval.id, decision },
        tenantId: approval.tenant_id,
      });
    } catch {
      /* nothing safe left to do */
    }
  }
}

export function getApprovalRow(db, id) {
  return queryOne(db, `${APPROVAL_SELECT} WHERE a.id = ?`, [Number(id)]);
}

export function listApprovals(db, query = {}, tenantId, actor, { scope = "mine" } = {}) {
  const { page, pageSize, offset } = pagination(query);
  const where = ["a.tenant_id = ?"];
  const params = [Number(tenantId)];
  if (scope === "mine" && actor) {
    where.push(
      `(a.approver_id = ? OR a.approver_id IN (
          SELECT from_user_id FROM workflow_delegations
           WHERE to_user_id = ? AND status = 'active'
             AND (starts_at IS NULL OR starts_at <= to_char(now() at time zone 'utc','YYYY-MM-DD HH24:MI:SS'))
             AND (ends_at IS NULL OR ends_at >= to_char(now() at time zone 'utc','YYYY-MM-DD HH24:MI:SS'))))`
    );
    params.push(actor.id, actor.id);
  }
  if (query.status) {
    where.push("a.status = ?");
    params.push(query.status);
  } else if (scope === "mine") {
    where.push("a.status = 'pending'");
  }
  if (query.instanceId || query.instance_id) {
    where.push("a.instance_id = ?");
    params.push(Number(query.instanceId || query.instance_id));
  }
  if (query.nodeKey || query.node_key) {
    where.push("a.node_key = ?");
    params.push(String(query.nodeKey || query.node_key));
  }
  const clause = `WHERE ${where.join(" AND ")}`;
  const total = queryOne(db, `SELECT COUNT(*) AS c FROM workflow_approvals a ${clause}`, params).c;
  const items = queryAll(db, `${APPROVAL_SELECT} ${clause} ORDER BY a.id DESC LIMIT ? OFFSET ?`, [...params, pageSize, offset]).map(
    publicApproval
  );
  return { items: actor ? annotateApprovals(db, items, actor, tenantId) : items, total, page, pageSize, scope };
}

export function getApproval(db, id, tenantId, actor) {
  const row = getApprovalRow(db, id);
  assertReadable(row, tenantId, "Approval not found");
  const approval = publicApproval(row);
  const instance = queryOne(db, "SELECT * FROM workflow_instances WHERE id = ?", [row.instance_id]);
  if (instance) {
    approval.instance = {
      id: instance.id,
      code: instance.code,
      title: instance.title,
      status: instance.status,
      definition_id: instance.definition_id,
      version_id: instance.version_id,
      object_id: instance.object_id ?? null,
    };
  }
  approval.step = row.step_id ? queryOne(db, "SELECT * FROM approval_rule_steps WHERE id = ?", [row.step_id]) : null;
  approval.rule = row.approval_rule_id ? getRuleRow(db, row.approval_rule_id) : null;
  return approval;
}

export function decideApproval(db, id, body = {}, actor = null, tenantId = null, ip = null) {
  const approval = getApprovalRow(db, id);
  assertReadable(approval, tenantId, "Approval not found");
  const decision = body.decision;
  if (!APPROVAL_DECISIONS.includes(decision)) {
    throw new HttpError(400, `decision must be one of: ${APPROVAL_DECISIONS.join(", ")}`);
  }
  const rule = approval.approval_rule_id ? getRuleRow(db, approval.approval_rule_id) : null;
  const comment = String(body.comment ?? body.comments ?? "").trim();
  // One rule set decides who may act (direct approver or an active delegate, with the self-approval rules).
  // Platform-administrator status grants nothing here.
  const authority = authorizeApproval(db, { decision, approval, actor });
  if (!authority.allowed) {
    writeAudit(db, denialAudit(approval, decision, authority, actor, ip));
    throw denialError(approval, authority);
  }
  assertStepOpen(db, rule, approval.instance_id, approval.node_id, approval);

  const instanceNode = queryOne(
    db,
    "SELECT * FROM workflow_instance_nodes WHERE instance_id = ? AND node_id = ? ORDER BY id DESC LIMIT 1",
    [approval.instance_id, approval.node_id]
  );
  const instance = queryOne(db, "SELECT * FROM workflow_instances WHERE id = ?", [approval.instance_id]);
  const ts = nowIso();
  const statusMap = { approve: "approved", reject: "rejected", request_changes: "changes_requested" };
  const nextStatus = statusMap[decision];
  if (decision === "reject" && rule?.mandatory_comment_on_reject === 1 && !comment) {
    throw new HttpError(400, "A comment is required when rejecting");
  }
  // Atomic: only the call that still finds the row pending and assigned to the same approver wins, so two
  // concurrent decisions (or a decision racing a reassignment) cannot both be recorded.
  const claimed = run(
    db,
    "UPDATE workflow_approvals SET status = ?, decided_by = ?, decided_at = ?, comment = ?, updated_at = ? WHERE id = ? AND status = 'pending' AND approver_id = ?",
    [nextStatus, actor?.id ?? null, ts, comment, ts, approval.id, approval.approver_id]
  );
  if (claimed.changes !== 1) throw new HttpError(409, LOST_RACE);
  recordEvent(db, {
    instanceId: approval.instance_id,
    nodeKey: approval.node_key,
    eventType: nextStatus === "approved" ? "approval.approved" : nextStatus === "rejected" ? "approval.rejected" : "approval.changes_requested",
    actorId: actor?.id ?? null,
    message: `Approval step ${approval.step_code} ${nextStatus}`,
    details: decisionDetails(approval, decision, comment, authority),
    tenantId: approval.tenant_id,
  });
  writeAudit(db, { actor, action: `workflow.approval.${decision}`, resourceType: "workflow_approval", resourceId: approval.id, details: decisionDetails(approval, decision, comment, authority), ip });
  notifyDelegatedDecision(db, { approval, instance, decision, authority });

  if (decision === "approve") {
    if (evaluateCompletion(db, rule, instanceNode?.id, approval.instance_id, approval.node_id)) {
      // The engine observes zero pending approvals and advances the token, so
      // we do not complete it here (that would bypass the outgoing transition).
      advance(db, approval.instance_id, { actor, ip });
    }
  } else if (decision === "reject" && rejectPathForNode(db, approval.node_id)) {
    // A reject path is configured on the approval node: leave the token blocked
    // so the engine routes it down the configured rejection branch instead of
    // failing the whole instance.
    advance(db, approval.instance_id, { actor, ip });
  } else {
    // A rejection or change request without a configured branch fails the
    // token; the instance is left for an operator to retry or cancel.
    if (instanceNode) {
      run(db, "UPDATE workflow_instance_nodes SET status = ?, outcome = ?, completed_at = ?, updated_at = ? WHERE id = ?", [
        decision === "reject" ? "failed" : "blocked",
        nextStatus,
        ts,
        ts,
        instanceNode.id,
      ]);
    }
    if (instance) {
      run(db, "UPDATE workflow_instances SET status = 'failed', updated_at = ? WHERE id = ?", [ts, instance.id]);
    }
  }
  return getApproval(db, approval.id, tenantId, actor);
}

// Resolves the configured rejection branch for an approval node, if any. Kept
// here so a decision only fails the instance when no reject path can be taken.
function rejectPathForNode(db, nodeId) {
  if (!nodeId) return null;
  const node = queryOne(db, "SELECT config_json FROM workflow_nodes WHERE id = ?", [Number(nodeId)]);
  const config = safeParse(node?.config_json, {});
  if (!config.reject_transition_key) return null;
  return queryOne(
    db,
    "SELECT id FROM workflow_transitions WHERE from_node_id = ? AND transition_key = ?",
    [Number(nodeId), String(config.reject_transition_key)]
  );
}

// ── Async twins (read-only) ─────────────────────────────────────────────────

export async function getApprovalRowAsync(db, id) {
  return queryOneAsync(db, `${APPROVAL_SELECT} WHERE a.id = ?`, [Number(id)]);
}

export async function getRuleRowAsync(db, id) {
  return queryOneAsync(db, "SELECT * FROM approval_rules WHERE id = ?", [Number(id)]);
}

export async function listApprovalsAsync(db, query = {}, tenantId, actor, { scope = "mine" } = {}) {
  const { page, pageSize, offset } = pagination(query);
  const where = ["a.tenant_id = ?"];
  const params = [Number(tenantId)];
  if (scope === "mine" && actor) {
    where.push(
      `(a.approver_id = ? OR a.approver_id IN (
          SELECT from_user_id FROM workflow_delegations
           WHERE to_user_id = ? AND status = 'active'
             AND (starts_at IS NULL OR starts_at <= to_char(now() at time zone 'utc','YYYY-MM-DD HH24:MI:SS'))
             AND (ends_at IS NULL OR ends_at >= to_char(now() at time zone 'utc','YYYY-MM-DD HH24:MI:SS'))))`
    );
    params.push(actor.id, actor.id);
  }
  if (query.status) {
    where.push("a.status = ?");
    params.push(query.status);
  } else if (scope === "mine") {
    where.push("a.status = 'pending'");
  }
  if (query.instanceId || query.instance_id) {
    where.push("a.instance_id = ?");
    params.push(Number(query.instanceId || query.instance_id));
  }
  if (query.nodeKey || query.node_key) {
    where.push("a.node_key = ?");
    params.push(String(query.nodeKey || query.node_key));
  }
  if (scope !== "mine") {
    const visible = await visibleClause(db, "approval", tenantId);
    if (visible) {
      where.push(visible.sql);
      params.push(...visible.params);
    }
  }
  const clause = `WHERE ${where.join(" AND ")}`;
  const total = (await queryOneAsync(db, `SELECT COUNT(*) AS c FROM workflow_approvals a ${clause}`, params)).c;
  const items = (
    await queryAllAsync(db, `${APPROVAL_SELECT} ${clause} ORDER BY a.id DESC LIMIT ? OFFSET ?`, [...params, pageSize, offset])
  ).map(publicApproval);
  return { items: actor ? await annotateApprovalsAsync(db, items, actor, tenantId) : items, total, page, pageSize, scope };
}

export async function getApprovalAsync(db, id, tenantId, actor) {
  const row = await getApprovalRowAsync(db, id);
  assertReadable(row, tenantId, "Approval not found");
  const approval = publicApproval(row);
  const instance = await queryOneAsync(db, "SELECT * FROM workflow_instances WHERE id = ?", [row.instance_id]);
  if (instance) {
    approval.instance = {
      id: instance.id,
      code: instance.code,
      title: instance.title,
      status: instance.status,
      definition_id: instance.definition_id,
      version_id: instance.version_id,
      object_id: instance.object_id ?? null,
    };
  }
  approval.step = row.step_id ? await queryOneAsync(db, "SELECT * FROM approval_rule_steps WHERE id = ?", [row.step_id]) : null;
  approval.rule = row.approval_rule_id ? await getRuleRowAsync(db, row.approval_rule_id) : null;
  return approval;
}

// ── Async twins (runtime writers) ───────────────────────────────────────────

export async function resolveApprovalRuleAsync(db, { ruleId, ruleCode }, tenantId) {
  if (ruleId) {
    const row = await getRuleRowAsync(db, ruleId);
    if (row) return row;
  }
  if (ruleCode) {
    return queryOneAsync(
      db,
      `SELECT * FROM approval_rules WHERE code = ? AND status = 'active' AND (tenant_id IS NULL OR tenant_id = ?) ORDER BY tenant_id IS NULL LIMIT 1`,
      [String(ruleCode), Number(tenantId ?? 0)]
    );
  }
  return null;
}

export async function createApprovalsForNodeAsync(db, { instance, instanceNode, node, actor = null }) {
  const config = safeParse(node.config_json, {});
  const rule = await resolveApprovalRuleAsync(db, { ruleId: config.approval_rule_id, ruleCode: config.approval_rule_code }, instance.tenant_id);
  if (!rule) {
    return { rule: null, approvals: [], auto: true };
  }
  const steps = await stepsForAsync(db, rule.id);
  if (!steps.length) {
    return { rule, approvals: [], auto: true };
  }
  const ts = nowIso();
  const created = [];
  for (const step of steps) {
    const approvers = await usersForAssigneeAsync(
      db,
      { assignee_type: step.approver_type, assignee_id: step.approver_id },
      instance.tenant_id,
      instance.organization_id || 0
    );
    if (!approvers.length) {
      throw new HttpError(409, `No eligible approvers resolved for approval step ${step.code}`);
    }
    for (const approver of approvers) {
      const result = await runAsync(
        db,
        `INSERT INTO workflow_approvals
          (instance_id, task_id, node_id, node_key, approval_rule_id, step_id, step_code, sequence, parallel,
           approver_type, approver_id, status, tenant_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
        [
          instance.id,
          null,
          node.id,
          node.node_key,
          rule.id,
          step.id,
          step.code,
          step.sequence,
          step.parallel ? 1 : 0,
          step.approver_type,
          approver.id,
          instance.tenant_id,
          ts,
          ts,
        ]
      );
      const row = await queryOneAsync(db, `${APPROVAL_SELECT} WHERE a.id = ?`, [result.lastInsertId]);
      created.push(row);
      await dispatchAsync(db, {
        instance,
        channel: "in_app",
        recipientType: "user",
        recipientId: approver.id,
        recipientRef: approver.username || "",
        subject: `Approval requested: ${instance.title}`,
        body: `A workflow approval step "${step.name}" needs your decision.`,
        payload: { approval_id: row.id, instance_id: instance.id, step: step.code },
        tenantId: instance.tenant_id,
      });
    }
  }
  await recordEventAsync(db, {
    instanceId: instance.id,
    nodeKey: node.node_key,
    eventType: "approval.requested",
    actorId: actor?.id ?? null,
    message: `Approval requested for ${rule.code}`,
    details: { rule_id: rule.id, approvals: created.length },
    tenantId: instance.tenant_id,
  });
  return { rule, approvals: created, auto: false };
}

async function evaluateCompletionAsync(db, rule, instanceNodeId, instanceId, nodeId) {
  if (!rule) return true;
  const steps = await stepsForAsync(db, rule.id);
  for (const step of steps) {
    const rows = await queryAllAsync(
      db,
      "SELECT status FROM workflow_approvals WHERE instance_id = ? AND node_id = ? AND step_code = ?",
      [instanceId, nodeId, step.code]
    );
    if (!rows.length) continue;
    const approved = rows.filter((r) => r.status === "approved").length;
    if (step.approval_mode === "any") {
      if (approved < 1) return false;
    } else if (step.approval_mode === "min") {
      if (approved < Math.max(1, step.min_approvals)) return false;
    } else if (!rows.every((r) => r.status === "approved")) {
      return false;
    }
  }
  const total = (
    await queryOneAsync(
      db,
      "SELECT COUNT(*) AS c FROM workflow_approvals WHERE instance_id = ? AND node_id = ? AND status = 'approved'",
      [instanceId, nodeId]
    )
  ).c;
  return total >= Math.max(1, Number(rule.min_approvals) || 1);
}

async function assertStepOpenAsync(db, rule, instanceId, nodeId, approval) {
  if (rule?.sequential !== 1) return;
  const steps = await stepsForAsync(db, rule.id);
  for (const step of steps) {
    if (step.sequence === approval.sequence) return;
    const rows = await queryAllAsync(db, "SELECT status FROM workflow_approvals WHERE instance_id = ? AND node_id = ? AND step_code = ?", [
      instanceId,
      nodeId,
      step.code,
    ]);
    if (!rows.length) continue;
    const approved = rows.filter((r) => r.status === "approved").length;
    const satisfied =
      step.approval_mode === "any" ? approved >= 1 : step.approval_mode === "min" ? approved >= Math.max(1, step.min_approvals) : rows.every((r) => r.status === "approved");
    if (!satisfied) throw new HttpError(409, "A previous approval step is still pending", { blocked_by: step.code });
  }
}

async function rejectPathForNodeAsync(db, nodeId) {
  if (!nodeId) return null;
  const node = await queryOneAsync(db, "SELECT config_json FROM workflow_nodes WHERE id = ?", [Number(nodeId)]);
  const config = safeParse(node?.config_json, {});
  if (!config.reject_transition_key) return null;
  return queryOneAsync(
    db,
    "SELECT id FROM workflow_transitions WHERE from_node_id = ? AND transition_key = ?",
    [Number(nodeId), String(config.reject_transition_key)]
  );
}

export async function decideApprovalAsync(db, id, body = {}, actor = null, tenantId = null, ip = null) {
  const approval = await getApprovalRowAsync(db, id);
  assertReadable(approval, tenantId, "Approval not found");
  const decision = body.decision;
  if (!APPROVAL_DECISIONS.includes(decision)) {
    throw new HttpError(400, `decision must be one of: ${APPROVAL_DECISIONS.join(", ")}`);
  }
  const rule = approval.approval_rule_id ? await getRuleRowAsync(db, approval.approval_rule_id) : null;
  const comment = String(body.comment ?? body.comments ?? "").trim();
  const authority = await authorizeApprovalAsync(db, { decision, approval, actor });
  if (!authority.allowed) {
    await writeAuditAsync(db, denialAudit(approval, decision, authority, actor, ip));
    throw denialError(approval, authority);
  }
  await assertStepOpenAsync(db, rule, approval.instance_id, approval.node_id, approval);

  const instanceNode = await queryOneAsync(
    db,
    "SELECT * FROM workflow_instance_nodes WHERE instance_id = ? AND node_id = ? ORDER BY id DESC LIMIT 1",
    [approval.instance_id, approval.node_id]
  );
  const instance = await queryOneAsync(db, "SELECT * FROM workflow_instances WHERE id = ?", [approval.instance_id]);
  const ts = nowIso();
  const statusMap = { approve: "approved", reject: "rejected", request_changes: "changes_requested" };
  const nextStatus = statusMap[decision];
  if (decision === "reject" && rule?.mandatory_comment_on_reject === 1 && !comment) {
    throw new HttpError(400, "A comment is required when rejecting");
  }
  const claimed = await runAsync(
    db,
    "UPDATE workflow_approvals SET status = ?, decided_by = ?, decided_at = ?, comment = ?, updated_at = ? WHERE id = ? AND status = 'pending' AND approver_id = ?",
    [nextStatus, actor?.id ?? null, ts, comment, ts, approval.id, approval.approver_id]
  );
  if (claimed.changes !== 1) throw new HttpError(409, LOST_RACE);
  await recordEventAsync(db, {
    instanceId: approval.instance_id,
    nodeKey: approval.node_key,
    eventType: nextStatus === "approved" ? "approval.approved" : nextStatus === "rejected" ? "approval.rejected" : "approval.changes_requested",
    actorId: actor?.id ?? null,
    message: `Approval step ${approval.step_code} ${nextStatus}`,
    details: decisionDetails(approval, decision, comment, authority),
    tenantId: approval.tenant_id,
  });
  await writeAuditAsync(db, { actor, action: `workflow.approval.${decision}`, resourceType: "workflow_approval", resourceId: approval.id, details: decisionDetails(approval, decision, comment, authority), ip });
  await notifyDelegatedDecisionAsync(db, { approval, instance, decision, authority });

  if (decision === "approve") {
    if (await evaluateCompletionAsync(db, rule, instanceNode?.id, approval.instance_id, approval.node_id)) {
      await advanceAsync(db, approval.instance_id, { actor, ip });
    }
  } else if (decision === "reject" && (await rejectPathForNodeAsync(db, approval.node_id))) {
    await advanceAsync(db, approval.instance_id, { actor, ip });
  } else {
    if (instanceNode) {
      await runAsync(db, "UPDATE workflow_instance_nodes SET status = ?, outcome = ?, completed_at = ?, updated_at = ? WHERE id = ?", [
        decision === "reject" ? "failed" : "blocked",
        nextStatus,
        ts,
        ts,
        instanceNode.id,
      ]);
    }
    if (instance) {
      await runAsync(db, "UPDATE workflow_instances SET status = 'failed', updated_at = ? WHERE id = ?", [ts, instance.id]);
    }
  }
  return getApprovalAsync(db, approval.id, tenantId, actor);
}

// The permission lookups used by reassignment. An exported object so DB-free tests can substitute a scripted
// answer; production code never reassigns it.
export const permissionChecks = { sync: checkPermission, async: checkPermissionAsync };

// ── Reassignment ────────────────────────────────────────────────────────────────────────────────
// Moves a pending approval to another eligible person. The actor needs the dedicated reassignment permission
// (checked here, in the approval's own organization, not in an organization the request names) and gains no
// authority to decide: they may not hand the approval to themselves.

function reassignmentFacts(approval, instance, replacement, eligible, selfApprovalAllowed, actor, body) {
  return {
    approval,
    actor,
    replacement,
    replacementEligible: eligible,
    initiatorId: instance?.started_by ?? null,
    selfApprovalAllowed,
    reason: body.reason,
  };
}

function reassignDetails(approval, plan, actor, reason) {
  return {
    approval_id: approval.id,
    instance_id: approval.instance_id,
    original_approver_id: approval.approver_id,
    replacement_approver_id: plan.replacement_id,
    reassigned_by: actor.id,
    reason,
  };
}

export function reassignApproval(db, id, body = {}, actor = null, tenantId = null, ip = null) {
  const approval = getApprovalRow(db, id);
  assertReadable(approval, tenantId, "Approval not found");
  const instance = queryOne(db, "SELECT id, started_by, organization_id, title FROM workflow_instances WHERE id = ?", [approval.instance_id]);
  const organizationId = instance?.organization_id || 0;
  const allowed = actor && permissionChecks.sync(db, actor.id, REASSIGN_RESOURCE, "execute", { organizationId }).allowed;
  const homeOk = actor && Number(actor.tenant_id) === Number(approval.tenant_id);
  if (!allowed || !homeOk) {
    writeAudit(db, { actor, action: "workflow.approval.reassign.denied", resourceType: "workflow_approval", resourceId: approval.id, details: { instance_id: approval.instance_id, reason: "permission" }, ip });
    throw new HttpError(403, "You are not allowed to reassign approvals", { code: "WORKFLOW_REASSIGN_FORBIDDEN" });
  }
  const replacementId = Number(body.approver_id ?? body.replacement_id);
  const replacement = replacementId
    ? queryOne(db, "SELECT id, username, status, tenant_id FROM users WHERE id = ?", [replacementId])
    : null;
  const eligible = !!replacement && permissionChecks.sync(db, replacement.id, "iam.workflow.approvals", "execute", { organizationId }).allowed;
  const { selfApprovalAllowed } = loadAuthorityFacts(db, approval, actor);
  let plan;
  try {
    plan = planReassignment(reassignmentFacts(approval, instance, replacement, eligible, selfApprovalAllowed, actor, body));
  } catch (err) {
    writeAudit(db, { actor, action: "workflow.approval.reassign.denied", resourceType: "workflow_approval", resourceId: approval.id, details: { instance_id: approval.instance_id, reason: err.details?.code || "invalid" }, ip });
    throw err;
  }
  const ts = nowIso();
  const claimed = run(
    db,
    "UPDATE workflow_approvals SET approver_id = ?, updated_at = ? WHERE id = ? AND status = 'pending' AND approver_id = ?",
    [plan.replacement_id, ts, approval.id, approval.approver_id]
  );
  if (claimed.changes !== 1) throw new HttpError(409, LOST_RACE);
  const details = reassignDetails(approval, plan, actor, plan.reason);
  recordEvent(db, {
    instanceId: approval.instance_id,
    nodeKey: approval.node_key,
    eventType: "approval.reassigned",
    actorId: actor.id,
    message: `Approval step ${approval.step_code} reassigned`,
    details,
    tenantId: approval.tenant_id,
  });
  writeAudit(db, { actor, action: "workflow.approval.reassign", resourceType: "workflow_approval", resourceId: approval.id, details, ip });
  for (const recipient of [plan.replacement_id, approval.approver_id]) {
    try {
      dispatch(db, {
        instance,
        channel: "in_app",
        recipientType: "user",
        recipientId: recipient,
        recipientRef: "",
        subject: recipient === plan.replacement_id ? "An approval was assigned to you" : "An approval assigned to you was reassigned",
        body: recipient === plan.replacement_id ? "An administrator assigned a workflow approval to you." : "An administrator reassigned a workflow approval that was assigned to you.",
        payload: { approval_id: approval.id, instance_id: approval.instance_id },
        tenantId: approval.tenant_id,
      });
    } catch {
      try {
        recordEvent(db, { instanceId: approval.instance_id, nodeKey: approval.node_key, eventType: "approval.reassign_notification_failed", actorId: actor.id, message: "A reassignment notification could not be delivered", details: { approval_id: approval.id }, tenantId: approval.tenant_id });
      } catch {
        /* nothing safe left to do */
      }
    }
  }
  return getApproval(db, approval.id, tenantId, actor);
}

export async function reassignApprovalAsync(db, id, body = {}, actor = null, tenantId = null, ip = null) {
  const approval = await getApprovalRowAsync(db, id);
  assertReadable(approval, tenantId, "Approval not found");
  const instance = await queryOneAsync(db, "SELECT id, started_by, organization_id, title FROM workflow_instances WHERE id = ?", [approval.instance_id]);
  const organizationId = instance?.organization_id || 0;
  const allowed = actor && (await permissionChecks.async(db, actor.id, REASSIGN_RESOURCE, "execute", { organizationId })).allowed;
  const homeOk = actor && Number(actor.tenant_id) === Number(approval.tenant_id);
  if (!allowed || !homeOk) {
    await writeAuditAsync(db, { actor, action: "workflow.approval.reassign.denied", resourceType: "workflow_approval", resourceId: approval.id, details: { instance_id: approval.instance_id, reason: "permission" }, ip });
    throw new HttpError(403, "You are not allowed to reassign approvals", { code: "WORKFLOW_REASSIGN_FORBIDDEN" });
  }
  const replacementId = Number(body.approver_id ?? body.replacement_id);
  const replacement = replacementId
    ? await queryOneAsync(db, "SELECT id, username, status, tenant_id FROM users WHERE id = ?", [replacementId])
    : null;
  const eligible = !!replacement && (await permissionChecks.async(db, replacement.id, "iam.workflow.approvals", "execute", { organizationId })).allowed;
  const { selfApprovalAllowed } = await loadAuthorityFactsAsync(db, approval, actor);
  let plan;
  try {
    plan = planReassignment(reassignmentFacts(approval, instance, replacement, eligible, selfApprovalAllowed, actor, body));
  } catch (err) {
    await writeAuditAsync(db, { actor, action: "workflow.approval.reassign.denied", resourceType: "workflow_approval", resourceId: approval.id, details: { instance_id: approval.instance_id, reason: err.details?.code || "invalid" }, ip });
    throw err;
  }
  const ts = nowIso();
  const claimed = await runAsync(
    db,
    "UPDATE workflow_approvals SET approver_id = ?, updated_at = ? WHERE id = ? AND status = 'pending' AND approver_id = ?",
    [plan.replacement_id, ts, approval.id, approval.approver_id]
  );
  if (claimed.changes !== 1) throw new HttpError(409, LOST_RACE);
  const details = reassignDetails(approval, plan, actor, plan.reason);
  await recordEventAsync(db, {
    instanceId: approval.instance_id,
    nodeKey: approval.node_key,
    eventType: "approval.reassigned",
    actorId: actor.id,
    message: `Approval step ${approval.step_code} reassigned`,
    details,
    tenantId: approval.tenant_id,
  });
  await writeAuditAsync(db, { actor, action: "workflow.approval.reassign", resourceType: "workflow_approval", resourceId: approval.id, details, ip });
  for (const recipient of [plan.replacement_id, approval.approver_id]) {
    try {
      await dispatchAsync(db, {
        instance,
        channel: "in_app",
        recipientType: "user",
        recipientId: recipient,
        recipientRef: "",
        subject: recipient === plan.replacement_id ? "An approval was assigned to you" : "An approval assigned to you was reassigned",
        body: recipient === plan.replacement_id ? "An administrator assigned a workflow approval to you." : "An administrator reassigned a workflow approval that was assigned to you.",
        payload: { approval_id: approval.id, instance_id: approval.instance_id },
        tenantId: approval.tenant_id,
      });
    } catch {
      try {
        await recordEventAsync(db, { instanceId: approval.instance_id, nodeKey: approval.node_key, eventType: "approval.reassign_notification_failed", actorId: actor.id, message: "A reassignment notification could not be delivered", details: { approval_id: approval.id }, tenantId: approval.tenant_id });
      } catch {
        /* nothing safe left to do */
      }
    }
  }
  return getApprovalAsync(db, approval.id, tenantId, actor);
}
