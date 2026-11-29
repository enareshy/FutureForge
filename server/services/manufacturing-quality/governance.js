// Governed status changes for quality issues and corrective actions (INC-20).
//
// Every status change - through the explicit transition endpoints and through the legacy PUT routes - ends here.
// The rules live in the pure planner (transitions.js); this module adds what needs I/O: authorization against the
// PERSISTED record's organization, facts from the database, an atomic version-and-status guarded update, the
// immutable status-history row, the audit record, then (after commit, best effort) the event, readiness
// invalidation and notifications. Synchronous and asynchronous twins do exactly the same steps.
//
// Identity: the actor always comes from the authenticated request. Nothing here reads a user id from the body.
import { queryAll, queryOne, run, nowIso, transaction } from "../../db.js";
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";
import { writeAudit, writeAuditAsync } from "../audit.js";
import { checkPermission, checkPermissionAsync } from "../authorization.js";
import { ancestorOrganizationIds, ancestorOrganizationIdsAsync } from "../orgs.js";
import { deliverDirect, deliverDirectAsync } from "../notifications/delivery.js";
import { updateRow, updateRowAsync } from "../requirements/sql.js";
import { auditReadinessStale, auditReadinessStaleAsync, publishManufacturingQualityEvent, publishManufacturingQualityEventAsync } from "./events.js";
import { structuredLog } from "../audit.js";
import { getConfig, getConfigAsync } from "./configuration.js";
import { MANUFACTURING_QUALITY_RESOURCES as RES } from "./constants.js";
import { issueConflict, actionConflict } from "./errors.js";
import {
  ACTION_OPEN,
  ACTION_TRANSITIONS,
  GOVERNED,
  ISSUE_ACTIVE,
  ISSUE_TRANSITIONS,
  INITIAL_STATUS,
  QualityRefusal,
  REFUSAL,
  actionForActionMove,
  actionForIssueMove,
  allowedTransitions,
  planActionTransition,
  planIssueTransition,
} from "./transitions.js";
import { HttpError } from "../../validation.js";

// An exported object so DB-free tests can substitute scripted answers; production code never reassigns it.
export const qualityPermissions = { sync: checkPermission, async: checkPermissionAsync };

const KIND = {
  issue: { table: "quality_issues", entity: "quality_issue", resource: RES.issues, refCol: "issue_ref", slug: "issue", cols: ["status", "disposition"], conflict: issueConflict },
  action: {
    table: "quality_corrective_actions",
    entity: "quality_corrective_action",
    resource: RES.correctiveActions,
    refCol: "action_ref",
    slug: "corrective-action",
    cols: ["status", "implemented_at", "verified_at", "verified_by", "effectiveness"],
    conflict: actionConflict,
  },
};

// Fields the server owns. A caller can never set them; they are removed from any update body.
const ISSUE_SERVER_FIELDS = ["detected_by", "created_by", "updated_by"];
const ACTION_SERVER_FIELDS = ["implemented_at", "verified_at", "verified_by", "effectiveness", "created_by", "updated_by"];
const IGNORED_KEYS = new Set([...ISSUE_SERVER_FIELDS, ...ACTION_SERVER_FIELDS, "organization_id", "organizationId", "tenant_id"]);
const TRANSITION_KEYS = new Set(["status", "disposition", "reason", "comment", "version", "expected_version", "action", "effectiveness"]);

function stripped(body, fields) {
  const copy = { ...(body || {}) };
  for (const f of fields) delete copy[f];
  return copy;
}

const lowerBool = (v) => !(v === false || v === 0 || v === "0" || v === "false");

// ── Authorization ───────────────────────────────────────────────────────────────────────────────

function denial(db, actor, kind, row, plan, reason, ip) {
  writeAudit(db, {
    actor,
    action: `manufacturing-quality.${KIND[kind].slug}.transition.denied`,
    resourceType: KIND[kind].entity,
    resourceId: row[KIND[kind].refCol],
    details: { action: plan, reason, from: row.status },
    ip,
  });
}

async function denialAsync(db, actor, kind, row, plan, reason, ip) {
  await writeAuditAsync(db, {
    actor,
    action: `manufacturing-quality.${KIND[kind].slug}.transition.denied`,
    resourceType: KIND[kind].entity,
    resourceId: row[KIND[kind].refCol],
    details: { action: plan, reason, from: row.status },
    ip,
  });
}

function forbidden() {
  return new QualityRefusal(403, "You are not allowed to do that", REFUSAL.PERMISSION);
}

// The check uses the organization stored on the record, never one named in the request.
function hasPermission(db, actor, kind, permission, organizationId) {
  if (!actor?.id) return false;
  try {
    return qualityPermissions.sync(db, actor.id, KIND[kind].resource, permission, { organizationId: organizationId || 0 }).allowed === true;
  } catch {
    return false;
  }
}

async function hasPermissionAsync(db, actor, kind, permission, organizationId) {
  if (!actor?.id) return false;
  try {
    return (await qualityPermissions.async(db, actor.id, KIND[kind].resource, permission, { organizationId: organizationId || 0 })).allowed === true;
  } catch {
    return false;
  }
}

// ── Facts ───────────────────────────────────────────────────────────────────────────────────────

function separation(db, tenant) {
  try {
    return lowerBool(getConfig(db, tenant, "separation_of_duties"));
  } catch {
    return true; // fail closed: the rule is on unless a tenant explicitly turns it off
  }
}

async function separationAsync(db, tenant) {
  try {
    return lowerBool(await getConfigAsync(db, tenant, "separation_of_duties"));
  } catch {
    return true;
  }
}

const LAST_ACTOR_SQL =
  "SELECT actor_user_id FROM quality_status_history WHERE tenant_id = ? AND entity_type = ? AND entity_id = ? AND to_status = ? AND action = ? ORDER BY id DESC LIMIT 1";

// Records that reached RESOLVED / IMPLEMENTED before the status history existed have no history row. The only other
// persisted evidence of who made that change is the domain event the old code published for it (its actor and its
// from/to payload). It is used when present and never guessed from `updated_by`, which also changes on later edits.
// When neither exists the identity is simply unknown and separation of duties cannot be shown to hold.
const LEGACY_EVENT_SQL =
  "SELECT actor_id, payload_json FROM event_records WHERE tenant_id = ? AND event_type_code = ? AND source_object_type = ? AND source_object_id = ? ORDER BY id DESC LIMIT 25";
const LEGACY_EVENT = { quality_issue: "QualityIssueStatusChanged", quality_corrective_action: "CorrectiveActionChanged" };

function legacyActorFromEvents(rows, toStatus) {
  for (const r of rows) {
    let payload = null;
    try {
      payload = JSON.parse(r.payload_json || "{}");
    } catch {
      payload = null;
    }
    if (payload && payload.to === toStatus && payload.from !== toStatus) return r.actor_id == null ? null : Number(r.actor_id);
  }
  return null;
}

function lastActor(db, row, entity, toStatus, action) {
  const h = queryOne(db, LAST_ACTOR_SQL, [row.tenant_id, entity, row.id, toStatus, action]);
  if (h?.actor_user_id != null) return Number(h.actor_user_id);
  return legacyActorFromEvents(queryAll(db, LEGACY_EVENT_SQL, [row.tenant_id, LEGACY_EVENT[entity], entity, String(row.id)]), toStatus);
}

async function lastActorAsync(db, row, entity, toStatus, action) {
  const h = await queryOneAsync(db, LAST_ACTOR_SQL, [row.tenant_id, entity, row.id, toStatus, action]);
  if (h?.actor_user_id != null) return Number(h.actor_user_id);
  return legacyActorFromEvents(await queryAllAsync(db, LEGACY_EVENT_SQL, [row.tenant_id, LEGACY_EVENT[entity], entity, String(row.id)]), toStatus);
}

function ownerEligibleFor(db, row) {
  if (row.owner_user_id == null) return false;
  const owner = queryOne(db, "SELECT id, status, tenant_id, organization_id FROM users WHERE id = ?", [Number(row.owner_user_id)]);
  if (!owner || owner.status !== "active" || Number(owner.tenant_id) !== Number(row.tenant_id)) return false;
  if (row.organization_id == null) return true;
  return ancestorOrganizationIds(db, owner.organization_id).map(Number).includes(Number(row.organization_id));
}

async function ownerEligibleForAsync(db, row) {
  if (row.owner_user_id == null) return false;
  const owner = await queryOneAsync(db, "SELECT id, status, tenant_id, organization_id FROM users WHERE id = ?", [Number(row.owner_user_id)]);
  if (!owner || owner.status !== "active" || Number(owner.tenant_id) !== Number(row.tenant_id)) return false;
  if (row.organization_id == null) return true;
  return (await ancestorOrganizationIdsAsync(db, owner.organization_id)).map(Number).includes(Number(row.organization_id));
}

function issueFacts(db, row, actor) {
  return {
    actorId: actor.id,
    linkedActions: queryAll(db, "SELECT status FROM quality_corrective_actions WHERE tenant_id = ? AND quality_issue_id = ?", [row.tenant_id, row.id]),
    resolverUserId: lastActor(db, row, "quality_issue", "RESOLVED", "resolve"),
    separationOfDuties: separation(db, row.tenant_id),
  };
}

async function issueFactsAsync(db, row, actor) {
  return {
    actorId: actor.id,
    linkedActions: await queryAllAsync(db, "SELECT status FROM quality_corrective_actions WHERE tenant_id = ? AND quality_issue_id = ?", [row.tenant_id, row.id]),
    resolverUserId: await lastActorAsync(db, row, "quality_issue", "RESOLVED", "resolve"),
    separationOfDuties: await separationAsync(db, row.tenant_id),
  };
}

function actionFacts(db, row, actor) {
  return {
    actorId: actor.id,
    now: nowIso(),
    ownerEligible: ownerEligibleFor(db, row),
    implementerUserId: lastActor(db, row, "quality_corrective_action", "IMPLEMENTED", "implement"),
    separationOfDuties: separation(db, row.tenant_id),
  };
}

async function actionFactsAsync(db, row, actor) {
  return {
    actorId: actor.id,
    now: nowIso(),
    ownerEligible: await ownerEligibleForAsync(db, row),
    implementerUserId: await lastActorAsync(db, row, "quality_corrective_action", "IMPLEMENTED", "implement"),
    separationOfDuties: await separationAsync(db, row.tenant_id),
  };
}

// ── Persistence ─────────────────────────────────────────────────────────────────────────────────

function guardedSql(kind, row, plan, actor) {
  const cfg = KIND[kind];
  const cols = Object.keys(plan.patch).filter((c) => cfg.cols.includes(c));
  const assignments = [...cols.map((c) => `${c} = ?`), "version = ?", "updated_by = ?", "updated_at = ?"].join(", ");
  const params = [...cols.map((c) => plan.patch[c]), plan.version + 1, actor.id, nowIso(), row.id, plan.version, row.status];
  return { sql: `UPDATE ${cfg.table} SET ${assignments} WHERE id = ? AND version = ? AND status = ?`, params };
}

const HISTORY_SQL = `INSERT INTO quality_status_history
  (tenant_id, organization_id, entity_type, entity_id, entity_ref, action, from_status, to_status, reason, detail_json,
   version_before, version_after, actor_user_id, actor_username, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

function historyParams(kind, row, plan, actor) {
  return [
    row.tenant_id,
    row.organization_id ?? null,
    KIND[kind].entity,
    row.id,
    row[KIND[kind].refCol],
    plan.action,
    row.status,
    plan.to,
    plan.reason,
    JSON.stringify(plan.detail || {}),
    plan.version,
    plan.version + 1,
    actor.id,
    actor.username || "",
    nowIso(),
  ];
}

function auditEntry(kind, row, plan, actor, ip) {
  return {
    actor,
    action: `manufacturing-quality.${KIND[kind].slug}.transition`,
    resourceType: KIND[kind].entity,
    resourceId: row[KIND[kind].refCol],
    details: { action: plan.action, from: row.status, to: plan.to, reason: plan.reason, version_before: plan.version, version_after: plan.version + 1 },
    ip,
  };
}

function persist(db, kind, row, plan, actor, ip) {
  transaction(db, () => {
    const g = guardedSql(kind, row, plan, actor);
    if ((run(db, g.sql, g.params).changes || 0) !== 1) throw KIND[kind].conflict({ reason: "stale", expected_version: plan.version });
    run(db, HISTORY_SQL, historyParams(kind, row, plan, actor));
    writeAudit(db, auditEntry(kind, row, plan, actor, ip));
  });
  return queryOne(db, `SELECT * FROM ${KIND[kind].table} WHERE id = ?`, [row.id]);
}

async function persistAsync(db, kind, row, plan, actor, ip) {
  await transactionAsync(db, async () => {
    const g = guardedSql(kind, row, plan, actor);
    if (((await runAsync(db, g.sql, g.params)).changes || 0) !== 1) throw KIND[kind].conflict({ reason: "stale", expected_version: plan.version });
    await runAsync(db, HISTORY_SQL, historyParams(kind, row, plan, actor));
    await writeAuditAsync(db, auditEntry(kind, row, plan, actor, ip));
  });
  return queryOneAsync(db, `SELECT * FROM ${KIND[kind].table} WHERE id = ?`, [row.id]);
}

// ── After commit (best effort: none of this may undo a valid transition) ─────────────────────────

function crossesBoundary(set, from, to) {
  return set.includes(from) !== set.includes(to);
}

function readinessObjects(issue) {
  return [issue.product_object_id, issue.operation_object_id].filter((v) => v != null).map(Number);
}

function invalidateReadiness(db, tenant, issue, reason, actor, ip) {
  const ids = readinessObjects(issue);
  if (!ids.length) return 0;
  let stale = true;
  try {
    stale = lowerBool(getConfig(db, tenant, "stale_on_source_change"));
  } catch {
    stale = true;
  }
  if (!stale) return 0;
  const marks = ids.map(() => "?").join(",");
  const rows = queryAll(db, `SELECT id, evaluation_ref FROM quality_readiness_evaluations WHERE tenant_id = ? AND stale = 0 AND subject_object_id IN (${marks})`, [tenant, ...ids]);
  let marked = 0;
  for (const r of rows) {
    try {
      // The flag and its audit evidence are written together: if recording the audit fails, the flag is rolled back
      // too, so an evaluation is never marked stale without a trace of why.
      transaction(db, () => {
        updateRow(db, "quality_readiness_evaluations", r.id, { stale: 1, stale_reason: reason.slice(0, 300) }, { columns: ["stale", "stale_reason"] });
        auditReadinessStale(db, { actor, tenantId: tenant, organizationId: issue.organization_id, evaluationRef: r.evaluation_ref, reason, sourceRecord: { type: "quality_issue", ref: issue.issue_ref }, ip });
      });
      marked += 1;
      publishManufacturingQualityEvent(db, { eventType: "ReleaseReadinessStale", objectType: "quality_readiness_evaluation", objectId: String(r.id), tenantId: tenant, payload: { evaluation_ref: r.evaluation_ref, reason } }, actor);
    } catch (err) {
      structuredLog("quality.readiness.invalidate.failed", { evaluation: r.evaluation_ref, message: err?.message });
    }
  }
  return marked;
}

// `source` names the changed record in the audit evidence; it defaults to the issue (INC-20 callers are unchanged).
export async function invalidateReadinessAsync(db, tenant, issue, reason, actor, ip, source = null) {
  const ids = readinessObjects(issue);
  if (!ids.length) return 0;
  let stale = true;
  try {
    stale = lowerBool(await getConfigAsync(db, tenant, "stale_on_source_change"));
  } catch {
    stale = true;
  }
  if (!stale) return 0;
  const marks = ids.map(() => "?").join(",");
  const rows = await queryAllAsync(db, `SELECT id, evaluation_ref FROM quality_readiness_evaluations WHERE tenant_id = ? AND stale = 0 AND subject_object_id IN (${marks})`, [tenant, ...ids]);
  let marked = 0;
  for (const r of rows) {
    try {
      await transactionAsync(db, async () => {
        await updateRowAsync(db, "quality_readiness_evaluations", r.id, { stale: 1, stale_reason: reason.slice(0, 300) }, { columns: ["stale", "stale_reason"] });
        await auditReadinessStaleAsync(db, { actor, tenantId: tenant, organizationId: issue.organization_id, evaluationRef: r.evaluation_ref, reason, sourceRecord: source || { type: "quality_issue", ref: issue.issue_ref }, ip });
      });
      marked += 1;
      await publishManufacturingQualityEventAsync(db, { eventType: "ReleaseReadinessStale", objectType: "quality_readiness_evaluation", objectId: String(r.id), tenantId: tenant, payload: { evaluation_ref: r.evaluation_ref, reason } }, actor);
    } catch (err) {
      structuredLog("quality.readiness.invalidate.failed", { evaluation: r.evaluation_ref, message: err?.message });
    }
  }
  return marked;
}

function recipientIds(candidates, actor) {
  return [...new Set(candidates.filter((v) => v != null).map(Number))].filter((id) => id !== Number(actor.id));
}

function notifyBody(kind, row, plan, actor) {
  const who = actor.display_name || actor.username || "A colleague";
  const verb = plan.action === "cancel" ? "cancelled" : "reopened";
  return { subject: `Quality ${kind === "issue" ? "issue" : "corrective action"} ${verb}`, body: `${row[KIND[kind].refCol]} was ${verb} by ${who}.` };
}

function notifyList(db, kind, row, plan, actor) {
  const ids = [];
  if (kind === "issue") {
    ids.push(row.created_by, ...queryAll(db, "SELECT owner_user_id FROM quality_corrective_actions WHERE tenant_id = ? AND quality_issue_id = ? AND status IN ('OPEN','IN_PROGRESS','IMPLEMENTED')", [row.tenant_id, row.id]).map((r) => r.owner_user_id));
  } else {
    const issue = queryOne(db, "SELECT created_by FROM quality_issues WHERE id = ?", [row.quality_issue_id]);
    ids.push(row.owner_user_id, issue?.created_by);
  }
  const list = recipientIds(ids, actor);
  if (!list.length) return [];
  return queryAll(db, `SELECT id, tenant_id FROM users WHERE tenant_id = ? AND status = 'active' AND id IN (${list.map(() => "?").join(",")})`, [row.tenant_id, ...list]);
}

async function notifyListAsync(db, kind, row, plan, actor) {
  const ids = [];
  if (kind === "issue") {
    ids.push(row.created_by, ...(await queryAllAsync(db, "SELECT owner_user_id FROM quality_corrective_actions WHERE tenant_id = ? AND quality_issue_id = ? AND status IN ('OPEN','IN_PROGRESS','IMPLEMENTED')", [row.tenant_id, row.id])).map((r) => r.owner_user_id));
  } else {
    const issue = await queryOneAsync(db, "SELECT created_by FROM quality_issues WHERE id = ?", [row.quality_issue_id]);
    ids.push(row.owner_user_id, issue?.created_by);
  }
  const list = recipientIds(ids, actor);
  if (!list.length) return [];
  return queryAllAsync(db, `SELECT id, tenant_id FROM users WHERE tenant_id = ? AND status = 'active' AND id IN (${list.map(() => "?").join(",")})`, [row.tenant_id, ...list]);
}

function afterCommit(db, kind, before, after, plan, actor, ip) {
  const tenant = Number(after.tenant_id);
  try {
    const issue = kind === "issue" ? after : queryOne(db, "SELECT * FROM quality_issues WHERE id = ?", [after.quality_issue_id]);
    const payload = kind === "issue"
      ? { issue_ref: after.issue_ref, severity: after.severity, from: before.status, to: after.status, action: plan.action, version: after.version, reopened: plan.reopen }
      : { action_ref: after.action_ref, issue_ref: issue?.issue_ref, from: before.status, to: after.status, action: plan.action, version: after.version, reopened: plan.reopen };
    publishManufacturingQualityEvent(
      db,
      { eventType: kind === "issue" ? "QualityIssueStatusChanged" : "CorrectiveActionChanged", objectType: KIND[kind].entity, objectId: String(after.id), tenantId: tenant, organizationId: after.organization_id, payload },
      actor
    );
    const set = kind === "issue" ? ISSUE_ACTIVE : ACTION_OPEN;
    if (issue && (plan.reopen || plan.action === "cancel" || crossesBoundary(set, before.status, after.status))) {
      invalidateReadiness(db, tenant, issue, `Quality ${KIND[kind].slug} ${after[KIND[kind].refCol]} changed (${plan.action})`, actor, ip);
    }
    if (plan.reopen || plan.action === "cancel") {
      const text = notifyBody(kind, after, plan, actor);
      for (const user of notifyList(db, kind, after, plan, actor)) {
        deliverDirect(db, {
          user, tenantId: tenant, subject: text.subject, body: text.body, objectType: KIND[kind].entity, objectId: String(after.id),
          objectName: after[KIND[kind].refCol], deepLink: "/manufacturing-quality", idempotencyKey: `quality:${kind}:${after.id}:${plan.action}:${after.version}:${user.id}`,
        });
      }
    }
  } catch {
    /* the transition is committed; follow-up work is best effort */
  }
}

async function afterCommitAsync(db, kind, before, after, plan, actor, ip) {
  const tenant = Number(after.tenant_id);
  try {
    const issue = kind === "issue" ? after : await queryOneAsync(db, "SELECT * FROM quality_issues WHERE id = ?", [after.quality_issue_id]);
    const payload = kind === "issue"
      ? { issue_ref: after.issue_ref, severity: after.severity, from: before.status, to: after.status, action: plan.action, version: after.version, reopened: plan.reopen }
      : { action_ref: after.action_ref, issue_ref: issue?.issue_ref, from: before.status, to: after.status, action: plan.action, version: after.version, reopened: plan.reopen };
    await publishManufacturingQualityEventAsync(
      db,
      { eventType: kind === "issue" ? "QualityIssueStatusChanged" : "CorrectiveActionChanged", objectType: KIND[kind].entity, objectId: String(after.id), tenantId: tenant, organizationId: after.organization_id, payload },
      actor
    );
    const set = kind === "issue" ? ISSUE_ACTIVE : ACTION_OPEN;
    if (issue && (plan.reopen || plan.action === "cancel" || crossesBoundary(set, before.status, after.status))) {
      await invalidateReadinessAsync(db, tenant, issue, `Quality ${KIND[kind].slug} ${after[KIND[kind].refCol]} changed (${plan.action})`, actor, ip);
    }
    if (plan.reopen || plan.action === "cancel") {
      const text = notifyBody(kind, after, plan, actor);
      for (const user of await notifyListAsync(db, kind, after, plan, actor)) {
        await deliverDirectAsync(db, {
          user, tenantId: tenant, subject: text.subject, body: text.body, objectType: KIND[kind].entity, objectId: String(after.id),
          objectName: after[KIND[kind].refCol], deepLink: "/manufacturing-quality", idempotencyKey: `quality:${kind}:${after.id}:${plan.action}:${after.version}:${user.id}`,
        });
      }
    }
  } catch {
    /* the transition is committed; follow-up work is best effort */
  }
}

// ── Transitions ─────────────────────────────────────────────────────────────────────────────────

function requireActor(actor) {
  if (!actor?.id) throw new HttpError(401, "Authentication required");
}

function planFor(kind, row, name, input, facts) {
  return kind === "issue" ? planIssueTransition({ issue: row, action: name, input, facts }) : planActionTransition({ row, action: name, input, facts });
}

function modelFor(kind, name) {
  return (kind === "issue" ? ISSUE_TRANSITIONS : ACTION_TRANSITIONS)[name];
}

export function transitionRow(db, kind, row, name, input, actor, ip) {
  requireActor(actor);
  const model = modelFor(kind, name);
  const needed = model?.permission || "update";
  if (!hasPermission(db, actor, kind, "read", row.organization_id) || !hasPermission(db, actor, kind, needed, row.organization_id)) {
    denial(db, actor, kind, row, name, REFUSAL.PERMISSION, ip);
    throw forbidden();
  }
  let plan;
  try {
    const facts = kind === "issue" ? issueFacts(db, row, actor) : actionFacts(db, row, actor);
    plan = planFor(kind, row, name, input, facts);
  } catch (err) {
    if (err instanceof QualityRefusal) denial(db, actor, kind, row, name, err.reason, ip);
    throw err;
  }
  const updated = persist(db, kind, row, plan, actor, ip);
  afterCommit(db, kind, row, updated, plan, actor, ip);
  return updated;
}

export async function transitionRowAsync(db, kind, row, name, input, actor, ip) {
  requireActor(actor);
  const model = modelFor(kind, name);
  const needed = model?.permission || "update";
  if (!(await hasPermissionAsync(db, actor, kind, "read", row.organization_id)) || !(await hasPermissionAsync(db, actor, kind, needed, row.organization_id))) {
    await denialAsync(db, actor, kind, row, name, REFUSAL.PERMISSION, ip);
    throw forbidden();
  }
  let plan;
  try {
    const facts = kind === "issue" ? await issueFactsAsync(db, row, actor) : await actionFactsAsync(db, row, actor);
    plan = planFor(kind, row, name, input, facts);
  } catch (err) {
    if (err instanceof QualityRefusal) await denialAsync(db, actor, kind, row, name, err.reason, ip);
    throw err;
  }
  const updated = await persistAsync(db, kind, row, plan, actor, ip);
  await afterCommitAsync(db, kind, row, updated, plan, actor, ip);
  return updated;
}

function inputFrom(body) {
  return { version: body.version ?? body.expected_version, reason: body.reason ?? body.comment, disposition: body.disposition, effectiveness: body.effectiveness };
}

// ── Updates through the existing PUT routes ─────────────────────────────────────────────────────

/** Returns { transition: actionName } when the body asks for a status change, else null. Refuses unknown moves. */
export function statusMoveRequest(kind, row, body) {
  const wanted = body.status === undefined || body.status === null ? null : String(body.status).trim().toUpperCase();
  const explicit = typeof body.action === "string" && body.action.trim() ? body.action.trim() : null;
  if (!explicit && (wanted === null || wanted === row.status)) return null;
  const name = explicit || (kind === "issue" ? actionForIssueMove(row.status, wanted) : actionForActionMove(row.status, wanted, String(body.effectiveness || "").toUpperCase()));
  if (!name) throw new QualityRefusal(409, `This ${kind} cannot move from ${row.status} to ${wanted}`, REFUSAL.INVALID_STATE, { from: row.status, to: wanted });
  // Server-owned fields and organization hints are ignored (never trusted); anything else is a different edit.
  const others = Object.keys(body).filter((k) => !TRANSITION_KEYS.has(k) && !IGNORED_KEYS.has(k));
  if (others.length) throw new QualityRefusal(400, "Change the status on its own, without editing other fields in the same request", REFUSAL.INVALID_STATE, { fields: others });
  return { name };
}

export function guardPlainEdit(db, kind, row, actor, ip) {
  requireActor(actor);
  if (!hasPermission(db, actor, kind, "update", row.organization_id)) {
    denial(db, actor, kind, row, "edit", REFUSAL.PERMISSION, ip);
    throw forbidden();
  }
  if (row.status === "CLOSED" || row.status === "CANCELLED") {
    denial(db, actor, kind, row, "edit", REFUSAL.IMMUTABLE, ip);
    throw new QualityRefusal(409, `A ${row.status} record cannot be edited. Reopen it first`, REFUSAL.IMMUTABLE, { status: row.status });
  }
}

export async function guardPlainEditAsync(db, kind, row, actor, ip) {
  requireActor(actor);
  if (!(await hasPermissionAsync(db, actor, kind, "update", row.organization_id))) {
    await denialAsync(db, actor, kind, row, "edit", REFUSAL.PERMISSION, ip);
    throw forbidden();
  }
  if (row.status === "CLOSED" || row.status === "CANCELLED") {
    await denialAsync(db, actor, kind, row, "edit", REFUSAL.IMMUTABLE, ip);
    throw new QualityRefusal(409, `A ${row.status} record cannot be edited. Reopen it first`, REFUSAL.IMMUTABLE, { status: row.status });
  }
}

export const serverFields = { issue: ISSUE_SERVER_FIELDS, action: ACTION_SERVER_FIELDS };
export const withoutServerFields = (kind, body) => stripped(body, kind === "issue" ? ISSUE_SERVER_FIELDS : ACTION_SERVER_FIELDS);
export { inputFrom, INITIAL_STATUS };

// ── Creation ────────────────────────────────────────────────────────────────────────────────────

export function assertInitialStatus(kind, body) {
  if (body.status === undefined || body.status === null || body.status === "") return;
  if (String(body.status).trim().toUpperCase() !== INITIAL_STATUS[kind]) {
    throw new QualityRefusal(400, `A new ${kind === "issue" ? "issue" : "corrective action"} always starts as ${INITIAL_STATUS[kind]}`, REFUSAL.INVALID_STATE, { initial: INITIAL_STATUS[kind] });
  }
}

export function authorizeCreate(db, kind, body, actor) {
  requireActor(actor);
  if (!hasPermission(db, actor, kind, "create", body.organization_id ?? null)) throw forbidden();
}

export async function authorizeCreateAsync(db, kind, body, actor) {
  requireActor(actor);
  if (!(await hasPermissionAsync(db, actor, kind, "create", body.organization_id ?? null))) throw forbidden();
}

/** Throws unless the user can own work in this tenant and organization. */
export function assertOwnerEligible(db, tenant, organizationId, ownerId) {
  if (ownerId == null) return;
  if (!ownerEligibleFor(db, { owner_user_id: ownerId, tenant_id: tenant, organization_id: organizationId ?? null })) {
    throw new QualityRefusal(400, "The owner must be an active user of this tenant and organization", REFUSAL.OWNER_INELIGIBLE);
  }
}

export async function assertOwnerEligibleAsync(db, tenant, organizationId, ownerId) {
  if (ownerId == null) return;
  if (!(await ownerEligibleForAsync(db, { owner_user_id: ownerId, tenant_id: tenant, organization_id: organizationId ?? null }))) {
    throw new QualityRefusal(400, "The owner must be an active user of this tenant and organization", REFUSAL.OWNER_INELIGIBLE);
  }
}


// ── allowed_transitions (UI guidance) ───────────────────────────────────────────────────────────

export async function decorateAsync(db, kind, items, actor) {
  const cache = new Map();
  const perms = async (org) => {
    const key = org ?? 0;
    if (!cache.has(key)) {
      cache.set(key, {
        canUpdate: await hasPermissionAsync(db, actor, kind, "update", key),
        canExecute: await hasPermissionAsync(db, actor, kind, GOVERNED, key),
      });
    }
    return cache.get(key);
  };
  const out = [];
  for (const item of items) {
    if (!item) {
      out.push(item);
      continue;
    }
    out.push({ ...item, allowed_transitions: allowedTransitions(kind, item, await perms(item.organization_id)) });
  }
  return out;
}
