// Sign-off, amendments and non-conformances on executions (docs/MES_EXECUTION_PROPOSAL.md, step E5b).
//
//   buyoff       the operator signs the job they ended (OPERATOR), and quality signs it off (QUALITY, someone else holding the quality
//                sign-off permission), each by re-entering their own password. A kind of work that requires buyoff is signed at End.
//   amendment    an ended execution is never edited. A supervisor can amend its quantities, reject reason or notes with a reason and their
//                password; the original values are kept in the amendment, and signatures given before it become invalid until given again.
//   non-conf.    a non-conformance raised from an execution that rejected quantity or measured out of tolerance, created in the
//                manufacturing-quality module (its own permissions apply) and linked back to the execution and work order.
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { writeAuditAsync } from "../audit.js";
import { guardRecord, resolveScope } from "../access-control/engine.js";
import { scopeDecision } from "../access-control/scope.js";
import { createQualityIssueAsync } from "../manufacturing-quality/quality.js";
import { EVENT_CODES, MES_CORE_RESOURCES as R, OBJECT_TYPES, SOURCE_MODULE } from "./constants.js";
import { invalidQuality, qualityConflict, qualityNotFound } from "./errors.js";
import { publishMesEvent } from "./events.js";
import { balanceOf, mayOverride } from "./execution.js";
import { nonconformingCount } from "./quality.js";
import { recordSignature, verifyOwnPassword } from "./signature.js";
import * as v from "./validation.js";

const bad = (message, details) => invalidQuality(message, details);
const isId = (ref) => /^[0-9]+$/.test(String(ref ?? "").trim());
const EPSILON = 1e-9;

async function requireExecution(db, tenantId, id, action) {
  const row = isId(id) ? await queryOneAsync(db, "SELECT * FROM mes_operation_executions WHERE id = ? AND tenant_id = ?", [Number(id), Number(tenantId)]) : null;
  if (!row) throw qualityNotFound("Execution", id);
  await guardRecord(db, { tenantId, resource: R.execution, action, objectType: OBJECT_TYPES.execution, row });
  return row;
}

// ── Buyoff ────────────────────────────────────────────────────────────────────

const publicSignature = (r) => ({ id: Number(r.id), kind: r.kind, signed_by: Number(r.signed_by), signer: r.signer ?? null, signed_at: r.signed_at, valid: r.valid === true, note: r.note || null });

export async function signatures(db, tenantId, executionId) {
  const exec = await requireExecution(db, tenantId, executionId, "read");
  const rows = await queryAllAsync(db, "SELECT s.*, u.display_name AS signer FROM mes_signatures s LEFT JOIN users u ON u.id = s.signed_by WHERE s.execution_id = ? ORDER BY s.id", [exec.id]);
  return { execution_id: Number(exec.id), items: rows.map(publicSignature), total: rows.length, signed_off: rows.some((r) => r.kind === "OPERATOR" && r.valid === true) };
}

export async function sign(db, tenantId, executionId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const exec = await requireExecution(db, tenant, executionId, "update");
  const kind = v.oneOf(String(body.kind ?? "OPERATOR").toUpperCase(), ["OPERATOR", "QUALITY"], { label: "kind", fail: bad });
  if (exec.status !== "ENDED") throw qualityConflict("A job is signed off after it has ended", { status: exec.status });
  if (!actor?.id) throw bad("A user must be signed in to sign");
  if (kind === "OPERATOR" && Number(exec.operator_user_id) !== Number(actor.id)) throw qualityConflict("Only the operator of this execution signs it as the operator", { operator: Number(exec.operator_user_id) });
  if (kind === "QUALITY") {
    if (Number(exec.operator_user_id) === Number(actor.id)) throw qualityConflict("Quality sign-off is given by someone other than the operator");
    const scope = await resolveScope(db, actor, tenant, R.qualitySignoff, "execute");
    if (scopeDecision(scope, exec.organization_id) !== "allow") throw qualityConflict("Quality sign-off needs the quality sign-off permission", { permission: `${R.qualitySignoff}:execute` });
  }
  await verifyOwnPassword(db, actor, body.password);
  const note = v.text(body.note, { max: 300, label: "note", fail: bad });
  await recordSignature(db, tenant, exec, kind, actor, note);
  await writeAuditAsync(db, { actor, action: `mes.execution.sign.${kind.toLowerCase()}`, resourceType: OBJECT_TYPES.execution, resourceId: exec.id, ip, details: { kind } });
  await publishMesEvent(db, { eventType: EVENT_CODES.EXECUTION_SIGNED, objectType: OBJECT_TYPES.execution, objectId: exec.id, tenantId: tenant, organizationId: exec.organization_id, payload: { kind } }, actor);
  return signatures(db, tenant, exec.id);
}

// ── Amendments ────────────────────────────────────────────────────────────────

const snapshot = (r) => ({ accepted: Number(r.qty_accepted), rejected: Number(r.qty_rejected), reject_reason: r.reject_reason || "", notes: r.notes || "" });

export async function listAmendments(db, tenantId, executionId) {
  const exec = await requireExecution(db, tenantId, executionId, "read");
  const rows = await queryAllAsync(db, "SELECT a.*, u.display_name AS who FROM mes_execution_amendments a LEFT JOIN users u ON u.id = a.amended_by WHERE a.execution_id = ? ORDER BY a.seq", [exec.id]);
  return { execution_id: Number(exec.id), items: rows.map((a) => ({ seq: Number(a.seq), reason: a.reason, before: v.parseJson(a.before_json, {}), after: v.parseJson(a.after_json, {}), amended_by: Number(a.amended_by), amended_by_name: a.who ?? null, amended_at: a.amended_at })), total: rows.length };
}

/**
 * A supervisor amends an ended execution: `accepted`, `rejected`, `reject_reason`, `notes`, with `reason` and their own `password`. The original
 * stays in the amendment. Quantities can change only while the operation is still running, nothing downstream has started, and the operation
 * does not produce serials or lots (those were recorded for the quantity accepted).
 */
export async function amend(db, tenantId, executionId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const exec = await requireExecution(db, tenant, executionId, "update");
  if (exec.status !== "ENDED") throw qualityConflict("Only an ended execution is amended; an open one is ended normally", { status: exec.status });
  if (!actor?.id) throw bad("A supervisor must be signed in to amend");
  if (!(await mayOverride(db, actor, tenant, exec.organization_id))) throw qualityConflict("Amending an ended execution needs the supervision permission", { permission: `${R.supervision}:execute` });
  const reason = v.text(body.reason, { max: 500, label: "reason", fail: bad });
  if (reason.length < 3) throw bad("An amendment needs a reason");
  await verifyOwnPassword(db, actor, body.password);
  const before = snapshot(exec);
  const after = {
    accepted: body.accepted === undefined ? before.accepted : Number(body.accepted),
    rejected: body.rejected === undefined ? before.rejected : Number(body.rejected),
    reject_reason: body.reject_reason === undefined ? before.reject_reason : v.text(body.reject_reason, { max: 500, label: "reject_reason", fail: bad }),
    notes: body.notes === undefined ? before.notes : v.text(body.notes, { max: 500, label: "notes", fail: bad }),
  };
  if (![after.accepted, after.rejected].every((n) => Number.isFinite(n) && n >= 0)) throw bad("accepted and rejected must be numbers of zero or more");
  if (JSON.stringify(after) === JSON.stringify(before)) throw bad("Nothing changes: give at least one different value");
  if (after.rejected > 0 && after.reject_reason.length < 3) throw bad("A rejected quantity needs reject_reason");
  const quantitiesChange = after.accepted !== before.accepted || after.rejected !== before.rejected;
  const op = await queryOneAsync(db, "SELECT * FROM mes_work_order_operations WHERE id = ?", [exec.work_order_operation_id]);
  const wo = await queryOneAsync(db, "SELECT * FROM mes_work_orders WHERE id = ?", [exec.work_order_id]);
  let amendmentId;
  await transactionAsync(db, async () => {
    await queryAllAsync(db, "SELECT id FROM mes_work_order_operations WHERE id = ? FOR UPDATE", [op.id]);
    if (quantitiesChange) {
      if (exec.kind !== "NORMAL") throw qualityConflict("Quantities of a rework execution are not amended; amend its notes or reason");
      if (op.status === "COMPLETED") throw qualityConflict("The operation is completed; its quantities flow on and cannot be amended", { status: op.status });
      const later = await queryOneAsync(db, "SELECT COUNT(*) AS c FROM mes_operation_executions e JOIN mes_work_order_operations o ON o.id = e.work_order_operation_id WHERE o.work_order_id = ? AND o.sequence > ?", [wo.id, op.sequence]);
      if (Number(later.c) > 0) throw qualityConflict("A later operation has started on these quantities; they cannot be amended", { executions: Number(later.c) });
      if (op.produces_item === true && after.accepted !== before.accepted) throw qualityConflict("This operation recorded serial numbers or lots for the accepted quantity; it cannot be changed here");
      const balance = await balanceOf(db, wo, op);
      const accounted = balance._accounted - (before.accepted + before.rejected) + (after.accepted + after.rejected);
      if (accounted > balance.received + EPSILON) throw bad(`Accepted plus rejected would be ${accounted}, more than the ${balance.received} this operation received`, { received: balance.received });
    }
    const seq = Number((await queryOneAsync(db, "SELECT COALESCE(MAX(seq), 0) AS m FROM mes_execution_amendments WHERE execution_id = ?", [exec.id])).m) + 1;
    const ts = nowIso();
    const created = await runAsync(db, "INSERT INTO mes_execution_amendments (tenant_id, organization_id, execution_id, seq, reason, before_json, after_json, amended_by, amended_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", [tenant, exec.organization_id, exec.id, seq, reason, JSON.stringify(before), JSON.stringify(after), actor.id, ts]);
    amendmentId = Number(created.lastInsertId);
    await runAsync(db, "UPDATE mes_operation_executions SET qty_accepted = ?, qty_rejected = ?, reject_reason = ?, notes = ? WHERE id = ?", [after.accepted, after.rejected, after.reject_reason, after.notes, exec.id]);
    await runAsync(db, "UPDATE mes_signatures SET valid = false WHERE execution_id = ?", [exec.id]); // what was signed is no longer what stands
  });
  await writeAuditAsync(db, { actor, action: "mes.execution.amend", resourceType: OBJECT_TYPES.execution, resourceId: exec.id, ip, details: { work_order: wo.number, operation: op.code, before, after, reason } });
  await publishMesEvent(db, { eventType: EVENT_CODES.EXECUTION_AMENDED, objectType: OBJECT_TYPES.execution, objectId: exec.id, tenantId: tenant, organizationId: exec.organization_id, payload: { work_order: wo.number, operation: op.code, amendment: amendmentId } }, actor);
  return { amendments: (await listAmendments(db, tenant, exec.id)).items, signatures_invalidated: true, execution_id: Number(exec.id), now: after };
}

// ── Non-conformances ──────────────────────────────────────────────────────────

/** Raise a non-conformance in the quality module from an execution that rejected quantity or measured out of tolerance. */
export async function raiseNonConformance(db, tenantId, executionId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const exec = await requireExecution(db, tenant, executionId, "update");
  if (!actor?.id) throw bad("A user must be signed in to raise a non-conformance");
  if (exec.status !== "ENDED") throw qualityConflict("A non-conformance is raised once the execution has ended", { status: exec.status });
  const nonconforming = await nonconformingCount(db, exec.id);
  const rejected = Number(exec.qty_rejected || 0);
  if (rejected <= 0 && nonconforming === 0) throw qualityConflict("Nothing was rejected and no measurement was out of tolerance on this execution");
  const wo = await queryOneAsync(db, "SELECT * FROM mes_work_orders WHERE id = ?", [exec.work_order_id]);
  const op = await queryOneAsync(db, "SELECT * FROM mes_work_order_operations WHERE id = ?", [exec.work_order_operation_id]);
  const evidence = [];
  if (rejected > 0) evidence.push(`${rejected} rejected${exec.reject_reason ? ` (${exec.reject_reason})` : ""}`);
  if (nonconforming > 0) evidence.push(`${nonconforming} measurement(s) out of tolerance`);
  const issue = await createQualityIssueAsync(
    db,
    tenant,
    {
      title: v.text(body.title, { max: 200, label: "title", fail: bad }) || `Non-conformance: ${wo.number} ${op.code}`,
      description: v.text(body.description, { max: 2000, label: "description", fail: bad }) || `${evidence.join("; ")} at operation ${op.code} (${op.name}) of work order ${wo.number}.`,
      issue_type: "NONCONFORMANCE",
      severity: body.severity ? v.oneOf(String(body.severity).toUpperCase(), ["LOW", "MEDIUM", "HIGH", "CRITICAL"], { label: "severity", fail: bad }) : "MEDIUM",
      organization_id: wo.organization_id,
      project_id: wo.project_id ?? null, // the issue is the work order's project's
      source_ref: `mes:${wo.number}:${op.code}:execution-${exec.id}`,
      metadata: { work_order: wo.number, operation: op.code, execution_id: Number(exec.id), rejected, nonconforming_measurements: nonconforming },
    },
    actor,
    ip
  );
  await runAsync(db, "INSERT INTO mes_execution_ncs (tenant_id, organization_id, execution_id, work_order_id, issue_code, issue_ref, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [tenant, exec.organization_id, exec.id, wo.id, issue.code, issue.issue_ref ?? "", actor.id, nowIso()]);
  await writeAuditAsync(db, { actor, action: "mes.non_conformance.raise", resourceType: OBJECT_TYPES.execution, resourceId: exec.id, ip, details: { issue: issue.code, work_order: wo.number, operation: op.code } });
  await publishMesEvent(db, { eventType: EVENT_CODES.NON_CONFORMANCE_RAISED, objectType: OBJECT_TYPES.execution, objectId: exec.id, tenantId: tenant, organizationId: exec.organization_id, payload: { issue: issue.code, work_order: wo.number, operation: op.code } }, actor);
  return { issue, execution_id: Number(exec.id), work_order: wo.number, operation: op.code, source_module: SOURCE_MODULE };
}

export async function workOrderNonConformances(db, tenantId, woRef) {
  const wo = await queryOneAsync(db, "SELECT * FROM mes_work_orders WHERE tenant_id = ? AND (number = ? OR id = ?)", [Number(tenantId), String(woRef).trim().toUpperCase(), isId(woRef) ? Number(woRef) : 0]);
  if (!wo) throw qualityNotFound("Work order", woRef);
  await guardRecord(db, { tenantId, resource: R.workOrders, action: "read", objectType: OBJECT_TYPES.workOrder, row: wo });
  const rows = await queryAllAsync(db, "SELECT n.*, q.title, q.status, q.severity FROM mes_execution_ncs n LEFT JOIN quality_issues q ON q.tenant_id = n.tenant_id AND q.code = n.issue_code WHERE n.work_order_id = ? ORDER BY n.id", [wo.id]);
  return { work_order: wo.number, items: rows.map((r) => ({ execution_id: Number(r.execution_id), issue_code: r.issue_code, issue_ref: r.issue_ref, title: r.title ?? null, status: r.status ?? null, severity: r.severity ?? null, raised_at: r.created_at })), total: rows.length, source_module: SOURCE_MODULE };
}
