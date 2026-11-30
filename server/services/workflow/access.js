// Department access for workflow instances, tasks and approvals (docs/ACCESS_MANAGEMENT.md).
//
// Workflow crosses departments by design: a task is handed to a person, a role, a group or a department wherever they
// are. So the rule has two parts:
//   * departments  - an instance / task / approval is owned by an organization; people who hold the workflow permission
//                    there (or below it) see and manage it, as with any protected record (plus record shares and deny);
//   * participants - whoever started an instance, or is the assignee / approver of one of its tasks or approvals (directly,
//                    through a role, group, department queue or a delegation), can always see and work on that item.
// Templates, bindings and other workflow configuration are tenant-wide and stay under the global permission.
import { queryAllAsync, queryOneAsync } from "../../db-async.js";
import { HttpError } from "../../validation.js";
import { currentActor, decide, listFilter } from "../access-control/engine.js";

const KINDS = {
  instance: { table: "workflow_instances", alias: "i", resource: "iam.workflow.instances", objectType: "workflow_instance" },
  task: { table: "workflow_tasks", alias: "t", resource: "iam.workflow.tasks", objectType: "workflow_task" },
  approval: { table: "workflow_approvals", alias: "a", resource: "iam.workflow.approvals", objectType: "workflow_approval" },
};

const marks = (list) => list.map(() => "?").join(",");
const NOW = "to_char(now() at time zone 'utc','YYYY-MM-DD HH24:MI:SS')";

async function contextFor(db, actor) {
  const roles = await queryAllAsync(
    db,
    `SELECT DISTINCT r.id, r.code FROM roles r WHERE r.id IN (
        SELECT role_id FROM user_roles WHERE user_id = ?
        UNION
        SELECT gr.role_id FROM group_members gm JOIN group_roles gr ON gr.group_id = gm.group_id WHERE gm.user_id = ?)`,
    [actor.id, actor.id]
  );
  const groups = await queryAllAsync(db, "SELECT DISTINCT group_id AS id FROM group_members WHERE user_id = ?", [actor.id]);
  return {
    userId: actor.id,
    organizationId: actor.organization_id ?? 0,
    roleIds: roles.map((r) => r.id),
    roleCodes: roles.map((r) => r.code),
    groupIds: groups.map((g) => g.id),
  };
}

const delegated = (column) =>
  `${column} IN (SELECT from_user_id FROM workflow_delegations WHERE to_user_id = ? AND status = 'active'
      AND (starts_at IS NULL OR starts_at <= ${NOW}) AND (ends_at IS NULL OR ends_at >= ${NOW}))`;

/** SQL (alias `t`) for tasks the caller is responsible for. */
function taskParticipantSql(ctx) {
  const parts = [
    "(t.assignee_type = 'user' AND t.assignee_id = ?)",
    "t.claimed_by = ?",
    "t.created_by = ?",
    `(t.assignee_type = 'user' AND ${delegated("t.assignee_id")})`,
  ];
  const params = [ctx.userId, ctx.userId, ctx.userId, ctx.userId];
  if (ctx.roleIds.length) {
    parts.push(`(t.assignee_type IN ('role','queue') AND t.assignee_id IN (${marks(ctx.roleIds)}))`);
    params.push(...ctx.roleIds);
  }
  if (ctx.roleCodes.length) {
    parts.push(`(t.assignee_type IN ('role','queue') AND t.assignee_ref IN (${marks(ctx.roleCodes)}))`);
    params.push(...ctx.roleCodes);
  }
  if (ctx.groupIds.length) {
    parts.push(`(t.assignee_type = 'group' AND t.assignee_id IN (${marks(ctx.groupIds)}))`);
    params.push(...ctx.groupIds);
  }
  if (ctx.organizationId) {
    parts.push("(t.assignee_type = 'organization' AND t.assignee_id = ?)");
    params.push(ctx.organizationId);
  }
  return { sql: `(${parts.join(" OR ")})`, params };
}

/** SQL (alias `a`) for approvals the caller has to decide. */
function approvalParticipantSql(ctx) {
  return { sql: `(a.approver_id = ? OR ${delegated("a.approver_id")})`, params: [ctx.userId, ctx.userId] };
}

function participantSql(kind, ctx) {
  if (kind === "task") return taskParticipantSql(ctx);
  if (kind === "approval") return approvalParticipantSql(ctx);
  const task = taskParticipantSql(ctx);
  const approval = approvalParticipantSql(ctx);
  return {
    sql: `(i.started_by = ? OR i.id IN (SELECT t.instance_id FROM workflow_tasks t WHERE ${task.sql}) OR i.id IN (SELECT a.instance_id FROM workflow_approvals a WHERE ${approval.sql}))`,
    params: [ctx.userId, ...task.params, ...approval.params],
  };
}

// Tasks and approvals inherit the instance's organization when they carry none of their own.
const ownerOrgColumn = (kind) =>
  kind === "instance"
    ? "i.organization_id"
    : kind === "approval"
      ? "(SELECT wi.organization_id FROM workflow_instances wi WHERE wi.id = a.instance_id)"
      : "COALESCE(t.organization_id, (SELECT wi.organization_id FROM workflow_instances wi WHERE wi.id = t.instance_id))";

/** `{ sql, params }` to AND into a list query over the aliased table, or null in a system context. */
export async function visibleClause(db, kind, tenantId) {
  const actor = currentActor();
  if (!actor) return null;
  const info = KINDS[kind];
  const access = await listFilter(db, {
    tenantId,
    resource: info.resource,
    objectType: info.objectType,
    orgColumn: ownerOrgColumn(kind),
    idColumn: `${info.alias}.id`,
  });
  if (!access) return null;
  const mine = participantSql(kind, await contextFor(db, actor));
  return { sql: `(${access.sql} OR ${mine.sql})`, params: [...access.params, ...mine.params] };
}

/**
 * Throw unless the current user may `action` this workflow item. Items outside the caller's reach look absent (404).
 * Participants may always read, may act on tasks / approvals that are theirs, and the starter may steer an instance.
 * A no-op outside a request. `row` is the loaded item.
 */
export async function assertWorkflowAccess(db, kind, row, tenantId, action = "read") {
  const actor = currentActor();
  if (!actor || !row) return;
  const info = KINDS[kind];
  const ownerOrg =
    kind === "instance"
      ? row.organization_id
      : row.organization_id ?? (await queryOneAsync(db, "SELECT organization_id FROM workflow_instances WHERE id = ?", [row.instance_id]))?.organization_id ?? null;
  const ask = (a) => decide(db, actor, { tenantId, resource: info.resource, action: a, objectType: info.objectType, objectId: row.id, ownerOrg });
  const decision = await ask(action);
  if (decision.allowed) return;

  const mine = participantSql(kind, await contextFor(db, actor));
  const isParticipant = Boolean(
    await queryOneAsync(db, `SELECT 1 AS x FROM ${info.table} ${info.alias} WHERE ${info.alias}.id = ? AND ${mine.sql}`, [row.id, ...mine.params])
  );
  if (isParticipant) {
    if (action === "read" || kind !== "instance") return;
    if (Number(row.started_by) === Number(actor.id) && action === "update") return;
  }
  const canSee = action === "read" ? false : isParticipant || (await ask("read")).allowed;
  if (!canSee) throw new HttpError(404, "Not found");
  throw new HttpError(403, "Forbidden", { reason: "record_access", resource: info.resource, action });
}

export async function assertInstanceAccessAsync(db, id, tenantId, action = "read") {
  const row = await queryOneAsync(db, "SELECT * FROM workflow_instances WHERE id = ? AND tenant_id = ?", [Number(id), Number(tenantId)]);
  await assertWorkflowAccess(db, "instance", row, tenantId, action);
}
export async function assertTaskAccessAsync(db, id, tenantId, action = "read") {
  const row = await queryOneAsync(db, "SELECT * FROM workflow_tasks WHERE id = ? AND tenant_id = ?", [Number(id), Number(tenantId)]);
  await assertWorkflowAccess(db, "task", row, tenantId, action);
}
export async function assertApprovalAccessAsync(db, id, tenantId, action = "read") {
  const row = await queryOneAsync(db, "SELECT * FROM workflow_approvals WHERE id = ? AND tenant_id = ?", [Number(id), Number(tenantId)]);
  await assertWorkflowAccess(db, "approval", row, tenantId, action);
}
