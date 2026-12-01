// Prometheus metrics for the enterprise API, served at /metrics (not under /api) to a scraper that presents HELIX_METRICS_TOKEN.
//
// Counters live in the process (one process per pod in the cluster profiles, so a scrape sees the whole pod). The queue and
// worker gauges are read from the database when scraped, so any pod answers for the whole cell; Prometheus should alert on
// them with `max by (...)`, not `sum`. Labels are bounded: the module (first two path segments), the method, the status
// class, the queue code and the tenant id. Nothing from a request body, header or user ever becomes a label.

import { monitorEventLoopDelay } from "node:perf_hooks";
import { timingSafeEqual } from "node:crypto";
import { queryAllAsync, queryOneAsync, poolFor } from "../db-async.js";

// One histogram for the whole process, however many apps are created (tests create many).
const loop = monitorEventLoopDelay({ resolution: 20 });
loop.enable();

const BUCKETS = [0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];

// /api/v1/bom/boms/12/revisions -> "v1/bom"; /api/users/7 -> "users"; anything else -> "other".
export function moduleOf(path) {
  const parts = String(path || "").split("?")[0].split("/").filter(Boolean);
  if (parts[0] !== "api") return "other";
  const segment = /^v\d+$/.test(parts[1] || "") ? [parts[1], parts[2]] : [parts[1]];
  const label = segment.filter(Boolean).join("/");
  return /^[a-z0-9._/-]{1,40}$/i.test(label) ? label.toLowerCase() : "other";
}

const esc = (value) => String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
const labelText = (labels) => {
  const keys = Object.keys(labels);
  return keys.length ? `{${keys.map((k) => `${k}="${esc(labels[k])}"`).join(",")}}` : "";
};

export function createMetrics({ version = process.env.HELIX_VERSION || "dev" } = {}) {
  const requests = new Map(); // "module|method|class" -> count
  const durations = new Map(); // module -> { counts[], sum, count }
  let inFlight = 0;

  // Express middleware: measure every request, including refused and failed ones.
  function middleware(req, res, next) {
    const started = process.hrtime.bigint();
    inFlight += 1;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      inFlight -= 1;
      const seconds = Number(process.hrtime.bigint() - started) / 1e9;
      const mod = moduleOf(req.originalUrl || req.url);
      const key = `${mod}|${req.method}|${Math.floor(res.statusCode / 100)}xx`;
      requests.set(key, (requests.get(key) || 0) + 1);
      let h = durations.get(mod);
      if (!h) {
        h = { counts: new Array(BUCKETS.length).fill(0), sum: 0, count: 0 };
        durations.set(mod, h);
      }
      for (let i = 0; i < BUCKETS.length; i += 1) if (seconds <= BUCKETS[i]) h.counts[i] += 1;
      h.sum += seconds;
      h.count += 1;
    };
    res.once("finish", finish);
    res.once("close", finish);
    next();
  }

  // Gauges that come from the database. A failure is reported as a metric, never as a failed scrape.
  async function databaseGauges(db) {
    const out = { jobs: [], oldest: [], workers: null, error: 0 };
    try {
      out.jobs = await queryAllAsync(
        db,
        `SELECT queue, status, COUNT(*) AS c FROM jobs
          WHERE status IN ('queued', 'scheduled', 'retrying', 'running', 'cancel_requested') GROUP BY queue, status`
      );
      out.oldest = await queryAllAsync(
        db,
        `SELECT queue, EXTRACT(EPOCH FROM ((now() at time zone 'utc') - MIN(COALESCE(scheduled_at, created_at))::timestamp)) AS age
           FROM jobs
          WHERE status IN ('queued', 'scheduled', 'retrying')
            AND (scheduled_at IS NULL OR scheduled_at <= to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'))
          GROUP BY queue`
      );
      out.workers = await queryOneAsync(
        db,
        `SELECT COUNT(*) AS alive FROM job_workers
          WHERE status NOT IN ('stopped', 'offline')
            AND last_heartbeat >= to_char((now() at time zone 'utc') + interval '-60 seconds', 'YYYY-MM-DD HH24:MI:SS')`
      );
    } catch {
      out.error = 1;
    }
    return out;
  }

  async function render(db, { fairness } = {}) {
    const lines = [];
    const family = (name, help, type, samples) => {
      lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
      for (const [labels, value] of samples) lines.push(`${name}${labelText(labels)} ${value}`);
    };

    family("helix_build_info", "Version of the running API.", "gauge", [[{ version }, 1]]);
    family("helix_process_uptime_seconds", "Seconds since the process started.", "gauge", [[{}, Math.round(process.uptime())]]);
    family("helix_process_resident_memory_bytes", "Resident memory of the process.", "gauge", [[{}, process.memoryUsage().rss]]);
    family("helix_process_event_loop_lag_seconds", "99th percentile event-loop delay since the last scrape.", "gauge", [[{}, (loop.percentile(99) / 1e9).toFixed(6)]]);
    loop.reset();

    family(
      "helix_http_requests_total",
      "Requests finished, by API module, method and status class.",
      "counter",
      [...requests].map(([key, n]) => {
        const [module, method, status] = key.split("|");
        return [{ module, method, status }, n];
      })
    );
    lines.push("# HELP helix_http_request_duration_seconds Request duration by API module.", "# TYPE helix_http_request_duration_seconds histogram");
    for (const [module, h] of durations) {
      BUCKETS.forEach((le, i) => lines.push(`helix_http_request_duration_seconds_bucket{module="${esc(module)}",le="${le}"} ${h.counts[i]}`));
      lines.push(`helix_http_request_duration_seconds_bucket{module="${esc(module)}",le="+Inf"} ${h.count}`);
      lines.push(`helix_http_request_duration_seconds_sum{module="${esc(module)}"} ${h.sum.toFixed(6)}`);
      lines.push(`helix_http_request_duration_seconds_count{module="${esc(module)}"} ${h.count}`);
    }
    family("helix_http_requests_in_flight", "Requests running now in this process.", "gauge", [[{}, inFlight]]);

    let pool = { total: 0, idle: 0, waiting: 0 };
    try {
      const p = poolFor(db);
      pool = { total: p.totalCount, idle: p.idleCount, waiting: p.waitingCount };
    } catch {
      /* no pool yet */
    }
    family("helix_db_pool_connections", "Database connections of this process, by state.", "gauge", [
      [{ state: "total" }, pool.total],
      [{ state: "idle" }, pool.idle],
      [{ state: "waiting" }, pool.waiting],
    ]);

    const d = await databaseGauges(db);
    family("helix_jobs", "Jobs waiting or running, by queue and status.", "gauge", d.jobs.map((r) => [{ queue: r.queue, status: r.status }, Number(r.c)]));
    family(
      "helix_jobs_oldest_waiting_seconds",
      "Age of the oldest job that could run now, by queue.",
      "gauge",
      d.oldest.map((r) => [{ queue: r.queue }, Math.max(0, Math.round(Number(r.age) || 0))])
    );
    family("helix_job_workers_alive", "Job workers with a heartbeat in the last minute.", "gauge", d.workers ? [[{}, Number(d.workers.alive)]] : []);
    family("helix_metrics_database_error", "1 when the database figures above could not be read.", "gauge", [[{}, d.error]]);

    return `${lines.join("\n")}\n${fairness ? fairness.prometheus() : ""}`;
  }

  return { middleware, render };
}

// Bearer check for the scrape endpoint; a missing token disables the endpoint (404) rather than leaving it open.
export function metricsAuth(env = process.env) {
  return (req, res, next) => {
    const expected = String(env.HELIX_METRICS_TOKEN || "");
    if (!expected) return res.status(404).json({ error: "Not found" });
    const given = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    const a = Buffer.from(given);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return res.status(401).json({ error: "Invalid metrics token" });
    next();
  };
}
