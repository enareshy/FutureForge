// Pause and resume (docs/MES_EXECUTION_PROPOSAL.md, AR-09, step E6a). An execution keeps one Start and one End; a pause is time inside it that is
// not run time: setting up, waiting for material or a machine, a break, maintenance. The operator of an open execution pauses and resumes it,
// the server stamps both times, and the time shows as paused (and, for setup, as setup time) next to the run time and in utilization.
import { queryAllAsync, queryOneAsync, runAsync } from "../../db-async.js";
import { guardRecord } from "../access-control/engine.js";
import { writeAuditAsync } from "../audit.js";
import { EVENT_CODES, MES_CORE_RESOURCES as R, OBJECT_TYPES, PAUSE_KINDS, SOURCE_MODULE } from "./constants.js";
import { executionNotFound, executionNotReady, executionState, invalidExecution } from "./errors.js";
import { publishMesEvent } from "./events.js";
import { fromStore, toIso, toStore } from "./time.js";
import * as v from "./validation.js";

const bad = (message, details) => invalidExecution(message, details);
const isId = (ref) => /^[0-9]+$/.test(String(ref ?? "").trim());
const SECOND = 1000;
const DEFAULT_REASON = { SETUP: "Setting up", BREAK: "Break" };

const publicPause = (p, now = new Date()) => {
  const end = p.ended_at ? fromStore(p.ended_at) : now;
  const minutes = Math.max(0, Math.round(((end - fromStore(p.started_at)) / 60000) * 100) / 100);
  return { id: Number(p.id), kind: p.kind, reason: p.reason, started_at: toIso(fromStore(p.started_at)), ended_at: p.ended_at ? toIso(fromStore(p.ended_at)) : null, open: !p.ended_at, minutes };
};

async function requireOwnExecution(db, tenantId, id, actor, action) {
  const row = isId(id) ? await queryOneAsync(db, "SELECT * FROM mes_operation_executions WHERE id = ? AND tenant_id = ?", [Number(id), Number(tenantId)]) : null;
  if (!row) throw executionNotFound(id);
  await guardRecord(db, { tenantId, resource: R.execution, action, objectType: OBJECT_TYPES.execution, row });
  if (row.status !== "OPEN") throw executionState("Only an open execution is paused or resumed", { status: row.status });
  if (Number(row.operator_user_id) !== Number(actor?.id)) throw executionNotReady("Only the operator of this execution pauses and resumes it", { operator: Number(row.operator_user_id) });
  return row;
}

export async function listPauses(db, tenantId, executionId) {
  const row = isId(executionId) ? await queryOneAsync(db, "SELECT * FROM mes_operation_executions WHERE id = ? AND tenant_id = ?", [Number(executionId), Number(tenantId)]) : null;
  if (!row) throw executionNotFound(executionId);
  await guardRecord(db, { tenantId, resource: R.execution, action: "read", objectType: OBJECT_TYPES.execution, row });
  const rows = await queryAllAsync(db, "SELECT * FROM mes_execution_pauses WHERE execution_id = ? ORDER BY id", [row.id]);
  const now = new Date();
  const items = rows.map((p) => publicPause(p, now));
  return { execution_id: Number(row.id), items, total: items.length, paused_minutes: Math.round(items.reduce((s, p) => s + p.minutes, 0) * 100) / 100, setup_minutes: Math.round(items.filter((p) => p.kind === "SETUP").reduce((s, p) => s + p.minutes, 0) * 100) / 100, source_module: SOURCE_MODULE };
}

export async function pause(db, tenantId, executionId, body = {}, actor = null, ip = null, internal = {}) {
  const tenant = Number(tenantId);
  if (!actor?.id) throw bad("An operator must be signed in to pause");
  const row = await requireOwnExecution(db, tenant, executionId, actor, "update");
  const kind = v.oneOf(String(body.kind ?? "OTHER").toUpperCase(), PAUSE_KINDS, { label: "kind", fail: bad });
  const reason = v.text(body.reason, { max: 300, label: "reason", fail: bad }) || DEFAULT_REASON[kind] || "";
  if (reason.length < 3) throw bad(`A ${kind.toLowerCase().replace("_", " ")} pause needs a reason`);
  const startedStore = toStore(new Date(Math.max(internal.at ? internal.at.getTime() : Date.now(), fromStore(row.started_at).getTime() + SECOND)));
  try {
    await runAsync(db, "INSERT INTO mes_execution_pauses (tenant_id, organization_id, execution_id, kind, reason, started_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)", [tenant, row.organization_id, row.id, kind, reason, startedStore, actor.id]);
  } catch (error) {
    if (v.isUniqueViolation(error)) throw executionState("The execution is already paused; resume it first");
    throw error;
  }
  await writeAuditAsync(db, { actor, action: "mes.execution.pause", resourceType: OBJECT_TYPES.execution, resourceId: row.id, ip, details: { kind, reason } });
  await publishMesEvent(db, { eventType: EVENT_CODES.EXECUTION_PAUSED, objectType: OBJECT_TYPES.execution, objectId: row.id, tenantId: tenant, organizationId: row.organization_id, payload: { kind } }, actor);
  return listPauses(db, tenant, row.id);
}

export async function resume(db, tenantId, executionId, actor = null, ip = null, internal = {}) {
  const tenant = Number(tenantId);
  if (!actor?.id) throw bad("An operator must be signed in to resume");
  const row = await requireOwnExecution(db, tenant, executionId, actor, "update");
  const open = await queryOneAsync(db, "SELECT * FROM mes_execution_pauses WHERE execution_id = ? AND ended_at IS NULL", [row.id]);
  if (!open) throw executionState("The execution is not paused");
  const endedStore = toStore(new Date(Math.max(internal.at ? internal.at.getTime() : Date.now(), fromStore(open.started_at).getTime() + SECOND))); // a pause lasts at least a second
  await runAsync(db, "UPDATE mes_execution_pauses SET ended_at = ? WHERE id = ?", [endedStore, open.id]);
  await writeAuditAsync(db, { actor, action: "mes.execution.resume", resourceType: OBJECT_TYPES.execution, resourceId: row.id, ip, details: { kind: open.kind } });
  await publishMesEvent(db, { eventType: EVENT_CODES.EXECUTION_RESUMED, objectType: OBJECT_TYPES.execution, objectId: row.id, tenantId: tenant, organizationId: row.organization_id, payload: { kind: open.kind } }, actor);
  return listPauses(db, tenant, row.id);
}
