// Data model phase 1, step 4: asynchronous database access for the pilot flows.
//
// Pilot flows: sign-in, the current user, switching customer (and the audit record of an ignored customer hint),
// my work, sign-out. They run through the asynchronous pipeline only.
//   1. with the synchronous bridge FORBIDDEN inside a request, the pilot flows still work and never touch it;
//   2. a slow database call does not stop other requests being served (the event loop is not blocked);
//   3. every transaction the asynchronous layer begins sets the tenant context, in one place, and it does not leak.
// REQUIRES the dedicated PostgreSQL test instance (openTestDatabase refuses anything else).
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { migrate, openTestDatabase, queryOne, setSyncBridgeMode, resetSyncBridgeStats, syncBridgeStats } from "../db.js";
import { seedDatabase } from "../seed.js";
import { createApp } from "../app.js";
import { queryAllAsync, queryOneAsync, transactionAsync, tenantContextStats } from "../db-async.js";
import { runWithRequestContext, setRequestValue } from "../request-context.js";

function listen(app) {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

function request(port, method, path, { token, body, headers } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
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
          ...(headers || {}),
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
          resolve({ status: res.statusCode, body: parsed });
        });
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe("async pilot flows", () => {
  let db;
  let server;
  let port;
  let adminToken;
  let tenantId;

  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    const started = await listen(createApp(db));
    server = started.server;
    port = started.port;
    tenantId = queryOne(db, "SELECT id FROM organizations ORDER BY id LIMIT 1").id;
  });

  after(async () => {
    setSyncBridgeMode("off");
    await new Promise((resolve) => server.close(resolve));
    await db.close();
  });

  test("the pilot flows run without the synchronous bridge", async () => {
    setSyncBridgeMode("forbid");
    resetSyncBridgeStats();

    const login = await request(port, "POST", "/api/auth/login", { body: { username: "admin", password: "HelixAdmin!42" } });
    assert.equal(login.status, 200, JSON.stringify(login.body));
    adminToken = login.body.token;

    const me = await request(port, "GET", "/api/auth/me", { token: adminToken });
    assert.equal(me.status, 200, JSON.stringify(me.body));
    assert.equal(me.body.user.username, "admin");

    // A customer named by the browser is ignored and recorded; the record is written without the bridge too.
    const hinted = await request(port, "GET", "/api/auth/me", { token: adminToken, headers: { "X-Tenant-Id": "99999" } });
    assert.equal(hinted.status, 200, JSON.stringify(hinted.body));

    const selected = await request(port, "POST", `/api/tenants/${tenantId}/select`, { token: adminToken });
    assert.equal(selected.status, 200, JSON.stringify(selected.body));

    const work = await request(port, "GET", "/api/my-work", { token: adminToken });
    assert.equal(work.status, 200, JSON.stringify(work.body));

    const bad = await request(port, "GET", "/api/auth/me", { token: "not-a-session" });
    assert.equal(bad.status, 401);

    const logout = await request(port, "POST", "/api/auth/logout", { token: adminToken });
    assert.equal(logout.status, 200, JSON.stringify(logout.body));

    const stats = syncBridgeStats();
    assert.deepEqual(stats.callers, {}, `a pilot flow used the synchronous bridge: ${JSON.stringify(stats.callers)}`);
    assert.equal(stats.inRequest, 0);
    setSyncBridgeMode("off");
  });

  test("an ignored customer hint is recorded in the audit log", async () => {
    const login = await request(port, "POST", "/api/auth/login", { body: { username: "admin", password: "HelixAdmin!42" } });
    const token = login.body.token;
    await request(port, "GET", "/api/auth/me", { token, headers: { "X-Tenant-Id": "99999" } });
    const rows = await queryAllAsync(db, "SELECT action FROM audit_logs WHERE action = 'tenant.context.override_ignored'");
    assert.ok(rows.length >= 1);
  });

  test("a slow database call does not stop other requests being served", async () => {
    const login = await request(port, "POST", "/api/auth/login", { body: { username: "admin", password: "HelixAdmin!42" } });
    const token = login.body.token;
    const SLOW_MS = 2000;
    const t0 = Date.now();
    // Two slow statements occupy two pool connections (the pool holds more than that); neither may hold the event loop.
    const slow = [1, 2].map(() => queryAllAsync(db, "SELECT pg_sleep(?)", [SLOW_MS / 1000]).then(() => Date.now() - t0));
    await new Promise((r) => setTimeout(r, 100)); // let both reach the database
    const fast = await Promise.all(
      Array.from({ length: 12 }, () =>
        request(port, "GET", "/api/auth/me", { token }).then((res) => ({ status: res.status, ms: Date.now() - t0 }))
      )
    );
    assert.ok(fast.every((r) => r.status === 200), JSON.stringify(fast));
    const slowest = Math.max(...fast.map((r) => r.ms));
    assert.ok(slowest < SLOW_MS - 500, `requests were held up behind a slow query (slowest answered after ${slowest} ms of ${SLOW_MS} ms)`);
    const slowDone = await Promise.all(slow);
    assert.ok(slowDone.every((ms) => ms >= SLOW_MS - 50), "the slow statements really ran for the full time");
  });

  test("the event loop keeps turning while the database is busy", async () => {
    let ticks = 0;
    const timer = setInterval(() => (ticks += 1), 20);
    await queryAllAsync(db, "SELECT pg_sleep(1)");
    clearInterval(timer);
    assert.ok(ticks >= 30, `the event loop was blocked (only ${ticks} ticks in one second)`);
  });
});

describe("tenant context on every transaction", () => {
  let db;
  before(() => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
  });
  after(() => db.close());

  const current = (tx) => queryOneAsync(db, "SELECT current_setting('app.tenant_id', true) AS t").then((r) => r.t);

  test("a transaction inside a request carries that request's tenant", () =>
    runWithRequestContext(async () => {
      setRequestValue("tenant_wall", 7);
      const seen = await transactionAsync(db, async () => current());
      assert.equal(seen, "7");
    }));

  test("a nested transaction (savepoint) keeps it", () =>
    runWithRequestContext(async () => {
      setRequestValue("tenant_wall", 8);
      const seen = await transactionAsync(db, async () => transactionAsync(db, async () => current()));
      assert.equal(seen, "8");
    }));

  test("outside a request the context is set, and empty", async () => {
    const seen = await transactionAsync(db, async () => current());
    assert.equal(seen, "");
  });

  test("the tenant does not leak to the next transaction on the same connection", async () => {
    await runWithRequestContext(async () => {
      setRequestValue("tenant_wall", 9);
      await transactionAsync(db, async () => current());
    });
    // A pool of connections: run enough later transactions that every connection is reused.
    const later = await Promise.all(Array.from({ length: 8 }, () => transactionAsync(db, async () => current())));
    assert.deepEqual([...new Set(later)], [""]);
    assert.ok([null, ""].includes(await queryOneAsync(db, "SELECT current_setting('app.tenant_id', true) AS t").then((r) => r.t)));
  });

  test("every transaction begun by the asynchronous layer sets it", async () => {
    const before = { ...tenantContextStats };
    await Promise.all([
      runWithRequestContext(async () => {
        setRequestValue("tenant_wall", 3);
        await transactionAsync(db, async () => current());
      }),
      transactionAsync(db, async () => current()),
      transactionAsync(db, async () => transactionAsync(db, async () => current())),
    ]);
    const began = tenantContextStats.transactions - before.transactions;
    const set = tenantContextStats.tenantSet - before.tenantSet;
    assert.equal(began, 3, "three outer transactions");
    assert.equal(set, began, "each one set the tenant context");
  });
});
