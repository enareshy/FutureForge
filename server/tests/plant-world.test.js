process.env.FILE_STORAGE_PROVIDER = "memory";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { queryAll, run } from "../db.js";
import { startAccessHarness } from "./access-harness.js";
import { machineDown, machineUp, listTestEvents } from "../services/advanced-planning/alerts.ts";

// D8: the plant world. The live state of each machine, the steps of an order, the picture on the floor, the layout the builder saves, and the
// "machine down" test event that makes the 3D view turn a machine red.

const ALL = ["read", "create", "update", "delete"];
const GRANTS = { "iam.mes-core.overview": ["read"], "iam.mes-core.factory": ALL, "iam.mes-core.resources": ALL, "iam.mes-core.plans": ALL, "iam.mes-core.work-orders": ALL, "iam.mes-core.execution": ["read", "create", "update"], "iam.pdm.items": ["read"], "iam.bom.boms": ["read"], "iam.bom.revisions": ["read"] };
// a 1x1 PNG
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

describe("D8: the plant world", () => {
  let h, hall, cell, lathe, saw;
  const api = (who, method, path, body) => h.api(who, method, `/api/v1/mes-core${path}`, body);

  before(async () => {
    h = await startAccessHarness({ prefix: "d8world", grants: GRANTS });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    const site = (await api("englead", "POST", "/factory/nodes", { node_type: "SITE", code: "D8-SITE", name: "Site" })).body;
    hall = (await api("englead", "POST", "/factory/nodes", { node_type: "AREA", code: "D8-HALL", name: "Hall", parent_id: site.id, organization_id: h.DESIGN })).body;
    cell = (await api("designer", "POST", "/factory/nodes", { node_type: "CELL", code: "D8-C1", name: "Cell", parent_id: hall.id, metadata: { layout: { x: 0, y: 0, w: 12, d: 8 } } })).body;
    lathe = (await api("designer", "POST", "/resources", { code: "D8-LATHE", name: "CNC lathe", resource_type: "MACHINE", node_id: cell.id, metadata: { layout: { x: 1, y: 1, w: 3, d: 2, h: 2, r: 90, model: "lathe" } } })).body;
    saw = (await api("designer", "POST", "/resources", { code: "D8-SAW", name: "Band saw", resource_type: "MACHINE", node_id: cell.id })).body;
    run(h.db, "INSERT INTO platform_settings (key, value) VALUES ('planning.test_event_tenants', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", [JSON.stringify(["helix"])]);
  });
  after(() => h?.close());

  test("the layout keeps a turn and a model, and refuses nonsense", async () => {
    const got = (await api("designer", "GET", `/resources/${lathe.id}`)).body;
    assert.deepEqual(got.metadata.layout, { x: 1, y: 1, w: 3, d: 2, h: 2, r: 90, model: "lathe" });
    assert.equal((await api("designer", "PATCH", `/resources/${lathe.id}`, { metadata: { layout: { x: 1, y: 1, w: 3, d: 2, r: 45 } } })).status, 422);
    assert.equal((await api("designer", "PATCH", `/resources/${lathe.id}`, { metadata: { layout: { x: 1, y: 1, w: 3, d: 2, model: "Bad Model!" } } })).status, 422);
  });

  test("the world state tells each machine's state, and the work centre it belongs to", async () => {
    const s = (await api("designer", "GET", "/world/state")).body;
    const m = s.machines.find((x) => x.code === "D8-LATHE");
    assert.equal(m.state, "idle");
    assert.equal(m.node_id, cell.id);
    assert.equal(m.queue, 0);
    assert.ok(s.centres.some((c) => c.node_id === cell.id));
    assert.equal((await api("nobody", "GET", "/world/state")).status, 403);
  });

  test("the scene gives the tree, the machines and their state in one read, to anyone who may see the plant", async () => {
    const s = (await api("designer", "GET", "/world/scene")).body;
    const walk = (nodes) => nodes.flatMap((n) => [n, ...walk(n.children)]);
    assert.ok(walk(s.tree).some((n) => n.code === "D8-C1" && n.metadata.layout.w === 12));
    assert.ok(s.resources.some((r) => r.code === "D8-LATHE" && r.metadata.layout.model === "lathe"));
    assert.ok(s.state.machines.length >= 2);
    assert.equal(JSON.stringify(s).includes("created_by"), false, "only names and places are sent");
    assert.equal((await api("nobody", "GET", "/world/scene")).status, 403);
  });

  test("a machine out of service is down, and the change is told on the live stream", async () => {
    assert.equal((await api("designer", "PATCH", `/resources/${saw.id}`, { status: "OUT_OF_SERVICE" })).status, 200);
    const m = (await api("designer", "GET", "/world/state")).body.machines.find((x) => x.code === "D8-SAW");
    assert.equal(m.state, "down");
    const told = queryAll(h.db, "SELECT payload_json FROM event_outbox WHERE tenant_id = ? AND event_type_code = 'MesResourceStatusChanged' ORDER BY id DESC", [h.tenant]).map((r) => (typeof r.payload_json === "string" ? JSON.parse(r.payload_json) : r.payload_json));
    assert.ok(told.some((p) => p.event === "machine.state" && p.resource_id === saw.id), JSON.stringify(told[0]));
    assert.equal((await api("designer", "PATCH", `/resources/${saw.id}`, { status: "ACTIVE" })).status, 200);
  });

  test("the machine-down test event takes a machine down and back up, in the sample company only", async () => {
    const list = await listTestEvents(h.db, h.tenant);
    assert.ok(list.events.some((e) => e.key === "machine-down") && list.events.some((e) => e.key === "machine-up"));
    const down = await machineDown(h.db, h.tenant, { machine: "D8-LATHE" }, h.people.designer, "127.0.0.1");
    assert.equal(down.now, "OUT_OF_SERVICE");
    assert.equal((await api("designer", "GET", "/world/state")).body.machines.find((x) => x.code === "D8-LATHE").state, "down");
    await assert.rejects(machineDown(h.db, h.tenant, { machine: "D8-LATHE" }, h.people.designer, null), /already/);
    assert.equal((await machineUp(h.db, h.tenant, { machine: "D8-LATHE" }, h.people.designer, null)).now, "ACTIVE");
    run(h.db, "DELETE FROM platform_settings WHERE key = 'planning.test_event_tenants'");
    await assert.rejects(machineDown(h.db, h.tenant, {}, h.people.designer, null), /sample company/);
  });

  test("the floor-plan picture is kept per hall, size and type checked, and removed on request", async () => {
    const path = `/factory/nodes/${hall.id}/floor-plan`;
    assert.equal((await api("designer", "GET", `${path}/info`)).body.has_picture, false);
    const bad = await api("designer", "PUT", path, { mime: "image/gif", data_base64: PNG.toString("base64"), width_m: 40, depth_m: 20 });
    assert.equal(bad.status, 422);
    const big = await api("designer", "PUT", path, { mime: "image/png", data_base64: Buffer.alloc(800_000).toString("base64"), width_m: 40, depth_m: 20 });
    assert.ok([400, 413, 422].includes(big.status), String(big.status));
    const ok = await api("designer", "PUT", path, { mime: "image/png", data_base64: PNG.toString("base64"), width_m: 40, depth_m: 20 });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const info = (await api("designer", "GET", `${path}/info`)).body;
    assert.equal(info.has_picture, true);
    assert.equal(info.width_m, 40);
    assert.equal((await api("nobody", "PUT", path, { mime: "image/png", data_base64: PNG.toString("base64") })).status, 403);
    assert.equal((await api("designer", "DELETE", path)).status, 200);
    assert.equal((await api("designer", "GET", `${path}/info`)).body.has_picture, false);
  });

  test("the steps of an order list where each one is done", async () => {
    assert.equal((await api("designer", "GET", "/world/flow/NO-SUCH-ORDER")).status, 404);
    assert.deepEqual((await api("designer", "GET", "/world/orders")).body.items, []);
  });
});
