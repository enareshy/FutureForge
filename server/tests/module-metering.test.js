process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { startAccessHarness } from "./access-harness.js";
import { countRequest, pendingCount, flushUsageAsync } from "../services/deployment/usage.js";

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
