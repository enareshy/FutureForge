// Planning settings of a customer (docs/superpowers/specs/2026-12-06-mes-detailed-planning-design.md): how a purchase order with no confirmed date is dated, and whether
// approved requisitions count as supply in the material outlook.
import { queryOneAsync, runAsync } from "../../../db-async.js";
import { nowIso } from "../../../db.js";
import { writeAuditAsync } from "../../audit.js";
import { invalidSchedule } from "../errors.js";

export const DEFAULT_SETTINGS = Object.freeze({ no_date_buffer_days: 3, count_requisitions: false });

export async function getPlanningSettings(db, tenantId) {
  const row = await queryOneAsync(db, "SELECT no_date_buffer_days, count_requisitions FROM mes_planning_settings WHERE tenant_id = ?", [Number(tenantId)]);
  return row ? { no_date_buffer_days: Number(row.no_date_buffer_days), count_requisitions: row.count_requisitions === true } : { ...DEFAULT_SETTINGS };
}

export async function updatePlanningSettings(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const current = await getPlanningSettings(db, tenant);
  let buffer = current.no_date_buffer_days;
  if (body.no_date_buffer_days !== undefined) {
    buffer = Number(body.no_date_buffer_days);
    if (!Number.isInteger(buffer) || buffer < 0 || buffer > 365) throw invalidSchedule("The buffer for orders without a confirmed date must be a whole number of days from 0 to 365");
  }
  let count = current.count_requisitions;
  if (body.count_requisitions !== undefined) {
    if (typeof body.count_requisitions !== "boolean") throw invalidSchedule("count_requisitions must be true or false");
    count = body.count_requisitions;
  }
  await runAsync(db, "INSERT INTO mes_planning_settings (tenant_id, no_date_buffer_days, count_requisitions, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (tenant_id) DO UPDATE SET no_date_buffer_days = EXCLUDED.no_date_buffer_days, count_requisitions = EXCLUDED.count_requisitions, updated_at = EXCLUDED.updated_at", [tenant, buffer, count, nowIso()]);
  await writeAuditAsync(db, { actor, action: "mes.planning.settings", resourceType: "mes_planning_settings", resourceId: tenant, ip, details: { no_date_buffer_days: buffer, count_requisitions: count } });
  return { no_date_buffer_days: buffer, count_requisitions: count };
}
