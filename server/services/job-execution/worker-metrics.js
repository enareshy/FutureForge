// Prometheus metrics of ONE job-worker process, served by the worker itself.
//
// The API's /metrics (services/metrics.js) already reports the queues and how many workers are alive, read from the database. What it
// cannot say is what a single worker process is doing: how busy it is, how many jobs it finished or failed, whether it is draining.
// That is what this adds. It is the same shape of endpoint: Prometheus text, bearer token (HELIX_METRICS_TOKEN), and 404 when no
// token is set, so a cell that does not monitor exposes nothing. Labels are fixed (the outcome); nothing from a job becomes a label.
import http from "node:http";
import { timingSafeEqual } from "node:crypto";

const OUTCOMES = ["claimed", "completed", "failed", "retried", "cancelled"];

export function renderWorkerMetrics(snapshot, { startedAt = Date.now(), now = Date.now(), version = process.env.HELIX_VERSION || "dev" } = {}) {
  const lines = [];
  const family = (name, help, type, samples) => {
    lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
    for (const [labels, value] of samples) {
      const text = Object.keys(labels).length ? `{${Object.entries(labels).map(([k, v]) => `${k}="${String(v).replace(/[\\"]/g, "\$&")}"`).join(",")}}` : "";
      lines.push(`${name}${text} ${value}`);
    }
  };
  family("helix_worker_build_info", "Version of the running worker.", "gauge", [[{ version }, 1]]);
  family("helix_worker_up", "1 while the worker accepts jobs, 0 while it is stopped or draining.", "gauge", [[{}, snapshot.running && !snapshot.stopping ? 1 : 0]]);
  family("helix_worker_uptime_seconds", "Seconds since this worker process started.", "gauge", [[{}, Math.max(0, Math.round((now - startedAt) / 1000))]]);
  family("helix_worker_concurrency", "Jobs this worker may run at once.", "gauge", [[{}, snapshot.concurrency]]);
  family("helix_worker_active_jobs", "Jobs this worker is running now.", "gauge", [[{}, snapshot.active_jobs]]);
  family("helix_worker_jobs_total", "Jobs this worker has handled since it started, by outcome.", "counter", OUTCOMES.map((o) => [{ outcome: o }, Number(snapshot.stats?.[o] || 0)]));
  return `${lines.join("\n")}\n`;
}

function tokenOk(header, token) {
  const given = Buffer.from(String(header || "").replace(/^Bearer\s+/i, ""));
  const wanted = Buffer.from(token);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

/** Starts the endpoint. `port` 0 or no token = not started (returns null). */
export function startWorkerMetricsServer(worker, { port, token = process.env.HELIX_METRICS_TOKEN || "", host = "0.0.0.0", startedAt = Date.now() } = {}) {
  if (!port || !token) return null;
  const server = http.createServer((req, res) => {
    if (req.method !== "GET" || String(req.url).split("?")[0] !== "/metrics") {
      res.writeHead(404).end();
      return;
    }
    if (!tokenOk(req.headers.authorization, token)) {
      res.writeHead(401, { "WWW-Authenticate": "Bearer" }).end();
      return;
    }
    res.writeHead(200, { "Content-Type": "text/plain; version=0.0.4; charset=utf-8" }).end(renderWorkerMetrics(worker.snapshot(), { startedAt }));
  });
  server.listen(port, host);
  server.unref?.();
  return server;
}
