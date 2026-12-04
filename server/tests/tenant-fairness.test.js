process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { admitRequest, createFairness, readIpLimit, readLimits } from "../services/fairness.js";
import { candidateSql, tenantRunningCap } from "../services/job-execution/engine.js";
import { startAccessHarness } from "./access-harness.js";
import { migrate, queryOne, queryAll, run, openTestDatabase } from "../db.js";
import { seedDatabase } from "../seed.js";
import * as j from "../services/jobs.js";
import * as e from "../services/job-execution.js";

describe("slot release", () => {
  const fakeRes = (patch = {}) => Object.assign(new EventEmitter(), patch);
  test("a slot is released on finish, on close, and at once when the client already went away", () => {
    const f = createFairness({ env: { HELIX_TENANT_MAX_INFLIGHT: "2", HELIX_TENANT_RATE_PER_MINUTE: "0" } });
    const open = () => f.snapshot().items.find((t) => t.tenant_id === 7)?.in_flight ?? 0;
    const a = fakeRes();
    admitRequest(f, { tenantId: 7 }, a);
    assert.equal(open(), 1);
    a.emit("finish");
    a.emit("close"); // both events: released once
    assert.equal(open(), 0);
    const b = fakeRes();
    admitRequest(f, { tenantId: 7 }, b);
    b.emit("close");
    assert.equal(open(), 0);
    // The client timed out while the request was queued: the response is already closed when it is admitted.
    for (const gone of [{ destroyed: true }, { closed: true }, { writableEnded: true }]) {
      admitRequest(f, { tenantId: 7 }, fakeRes(gone));
      assert.equal(open(), 0, JSON.stringify(gone));
    }
    // And the limit still holds for live requests.
    admitRequest(f, { tenantId: 7 }, fakeRes());
    admitRequest(f, { tenantId: 7 }, fakeRes());
    assert.throws(() => admitRequest(f, { tenantId: 7 }, fakeRes()), (e) => e.code === "tenant_busy");
  });
});

describe("per-IP backstop setting", () => {
  test("a positive whole number is used; anything else keeps the default of 300", () => {
    assert.equal(readIpLimit({}), 300);
    assert.equal(readIpLimit({ HELIX_API_RATE_PER_IP_PER_MINUTE: "6000" }), 6000);
    for (const bad of ["0", "-5", "abc", "1.5", ""]) assert.equal(readIpLimit({ HELIX_API_RATE_PER_IP_PER_MINUTE: bad }), 300);
  });
});

describe("tenant fairness limiter", () => {
  test("a tenant over its burst is refused with a Retry-After, and gets tokens back as time passes", () => {
    let clock = 1_000_000;
    const f = createFairness({ env: { HELIX_TENANT_RATE_PER_MINUTE: "60", HELIX_TENANT_BURST: "3", HELIX_TENANT_MAX_INFLIGHT: "0" }, now: () => clock });
    for (let i = 0; i < 3; i += 1) f.admit(1)();
    assert.throws(
      () => f.admit(1),
      (err) => err.status === 429 && err.code === "tenant_rate_limited" && err.retryAfterSeconds >= 1
    );
    clock += 1000; // 60 per minute = one token a second
    f.admit(1)();
    assert.throws(() => f.admit(1), { status: 429 });
  });

  test("one tenant's burst does not use up another tenant's allowance", () => {
    const f = createFairness({ env: { HELIX_TENANT_RATE_PER_MINUTE: "60", HELIX_TENANT_BURST: "2", HELIX_TENANT_MAX_INFLIGHT: "0" } });
    f.admit(1)();
    f.admit(1)();
    assert.throws(() => f.admit(1), { status: 429 });
    f.admit(2)();
    f.admit(2)();
  });

  test("requests in flight are capped, and finishing a request frees its slot (once only)", () => {
    const f = createFairness({ env: { HELIX_TENANT_RATE_PER_MINUTE: "0", HELIX_TENANT_MAX_INFLIGHT: "2" } });
    const a = f.admit(7);
    f.admit(7);
    assert.throws(() => f.admit(7), (err) => err.code === "tenant_busy" && err.status === 429);
    a();
    a(); // releasing twice must not free a second slot
    f.admit(7);
    assert.throws(() => f.admit(7), { status: 429 });
    assert.equal(f.snapshot().items[0].in_flight, 2);
  });

  test("a platform-level request without a tenant is never limited", () => {
    const f = createFairness({ env: { HELIX_TENANT_RATE_PER_MINUTE: "1", HELIX_TENANT_BURST: "1", HELIX_TENANT_MAX_INFLIGHT: "1" } });
    for (let i = 0; i < 20; i += 1) f.admit(null);
    assert.equal(f.snapshot().items.length, 0);
  });

  test("per-tenant overrides replace the defaults for that tenant only", () => {
    const env = { HELIX_TENANT_RATE_PER_MINUTE: "0", HELIX_TENANT_MAX_INFLIGHT: "5", HELIX_TENANT_LIMITS: JSON.stringify({ 9: { maxInFlight: 1 } }) };
    const f = createFairness({ env });
    f.admit(9);
    assert.throws(() => f.admit(9), { status: 429 });
    for (let i = 0; i < 5; i += 1) f.admit(10);
    assert.throws(() => f.admit(10), { status: 429 });
  });

  test("bad configuration is refused at start, not silently ignored", () => {
    assert.throws(() => readLimits({ HELIX_TENANT_LIMITS: "not json" }), /HELIX_TENANT_LIMITS/);
    assert.throws(() => readLimits({ HELIX_TENANT_LIMITS: "[1]" }), /HELIX_TENANT_LIMITS/);
    const limits = readLimits({ HELIX_TENANT_RATE_PER_MINUTE: "-5", HELIX_TENANT_MAX_INFLIGHT: "abc" });
    assert.equal(limits.ratePerMinute, 3000);
    assert.equal(limits.maxInFlight, 64);
  });

  test("metrics carry tenant ids only and every counter the monitoring needs", () => {
    const f = createFairness({ env: { HELIX_TENANT_RATE_PER_MINUTE: "0", HELIX_TENANT_MAX_INFLIGHT: "1" } });
    f.admit(4);
    assert.throws(() => f.admit(4));
    const text = f.prometheus();
    assert.match(text, /helix_tenant_requests_admitted_total\{tenant_id="4"\} 1/);
    assert.match(text, /helix_tenant_requests_throttled_busy_total\{tenant_id="4"\} 1/);
    assert.match(text, /helix_tenant_requests_in_flight\{tenant_id="4"\} 1/);
    assert.match(text, /# TYPE helix_tenant_requests_in_flight_peak gauge/);
  });

  test("the job claim query shares the queue between tenants and only caps when asked to", () => {
    const sql = candidateSql(["default"]);
    assert.match(sql, /COALESCE\(tenant_share\.running, 0\) ASC/);
    assert.ok(sql.indexOf("jobs.priority") < sql.indexOf("tenant_share.running, 0) ASC"), "priority still comes first");
    assert.doesNotMatch(sql, /< \d+\)/);
    assert.equal(tenantRunningCap({}), 0);
    assert.equal(tenantRunningCap({ HELIX_JOB_TENANT_MAX_RUNNING: "3" }), 3);
    assert.equal(tenantRunningCap({ HELIX_JOB_TENANT_MAX_RUNNING: "x" }), 0);
  });
});

describe("tenant fairness through the API", () => {
  let h;
  before(async () => {
    process.env.HELIX_TENANT_RATE_PER_MINUTE = "0";
    process.env.HELIX_TENANT_MAX_INFLIGHT = "0";
    process.env.HELIX_TENANT_LIMITS = "";
    h = await startAccessHarness({ prefix: "fair", grants: {} });
  });
  after(() => {
    delete process.env.HELIX_TENANT_RATE_PER_MINUTE;
    delete process.env.HELIX_TENANT_MAX_INFLIGHT;
    delete process.env.HELIX_TENANT_LIMITS;
    return h?.close();
  });

  test("the platform figures are for a platform administrator only", async () => {
    const denied = await h.api("englead", "GET", "/api/platform/fairness");
    assert.equal(denied.status, 403, JSON.stringify(denied.body));
  });
});

describe("tenant fairness refusal through the API", () => {
  let h;
  before(async () => {
    process.env.HELIX_TENANT_RATE_PER_MINUTE = "60";
    process.env.HELIX_TENANT_BURST = "5";
    process.env.HELIX_TENANT_MAX_INFLIGHT = "0";
    h = await startAccessHarness({ prefix: "fairthr", grants: {} });
  });
  after(() => {
    delete process.env.HELIX_TENANT_RATE_PER_MINUTE;
    delete process.env.HELIX_TENANT_BURST;
    delete process.env.HELIX_TENANT_MAX_INFLIGHT;
    return h?.close();
  });

  test("a tenant that exceeds its allowance gets 429 with a code a client can act on", async () => {
    let refused = null;
    for (let i = 0; i < 30 && !refused; i += 1) {
      const r = await h.api("englead", "GET", "/api/auth/me");
      if (r.status === 429) refused = r;
    }
    assert.ok(refused, "the sixth-ish request inside a second should be refused");
    assert.equal(refused.body.code, "tenant_rate_limited");
    assert.ok(refused.body.request_id);
  });
});

describe("tenant fairness in the job queue", () => {
  let db;
  let admin;
  let tenantA;
  let tenantB;
  const submit = (tenant, name) => j.submitJob(db, { job_type_code: "FAIR_JOB", name, tenant_id: tenant }, { actor: admin });

  before(() => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    admin = queryOne(db, "SELECT * FROM users WHERE username = 'admin'");
    run(db, "UPDATE jobs SET status = 'cancelled' WHERE status IN ('running', 'queued', 'scheduled', 'retrying', 'cancel_requested')"); // the seed has some
    [tenantA, tenantB] = queryAll(db, "SELECT id FROM organizations ORDER BY id LIMIT 2").map((row) => row.id);
    j.createJobType(db, { code: "FAIR_JOB", name: "Fair job", source_module: "test", max_retries: 0, timeout_seconds: 0, queues: ["default"] }, admin);
  });
  after(() => {
    delete process.env.HELIX_JOB_TENANT_MAX_RUNNING;
    db?.close();
  });

  test("a tenant with a long backlog does not keep another tenant's job waiting", () => {
    assert.notEqual(tenantA, tenantB);
    for (let i = 1; i <= 3; i += 1) submit(tenantA, `A${i}`);
    submit(tenantB, "B1");
    const first = e.claimJob(db, { workerId: "w1", queueCodes: ["DEFAULT"] });
    assert.equal(first.job.name, "A1", "nothing is running yet, so the oldest job goes first");
    const second = e.claimJob(db, { workerId: "w2", queueCodes: ["DEFAULT"] });
    assert.equal(second.job.name, "B1", "tenant A already has a job running, so tenant B goes before A2 and A3");
    const third = e.claimJob(db, { workerId: "w3", queueCodes: ["DEFAULT"] });
    assert.equal(third.job.name, "A2");
  });

  test("with a cap per tenant a tenant at its cap is skipped even when its jobs are the only ones waiting", () => {
    process.env.HELIX_JOB_TENANT_MAX_RUNNING = "2";
    // A has two running (A1, A2), B has one (B1): A3 must wait, and nothing else is claimable.
    assert.equal(e.claimJob(db, { workerId: "w4", queueCodes: ["DEFAULT"] }), null);
    delete process.env.HELIX_JOB_TENANT_MAX_RUNNING;
    const uncapped = e.claimJob(db, { workerId: "w4", queueCodes: ["DEFAULT"] });
    assert.equal(uncapped.job.name, "A3");
  });
});


describe("limits per API module", () => {
  const env = { HELIX_TENANT_RATE_PER_MINUTE: "6000", HELIX_TENANT_BURST: "100", HELIX_TENANT_MAX_INFLIGHT: "0", HELIX_ROUTE_LIMITS: '{"v1/standards-exchange":{"ratePerMinute":60,"burst":3,"maxInFlight":2}}' };
  const clock = (start = 1_000_000) => {
    let t = start;
    return { now: () => t, advance: (ms) => (t += ms) };
  };

  test("a module with a limit is refused once the tenant has used its allowance for it, with its own code", () => {
    const c = clock();
    const f = createFairness({ env: { ...env, HELIX_ROUTE_LIMITS: '{"v1/standards-exchange":{"ratePerMinute":60,"burst":3}}' }, now: c.now });
    for (let i = 0; i < 3; i += 1) f.admit(7, "v1/standards-exchange")();
    assert.throws(() => f.admit(7, "v1/standards-exchange"), (e) => e.status === 429 && e.code === "tenant_route_limited" && e.retryAfterSeconds >= 1 && /standards-exchange/.test(e.message));
    c.advance(2000); // 60 a minute is one a second
    f.admit(7, "v1/standards-exchange")();
  });

  test("the refused module takes nothing from the tenant's allowance for the rest, and other modules are not limited", () => {
    const c = clock();
    const f = createFairness({ env: { ...env, HELIX_TENANT_RATE_PER_MINUTE: "600", HELIX_TENANT_BURST: "10", HELIX_ROUTE_LIMITS: '{"v1/standards-exchange":{"ratePerMinute":60,"burst":1}}' }, now: c.now });
    f.admit(7, "v1/standards-exchange")();
    for (let i = 0; i < 20; i += 1) assert.throws(() => f.admit(7, "v1/standards-exchange"));
    // 9 of the tenant's 10 tokens remain: the 20 refusals cost it nothing
    for (let i = 0; i < 9; i += 1) f.admit(7, "v1/bom")();
    assert.throws(() => f.admit(7, "v1/bom"), (e) => e.code === "tenant_rate_limited");
  });

  test("the limit is per tenant: one tenant using up its share of a module leaves another's alone", () => {
    const f = createFairness({ env: { ...env, HELIX_ROUTE_LIMITS: '{"v1/standards-exchange":{"ratePerMinute":60,"burst":1}}' }, now: clock().now });
    f.admit(7, "v1/standards-exchange")();
    assert.throws(() => f.admit(7, "v1/standards-exchange"));
    f.admit(8, "v1/standards-exchange")();
  });

  test("requests running at once in a module are capped, and the slot comes back when the request ends", () => {
    const f = createFairness({ env, now: clock().now });
    const a = f.admit(7, "v1/standards-exchange");
    f.admit(7, "v1/standards-exchange");
    assert.throws(() => f.admit(7, "v1/standards-exchange"), (e) => e.code === "tenant_route_busy");
    a();
    f.admit(7, "v1/standards-exchange");
  });

  test("a tenant can have its own limit for a module, and a module with no entry is not limited", () => {
    const f = createFairness({ env: { ...env, HELIX_TENANT_LIMITS: '{"7":{"routes":{"v1/standards-exchange":{"ratePerMinute":60,"burst":1}}}}' }, now: clock().now });
    f.admit(7, "v1/standards-exchange")();
    assert.throws(() => f.admit(7, "v1/standards-exchange"));
    for (let i = 0; i < 3; i += 1) f.admit(8, "v1/standards-exchange")(); // tenant 8 has the cell's burst of 3
    for (let i = 0; i < 50; i += 1) f.admit(7, "v1/reporting")();
  });

  test("the HTTP guard takes the module from the request path, and a bad setting is refused at start", () => {
    const f = createFairness({ env: { ...env, HELIX_ROUTE_LIMITS: '{"v1/bom":{"ratePerMinute":60,"burst":1}}' }, now: clock().now });
    const res = () => Object.assign(new EventEmitter(), {});
    admitRequest(f, { tenantId: 7, originalUrl: "/api/v1/bom/boms/12/revisions" }, res());
    assert.throws(() => admitRequest(f, { tenantId: 7, originalUrl: "/api/v1/bom/boms" }, res()), (e) => e.code === "tenant_route_limited");
    admitRequest(f, { tenantId: 7, originalUrl: "/api/v1/pdm/items" }, res());
    assert.throws(() => readLimits({ HELIX_ROUTE_LIMITS: "[1]" }), /HELIX_ROUTE_LIMITS must be a JSON object/);
    assert.throws(() => readLimits({ HELIX_ROUTE_LIMITS: "{bad" }), /HELIX_ROUTE_LIMITS/);
  });

  test("it is visible: counters per tenant and module in the snapshot and in the Prometheus text", () => {
    const f = createFairness({ env: { ...env, HELIX_ROUTE_LIMITS: '{"v1/standards-exchange":{"ratePerMinute":60,"burst":1}}' }, now: clock().now });
    f.admit(7, "v1/standards-exchange")();
    assert.throws(() => f.admit(7, "v1/standards-exchange"));
    const row = f.snapshot().routes.find((r) => r.tenant_id === 7 && r.route === "v1/standards-exchange");
    assert.equal(row.admitted, 1);
    assert.equal(row.throttled_rate, 1);
    const text = f.prometheus();
    assert.match(text, /^helix_tenant_route_requests_throttled_total\{tenant_id="7",route="v1\/standards-exchange"\} 1$/m);
    assert.match(text, /^helix_tenant_route_requests_admitted_total\{tenant_id="7",route="v1\/standards-exchange"\} 1$/m);
  });
});
