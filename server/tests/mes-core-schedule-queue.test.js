process.env.FILE_STORAGE_PROVIDER = "memory";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startAccessHarness } from "./access-harness.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = {
  "iam.mes-core.overview": ["read"],
  "iam.mes-core.factory": ALL,
  "iam.mes-core.resources": ALL,
  "iam.mes-core.plans": ALL,
  "iam.mes-core.work-orders": ALL,
};

describe("MES core: the queue of operations to schedule", () => {
  let h;
  const base = "/api/v1/mes-core";
  const api = (who, method, path, body) => h.api(who, method, `${base}${path}`, body);
  let cnc, asha, wo1, wo2;

  before(async () => {
    h = await startAccessHarness({ prefix: "mesqueue", grants: GRANTS });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    const site = (await api("englead", "POST", "/factory/nodes", { node_type: "SITE", code: "QU-SITE", name: "Site" })).body;
    const area = (await api("englead", "POST", "/factory/nodes", { node_type: "AREA", code: "QU-HALL", name: "Hall", parent_id: site.id, organization_id: h.DESIGN })).body;
    const cell = (await api("designer", "POST", "/factory/nodes", { node_type: "CELL", code: "QU-C1", name: "Cell", parent_id: area.id })).body;
    cnc = (await api("designer", "POST", "/resources", { code: "QU-CNC", name: "CNC", resource_type: "MACHINE", node_id: cell.id })).body;
    asha = (await api("designer", "POST", "/resources", { code: "QU-ASHA", name: "Asha", resource_type: "OPERATOR", node_id: cell.id, user_id: h.people.designer.id })).body;
    const plan = (await api("designer", "POST", "/process-plans", { code: "PP-QU", name: "Plan" })).body;
    await api("designer", "POST", `/process-plans/${plan.id}/operations`, { name: "Turn", node_id: cell.id, setup_minutes: 10, run_minutes_per_unit: 2 });
    await api("designer", "POST", `/process-plans/${plan.id}/operations`, { name: "Finish", node_id: cell.id, run_minutes_per_unit: 1 });
    await api("designer", "POST", `/process-plans/${plan.id}/operations/OP10/resources`, { resource_id: cnc.id });
    await api("designer", "POST", `/process-plans/${plan.id}/operations/OP10/resources`, { resource_type: "OPERATOR", skill: "turning" });
    assert.equal((await api("designer", "POST", `/process-plans/${plan.id}/release`)).status, 200);
    wo1 = (await api("designer", "POST", "/work-orders", { plan: "PP-QU", quantity: 5, priority: 2, due_date: "2099-02-01" })).body;
    wo2 = (await api("designer", "POST", "/work-orders", { plan: "PP-QU", quantity: 2, priority: 1, due_date: "2099-01-01" })).body;
    await api("designer", "POST", "/work-orders", { plan: "PP-QU", quantity: 1 }); // not released: not in the queue
    for (const wo of [wo1, wo2]) assert.equal((await api("designer", "POST", `/work-orders/${wo.id}/release`)).status, 200);
  });
  after(() => h?.close());

  test("released orders' unscheduled operations are listed, most urgent first, with what they need", async () => {
    assert.equal((await api("nobody", "GET", "/schedule/queue")).status, 403);
    const q = (await api("designer", "GET", "/schedule/queue")).body;
    assert.deepEqual(q.items.map((i) => [i.work_order, i.operation]), [[wo2.number, "OP10"], [wo2.number, "OP20"], [wo1.number, "OP10"], [wo1.number, "OP20"]]);
    const first = q.items[0];
    assert.deepEqual([first.planned_minutes, first.quantity, first.work_centre, first.due_date], [14, 2, "QU-C1", "2099-01-01"]); // 10 + 2 x 2
    assert.deepEqual(first.default_resource_ids, [cnc.id]); // the named machine is booked by default
    assert.deepEqual(first.needs.map((n) => [n.resource_type, n.resource_code, n.skill]), [["MACHINE", "QU-CNC", null], ["OPERATOR", null, "turning"]]);
    assert.deepEqual(q.items[1].needs, []);
  });

  test("a scheduled operation leaves the queue and shows its resource ids on the dispatch list", async () => {
    const start = new Date(Date.now() + 3600_000).toISOString();
    assert.equal((await api("designer", "POST", `/work-orders/${wo2.id}/operations/OP10/schedule`, { start, resource_ids: [cnc.id, asha.id] })).status, 200);
    const q = (await api("designer", "GET", "/schedule/queue")).body;
    assert.deepEqual(q.items.map((i) => [i.work_order, i.operation]), [[wo2.number, "OP20"], [wo1.number, "OP10"], [wo1.number, "OP20"]]);
    const day = new Date(Date.now() - 86400_000).toISOString();
    const dispatch = (await api("designer", "GET", `/dispatch?from=${day}&to=${new Date(Date.now() + 86400_000 * 2).toISOString()}`)).body;
    const row = dispatch.items.find((i) => i.work_order === wo2.number && i.operation === "OP10");
    assert.deepEqual(row.resources.map((r) => [r.id, r.code]).sort(), [[asha.id, "QU-ASHA"], [cnc.id, "QU-CNC"]].sort());
  });

  test("a department that cannot read the orders sees nothing", async () => {
    assert.equal((await api("mfg", "GET", "/schedule/queue")).body.total, 0);
  });
});
