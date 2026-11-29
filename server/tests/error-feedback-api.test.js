import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { migrate, openTestDatabase } from "../db.js";
import { seedDatabase } from "../seed.js";
import { createApp } from "../app.js";

function listen(app) {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

function request(port, method, path, { token, body, headers = {}, raw } = {}) {
  return new Promise((resolve, reject) => {
    const payload = raw !== undefined ? raw : body ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method,
        headers: {
          "Content-Type": "application/json",
          ...(payload ? { "Content-Length": Buffer.byteLength(payload) } : {}),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...headers,
        },
      },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => {
          let parsed = data;
          try {
            parsed = data ? JSON.parse(data) : null;
          } catch {
            parsed = data;
          }
          resolve({ status: res.statusCode, body: parsed, headers: res.headers });
        });
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

// Error responses are consistent, carry a reference the customer can quote, keep
// their existing status semantics and never leak internals.
describe("error responses", () => {
  let port;
  let server;
  let admin;
  let reader;

  before(async () => {
    const db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    const started = await listen(createApp(db));
    server = started.server;
    port = started.port;
    admin = (await request(port, "POST", "/api/auth/login", { body: { username: "admin", password: "HelixAdmin!42" } })).body.token;
    reader = (await request(port, "POST", "/api/auth/login", { body: { username: "j.patel", password: "HelixUser!42" } })).body.token;
  });

  after(() => server?.close());

  test("every response carries an X-Request-Id header, including successes", async () => {
    const ok = await request(port, "GET", "/api/authentication/providers");
    assert.equal(ok.status, 200);
    assert.match(ok.headers["x-request-id"], /^[A-Za-z0-9._-]{8,64}$/);
  });

  test("an error body repeats the reference from the header and keeps its existing fields", async () => {
    const res = await request(port, "GET", "/api/users");
    assert.equal(res.status, 401);
    assert.equal(typeof res.body.error, "string");
    assert.equal(res.body.request_id, res.headers["x-request-id"]);
  });

  test("a well-formed caller-supplied reference is honoured", async () => {
    const res = await request(port, "GET", "/api/users", { headers: { "X-Request-Id": "client-ref-123" } });
    assert.equal(res.headers["x-request-id"], "client-ref-123");
    assert.equal(res.body.request_id, "client-ref-123");
  });

  test("a malformed or oversized caller-supplied reference is replaced, not echoed", async () => {
    for (const bad of ["has spaces and <script>", "a".repeat(200), "semi;colon"]) {
      const res = await request(port, "GET", "/api/users", { headers: { "X-Request-Id": bad } });
      assert.notEqual(res.headers["x-request-id"], bad);
      assert.match(res.headers["x-request-id"], /^[A-Za-z0-9._-]{1,64}$/);
    }
  });

  test("status semantics are preserved: 401, 403, 404, 400", async () => {
    assert.equal((await request(port, "GET", "/api/users")).status, 401);
    assert.equal((await request(port, "DELETE", "/api/groups/1", { token: reader })).status, 403);
    const missing = await request(port, "GET", "/api/organizations/99999999", { token: admin });
    assert.equal(missing.status, 404);
    assert.equal(typeof missing.body.error, "string");
    const invalid = await request(port, "POST", "/api/users", { token: admin, body: {} });
    assert.equal(invalid.status, 400);
    assert.match(invalid.body.error, /Missing required fields/);
    assert.ok(invalid.body.request_id);
  });

  test("a forbidden response names the permission in details but nothing internal", async () => {
    const res = await request(port, "DELETE", "/api/groups/1", { token: reader });
    assert.equal(res.status, 403);
    assert.equal(res.body.error, "Forbidden");
    assert.ok(res.body.request_id);
    assert.doesNotMatch(JSON.stringify(res.body), /node_modules|Error:|\bat .*\(|SELECT /i);
  });

  test("malformed JSON is a 400 with a reference", async () => {
    const res = await request(port, "POST", "/api/auth/login", { raw: "{not json" });
    assert.equal(res.status, 400);
    assert.equal(res.body.error, "Invalid JSON");
    assert.ok(res.body.request_id);
  });

  test("an oversized body is reported as 413, not as a server fault", async () => {
    const big = JSON.stringify({ username: "x", password: "y".repeat(1_200_000) });
    const res = await request(port, "POST", "/api/auth/login", { raw: big });
    assert.equal(res.status, 413);
    assert.equal(res.body.code, "payload_too_large");
    assert.ok(res.body.request_id);
  });

  test("an unexpected failure returns a generic message, never database or stack detail", async () => {
    // A non-numeric id reaches the database layer and fails there.
    const res = await request(port, "GET", "/api/users/not-a-number", { token: admin });
    assert.ok([400, 404, 500].includes(res.status), `status ${res.status}`);
    const text = JSON.stringify(res.body);
    assert.doesNotMatch(text, /invalid input syntax|bigint|pg_|relation "|SELECT |FROM users|node_modules|\bat .*\(|[A-Z]:\\\\/i);
    if (res.status === 500) {
      assert.equal(res.body.error, "Internal server error");
      assert.equal(res.body.code, "internal_error");
      assert.ok(res.body.request_id);
    }
  });

  test("rate limiting answers with a JSON message, Retry-After and a reference", async () => {
    let limited = null;
    for (let i = 0; i < 330 && !limited; i += 1) {
      const res = await request(port, "GET", "/api/authentication/providers");
      if (res.status === 429) limited = res;
    }
    assert.ok(limited, "the limiter should have triggered");
    assert.equal(typeof limited.body, "object");
    assert.equal(limited.body.code, "rate_limited");
    assert.match(limited.body.error, /wait/i);
    assert.ok(limited.body.request_id);
    assert.ok(limited.headers["retry-after"], "Retry-After header");
  });
});
