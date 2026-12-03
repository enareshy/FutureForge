// Digital work instructions (FR-015, docs/MES_CORE.md "Work instructions"): an operation's step-by-step instructions, and what the operator ticked off.
//
//   - A step has its text, a position, and may be a **safety** step (it shows a warning and is completed only with an explicit acknowledgement), **mandatory**
//     (every mandatory step must be done, in some execution of the work order operation, before the operation can end) and may point at a **document**
//     (a PDM item of type DOCUMENT: a drawing, a standard, a video). A step whose document is missing is shown as such, never silently dropped.
//   - Steps belong to the operation of the process plan, so they are frozen with a released plan and copied when a plan is revised.
//   - The operator completes a step of an open execution; the server stamps the time (the device's corrected time for what a terminal kept while offline),
//     and a step completed once stays completed: it is evidence, not a tick that can be undone.
import { queryAllAsync, queryOneAsync, runAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { writeAuditAsync } from "../audit.js";
import { guardRecord } from "../access-control/engine.js";
import { MES_CORE_RESOURCES as R, OBJECT_TYPES, SOURCE_MODULE } from "./constants.js";
import { executionNotFound, executionState, invalidExecution, invalidOperation, operationNotFound } from "./errors.js";
import { assertEditable, requirePlan } from "./plans.js";
import { toStore } from "./time.js";
import * as v from "./validation.js";

const bad = (message, details) => invalidOperation(message, details);
const isId = (ref) => /^[0-9]+$/.test(String(ref).trim());
const flag = (x) => x === true || x === "t" || x === 1;

const SELECT_STEP = `SELECT s.*, d.item_number AS doc_number, d.name AS doc_name, d.status AS doc_status FROM mes_operation_steps s LEFT JOIN pdm_items d ON d.id = s.document_item_id`;

const publicStep = (s, done = null) => ({
  id: Number(s.id),
  seq: Number(s.seq),
  text: s.text,
  safety: flag(s.safety),
  mandatory: flag(s.mandatory),
  document: s.document_item_id == null ? null : s.doc_number ? { item_number: s.doc_number, name: s.doc_name, status: s.doc_status } : { missing: true },
  ...(done ? { done: Boolean(done), completed_at: done.completed_at, acknowledged: flag(done.acknowledged) } : { done: false }),
});

async function planOperation(db, tenantId, planRef, opRef, action) {
  const plan = await requirePlan(db, tenantId, planRef, { action });
  const key = String(opRef ?? "").trim();
  const op = isId(key)
    ? await queryOneAsync(db, "SELECT * FROM mes_operations WHERE id = ? AND plan_id = ?", [Number(key), plan.id])
    : await queryOneAsync(db, "SELECT * FROM mes_operations WHERE plan_id = ? AND code = ?", [plan.id, key.toUpperCase()]);
  if (!op) throw operationNotFound(opRef);
  return { plan, op };
}

async function documentOf(db, tenant, ref) {
  if (ref === undefined || ref === null || ref === "") return null;
  const key = String(ref).trim();
  const row = isId(key)
    ? await queryOneAsync(db, "SELECT id, item_number, item_type FROM pdm_items WHERE id = ? AND tenant_id = ?", [Number(key), tenant])
    : await queryOneAsync(db, "SELECT id, item_number, item_type FROM pdm_items WHERE tenant_id = ? AND lower(item_number) = lower(?)", [tenant, key]);
  if (!row) throw bad(`Document ${key} was not found`);
  if (String(row.item_type).toUpperCase() !== "DOCUMENT") throw bad(`${row.item_number} is not a document (its type is ${row.item_type})`);
  return row;
}

// ── Authoring, on a plan that is still a draft ────────────────────────────────

export async function listSteps(db, tenantId, planRef, opRef) {
  const { op, plan } = await planOperation(db, tenantId, planRef, opRef, "read");
  const rows = await queryAllAsync(db, `${SELECT_STEP} WHERE s.operation_id = ? ORDER BY s.seq`, [op.id]);
  return { plan: plan.code, operation: op.code, items: rows.map((s) => publicStep(s)), total: rows.length, source_module: SOURCE_MODULE };
}

export async function addStep(db, tenantId, planRef, opRef, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const { plan, op } = await planOperation(db, tenant, planRef, opRef, "update");
  assertEditable(plan);
  const text = v.text(body.text, { max: 2000, label: "text", required: true, fail: bad });
  const doc = await documentOf(db, tenant, body.document);
  const last = await queryOneAsync(db, "SELECT COALESCE(MAX(seq), 0) AS m FROM mes_operation_steps WHERE operation_id = ?", [op.id]);
  const seq = body.seq === undefined || body.seq === null || body.seq === "" ? Number(last.m) + 1 : v.wholeNumber(body.seq, { label: "seq", min: 1, max: 10000, fail: bad });
  if (await queryOneAsync(db, "SELECT id FROM mes_operation_steps WHERE operation_id = ? AND seq = ?", [op.id, seq])) throw bad(`Step ${seq} already exists on ${op.code}`, { seq });
  const created = await runAsync(db, "INSERT INTO mes_operation_steps (tenant_id, operation_id, seq, text, safety, mandatory, document_item_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [tenant, op.id, seq, text, body.safety === true, body.mandatory !== false, doc?.id ?? null, nowIso()]);
  await runAsync(db, "UPDATE mes_process_plans SET updated_at = ? WHERE id = ?", [nowIso(), plan.id]);
  await writeAuditAsync(db, { actor, action: "mes.step.create", resourceType: OBJECT_TYPES.plan, resourceId: plan.id, ip, details: { plan: plan.code, operation: op.code, seq, safety: body.safety === true } });
  return publicStep(await queryOneAsync(db, `${SELECT_STEP} WHERE s.id = ?`, [Number(created.lastInsertId)]));
}

async function stepRow(db, op, id) {
  const row = await queryOneAsync(db, `${SELECT_STEP} WHERE s.id = ? AND s.operation_id = ?`, [Number(id), op.id]);
  if (!row) throw bad(`Step ${id} was not found on ${op.code}`);
  return row;
}

export async function updateStep(db, tenantId, planRef, opRef, id, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const { plan, op } = await planOperation(db, tenant, planRef, opRef, "update");
  assertEditable(plan);
  const row = await stepRow(db, op, id);
  const doc = body.document === undefined ? null : await documentOf(db, tenant, body.document);
  const text = body.text === undefined ? row.text : v.text(body.text, { max: 2000, label: "text", required: true, fail: bad });
  const seq = body.seq === undefined ? Number(row.seq) : v.wholeNumber(body.seq, { label: "seq", min: 1, max: 10000, fail: bad });
  if (seq !== Number(row.seq) && (await queryOneAsync(db, "SELECT id FROM mes_operation_steps WHERE operation_id = ? AND seq = ?", [op.id, seq]))) throw bad(`Step ${seq} already exists on ${op.code}`, { seq });
  await runAsync(db, "UPDATE mes_operation_steps SET seq = ?, text = ?, safety = ?, mandatory = ?, document_item_id = ? WHERE id = ?", [seq, text, body.safety === undefined ? flag(row.safety) : body.safety === true, body.mandatory === undefined ? flag(row.mandatory) : body.mandatory === true, body.document === undefined ? row.document_item_id : doc?.id ?? null, row.id]);
  await runAsync(db, "UPDATE mes_process_plans SET updated_at = ? WHERE id = ?", [nowIso(), plan.id]);
  await writeAuditAsync(db, { actor, action: "mes.step.update", resourceType: OBJECT_TYPES.plan, resourceId: plan.id, ip, details: { plan: plan.code, operation: op.code, step: Number(row.id) } });
  return publicStep(await queryOneAsync(db, `${SELECT_STEP} WHERE s.id = ?`, [row.id]));
}

export async function deleteStep(db, tenantId, planRef, opRef, id, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const { plan, op } = await planOperation(db, tenant, planRef, opRef, "update");
  assertEditable(plan);
  const row = await stepRow(db, op, id);
  await runAsync(db, "DELETE FROM mes_operation_steps WHERE id = ?", [row.id]);
  await runAsync(db, "UPDATE mes_process_plans SET updated_at = ? WHERE id = ?", [nowIso(), plan.id]);
  await writeAuditAsync(db, { actor, action: "mes.step.delete", resourceType: OBJECT_TYPES.plan, resourceId: plan.id, ip, details: { plan: plan.code, operation: op.code, seq: Number(row.seq) } });
  return { deleted: true, id: Number(row.id) };
}

// ── At the terminal ───────────────────────────────────────────────────────────

/** The steps of a work order operation, in order, with what this execution (or any, when none is given) has completed. */
export async function stepsForOperation(db, planOperationId, workOrderOperationId, executionId = null) {
  const rows = await queryAllAsync(db, `${SELECT_STEP} WHERE s.operation_id = ? ORDER BY s.seq`, [Number(planOperationId)]);
  if (!rows.length) return [];
  const done = await queryAllAsync(
    db,
    `SELECT x.step_id, x.completed_at, x.acknowledged FROM mes_execution_steps x JOIN mes_operation_executions e ON e.id = x.execution_id
     WHERE e.work_order_operation_id = ? ${executionId ? "AND x.execution_id = ?" : ""}`,
    executionId ? [Number(workOrderOperationId), Number(executionId)] : [Number(workOrderOperationId)]
  );
  const byStep = new Map(done.map((d) => [Number(d.step_id), d]));
  return rows.map((s) => publicStep(s, byStep.get(Number(s.id))));
}

/** Mandatory steps of a work order operation that no execution of it has completed yet (the End is refused while there are any). */
export async function incompleteMandatory(db, op) {
  const rows = await queryAllAsync(
    db,
    `SELECT s.seq FROM mes_operation_steps s WHERE s.operation_id = ? AND s.mandatory = true
       AND NOT EXISTS (SELECT 1 FROM mes_execution_steps x JOIN mes_operation_executions e ON e.id = x.execution_id WHERE x.step_id = s.id AND e.work_order_operation_id = ?) ORDER BY s.seq`,
    [op.plan_operation_id, op.id]
  );
  return rows.map((r) => Number(r.seq));
}

export async function executionSteps(db, tenantId, executionId) {
  const exec = isId(executionId) ? await queryOneAsync(db, "SELECT * FROM mes_operation_executions WHERE id = ? AND tenant_id = ?", [Number(executionId), Number(tenantId)]) : null;
  if (!exec) throw executionNotFound(executionId);
  await guardRecord(db, { tenantId, resource: R.execution, action: "read", objectType: OBJECT_TYPES.execution, row: exec });
  const op = await queryOneAsync(db, "SELECT * FROM mes_work_order_operations WHERE id = ?", [exec.work_order_operation_id]);
  const steps = await stepsForOperation(db, op.plan_operation_id, op.id, exec.id);
  return { execution_id: Number(exec.id), items: steps, total: steps.length, done: steps.filter((s) => s.done).length, mandatory_left: steps.filter((s) => s.mandatory && !s.done).length, source_module: SOURCE_MODULE };
}

/** The operator of an open execution completes a step. A safety step needs `acknowledged: true`. Completing it again changes nothing. */
export async function completeStep(db, tenantId, executionId, stepRef, body = {}, actor = null, ip = null, internal = {}) {
  const tenant = Number(tenantId);
  if (!actor?.id) throw invalidExecution("An operator must be signed in to complete a step");
  const exec = isId(executionId) ? await queryOneAsync(db, "SELECT * FROM mes_operation_executions WHERE id = ? AND tenant_id = ?", [Number(executionId), tenant]) : null;
  if (!exec) throw executionNotFound(executionId);
  await guardRecord(db, { tenantId: tenant, resource: R.execution, action: "update", objectType: OBJECT_TYPES.execution, row: exec });
  if (exec.status !== "OPEN") throw executionState("Steps are completed while the execution is open", { status: exec.status });
  if (Number(exec.operator_user_id) !== Number(actor.id)) throw executionState("Only the operator of this execution completes its steps", { operator: Number(exec.operator_user_id) });
  const op = await queryOneAsync(db, "SELECT * FROM mes_work_order_operations WHERE id = ?", [exec.work_order_operation_id]);
  const step = isId(stepRef) ? await queryOneAsync(db, `${SELECT_STEP} WHERE s.id = ? AND s.operation_id = ?`, [Number(stepRef), op.plan_operation_id]) : null;
  if (!step) throw invalidExecution(`Step ${stepRef} is not a step of this operation`);
  const already = await queryOneAsync(db, "SELECT id FROM mes_execution_steps WHERE execution_id = ? AND step_id = ?", [exec.id, step.id]);
  if (already) return { ...publicStep(step, await queryOneAsync(db, "SELECT * FROM mes_execution_steps WHERE id = ?", [already.id])), repeated: true };
  if (flag(step.safety) && body.acknowledged !== true) throw invalidExecution(`Step ${step.seq} is a safety step: it is completed only with an explicit acknowledgement`, { step: Number(step.id), seq: Number(step.seq) });
  const at = internal.at ? toStore(internal.at) : nowIso();
  await runAsync(db, "INSERT INTO mes_execution_steps (tenant_id, execution_id, step_id, completed_by, completed_at, acknowledged) VALUES (?, ?, ?, ?, ?, ?)", [tenant, exec.id, step.id, actor.id, at, body.acknowledged === true]);
  await writeAuditAsync(db, { actor, action: flag(step.safety) ? "mes.step.complete_safety" : "mes.step.complete", resourceType: OBJECT_TYPES.execution, resourceId: exec.id, ip, details: { seq: Number(step.seq), safety: flag(step.safety) } });
  return publicStep(step, { completed_at: at, acknowledged: body.acknowledged === true });
}
