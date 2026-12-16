// Progress on the shop floor, told live (D7): operation.started, operation.done and operation.blocked. They are outbox events like every other change, addressed to the
// personas that follow the work (planning, supervision, whoever sees work orders), so the plan and the factory view update while the operator is still at the machine.
// A blocked operation (a step the operator could not do) also raises an alert on the same channel as the plan alerts (D5), and clears it when the step is done.
import { queryOneAsync, runAsync } from "../../db-async.js";
import { ADVANCED_PLANNING_RESOURCES } from "../advanced-planning/constants.js";
import { publishApEvent } from "../advanced-planning/events.js";
import { personaIdsWithAny } from "../personas/audience.ts";
import { EVENT_CODES, MES_CORE_RESOURCES as R, OBJECT_TYPES } from "./constants.js";
import { publishMesEvent } from "./events.js";

type Db = any;
export type Progress = "started" | "done" | "blocked";
const CODE: Record<Progress, string> = { started: EVENT_CODES.OPERATION_STARTED, done: EVENT_CODES.OPERATION_DONE, blocked: EVENT_CODES.OPERATION_BLOCKED };

interface Where { workOrderId: number; organizationId?: number | null; workOrder: string; operation: string; operationName?: string; operator?: number | null }

/** Everyone who may watch the living factory: the floor followers and the people who work on the floor or move stock. */
export const worldPersonaIds = (db: Db, tenant: number) => personaIdsWithAny(db, tenant, [ADVANCED_PLANNING_RESOURCES.previews, R.supervision, R.workOrders, R.execution, R.inventory, R.resources, R.factory]);

/** The people who follow the floor: planning, supervision, anyone who looks at work orders. */
export const floorPersonaIds = (db: Db, tenant: number) => personaIdsWithAny(db, tenant, [ADVANCED_PLANNING_RESOURCES.previews, R.supervision, R.workOrders]);

/** Announce one step of progress. Never stops the work it reports on. */
export async function announceProgress(db: Db, tenant: number, kind: Progress, w: Where, extra: Record<string, unknown> = {}, actor: any = null) {
  let persona_ids: number[] = [];
  try { persona_ids = await floorPersonaIds(db, tenant); } catch { /* the announcement never stops the work */ }
  return publishMesEvent(db, {
    eventType: CODE[kind], objectType: OBJECT_TYPES.workOrder, objectId: w.workOrderId, tenantId: tenant, organizationId: w.organizationId ?? null,
    payload: { event: `operation.${kind}`, work_order: w.workOrder, operation: w.operation, operation_name: w.operationName ?? null, operator: w.operator ?? null, ...extra, persona_ids },
  }, actor);
}

const stepKey = (woOperationId: number, stepId: number) => `floor|step|${woOperationId}|${stepId}`;

/** A step was not done: raise one open alert for it (the same step twice is the same alert) and tell the floor the operation is blocked. */
export async function raiseStepBlocked(db: Db, tenant: number, w: Where & { woOperationId: number; stepId: number; seq: number; text: string; reason: string; customerOrders?: string[] }, actor: any = null) {
  const personas = await floorPersonaIds(db, tenant).catch(() => [] as number[]);
  const title = `Work order ${w.workOrder}, ${w.operation}: step ${w.seq} was not done — ${w.reason}`.slice(0, 300);
  const impacted = { work_orders: [{ number: w.workOrder, note: `${w.operation} step ${w.seq}: ${w.text}. ${w.reason}` }], shortages: [], affected_work_orders: [], customer_orders: w.customerOrders ?? [] };
  const dedupe = stepKey(w.woOperationId, w.stepId);
  let alertId: number | null = null;
  try {
    const made = await queryOneAsync(db, "INSERT INTO plan_alerts (tenant_id, severity, title, cause, impacted_json, personas_json, keys_json, dedupe_key) VALUES (?, 'warning', ?, ?, ?::jsonb, ?::jsonb, ?::jsonb, ?) RETURNING id",
      [tenant, title, "An operator could not do a step, so the steps after it are held.", JSON.stringify(impacted), JSON.stringify(personas), JSON.stringify([dedupe]), dedupe]);
    alertId = Number(made.id);
  } catch (error: any) {
    if (!/plan_alerts_open_key|duplicate/i.test(String(error?.message))) throw error;
  }
  if (alertId !== null) await publishApEvent(db, { eventType: "PlanAlertRaised", objectType: "plan_alert", objectId: alertId, tenantId: tenant, payload: { event: "plan.alert.raised", alert_id: alertId, title, severity: "warning", cause: "An operator could not do a step.", fix_preview_id: null, customer_orders: w.customerOrders ?? [], work_order: w.workOrder, persona_ids: personas } }, actor);
  await announceProgress(db, tenant, "blocked", w, { step: w.seq, reason: w.reason, alert_id: alertId }, actor);
  return alertId;
}

/** The step was done after all: its alert clears. */
export async function clearStepBlocked(db: Db, tenant: number, woOperationId: number, stepId: number, actor: any = null) {
  const row = await queryOneAsync(db, "SELECT id, title, personas_json FROM plan_alerts WHERE tenant_id = ? AND dedupe_key = ? AND status = 'open'", [tenant, stepKey(woOperationId, stepId)]);
  if (!row) return false;
  const done = await runAsync(db, "UPDATE plan_alerts SET status = 'cleared', closed_at = now(), updated_at = now() WHERE id = ? AND status = 'open'", [row.id]);
  if (!done.changes) return false;
  const personas = typeof row.personas_json === "string" ? JSON.parse(row.personas_json) : row.personas_json ?? [];
  await publishApEvent(db, { eventType: "PlanAlertCleared", objectType: "plan_alert", objectId: row.id, tenantId: tenant, payload: { event: "plan.alert.cleared", alert_id: Number(row.id), reason: "step_done", title: row.title, persona_ids: personas } }, actor);
  return true;
}
