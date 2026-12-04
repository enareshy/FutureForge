process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { startAccessHarness } from "./access-harness.js";
import { countRequest, pendingCount, flushUsageAsync, snapshotUsageAsync, snapshotAllTenantsAsync } from "../services/deployment/usage.js";
import { fetchAiUsage, usageUrl } from "../services/ai-sync/usage.js";

describe("usage counters (buffer)", () => {
  test("reads and writes are counted apart, per customer, and ignore a missing tenant", () => {
    const tenant = 987001;
    countRequest(tenant, "bom", "GET");
    countRequest(tenant, "bom", "POST");
    countRequest(tenant, "bom", "DELETE");
    countRequest(null, "bom", "GET");
    assert.equal(pendingCount(tenant), 3);
    assert.equal(pendingCount(987002), 0);
  });
});

describe("module metering on the API", () => {
  let h;
  const usage = (query = "") => h.api("platform", "GET", `/api/v1/deployment/tenants/${h.tenant}/usage${query}`);

  before(async () => {
    h = await startAccessHarness({ prefix: "meter", grants: { "iam.bom.boms": "all" } });
  });
  after(() => h?.close());

  test("successful calls to a module are counted as reads and writes", async () => {
    await flushUsageAsync(h.db, h.tenant);
    const before = (await usage()).body.modules.bom || {};
    assert.equal((await h.api("designer", "GET", "/api/v1/bom/boms?pageSize=5")).status, 200);
    assert.equal((await h.api("designer", "GET", "/api/v1/bom/boms?pageSize=5")).status, 200);
    const created = await h.api("designer", "POST", "/api/v1/bom/boms", { bom_number: "METER-1", name: "m", bom_type: "EBOM" });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const after = (await usage()).body.modules.bom;
    assert.equal((after.requests_read || 0) - (before.requests_read || 0), 2);
    assert.equal((after.requests_write || 0) - (before.requests_write || 0), 1);
  });

  test("refused calls are not counted", async () => {
    const before = (await usage()).body.modules.bom;
    assert.equal((await h.api("nobody", "GET", "/api/v1/bom/boms")).status, 403);
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/bom`, { enabled: false })).status, 200);
    assert.equal((await h.api("designer", "GET", "/api/v1/bom/boms")).status, 403);
    await h.api("platform", "DELETE", `/api/v1/deployment/tenants/${h.tenant}/modules/bom`);
    const after = (await usage()).body.modules.bom;
    assert.equal(after.requests_read, before.requests_read);
  });

  test("a snapshot records what the customer holds, and is repeatable within a day", async () => {
    const first = await h.api("platform", "POST", `/api/v1/deployment/tenants/${h.tenant}/usage/snapshot`);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.ok(first.body.gauges.some((g) => g.module_code === "bom" && g.metric === "records"));
    assert.ok(first.body.gauges.some((g) => g.module_code === "files" && g.metric === "storage_bytes"));
    assert.equal((await h.api("platform", "POST", `/api/v1/deployment/tenants/${h.tenant}/usage/snapshot`)).status, 200);
    const summary = (await usage()).body;
    assert.ok(summary.modules.bom.records >= 1, JSON.stringify(summary.modules.bom));
    assert.equal(summary.modules.bom.records_day, first.body.day);
    assert.ok("storage_bytes" in summary.modules.files);
  });

  test("query checks and permissions", async () => {
    assert.equal((await usage("?from=nope")).status, 400);
    assert.equal((await usage("?from=2026-12-05&to=2026-12-01")).status, 400);
    assert.equal((await h.api("platform", "GET", "/api/v1/deployment/tenants/999999/usage")).status, 404);
    assert.equal((await h.api("designer", "GET", `/api/v1/deployment/tenants/${h.tenant}/usage`)).status, 403);
    assert.equal((await h.api("designer", "POST", `/api/v1/deployment/tenants/${h.tenant}/usage/snapshot`)).status, 403);
  });
});

describe("snapshots cover every module, AI use and every customer", () => {
  let h;
  const usage = () => h.api("platform", "GET", `/api/v1/deployment/tenants/${h.tenant}/usage`);
  const AI_ON = { enabled: true, url: "http://ai.test/api/v1/ai/sync/events", secret: "s", timeoutMs: 1000 };

  before(async () => {
    h = await startAccessHarness({ prefix: "meterall", grants: {} });
  });
  after(() => h?.close());

  test("modules that own tables but no protected record type are counted too", async () => {
    const out = await snapshotUsageAsync(h.db, h.tenant, { aiConfig: { enabled: false } });
    for (const code of ["verification_validation", "predictive_intelligence", "digital_thread", "standards_exchange", "requirements", "manufacturing_quality"]) {
      assert.ok(out.gauges.some((g) => g.module_code === code && g.metric === "records"), `${code} has a records figure`);
    }
    assert.deepEqual(out.ai, { status: "not_configured" });
  });

  test("AI use read from the AI platform is stored as the day's totals and summed over a period", async () => {
    const fetchAi = async (_config, tenantId, since) => {
      assert.equal(tenantId, h.tenant);
      assert.match(since, /^\d{4}-\d{2}-\d{2}T00:00:00Z$/);
      return { tokens: 1500, cost_micros: 2400 };
    };
    const out = await snapshotUsageAsync(h.db, h.tenant, { fetchAi, aiConfig: AI_ON });
    assert.equal(out.ai.status, "read");
    // a second snapshot the same day replaces the figure instead of adding to it
    await snapshotUsageAsync(h.db, h.tenant, { fetchAi: async () => ({ tokens: 1800, cost_micros: 2900 }), aiConfig: AI_ON });
    const ai = (await usage()).body.modules.ai;
    assert.equal(ai.ai_tokens, 1800);
    assert.equal(ai.ai_cost_micros, 2900);
  });

  test("when the AI platform cannot be read, nothing is stored for it and the snapshot says why", async () => {
    const before = (await usage()).body.modules.ai.ai_tokens;
    const out = await snapshotUsageAsync(h.db, h.tenant, { fetchAi: async () => { throw new Error("AI usage request failed to connect"); }, aiConfig: AI_ON });
    assert.equal(out.ai.status, "unavailable");
    assert.match(out.ai.reason, /failed to connect/);
    assert.equal((await usage()).body.modules.ai.ai_tokens, before, "a missing reading is not stored as zero");
    assert.ok(out.gauges.some((g) => g.module_code === "bom"), "the rest of the snapshot is still taken");
  });

  test("the scheduled run takes one snapshot per customer and one failure does not stop the rest", async () => {
    const logged = [];
    const result = await snapshotAllTenantsAsync(h.db, { tenants: [h.tenant, 999999999, h.tenant], aiConfig: { enabled: false }, log: (...a) => logged.push(a) });
    assert.deepEqual(result.taken, [h.tenant, h.tenant]);
    assert.equal(result.failed.length, 1);
    assert.equal(result.failed[0].tenant_id, 999999999);
    assert.equal(logged.length, 1);
    const all = await snapshotAllTenantsAsync(h.db, { aiConfig: { enabled: false } });
    assert.ok(all.taken.includes(h.tenant));
  });
});

describe("reading AI use from the AI platform", () => {
  test("the request is signed, names the tenant and the start time, and the answer is turned into tokens and micro-dollars", async () => {
    let seen;
    const fetchImpl = async (url, init) => {
      seen = { url, init };
      return { ok: true, json: async () => ({ quantity: 140, total_cost: 0.0021, by_kind: [] }) };
    };
    const got = await fetchAiUsage({ url: "http://ai.test/api/v1/ai/sync/events", secret: "top-secret", timeoutMs: 1000 }, 7, "2026-12-04T00:00:00Z", { fetchImpl, now: () => 1_800_000_000_000 });
    assert.deepEqual(got, { tokens: 140, cost_micros: 2100 });
    assert.equal(seen.url, "http://ai.test/api/v1/ai/sync/usage");
    assert.deepEqual(JSON.parse(seen.init.body), { tenant_id: 7, since: "2026-12-04T00:00:00Z" });
    const header = Object.values(seen.init.headers).find((v) => String(v).includes("t="));
    assert.ok(header, "a signature header is sent");
  });

  test("a rejected or unreachable AI platform is an error that leaks neither the address nor the secret", async () => {
    const config = { url: "http://ai.test/api/v1/ai/sync/events", secret: "top-secret", timeoutMs: 1000 };
    await assert.rejects(fetchAiUsage(config, 7, "x", { fetchImpl: async () => ({ ok: false, status: 401 }) }), /rejected \(HTTP 401\)/);
    await assert.rejects(
      fetchAiUsage(config, 7, "x", { fetchImpl: async () => { throw new Error("connect ECONNREFUSED http://ai.test top-secret"); } }),
      (err) => !/ai\.test|top-secret/.test(err.message)
    );
    await assert.rejects(fetchAiUsage({ url: "", secret: "" }, 7, "x"), /required/);
    assert.equal(usageUrl({ url: "http://a/b/sync/events" }), "http://a/b/sync/usage");
    assert.equal(usageUrl({ url: "http://a/b/sync/events", usageUrl: "http://other/u" }), "http://other/u");
  });
});
