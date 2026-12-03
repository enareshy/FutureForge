process.env.FILE_STORAGE_PROVIDER = "memory";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { run } from "../db.js";
import { startAccessHarness } from "./access-harness.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = {
  "iam.mes-core.overview": ["read"],
  "iam.mes-core.factory": ALL,
  "iam.mes-core.resources": ALL,
  "iam.mes-core.plans": ALL,
  "iam.mes-core.work-orders": ALL,
  "iam.mes-core.execution": ["read", "create", "update"],
  "iam.pdm.items": ["read"],
  "iam.bom.boms": ["read"],
  "iam.bom.revisions": ["read"],
};
const MIN = 60_000;
const DAY = 86_400_000;

describe("MES core: production analytics", () => {
  let h, cell, asha, woA, woB;
  const base = "/api/v1/mes-core";
  const api = (who, method, path, body) => h.api(who, method, `${base}${path}`, body);
  const ago = (ms) => new Date(Date.now() - ms).toISOString();
  const batch = (actions) => api("designer", "POST", "/terminal/batch", { operator_user_id: h.people.designer.id, sent_at: new Date().toISOString(), actions });
  const order = async (quantity, dayOfMonth) => {
    const wo = (await api("designer", "POST", "/work-orders", { plan: "PP-AN", quantity })).body;
    assert.equal((await api("designer", "POST", `/work-orders/${wo.id}/release`)).status, 200);
    assert.equal((await api("designer", "POST", `/work-orders/${wo.id}/operations/OP10/schedule`, { start: `2027-11-${String(dayOfMonth).padStart(2, "0")}T05:00:00Z`, resource_ids: [asha.id], allow_overlap: true })).status, 200);
    return wo;
  };
  const get = (who, query = "") => api(who, "GET", `/analytics/production${query}`);

  before(async () => {
    h = await startAccessHarness({ prefix: "mesan", grants: GRANTS });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    const site = (await api("englead", "POST", "/factory/nodes", { node_type: "SITE", code: "AN-SITE", name: "Site" })).body;
    const area = (await api("englead", "POST", "/factory/nodes", { node_type: "AREA", code: "AN-HALL", name: "Hall", parent_id: site.id, organization_id: h.DESIGN })).body;
    cell = (await api("designer", "POST", "/factory/nodes", { node_type: "CELL", code: "AN-C1", name: "Cell", parent_id: area.id })).body;
    asha = (await api("designer", "POST", "/resources", { code: "AN-ASHA", name: "Asha", resource_type: "OPERATOR", node_id: cell.id, user_id: h.people.designer.id })).body;
    run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, 'AN-PART', 'AN-PART', 'PART', 'RELEASED')", [h.tenant, h.DESIGN]);
    const plan = (await api("designer", "POST", "/process-plans", { code: "PP-AN", name: "Part", item: "AN-PART" })).body;
    await api("designer", "POST", `/process-plans/${plan.id}/operations`, { name: "Make", node_id: cell.id, run_minutes_per_unit: 5 });
    await api("designer", "POST", `/process-plans/${plan.id}/operations/OP10/resources`, { resource_type: "OPERATOR" });
    assert.equal((await api("designer", "POST", `/process-plans/${plan.id}/release`)).status, 200);
    woA = await order(10, 1);
    woB = await order(4, 2);
    // B (the earlier one goes in first: an operator cannot start before work already ended): 30 minutes three days ago, no pauses, 4 good.
    const B = 3 * DAY;
    const b = await batch([
      { client_id: "an-b1", type: "START", device_time: ago(B + 30 * MIN), payload: { work_order: woB.number, operation: "OP10" } },
      { client_id: "an-b2", type: "END", device_time: ago(B), payload: { execution: "client:an-b1", accepted: 4 } },
    ]);
    assert.equal(b.body.rejected, 0, JSON.stringify(b.body.results));
    // A: 100 minutes elapsed two days ago: a 10 minute break, a 20 minute wait for material; 8 good, 2 scrap.
    const A = 2 * DAY;
    const a = await batch([
      { client_id: "an-a1", type: "START", device_time: ago(A + 100 * MIN), payload: { work_order: woA.number, operation: "OP10" } },
      { client_id: "an-a2", type: "PAUSE", device_time: ago(A + 90 * MIN), payload: { execution: "client:an-a1", kind: "BREAK" } },
      { client_id: "an-a3", type: "RESUME", device_time: ago(A + 80 * MIN), payload: { execution: "client:an-a1" } },
      { client_id: "an-a4", type: "PAUSE", device_time: ago(A + 60 * MIN), payload: { execution: "client:an-a1", kind: "WAITING_MATERIAL", reason: "nuts not at the line" } },
      { client_id: "an-a5", type: "RESUME", device_time: ago(A + 40 * MIN), payload: { execution: "client:an-a1" } },
      { client_id: "an-a6", type: "END", device_time: ago(A), payload: { execution: "client:an-a1", accepted: 8, rejected: 2, reject_reason: "scrap" } },
    ]);
    assert.equal(a.body.rejected, 0, JSON.stringify(a.body.results));
  });
  after(() => h?.close());

  test("totals: yield, run and pause time, availability, performance, quality and OEE from what operators recorded", async () => {
    const res = await get("designer", `?from=${ago(5 * DAY)}&to=${ago(0)}&group_by=work_order`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const a = res.body.groups.find((g) => g.key === woA.number);
    assert.equal(a.executions, 1);
    assert.equal(a.elapsed_minutes, 100);
    assert.equal(a.pause_minutes, 30);
    assert.equal(a.run_minutes, 70);
    assert.equal(a.downtime_minutes, 20, "a break is not downtime");
    assert.equal(a.yield, 0.8);
    assert.equal(a.availability, 0.7778); // 70 of the 90 planned minutes
    assert.equal(a.performance, 0.7143); // 50 ideal minutes in 70
    assert.equal(a.oee, 0.4444);
    const b = res.body.groups.find((g) => g.key === woB.number);
    assert.equal(b.availability, 1);
    assert.equal(b.performance, 0.6667);
    assert.equal(b.oee, 0.6667);
    assert.equal(res.body.totals.executions, 2);
    assert.equal(res.body.totals.accepted, 12);
    assert.equal(res.body.totals.rejected, 2);
    assert.deepEqual(res.body.scrap, [{ reason: "scrap", quantity: 2, count: 1 }]);
    assert.deepEqual(res.body.downtime.map((d) => [d.kind, d.minutes, d.count]), [["WAITING_MATERIAL", 20, 1]]);
  });

  test("grouped by day, operation and machine; a filter narrows it; a period outside gives nothing", async () => {
    const range = `from=${ago(5 * DAY)}&to=${ago(0)}`;
    const days = await get("designer", `?${range}&group_by=day`);
    assert.equal(days.body.groups.length, 2);
    assert.ok(days.body.groups[0].key < days.body.groups[1].key, "days in order");
    assert.deepEqual((await get("designer", `?${range}&group_by=operation`)).body.groups.map((g) => g.key), ["OP10"]);
    assert.deepEqual((await get("designer", `?${range}&group_by=machine`)).body.groups.map((g) => g.key), ["(no machine)"]);
    assert.equal((await get("designer", `?${range}&work_order=${woB.number}`)).body.totals.executions, 1);
    const none = await get("designer", `?from=${ago(30 * DAY)}&to=${ago(20 * DAY)}`);
    assert.equal(none.body.totals.executions, 0);
    assert.equal(none.body.totals.oee, null);
    assert.deepEqual(none.body.groups, []);
  });

  test("bad input is refused, and only those who may read executions get an answer", async () => {
    assert.equal((await get("designer", "?group_by=colour")).status, 422);
    assert.equal((await get("designer", `?from=${ago(0)}&to=${ago(DAY)}`)).status, 422);
    assert.equal((await get("designer", `?from=${ago(400 * DAY)}&to=${ago(0)}`)).status, 422);
    assert.equal((await get("nobody")).status, 403);
  });

  test("another department's executions are left out of the figures", async () => {
    const mine = await get("designer", `?from=${ago(5 * DAY)}&to=${ago(0)}`);
    assert.equal(mine.body.totals.executions, 2);
    const theirs = await get("mfg", `?from=${ago(5 * DAY)}&to=${ago(0)}`);
    assert.ok([200, 403].includes(theirs.status));
    if (theirs.status === 200) assert.equal(theirs.body.totals.executions, 0);
  });
});
