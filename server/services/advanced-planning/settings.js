// Planning settings of a customer: the horizon and time bucket the planner works in, how demand numbers look, and whether approved requisitions count as supply.
import { queryOneAsync, runAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { writeAuditAsync } from "../audit.js";
import { HttpError } from "../../validation.js";

export const DEFAULT_SETTINGS = Object.freeze({ horizon_days: 90, bucket: "week", number_prefix: "DM", number_digits: 6, count_requisitions: false, forecast_version: "", forecast_fence_days: 14, multi_level: true, include_forecast: true });
const bad = (message) => new HttpError(422, message);

export async function getSettings(db, tenantId) {
  const r = await queryOneAsync(db, "SELECT horizon_days, bucket, number_prefix, number_digits, count_requisitions, forecast_version, forecast_fence_days, multi_level, include_forecast FROM ap_settings WHERE tenant_id = ?", [Number(tenantId)]);
  return r ? { horizon_days: Number(r.horizon_days), bucket: r.bucket, number_prefix: r.number_prefix, number_digits: Number(r.number_digits), count_requisitions: r.count_requisitions === true, forecast_version: r.forecast_version, forecast_fence_days: Number(r.forecast_fence_days), multi_level: r.multi_level === true, include_forecast: r.include_forecast === true } : { ...DEFAULT_SETTINGS };
}

export async function updateSettings(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const cur = await getSettings(db, tenant);
  const next = { ...cur };
  if (body.bucket !== undefined) { if (!["day", "week"].includes(body.bucket)) throw bad("bucket must be day or week"); next.bucket = body.bucket; }
  if (body.horizon_days !== undefined) { const n = Number(body.horizon_days); if (!Number.isInteger(n) || n < 7 || n > 365) throw bad("horizon_days must be a whole number of days from 7 to 365"); next.horizon_days = n; }
  if (body.number_prefix !== undefined) { if (!/^[A-Z][A-Z0-9]{0,9}$/.test(String(body.number_prefix))) throw bad("number_prefix must start with a capital letter and have up to 10 capital letters or digits"); next.number_prefix = String(body.number_prefix); }
  if (body.number_digits !== undefined) { const n = Number(body.number_digits); if (!Number.isInteger(n) || n < 3 || n > 10) throw bad("number_digits must be a whole number from 3 to 10"); next.number_digits = n; }
  if (body.count_requisitions !== undefined) { if (typeof body.count_requisitions !== "boolean") throw bad("count_requisitions must be true or false"); next.count_requisitions = body.count_requisitions; }
  if (body.forecast_version !== undefined) { const v = String(body.forecast_version ?? "").trim(); if (v.length > 60) throw bad("forecast_version must be at most 60 characters"); next.forecast_version = v; }
  if (body.forecast_fence_days !== undefined) { const n = Number(body.forecast_fence_days); if (!Number.isInteger(n) || n < 0 || n > 365) throw bad("forecast_fence_days must be a whole number of days from 0 to 365"); next.forecast_fence_days = n; }
  for (const k of ["multi_level", "include_forecast"]) if (body[k] !== undefined) { if (typeof body[k] !== "boolean") throw bad(`${k} must be true or false`); next[k] = body[k]; }
  await runAsync(db, "INSERT INTO ap_settings (tenant_id, horizon_days, bucket, number_prefix, number_digits, count_requisitions, forecast_version, forecast_fence_days, multi_level, include_forecast, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (tenant_id) DO UPDATE SET horizon_days = EXCLUDED.horizon_days, bucket = EXCLUDED.bucket, number_prefix = EXCLUDED.number_prefix, number_digits = EXCLUDED.number_digits, count_requisitions = EXCLUDED.count_requisitions, forecast_version = EXCLUDED.forecast_version, forecast_fence_days = EXCLUDED.forecast_fence_days, multi_level = EXCLUDED.multi_level, include_forecast = EXCLUDED.include_forecast, updated_at = EXCLUDED.updated_at", [tenant, next.horizon_days, next.bucket, next.number_prefix, next.number_digits, next.count_requisitions, next.forecast_version, next.forecast_fence_days, next.multi_level, next.include_forecast, nowIso()]);
  await writeAuditAsync(db, { actor, action: "advanced_planning.settings", resourceType: "ap_settings", resourceId: tenant, ip, details: next });
  return next;
}
