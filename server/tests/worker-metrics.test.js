import { test, describe } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { renderWorkerMetrics, startWorkerMetricsServer } from "../services/job-execution/worker-metrics.js";

const snapshot = (patch = {}) => ({ id: "w1", running: true, stopping: false, concurrency: 4, active_jobs: 3, queues: [], stats: { claimed: 10, completed: 7, failed: 2, retried: 1, cancelled: 0 }, ...patch });

function get(port, path, token) {
  return new Promise((resolve, reject) => {
    http
      .get({ host: "127.0.0.1", port, path, headers: token ? { Authorization: `Bearer ${token}` } : {} }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8"), type: res.headers["content-type"] }));
      })
      .on("error", reject);
  });
}

describe("worker metrics text", () => {
  test("reports what this worker is doing, in Prometheus text with fixed labels", () => {
    const text = renderWorkerMetrics(snapshot(), { startedAt: 1_000_000, now: 1_090_000, version: "1.2.3" });
    assert.match(text, /^helix_worker_up 1$/m);
    assert.match(text, /^helix_worker_active_jobs 3$/m);
    assert.match(text, /^helix_worker_concurrency 4$/m);
    assert.match(text, /^helix_worker_uptime_seconds 90$/m);
    assert.match(text, /^helix_worker_jobs_total\{outcome="completed"\} 7$/m);
    assert.match(text, /^helix_worker_jobs_total\{outcome="failed"\} 2$/m);
    assert.match(text, /^helix_worker_build_info\{version="1\.2\.3"\} 1$/m);
    for (const name of ["helix_worker_up", "helix_worker_jobs_total"]) assert.ok(text.includes(`# TYPE ${name}`), `${name} is typed`);
  });

  test("a draining or stopped worker is not up", () => {
    assert.match(renderWorkerMetrics(snapshot({ stopping: true })), /^helix_worker_up 0$/m);
    assert.match(renderWorkerMetrics(snapshot({ running: false })), /^helix_worker_up 0$/m);
  });

  test("nothing from a job can become a label: the only label is the outcome", () => {
    const text = renderWorkerMetrics(snapshot({ stats: { claimed: 1, completed: 1, "x\"} 1\nevil": 99 } }));
    assert.ok(!text.includes("evil"));
  });
});

describe("worker metrics endpoint", () => {
  test("it is off without a port or without a token", () => {
    assert.equal(startWorkerMetricsServer({ snapshot }, { port: 0, token: "t" }), null);
    assert.equal(startWorkerMetricsServer({ snapshot }, { port: 19999, token: "" }), null);
  });

  test("it answers only to the token, and only on /metrics", async () => {
    const server = startWorkerMetricsServer({ snapshot }, { port: 0 + 19877, token: "secret-token", host: "127.0.0.1" });
    await new Promise((r) => server.once("listening", r));
    try {
      const ok = await get(19877, "/metrics", "secret-token");
      assert.equal(ok.status, 200);
      assert.match(ok.type, /text\/plain/);
      assert.match(ok.body, /helix_worker_active_jobs 3/);
      assert.equal((await get(19877, "/metrics")).status, 401);
      assert.equal((await get(19877, "/metrics", "wrong-token!")).status, 401);
      assert.equal((await get(19877, "/other", "secret-token")).status, 404);
    } finally {
      server.close();
    }
  });
});
