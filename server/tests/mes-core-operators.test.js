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
};

describe("MES core: operators screen data (availability and qualified machines)", () => {
  let h, cell;
  const api = (who, method, path, body) => h.api(who, method, `/api/v1/mes-core${path}`, body);
  const resource = (body) => api("designer", "POST", "/resources", { node_id: cell.id, ...body });

  before(async () => {
    h = await startAccessHarness({ prefix: "mesopr", grants: GRANTS });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    const site = (await api("englead", "POST", "/factory/nodes", { node_type: "SITE", code: "OP-SITE", name: "Site" })).body;
    const area = (await api("englead", "POST", "/factory/nodes", { node_type: "AREA", code: "OP-HALL", name: "Hall", parent_id: site.id, organization_id: h.DESIGN })).body;
    cell = (await api("designer", "POST", "/factory/nodes", { node_type: "CELL", code: "OP-C1", name: "Cell", parent_id: area.id })).body;
  });
  after(() => h?.close());

  test("a machine may name the skills it takes to run it; other resources may not", async () => {
    assert.equal((await resource({ code: "OP-CNC", name: "CNC", resource_type: "MACHINE", skills: ["CNC", "Safety"] })).status, 201);
    assert.equal((await resource({ code: "OP-LASER", name: "Laser", resource_type: "MACHINE", skills: ["laser"] })).status, 201);
    assert.equal((await resource({ code: "OP-BENCH", name: "Bench", resource_type: "MACHINE" })).status, 201); // asks for nothing
    assert.equal((await resource({ code: "OP-OLD", name: "Old press", resource_type: "MACHINE", skills: ["press"], status: "MAINTENANCE" })).status, 201);
    assert.equal((await resource({ code: "OP-TOOL", name: "Tool", resource_type: "TOOL", skills: ["x"] })).status, 422);
    assert.equal((await resource({ code: "OP-ASHA", name: "Asha", resource_type: "OPERATOR", user_id: h.people.designer.id, skills: ["cnc", "safety", "welding"] })).status, 201);
    assert.equal((await resource({ code: "OP-BOB", name: "Bob", resource_type: "OPERATOR", user_id: h.people.mfg.id, skills: ["cnc"] })).status, 201);
  });

  test("the utilization answer lists, per operator, the machines whose required skills they have, and their availability", async () => {
    const res = await api("englead", "GET", "/operators/utilization");
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const by = Object.fromEntries(res.body.operators.map((o) => [o.operator.resource, o]));
    assert.deepEqual(by["OP-ASHA"].qualified_machines, ["OP-CNC"]); // skills are case-insensitive; the maintenance machine and the one with no requirement are not listed
    assert.deepEqual(by["OP-BOB"].qualified_machines, [], "Bob lacks the safety skill");
    assert.deepEqual(by["OP-ASHA"].skills, ["cnc", "safety", "welding"]);
    assert.equal(by["OP-ASHA"].availability, "AVAILABLE");
    assert.match(res.body.note, /Qualified machines/);
  });

  test("an operator in the middle of an operation is working; a resource that is out of service says so", async () => {
    run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, 'OP-PART', 'OP-PART', 'PART', 'RELEASED')", [h.tenant, h.DESIGN]);
    const plan = (await api("designer", "POST", "/process-plans", { code: "PP-OP", name: "Part", item: "OP-PART" })).body;
    await api("designer", "POST", `/process-plans/${plan.id}/operations`, { name: "Make", node_id: cell.id, run_minutes_per_unit: 1 });
    await api("designer", "POST", `/process-plans/${plan.id}/operations/OP10/resources`, { resource_type: "OPERATOR" });
    assert.equal((await api("designer", "POST", `/process-plans/${plan.id}/release`)).status, 200);
    const wo = (await api("designer", "POST", "/work-orders", { plan: "PP-OP", quantity: 2 })).body;
    assert.equal((await api("designer", "POST", `/work-orders/${wo.id}/release`)).status, 200);
    const asha = (await api("designer", "GET", "/resources?q=OP-ASHA")).body.items[0];
    assert.equal((await api("designer", "POST", `/work-orders/${wo.id}/operations/OP10/schedule`, { start: "2027-09-01T05:00:00Z", resource_ids: [asha.id], allow_overlap: true })).status, 200);
    assert.equal((await api("designer", "POST", `/work-orders/${wo.id}/operations/OP10/executions`, {})).status, 201);
    let res = await api("englead", "GET", "/operators/utilization");
    let by = Object.fromEntries(res.body.operators.map((o) => [o.operator.resource, o]));
    assert.equal(by["OP-ASHA"].availability, "WORKING");
    assert.equal(by["OP-ASHA"].current.work_order, wo.number);
    assert.equal((await api("designer", "PATCH", `/resources/${by["OP-BOB"].operator.resource}`, { status: "OUT_OF_SERVICE" })).status, 200);
    res = await api("englead", "GET", "/operators/utilization");
    by = Object.fromEntries(res.body.operators.map((o) => [o.operator.resource, o]));
    assert.equal(by["OP-BOB"].availability, "OUT_OF_SERVICE");
  });
});
