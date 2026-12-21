// TimescaleDB adapter for the telemetry store (docs/PLATFORM_COMPLETION_PLAN.md). Readings go to a separate database, so heavy sensor volume
// never competes with the transactions in the main one. Same contract as the built-in adapter (see telemetry-store.js):
//
//   MES_TELEMETRY_PROVIDER=timescale
//   MES_TELEMETRY_URL=postgres://user:password@host:5432/telemetry     (a database with the timescaledb extension available)
//   MES_TELEMETRY_RETENTION_DAYS=365                                  (optional: readings older than this are dropped by a policy)
//
// On first use the adapter creates `mes_telemetry` as a hypertable (one-day chunks), a unique index so redelivered events are not stored twice,
// the series index, and a compression policy for chunks older than 7 days. Setting up is idempotent. The tenant is a column on every row and in
// every query; the database holds readings only, none of the relational MES data.
import pg from "pg";

// A bucket's start as an ISO string. The database layer hands timestamptz back as UTC text with no zone (pg-types.js), which `new Date()` would read as
// local time, shifting every bucket by the server's offset outside UTC; a pool without that parser hands back a Date.
export const bucketIso = (v) => (v instanceof Date ? v : new Date(`${String(v).replace(" ", "T")}Z`)).toISOString();

const pools = new Map();
const INTERVAL = { minute: "1 minute", hour: "1 hour", day: "1 day" };

function poolFor(url) {
  let pool = pools.get(url);
  if (!pool) {
    pool = new pg.Pool({ connectionString: url, max: Number(process.env.MES_TELEMETRY_POOL_MAX) || 5 });
    pools.set(url, pool);
  }
  return pool;
}

export async function closeTimescalePools() {
  for (const pool of pools.values()) await pool.end();
  pools.clear();
  stores.clear();
}

const stores = new Map();

/** One adapter per database URL, so the set-up runs once and the connection pool is shared. */
export function timescaleStore({ config = {} } = {}) {
  const url = config.url || process.env.MES_TELEMETRY_URL;
  if (!url) throw new Error("The timescale telemetry adapter needs MES_TELEMETRY_URL (or config.url)");
  const retentionDays = Number(config.retentionDays ?? process.env.MES_TELEMETRY_RETENTION_DAYS) || 0;
  const key = `${url}|${retentionDays}`;
  if (!stores.has(key)) stores.set(key, buildStore(url, retentionDays));
  return stores.get(key);
}

function buildStore(url, retentionDays) {
  const pool = poolFor(url);
  let ready = null;

  const ensure = () => {
    if (!ready) {
      ready = (async () => {
        await pool.query("CREATE EXTENSION IF NOT EXISTS timescaledb");
        await pool.query(`CREATE TABLE IF NOT EXISTS mes_telemetry (
          tenant_id bigint NOT NULL, resource_id bigint NOT NULL, metric text NOT NULL, ts timestamptz NOT NULL,
          value double precision NOT NULL, source text NOT NULL DEFAULT '', event_id text NOT NULL DEFAULT '')`);
        await pool.query("SELECT create_hypertable('mes_telemetry', 'ts', if_not_exists => TRUE, chunk_time_interval => INTERVAL '1 day')");
        // TimescaleDB refuses CREATE INDEX on a table with compression, even IF NOT EXISTS for an index that is there: look first.
        const have = new Set((await pool.query("SELECT indexname FROM pg_indexes WHERE tablename = 'mes_telemetry'")).rows.map((r) => r.indexname));
        if (!have.has("ux_mes_telemetry_event")) await pool.query("CREATE UNIQUE INDEX ux_mes_telemetry_event ON mes_telemetry (tenant_id, source, event_id, metric, ts)");
        if (!have.has("idx_mes_telemetry_series")) await pool.query("CREATE INDEX idx_mes_telemetry_series ON mes_telemetry (tenant_id, resource_id, metric, ts DESC)");
        // Compression is switched on once: changing the setting of a table that already has it is refused by TimescaleDB.
        const state = await pool.query("SELECT compression_enabled FROM timescaledb_information.hypertables WHERE hypertable_name = 'mes_telemetry'");
        if (!state.rows[0]?.compression_enabled) await pool.query("ALTER TABLE mes_telemetry SET (timescaledb.compress, timescaledb.compress_segmentby = 'tenant_id, metric')");
        await pool.query("SELECT add_compression_policy('mes_telemetry', INTERVAL '7 days', if_not_exists => TRUE)");
        if (retentionDays > 0) await pool.query("SELECT add_retention_policy('mes_telemetry', make_interval(days => $1), if_not_exists => TRUE)", [retentionDays]);
      })().catch((error) => {
        ready = null; // try again next time rather than leave the adapter broken
        throw error;
      });
    }
    return ready;
  };

  return {
    code: "timescale",
    async describe() {
      await ensure();
      const v = await pool.query("SELECT extversion FROM pg_extension WHERE extname = 'timescaledb'");
      return { provider: "timescale", timescaledb_version: v.rows[0]?.extversion ?? null, retention_days: retentionDays || null };
    },
    async append(tenantId, points) {
      if (!points.length) return { inserted: 0, duplicates: 0 };
      await ensure();
      let inserted = 0;
      const per = 500; // 7 values a row, well inside the parameter limit
      for (let i = 0; i < points.length; i += per) {
        const chunk = points.slice(i, i + per);
        const values = [];
        const params = [];
        chunk.forEach((p, j) => {
          const b = j * 7;
          values.push(`($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6}, $${b + 7})`);
          params.push(Number(tenantId), Number(p.resource_id), p.metric, p.ts.toISOString(), p.value, p.source || "", p.event_id || "");
        });
        const result = await pool.query(`INSERT INTO mes_telemetry (tenant_id, resource_id, metric, ts, value, source, event_id) VALUES ${values.join(", ")} ON CONFLICT DO NOTHING`, params);
        inserted += result.rowCount || 0;
      }
      return { inserted, duplicates: points.length - inserted };
    },
    async query(tenantId, { resourceId, metric, from, to, bucket = "hour" }) {
      if (!INTERVAL[bucket]) throw new Error(`bucket must be one of ${Object.keys(INTERVAL).join(", ")}`);
      await ensure();
      const result = await pool.query(
        `SELECT time_bucket($1::interval, ts) AS bucket, AVG(value) AS avg, MIN(value) AS min, MAX(value) AS max, COUNT(*) AS count
         FROM mes_telemetry WHERE tenant_id = $2 AND resource_id = $3 AND metric = $4 AND ts >= $5 AND ts < $6 GROUP BY 1 ORDER BY 1`,
        [INTERVAL[bucket], Number(tenantId), Number(resourceId), metric, from.toISOString(), to.toISOString()]
      );
      return result.rows.map((r) => ({ bucket: bucketIso(r.bucket), avg: Number(r.avg), min: Number(r.min), max: Number(r.max), count: Number(r.count) }));
    },
    async purge(tenantId, olderThan) {
      await ensure();
      const result = await pool.query("DELETE FROM mes_telemetry WHERE tenant_id = $1 AND ts < $2", [Number(tenantId), olderThan.toISOString()]);
      return { deleted: result.rowCount || 0 };
    },
    async count(tenantId) {
      await ensure();
      return Number((await pool.query("SELECT COUNT(*) AS c FROM mes_telemetry WHERE tenant_id = $1", [Number(tenantId)])).rows[0].c);
    },
  };
}
