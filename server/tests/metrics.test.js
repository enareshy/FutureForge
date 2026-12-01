process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { migrate, openTestDatabase } from "../db.js";
import { seedDatabase } from "../seed.js";
import { createApp } from "../app.js";
import { moduleOf } from "../services/metrics.js";

function get(port, path, token) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: "127.0.0.1", port, path, method: "GET", headers: token ? { Authorization: `Bearer ${token}` } : {} },
      (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode, body }));
      }
    );
    req.on("error", reject);
    req.end();
  });
}

describe("metrics labels", () => {
  test("the module label is bounded and never carries ids or free text", () => {
    assert.equal(moduleOf("/api/v1/bom/boms/12/revisions"), "v1/bom");
    assert.equal(moduleOf("/api/users/7?x=1"), "users");
    assert.equal(moduleOf("/api/auth/login"), "auth");
    assert.equal(moduleOf("/metrics"), "other");
    assert.equal(moduleOf("/api/%0A%22bad"), "other");
    assert.equal(moduleOf("/"), "other");
  });
});

describe("GET /metrics", () => {
  let database;
  let server;
  let port;
  before(async () => {
    database = openTestDatabase();
    migrate(database);
    seedDatabase(database);
    server = http.createServer(createApp(database));
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = server.address().port;
  });
  after(() => {
    delete process.env.HELIX_METRICS_TOKEN;
    server?.close();
    database?.close();
  });

  test("without a configured token the endpoint does not exist", async () => {
    delete process.env.HELIX_METRICS_TOKEN;
    assert.equal((await get(port, "/metrics", "anything")).status, 404);
  });

  test("a wrong or missing token is refused, the right one is served", async () => {
    process.env.HELIX_METRICS_TOKEN = "scrape-token-1";
    assert.equal((await get(port, "/metrics")).status, 401);
    assert.equal((await get(port, "/metrics", "scrape-token-2")).status, 401);
    const ok = await get(port, "/metrics", "scrape-token-1");
    assert.equal(ok.status, 200);
    assert.match(ok.body, /# TYPE helix_http_requests_total counter/);
    assert.match(ok.body, /helix_process_uptime_seconds \d+/);
    assert.match(ok.body, /helix_metrics_database_error 0/);
    assert.match(ok.body, /# TYPE helix_jobs gauge/);
    assert.match(ok.body, /helix_job_workers_alive \d+/);
  });

  test("requests are counted by module and status class, and the token never appears", async () => {
    process.env.HELIX_METRICS_TOKEN = "scrape-token-1";
    await get(port, "/api/health");
    await get(port, "/api/users"); // no session: 401
    const text = (await get(port, "/metrics", "scrape-token-1")).body;
    assert.match(text, /helix_http_requests_total\{module="users",method="GET",status="4xx"\} 1/);
    assert.match(text, /helix_http_request_duration_seconds_count\{module="health"\} 1/);
    assert.match(text, /helix_http_request_duration_seconds_bucket\{module="health",le="\+Inf"\} 1/);
    assert.ok(!text.includes("scrape-token-1"));
  });
});
