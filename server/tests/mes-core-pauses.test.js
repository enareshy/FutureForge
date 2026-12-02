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
};

describe("MES core: pause and resume", () => {
  let h;
  const base = "/api/v1/mes-core";
  const api = (who, method, path, body) => h.api(who, method, `${base}${path}`, body);
  let cell, asha;
  let day = 0;

  const startNew = async (quantity = 4) => {
    const created = await api("designer", "POST", "/work-orders", { plan: "PP-PAUSE", quantity });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const wo = created.body;
    assert.equal((await api("designer", "POST", `/work-orders/${wo.id}/release`)).status, 200);
    day += 1;
    assert.equal((await api("designer", "POST", `/work-orders/${wo.id}/operations/OP10/schedule`, { start: `2027-09-${String(day).padStart(2, "0")}T05:00:00Z`, resource_ids: [asha.id], allow_overlap: true })).status, 200);
    const started = await api("designer", "POST", `/work-orders/${wo.id}/operations/OP10/executions`, {});
    assert.equal(started.status, 201, JSON.stringify(started.body));
    return started.body.execution;
  };

  before(async () => {
    h = await startAccessHarness({ prefix: "mespause", grants: GRANTS });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    const site = (await api("englead", "POST", "/factory/nodes", { node_type: "SITE", code: "PA-SITE", name: "Site" })).body;
    const area = (await api("englead", "POST", "/factory/nodes", { node_type: "AREA", code: "PA-HALL", name: "Hall", parent_id: site.id, organization_id: h.DESIGN })).body;
    cell = (await api("designer", "POST", "/factory/nodes", { node_type: "CELL", code: "PA-C1", name: "Cell", parent_id: area.id })).body;
    asha = (await api("designer", "POST", "/resources", { code: "PA-ASHA", name: "Asha", resource_type: "OPERATOR", node_id: cell.id, user_id: h.people.designer.id })).body;
    const plan = (await api("designer", "POST", "/process-plans", { code: "PP-PAUSE", name: "Plan" })).body;
    await api("designer", "POST", `/process-plans/${plan.id}/operations`, { name: "Make", node_id: cell.id, run_minutes_per_unit: 1 });
    await api("designer", "POST", `/process-plans/${plan.id}/operations/OP10/resources`, { resource_type: "OPERATOR" });
    assert.equal((await api("designer", "POST", `/process-plans/${plan.id}/release`)).status, 200);
  });
  after(() => h?.close());

  test("the operator pauses and resumes their own open execution; the server stamps both", async () => {
    const ex = await startNew();
    const pause = (body, who = "designer") => api(who, "POST", `/executions/${ex.id}/pause`, body);
    assert.equal((await pause({ kind: "LUNCH", reason: "x" })).status, 422);
    assert.equal((await pause({ kind: "OTHER" })).status, 422); // a reason
    assert.equal((await pause({ kind: "OTHER", reason: "x" })).status, 422); // too short
    assert.equal((await pause({ kind: "BREAK" }, "englead")).status, 409); // not their execution
    assert.equal((await pause({ kind: "BREAK" }, "nobody")).status, 403);
    assert.equal((await api("designer", "POST", `/executions/${ex.id}/resume`)).status, 409); // not paused
    const started = await pause({ kind: "setup" }); // a setup needs no reason: it has a default
    assert.equal(started.status, 201, JSON.stringify(started.body));
    assert.deepEqual([started.body.items[0].kind, started.body.items[0].reason, started.body.items[0].open], ["SETUP", "Setting up", true]);
    assert.equal((await pause({ kind: "BREAK" })).status, 409); // already paused
    const open = (await api("designer", "GET", `/executions/${ex.id}`)).body;
    assert.deepEqual([open.paused, open.pauses], [true, 1]);
    assert.equal((await api("englead", "POST", `/executions/${ex.id}/resume`)).status, 409);
    const resumed = await api("designer", "POST", `/executions/${ex.id}/resume`);
    assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
    assert.equal(resumed.body.items[0].open, false);
    assert.equal((await api("designer", "GET", `/executions/${ex.id}`)).body.paused, false);
    // Waiting for material is a second pause; ending while paused ends the pause with the execution.
    assert.equal((await pause({ kind: "WAITING_MATERIAL", reason: "Bar stock not at the machine" })).status, 201);
    const ended = await api("designer", "POST", `/executions/${ex.id}/end`, { accepted: 4 });
    assert.equal(ended.status, 200, JSON.stringify(ended.body));
    const pauses = (await api("designer", "GET", `/executions/${ex.id}/pauses`)).body;
    assert.deepEqual(pauses.items.map((p) => [p.kind, p.open]), [["SETUP", false], ["WAITING_MATERIAL", false]]);
    assert.equal((await pause({ kind: "BREAK" })).status, 409); // an ended execution takes no pause
    assert.equal(ended.body.execution.paused, false);
  });

  test("run time is the elapsed time less the pauses, and setup time is its own figure", async () => {
    const ex = await startNew(1);
    assert.equal((await api("designer", "POST", `/executions/${ex.id}/end`, { accepted: 1 })).status, 200);
    // Fixed data: 08:00 to 10:00 on one day, with 20 minutes of setup at the start and 10 minutes waiting for material.
    run(h.db, "UPDATE mes_operation_executions SET started_at = '2031-02-03 08:00:00', ended_at = '2031-02-03 10:00:00' WHERE id = ?", [ex.id]);
    run(h.db, "DELETE FROM mes_execution_pauses WHERE execution_id = ?", [ex.id]);
    run(h.db, "INSERT INTO mes_execution_pauses (tenant_id, organization_id, execution_id, kind, reason, started_at, ended_at, created_by) VALUES (?, ?, ?, 'SETUP', 'Setting up', '2031-02-03 08:00:00', '2031-02-03 08:20:00', ?)", [h.tenant, h.DESIGN, ex.id, h.people.designer.id]);
    run(h.db, "INSERT INTO mes_execution_pauses (tenant_id, organization_id, execution_id, kind, reason, started_at, ended_at, created_by) VALUES (?, ?, ?, 'WAITING_MATERIAL', 'No bar stock', '2031-02-03 09:00:00', '2031-02-03 09:10:00', ?)", [h.tenant, h.DESIGN, ex.id, h.people.designer.id]);
    const shown = (await api("designer", "GET", `/executions/${ex.id}`)).body;
    assert.deepEqual([shown.elapsed_minutes, shown.paused_minutes, shown.setup_minutes, shown.run_minutes, shown.duration], [120, 30, 20, 90, "1h 30m"]);
    const list = (await api("designer", "GET", `/executions/${ex.id}/pauses`)).body;
    assert.deepEqual([list.paused_minutes, list.setup_minutes], [30, 20]);
    const window = (from, to) => api("englead", "GET", `/operators/utilization?from=${from}&to=${to}`).then((r) => r.body.operators.find((o) => o.operator.resource === "PA-ASHA"));
    const whole = await window("2031-02-03T08:00:00Z", "2031-02-03T12:00:00Z");
    assert.deepEqual([whole.run_minutes, whole.paused_minutes, whole.setup_minutes, whole.setup, whole.run], [90, 30, 20, "0h 20m", "1h 30m"]);
    assert.equal(whole.available_minutes, 240);
    assert.equal(whole.idle_minutes, 120); // 240 less 90 run and 30 paused
    assert.equal(whole.utilization_percent, 37.5); // run time over available time
    // A window that starts inside the execution and inside the second pause counts only what falls in it.
    const part = await window("2031-02-03T09:05:00Z", "2031-02-03T12:00:00Z");
    assert.deepEqual([part.run_minutes, part.paused_minutes, part.setup_minutes], [50, 5, 0]);
  });
});
