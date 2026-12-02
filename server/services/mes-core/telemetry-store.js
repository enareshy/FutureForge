// The store for sensor readings (docs/PLATFORM_COMPLETION_PLAN.md: time series sit behind an adapter, relational MES data stays in the main database).
//
// An adapter offers four things: `append(tenantId, points)`, `query(tenantId, { resourceId, metric, from, to, bucket })`,
// `purge(tenantId, olderThan)` and `describe()`. A point is { resource_id, metric, ts (Date), value, source, event_id }; a point with a source and event id
// that is already stored is a duplicate and is not stored twice. Every read and write names the tenant.
//
// The built-in `postgres` adapter keeps points in `mes_telemetry` in the main database: right for a small install and for development. A customer with
// heavy telemetry registers another adapter (`registerTelemetryProvider`) and selects it with MES_TELEMETRY_PROVIDER, without any other code changing.
import { queryAllAsync, queryOneAsync, runAsync } from "../../db-async.js";
import { timescaleStore } from "./telemetry-timescale.js";

const providers = new Map();
export const BUCKETS = ["minute", "hour", "day"];

export function registerTelemetryProvider(code, factory) {
  const key = String(code || "").trim().toLowerCase();
  if (!key || typeof factory !== "function") throw new Error("A telemetry provider code and factory are required");
  providers.set(key, factory);
  return key;
}

export const listTelemetryProviders = () => [...new Set(["postgres", "timescale", ...providers.keys()])];

export function resolveTelemetryStore(db, { provider = process.env.MES_TELEMETRY_PROVIDER || "postgres", config = {} } = {}) {
  const key = String(provider || "postgres").trim().toLowerCase();
  if (key === "postgres") return postgresStore(db);
  if (key === "timescale") return timescaleStore({ config });
  const factory = providers.get(key);
  if (!factory) throw new Error(`Telemetry provider '${key}' is not installed; register an adapter with registerTelemetryProvider()`);
  return factory({ db, config });
}

function postgresStore(db) {
  return {
    code: "postgres",
    describe: () => ({ provider: "postgres", note: "Plain PostgreSQL table in the main database; use a time-series adapter for heavy telemetry." }),
    async append(tenantId, points) {
      let inserted = 0;
      for (const p of points) {
        const result = await runAsync(
          db,
          "INSERT INTO mes_telemetry (tenant_id, resource_id, metric, ts, value, source, event_id) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
          [Number(tenantId), Number(p.resource_id), p.metric, p.ts.toISOString(), p.value, p.source || "", p.event_id || ""]
        );
        inserted += result.changes || 0;
      }
      return { inserted, duplicates: points.length - inserted };
    },
    async query(tenantId, { resourceId, metric, from, to, bucket = "hour" }) {
      if (!BUCKETS.includes(bucket)) throw new Error(`bucket must be one of ${BUCKETS.join(", ")}`);
      const rows = await queryAllAsync(
        db,
        `SELECT date_trunc('${bucket}', ts) AS bucket, AVG(value) AS avg, MIN(value) AS min, MAX(value) AS max, COUNT(*) AS count
         FROM mes_telemetry WHERE tenant_id = ? AND resource_id = ? AND metric = ? AND ts >= ? AND ts < ? GROUP BY 1 ORDER BY 1`,
        [Number(tenantId), Number(resourceId), metric, from.toISOString(), to.toISOString()]
      );
      return rows.map((r) => ({ bucket: new Date(r.bucket).toISOString(), avg: Number(r.avg), min: Number(r.min), max: Number(r.max), count: Number(r.count) }));
    },
    async purge(tenantId, olderThan) {
      const result = await runAsync(db, "DELETE FROM mes_telemetry WHERE tenant_id = ? AND ts < ?", [Number(tenantId), olderThan.toISOString()]);
      return { deleted: result.changes || 0 };
    },
    async count(tenantId) {
      return Number((await queryOneAsync(db, "SELECT COUNT(*) AS c FROM mes_telemetry WHERE tenant_id = ?", [Number(tenantId)])).c);
    },
  };
}
