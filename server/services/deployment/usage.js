// Per-customer, per-module usage metering. This records what was used; it does not bill (that comes later).
//
//   Counters   requests_read / requests_write: one per successful request that reached a module's API.
//              Buffered in memory and written in batches, per customer, so a request never waits for a metering write.
//              A crash loses at most the last few seconds of counts, which is acceptable for usage figures.
//   Gauges     records / storage_bytes: a snapshot of what a customer holds, taken on demand
//              (records = rows of the module's protected record types; storage_bytes = stored file bytes).
//
// Rows are kept per UTC day: (tenant, module, day, metric).
import { queryAllAsync, queryOneAsync, runAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { HttpError } from "../../validation.js";
import { loadModules } from "../../modules/index.js";
import { objectTypeInfo } from "../access-control/registry.js";
import { getTenantAsync } from "../tenants.js";

export const COUNTER_METRICS = Object.freeze(["requests_read", "requests_write"]);
export const GAUGE_METRICS = Object.freeze(["records", "storage_bytes"]);
const FLUSH_AFTER_MS = 10_000;

// tenant id -> { since, counts: Map<"module|day|metric", n> }
const buffer = new Map();

const today = () => nowIso().slice(0, 10);

export function countRequest(tenantId, moduleCode, method, day = today()) {
  if (tenantId == null || !Number.isFinite(Number(tenantId))) return;
  const metric = /^(GET|HEAD|OPTIONS)$/i.test(String(method)) ? "requests_read" : "requests_write";
  const key = String(Number(tenantId));
  const entry = buffer.get(key) || { since: Date.now(), counts: new Map() };
  const slot = `${moduleCode}|${day}|${metric}`;
  entry.counts.set(slot, (entry.counts.get(slot) || 0) + 1);
  buffer.set(key, entry);
}

export function pendingCount(tenantId) {
  const entry = buffer.get(String(Number(tenantId)));
  return entry ? [...entry.counts.values()].reduce((a, b) => a + b, 0) : 0;
}

/** Writes one customer's buffered counters (all customers when tenantId is null). A failed write stays buffered. */
export async function flushUsageAsync(db, tenantId = null) {
  const keys = tenantId == null ? [...buffer.keys()] : [String(Number(tenantId))];
  for (const key of keys) {
    const entry = buffer.get(key);
    if (!entry || entry.counts.size === 0) continue;
    buffer.delete(key); // new counts during the write go to a fresh entry
    const failed = new Map();
    for (const [slot, n] of entry.counts) {
      const [moduleCode, day, metric] = slot.split("|");
      try {
        await runAsync(
          db,
          `INSERT INTO tenant_module_usage (tenant_id, module_code, day, metric, value, updated_at) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (tenant_id, module_code, day, metric)
           DO UPDATE SET value = tenant_module_usage.value + EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
          [Number(key), moduleCode, day, metric, n, nowIso()]
        );
      } catch (err) {
        console.error("[usage] could not write counters", err.message);
        failed.set(slot, n);
      }
    }
    if (failed.size) {
      const back = buffer.get(key) || { since: Date.now(), counts: new Map() };
      for (const [slot, n] of failed) back.counts.set(slot, (back.counts.get(slot) || 0) + n);
      buffer.set(key, back);
    }
  }
}

/** Express middleware: counts a successful request for the module once the response is sent. */
export function meterModule(db, moduleCode) {
  return (req, res, next) => {
    res.on("finish", () => {
      if (res.statusCode >= 400 || req.tenantId == null) return;
      countRequest(req.tenantId, moduleCode, req.method);
      const entry = buffer.get(String(Number(req.tenantId)));
      if (entry && Date.now() - entry.since >= FLUSH_AFTER_MS) {
        flushUsageAsync(db, req.tenantId).catch(() => {});
      }
    });
    next();
  };
}

async function setGauge(db, tenantId, moduleCode, metric, value, day) {
  await runAsync(
    db,
    `INSERT INTO tenant_module_usage (tenant_id, module_code, day, metric, value, updated_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (tenant_id, module_code, day, metric)
     DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
    [Number(tenantId), moduleCode, day, metric, Number(value), nowIso()]
  );
}

const ident = (name) => `"${String(name).replace(/"/g, '""')}"`;

/** Takes today's gauge snapshot for one customer: records per module and stored file bytes. */
export async function snapshotUsageAsync(db, tenantId) {
  await getTenantAsync(db, Number(tenantId));
  const day = today();
  const out = [];
  for (const module of loadModules()) {
    let records = 0;
    for (const type of module.accessObjectTypes) {
      const info = objectTypeInfo(type);
      if (!info) continue;
      const row = await queryOneAsync(db, `SELECT COUNT(*) AS n FROM ${ident(info.table)} WHERE ${ident(info.tenantColumn)} = ?`, [Number(tenantId)]);
      records += Number(row?.n || 0);
    }
    if (module.accessObjectTypes.length) {
      await setGauge(db, tenantId, module.code, "records", records, day);
      out.push({ module_code: module.code, metric: "records", value: records });
    }
  }
  const files = await queryOneAsync(
    db,
    "SELECT COALESCE(SUM(size_bytes), 0) AS bytes FROM files WHERE tenant_id = ? AND deleted_at IS NULL",
    [Number(tenantId)]
  );
  await setGauge(db, tenantId, "files", "storage_bytes", Number(files?.bytes || 0), day);
  out.push({ module_code: "files", metric: "storage_bytes", value: Number(files?.bytes || 0) });
  return { day, gauges: out };
}

function checkDay(value, field, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value)) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) {
    throw new HttpError(400, "Invalid usage query", { field, reason: "date YYYY-MM-DD" });
  }
  return String(value);
}

/** Usage per module for a period: counters summed, gauges as their latest value in the period. */
export async function usageSummaryAsync(db, tenantId, { from, to } = {}) {
  await getTenantAsync(db, Number(tenantId));
  await flushUsageAsync(db, tenantId);
  const end = checkDay(to, "to", today());
  const start = checkDay(from, "from", `${end.slice(0, 8)}01`);
  if (end < start) throw new HttpError(400, "Invalid usage query", { field: "to", reason: "before from" });
  const rows = await queryAllAsync(
    db,
    `SELECT module_code, day, metric, value FROM tenant_module_usage
      WHERE tenant_id = ? AND day >= ? AND day <= ? ORDER BY module_code, metric, day`,
    [Number(tenantId), start, end]
  );
  const modules = {};
  for (const row of rows) {
    const m = (modules[row.module_code] ||= {});
    if (COUNTER_METRICS.includes(row.metric)) m[row.metric] = (m[row.metric] || 0) + Number(row.value);
    else {
      m[row.metric] = Number(row.value); // rows are ordered by day, so the last one is the latest
      m[`${row.metric}_day`] = row.day;
    }
  }
  return { tenant_id: Number(tenantId), from: start, to: end, modules };
}
