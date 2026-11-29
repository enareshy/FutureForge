// Inspection lifecycle transitions (INC-21, stage 4): start, pass, fail, cancel, waive, reopen.
//
// The rules live in the pure Stage 1 planner (inspection-transitions.js). This module adds only what needs I/O, in the
// same order and with the same guarantees as the INC-20 governed path (governance.js):
//   1. resolve the inspection (tenant-scoped, readable by the caller, otherwise the same 404),
//   2. authorize against the PERSISTED record's organization: `read` plus `update` (start, pass, fail) or `execute`
//      (cancel, waive, reopen). Nothing in the request names the organization or tenant that is checked. No
//      administrator bypass: only the ordinary permission evaluator decides,
//   3. plan with facts the server supplies (actor id from the session, time from the server clock),
//   4. in ONE transaction: the guarded update (id, tenant, version and status must all still match), the immutable
//      history row, the audit record and the domain event (the outbox row joins the transaction),
//   5. after commit, best effort: readiness invalidation and notifications. Neither can undo a committed transition.
// A refusal at any step writes nothing except, for refusals, a denial audit entry.
import { nowIso } from "../../db.js";
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";
import { HttpError } from "../../validation.js";
import { structuredLog, writeAuditAsync } from "../audit.js";
import { deliverDirectAsync } from "../notifications/delivery.js";
import { publishManufacturingQualityEventAsync } from "./events.js";
import { inspectionVersionConflict } from "./errors.js";
import { auditInspectionDenialAsync, decorateInspectionsAsync, inspectionAllowedAsync, inspectionForbidden } from "./inspection-authz.js";
import { requireReadableInspectionAsync } from "./inspection-read.js";
import { INSPECTION_TRANSITIONS, planInspectionTransition } from "./inspection-transitions.js";
import { invalidateReadinessAsync } from "./governance.js";
import { publicInspection } from "./quality.js";
import { QualityRefusal, REFUSAL } from "./transitions.js";

// Columns a transition plan may write (the planner never returns anything else).
const PLAN_COLUMNS = ["status", "performed_by", "performed_at", "sample_size", "passed_count", "failed_count"];
// Only these request fields are read, and only by the planner. Everything else (status, performed_*, organization,
// tenant, descriptive fields) is ignored.
const INPUT_KEYS = ["version", "reason", "sample_size", "passed_count", "failed_count", "finding_note"];

const HISTORY_SQL = `INSERT INTO quality_status_history
  (tenant_id, organization_id, entity_type, entity_id, entity_ref, action, from_status, to_status, reason, detail_json,
   version_before, version_after, actor_user_id, actor_username, created_at)
  VALUES (?, ?, 'quality_inspection', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

function inputFrom(body) {
  const input = {};
  for (const key of INPUT_KEYS) if (body[key] !== undefined) input[key] = body[key];
  if (input.version === undefined && body.expected_version !== undefined) input.version = body.expected_version;
  for (const key of ["sample_size", "passed_count", "failed_count"]) if (input[key] === "") delete input[key];
  return input;
}

// Readiness only distinguishes pending (PLANNED, IN_PROGRESS), failed (FAILED) and everything else.
const readinessClass = (status) => (status === "PLANNED" || status === "IN_PROGRESS" ? "pending" : status === "FAILED" ? "failed" : "other");

function notifyText(row, plan, actor) {
  const who = actor.display_name || actor.username || "A colleague";
  const verb = { cancel: "cancelled", waive: "waived", reopen: "reopened" }[plan.action];
  return { subject: `Quality inspection ${verb}`, body: `${row.inspection_ref} was ${verb} by ${who}.` };
}

async function recipients(db, row, actor) {
  const issue = row.quality_issue_id == null ? null : await queryOneAsync(db, "SELECT created_by FROM quality_issues WHERE id = ?", [row.quality_issue_id]);
  const ids = [...new Set([row.created_by, row.performed_by, issue?.created_by].filter((v) => v != null).map(Number))].filter((id) => id !== Number(actor.id));
  if (!ids.length) return [];
  return queryAllAsync(db, `SELECT id, tenant_id FROM users WHERE tenant_id = ? AND status = 'active' AND id IN (${ids.map(() => "?").join(",")})`, [row.tenant_id, ...ids]);
}

async function afterCommit(db, before, after, plan, actor, ip) {
  const tenant = Number(after.tenant_id);
  try {
    if (readinessClass(before.status) !== readinessClass(after.status)) {
      await invalidateReadinessAsync(db, tenant, after, `Quality inspection ${after.inspection_ref} changed (${plan.action})`, actor, ip, { type: "quality_inspection", ref: after.inspection_ref });
    }
  } catch (err) {
    structuredLog("quality.inspection.readiness.failed", { inspection: after.inspection_ref, message: err?.message });
  }
  if (!["cancel", "waive", "reopen"].includes(plan.action)) return;
  try {
    const text = notifyText(after, plan, actor);
    for (const user of await recipients(db, after, actor)) {
      await deliverDirectAsync(db, {
        user, tenantId: tenant, subject: text.subject, body: text.body, objectType: "quality_inspection", objectId: String(after.id),
        objectName: after.inspection_ref, deepLink: "/manufacturing-quality", idempotencyKey: `quality:inspection:${after.id}:${plan.action}:${after.version}:${user.id}`,
      });
    }
  } catch (err) {
    structuredLog("quality.inspection.notify.failed", { inspection: after.inspection_ref, message: err?.message });
  }
}

// The same decoration the read APIs use, so the lists can never differ.
const decorate = async (db, actor, item) => (await decorateInspectionsAsync(db, actor, [item]))[0];

/**
 * @param {object} body  { action, version, reason?, sample_size?, passed_count?, failed_count?, finding_note? }
 * @returns the updated public inspection with its new `version` and `allowed_transitions`
 */
export async function transitionInspectionAsync(db, tenantId, actor, ref, body, ip = null) {
  if (!actor?.id) throw new HttpError(401, "Authentication required");
  const tenant = Number(tenantId);
  const row = await requireReadableInspectionAsync(db, tenant, actor, ref);
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new QualityRefusal(400, "The request body must be an object", "invalid_input", { field: "body" });
  }
  const action = typeof body.action === "string" ? body.action : null;
  const model = action !== null && Object.hasOwn(INSPECTION_TRANSITIONS, action) ? INSPECTION_TRANSITIONS[action] : null;
  const needed = model?.permission || "update";
  if (!(await inspectionAllowedAsync(db, actor, needed, row.organization_id))) {
    await auditInspectionDenialAsync(db, actor, row, action, REFUSAL.PERMISSION, ip);
    throw inspectionForbidden();
  }

  let plan;
  try {
    plan = planInspectionTransition({ row, action, input: inputFrom(body), facts: { actorId: Number(actor.id), now: nowIso() } });
  } catch (err) {
    if (err instanceof QualityRefusal) await auditInspectionDenialAsync(db, actor, row, action, err.reason, ip);
    throw err;
  }
  if (Number(row.version) !== plan.version) {
    throw inspectionVersionConflict({ expected_version: plan.version, actual_version: Number(row.version) });
  }

  const columns = Object.keys(plan.patch).filter((c) => PLAN_COLUMNS.includes(c));
  const assignments = [...columns.map((c) => `${c} = ?`), "version = ?", "updated_by = ?", "updated_at = ?"].join(", ");
  const now = nowIso();
  const next = plan.version + 1;
  const params = [...columns.map((c) => plan.patch[c]), next, actor.id, now, row.id, tenant, plan.version, row.status];
  await transactionAsync(db, async () => {
    const result = await runAsync(db, `UPDATE quality_inspections SET ${assignments} WHERE id = ? AND tenant_id = ? AND version = ? AND status = ?`, params);
    if ((result.changes || 0) !== 1) throw inspectionVersionConflict({ expected_version: plan.version });
    await runAsync(db, HISTORY_SQL, [
      row.tenant_id, row.organization_id ?? null, row.id, row.inspection_ref, plan.action, row.status, plan.to, plan.reason,
      JSON.stringify(plan.detail || {}), plan.version, next, actor.id, actor.username || "", now,
    ]);
    await writeAuditAsync(db, {
      actor,
      action: "manufacturing-quality.inspection.transition",
      resourceType: "quality_inspection",
      resourceId: row.inspection_ref,
      details: { action: plan.action, from: row.status, to: plan.to, reason: plan.reason, version_before: plan.version, version_after: next },
      ip,
    });
    // The outbox row joins this transaction: the event exists exactly when the transition does.
    await publishManufacturingQualityEventAsync(
      db,
      {
        eventType: "QualityInspectionStatusChanged",
        objectType: "quality_inspection",
        objectId: String(row.id),
        tenantId: tenant,
        organizationId: row.organization_id ?? null,
        payload: { inspection_ref: row.inspection_ref, from: row.status, to: plan.to, action: plan.action, version: next, reopened: plan.reopen },
      },
      actor
    );
  });

  const updated = await queryOneAsync(db, "SELECT * FROM quality_inspections WHERE id = ?", [row.id]);
  await afterCommit(db, row, updated, plan, actor, ip);
  return decorate(db, actor, publicInspection(updated));
}
