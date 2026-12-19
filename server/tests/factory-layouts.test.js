process.env.FILE_STORAGE_PROVIDER = "memory";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { queryAll, queryOne, run } from "../db.js";
import { startAccessHarness } from "./access-harness.js";
import { publishedPlan } from "../services/mes-core/layouts.ts";

// D8: the factory layout editor. A draft is saved as new versions, refused when it makes no sense, published only without clashes, one published layout per
// site, every save and publish is an outbox event, and nothing crosses from one customer to another.

const ALL = ["read", "create", "update", "delete"];
const GRANTS = { "iam.mes-core.overview": ["read"], "iam.mes-core.factory": ALL, "iam.mes-core.resources": ALL, "iam.mes-core.layout": ALL, "iam.mes-core.admin": ALL };

const machine = (key, x, y, extra = {}) => ({ key, type: "machine", item: "cnc_mill", name: `Mill ${key}`, x, y, r: 0, w: 2.4, d: 3, h: 2.6, ...extra });
const conveyor = (key, x, y, extra = {}) => ({ key, type: "conveyor", item: "conveyor_straight", name: `Belt ${key}`, x, y, r: 0, w: 2, d: 0.9, h: 0.6, ...extra });
const aisle = (key, x, y) => ({ key, type: "aisle", item: "aisle", name: "Main aisle", x, y, r: 0, w: 30, d: 3, h: 0 });

function glb(json = { asset: { version: "2.0" }, meshes: [{ primitives: [] }] }) {
  let text = Buffer.from(JSON.stringify(json));
  text = Buffer.concat([text, Buffer.alloc((4 - (text.length % 4)) % 4, 0x20)]);
  const head = Buffer.alloc(20);
  head.writeUInt32LE(0x46546c67, 0);
  head.writeUInt32LE(2, 4);
  head.writeUInt32LE(20 + text.length, 8);
  head.writeUInt32LE(text.length, 12);
  head.writeUInt32LE(0x4e4f534a, 16);
  return Buffer.concat([head, text]);
}
const send = (port, token, method, path, bytes) => new Promise((resolve, reject) => {
  const req = http.request({ hostname: "127.0.0.1", port, path, method, headers: { "Content-Type": "model/gltf-binary", "Content-Length": bytes.length, Authorization: `Bearer ${token}` } }, (res) => {
    const chunks = [];
    res.on("data", (c) => chunks.push(c));
    res.on("end", () => { const t = Buffer.concat(chunks).toString("utf8"); let body = t; try { body = JSON.parse(t); } catch { /* text */ } resolve({ status: res.statusCode, body }); });
  });
  req.on("error", reject);
  req.end(bytes);
});

describe("D8: factory layouts", () => {
  let h, site, cell, lathe, draft;
  const api = (who, method, path, body) => h.api(who, method, `/api/v1/mes-core${path}`, body);
  const events = (code) => queryAll(h.db, "SELECT payload_json FROM event_outbox WHERE tenant_id = ? AND event_type_code = ? ORDER BY id", [h.tenant, code]).map((r) => (typeof r.payload_json === "string" ? JSON.parse(r.payload_json) : r.payload_json));

  before(async () => {
    h = await startAccessHarness({ prefix: "d8layout", grants: GRANTS });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    site = (await api("englead", "POST", "/factory/nodes", { node_type: "SITE", code: "L8-SITE", name: "Plant" })).body;
    const hall = (await api("englead", "POST", "/factory/nodes", { node_type: "AREA", code: "L8-HALL", name: "Hall", parent_id: site.id })).body;
    cell = (await api("englead", "POST", "/factory/nodes", { node_type: "CELL", code: "L8-C1", name: "Cell 1", parent_id: hall.id })).body;
    lathe = (await api("englead", "POST", "/resources", { code: "L8-MILL", name: "Mill one", resource_type: "MACHINE", node_id: cell.id })).body;
    assert.ok(site.id && cell.id && lathe.id);
  });
  after(() => h?.close());

  test("a site gets a draft on an empty floor; the parts library comes with it", async () => {
    const sites = (await api("englead", "GET", "/layouts/sites")).body;
    assert.deepEqual(sites.items.find((s) => s.id === site.id), { id: site.id, code: "L8-SITE", name: "Plant", published: null, draft: null });
    const made = await api("englead", "POST", `/layouts/site/${site.id}/draft`, { floor: { w: 40, d: 30 } });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    draft = made.body;
    assert.equal(draft.status, "draft");
    assert.equal(draft.version, 1);
    assert.deepEqual(draft.floor, { w: 40, d: 30 });
    assert.equal(draft.units, "m");
    // opening it again gives the same draft, not a second one
    assert.equal((await api("englead", "POST", `/layouts/site/${site.id}/draft`, {})).body.id, draft.id);
    const lib = (await api("englead", "GET", "/layouts/library")).body;
    for (const key of ["lathe", "cnc_mill", "saw", "press", "weld_cell", "paint_booth", "test_bench", "assembly_table", "packing_table", "inspection_bench", "conveyor_straight", "conveyor_curve", "conveyor_junction", "rack", "pallet_place", "buffer_area", "dock_in", "dock_out", "aisle", "walkway", "break_area", "wall", "door", "column"]) assert.ok(lib.items.some((i) => i.key === key), key);
    assert.equal((await api("englead", "POST", `/layouts/site/${cell.id}/draft`, {})).status, 422, "a layout belongs to a site");
  });

  test("every save is a new version; a stale version is a conflict; nonsense is refused with every reason", async () => {
    const objects = [machine("m1", 5, 5, { work_centre_id: cell.id, resource_id: lathe.id }), conveyor("c1", 8, 5)];
    const saved = await api("englead", "PUT", `/layouts/${draft.id}`, { version: 1, name: "Main plant", units: "m", grid: 0.5, floor: { w: 40, d: 30 }, objects });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.version, 2);
    assert.equal(saved.body.objects.length, 2);
    assert.equal(saved.body.objects[0].work_centre_id, cell.id);
    assert.equal((await api("englead", "PUT", `/layouts/${draft.id}`, { version: 1, objects })).status, 409, "saved from an old version");
    const versions = (await api("englead", "GET", `/layouts/${draft.id}/versions`)).body.items;
    assert.deepEqual(versions.map((v) => v.version), [2]);
    assert.equal(versions[0].summary.objects, 2);

    const wrong = await api("englead", "PUT", `/layouts/${draft.id}`, { version: 2, units: "mm", objects: [{ ...machine("m1", 5, 5), item: "time_machine" }, { ...machine("m1", "x", 5) }] });
    assert.equal(wrong.status, 422);
    const reasons = wrong.body.details.errors.join(" | ");
    assert.match(reasons, /metres/);
    assert.match(reasons, /unknown part time_machine/);
    assert.match(reasons, /used twice/);
    assert.match(reasons, /x must be a number/);
    const otherWc = await api("englead", "PUT", `/layouts/${draft.id}`, { version: 2, objects: [machine("m1", 5, 5, { work_centre_id: site.id })] });
    assert.equal(otherWc.status, 422, "a site is not a work centre");
    assert.equal((await api("englead", "GET", `/layouts/${draft.id}`)).body.version, 2, "nothing was saved by the refused saves");
    assert.equal(events("MesFactoryLayoutSaved").filter((e) => e.layout_id === draft.id).length, 1);
  });

  test("publishing is refused while two things share the floor, something stands in an aisle or off the floor; it says why", async () => {
    const clash = [machine("m1", 5, 5, { work_centre_id: cell.id }), machine("m2", 6, 5, { work_centre_id: cell.id }), aisle("a1", 20, 15), conveyor("c9", 20, 15), machine("m3", 39.5, 5)];
    const saved = await api("englead", "PUT", `/layouts/${draft.id}`, { version: 2, objects: clash });
    assert.equal(saved.status, 200, "a draft may hold clashes while it is worked on");
    const kinds = saved.body.issues.map((i) => i.kind).sort();
    assert.deepEqual(kinds, ["blocks_aisle", "outside", "overlap", "unlinked"]);
    const refused = await api("englead", "POST", `/layouts/${draft.id}/publish`, { version: 3 });
    assert.equal(refused.status, 409);
    assert.match(refused.body.error, /cannot be published while 3 problems remain/);
    assert.equal(refused.body.details.issues.length, 3);
    assert.equal((await api("englead", "GET", `/layouts/${draft.id}`)).body.status, "draft");
    assert.equal(events("MesFactoryLayoutPublished").length, 0);
  });

  test("a clean draft publishes; the next edit is a draft copy and the old one is archived on publish", async () => {
    const ok = [machine("m1", 5, 5, { work_centre_id: cell.id, resource_id: lathe.id }), aisle("a1", 20, 15), conveyor("c1", 10, 5, { ports: [{ id: "out", to: { key: "c2", port: "in" } }] }), conveyor("c2", 12, 5, { ports: [{ id: "in", to: { key: "c1", port: "out" } }] })];
    const saved = await api("englead", "PUT", `/layouts/${draft.id}`, { version: 3, objects: ok });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.deepEqual(saved.body.issues, []);
    const published = await api("englead", "POST", `/layouts/${draft.id}/publish`, { version: 4 });
    assert.equal(published.status, 200, JSON.stringify(published.body));
    assert.equal(published.body.status, "published");
    const told = events("MesFactoryLayoutPublished");
    assert.equal(told.length, 1);
    assert.equal(told[0].layout_id, draft.id);
    assert.equal(told[0].version, 4);
    assert.equal((await api("englead", "PUT", `/layouts/${draft.id}`, { version: 4, objects: ok })).status, 409, "a published layout is not edited in place");

    const copy = (await api("englead", "POST", `/layouts/site/${site.id}/draft`, {})).body;
    assert.notEqual(copy.id, draft.id);
    assert.equal(copy.based_on_id, draft.id);
    assert.equal(copy.version, 5);
    assert.equal(copy.objects.length, 4);
    assert.deepEqual(copy.objects.find((o) => o.key === "c1").ports, [{ id: "out", to: { key: "c2", port: "in" } }]);
    const moved = await api("englead", "PUT", `/layouts/${copy.id}`, { version: 5, objects: copy.objects.map((o) => (o.key === "m1" ? { ...o, x: 4 } : o)) });
    assert.equal(moved.status, 200);
    assert.equal((await api("englead", "POST", `/layouts/${copy.id}/publish`, {})).status, 200);
    const rows = queryAll(h.db, "SELECT id, status FROM factory_layouts WHERE tenant_id = ? AND site_node_id = ? ORDER BY id", [h.tenant, site.id]);
    assert.deepEqual(rows.map((r) => r.status), ["archived", "published"], "one published layout per site");
    const current = (await api("englead", "GET", `/layouts/site/${site.id}/published`)).body.layout;
    assert.equal(current.id, copy.id);
    assert.equal(current.objects.find((o) => o.key === "m1").x, 4, "the published layout reads back as it was saved");
  });

  test("the living factory and the simulation read the published layout: corner boxes, machines by their code, aisles as walkable floor", async () => {
    const plan = await publishedPlan(h.db, h.tenant);
    assert.equal(plan.site_id, site.id);
    const m = plan.items.find((i) => i.layoutKey === "m1");
    assert.equal(m.code, "L8-MILL");
    assert.equal(m.kind, "machine");
    assert.equal(m.nodeId, cell.id);
    assert.equal(m.x, 4 - 1.2);
    assert.equal(m.y, 5 - 1.5);
    assert.equal(plan.walkable.length, 1);
    assert.equal(plan.items.some((i) => i.type === "aisle"), false);
  });

  test("a broken conveyor link stops a publish", async () => {
    const d = (await api("englead", "POST", `/layouts/site/${site.id}/draft`, {})).body;
    const broken = d.objects.map((o) => (o.key === "c2" ? { ...o, x: 15, ports: o.ports } : o));
    const saved = await api("englead", "PUT", `/layouts/${d.id}`, { version: d.version, objects: broken });
    assert.ok(saved.body.issues.some((i) => i.kind === "port"), JSON.stringify(saved.body.issues));
    assert.equal((await api("englead", "POST", `/layouts/${d.id}/publish`, {})).status, 409);
    assert.equal((await api("englead", "DELETE", `/layouts/${d.id}`)).status, 200, "the draft can be thrown away");
    assert.equal((await api("englead", "GET", `/layouts/site/${site.id}/published`)).body.layout.objects.find((o) => o.key === "c2").x, 12, "the published layout is untouched");
  });

  test("seeing the plant is enough to read the published layout; drafts and changes need the layout role", async () => {
    const published = (await api("englead", "GET", `/layouts/site/${site.id}/published`)).body.layout;
    assert.equal((await api("nobody", "GET", `/layouts/${published.id}`)).status, 403);
    assert.equal((await api("nobody", "POST", `/layouts/site/${site.id}/draft`, {})).status, 403);
    const d = (await api("englead", "POST", `/layouts/site/${site.id}/draft`, {})).body;
    assert.equal((await api("nobody", "PUT", `/layouts/${d.id}`, { version: d.version, objects: [] })).status, 403);
    assert.equal((await api("nobody", "POST", `/layouts/${d.id}/publish`, {})).status, 403);
    await api("englead", "DELETE", `/layouts/${d.id}`);
  });

  test("a customer adds its own GLB part; files that are not a self-contained GLB are refused", async () => {
    const path = "/api/v1/mes-core/layouts/library?key=robot%20cell&label=Robot%20cell&category=machines&type=machine&w=3&d=3&h=2.5";
    const made = await send(h.port, h.staffToken.englead, "POST", path, glb());
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal(made.body.key, "custom_robot_cell");
    assert.equal(made.body.ports.length, 2);
    assert.equal((await send(h.port, h.staffToken.englead, "POST", path, glb())).status, 409);
    assert.equal((await send(h.port, h.staffToken.englead, "POST", path.replace("robot%20cell", "x2"), Buffer.from("not a model at all, just text"))).status, 422);
    assert.equal((await send(h.port, h.staffToken.englead, "POST", path.replace("robot%20cell", "x3"), glb({ asset: { version: "2.0" }, meshes: [{}], buffers: [{ uri: "https://example.com/a.bin", byteLength: 4 }] }))).status, 422);
    assert.equal((await send(h.port, h.staffToken.nobody, "POST", path.replace("robot%20cell", "x4"), glb())).status, 403);
    const model = await api("englead", "GET", "/layouts/library/custom_robot_cell/model");
    assert.equal(model.status, 200);
    // the part can be placed and saved like a built-in one
    const d = (await api("englead", "POST", `/layouts/site/${site.id}/draft`, {})).body;
    const own = { key: "own1", type: "machine", item: "custom_robot_cell", name: "Robot cell", x: 30, y: 25, r: 0, w: 3, d: 3, h: 2.5, work_centre_id: cell.id };
    assert.equal((await api("englead", "PUT", `/layouts/${d.id}`, { version: d.version, objects: [...d.objects, own] })).status, 200);
    await api("englead", "DELETE", `/layouts/${d.id}`);
  });

  test("nothing crosses between customers", async () => {
    run(h.db, "INSERT INTO organizations (code, name, kind, status) VALUES ('l8-other', 'Other customer', 'tenant', 'active')", []);
    const other = Number(queryOne(h.db, "SELECT id FROM organizations WHERE code = 'l8-other'").id);
    run(h.db, "INSERT INTO mes_factory_nodes (tenant_id, node_type, code, name, status) VALUES (?, 'SITE', 'OTHER-SITE', 'Their plant', 'ACTIVE')", [other]);
    const theirSite = Number(queryOne(h.db, "SELECT id FROM mes_factory_nodes WHERE tenant_id = ? AND code = 'OTHER-SITE'", [other]).id);
    run(h.db, "INSERT INTO mes_factory_nodes (tenant_id, node_type, code, name, status, parent_id) VALUES (?, 'CELL', 'OTHER-C', 'Their cell', 'ACTIVE', ?)", [other, theirSite]);
    const theirCell = Number(queryOne(h.db, "SELECT id FROM mes_factory_nodes WHERE tenant_id = ? AND code = 'OTHER-C'", [other]).id);
    run(h.db, "INSERT INTO factory_layouts (tenant_id, site_node_id, name, status, floor_w, floor_d) VALUES (?, ?, 'Theirs', 'draft', 10, 10)", [other, theirSite]);
    const theirs = Number(queryOne(h.db, "SELECT id FROM factory_layouts WHERE tenant_id = ?", [other]).id);

    assert.equal((await api("englead", "GET", `/layouts/${theirs}`)).status, 404);
    assert.equal((await api("englead", "PUT", `/layouts/${theirs}`, { version: 1, objects: [] })).status, 404);
    assert.equal((await api("englead", "POST", `/layouts/${theirs}/publish`, {})).status, 404);
    assert.equal((await api("englead", "DELETE", `/layouts/${theirs}`)).status, 404);
    assert.equal((await api("englead", "POST", `/layouts/site/${theirSite}/draft`, {})).status, 404);
    assert.equal((await api("englead", "GET", "/layouts/sites")).body.items.some((s) => s.id === theirSite), false);
    const d = (await api("englead", "POST", `/layouts/site/${site.id}/draft`, {})).body;
    const borrowed = await api("englead", "PUT", `/layouts/${d.id}`, { version: d.version, objects: [machine("m1", 5, 5, { work_centre_id: theirCell })] });
    assert.equal(borrowed.status, 422, "another customer's work centre cannot be linked");
    assert.equal(queryOne(h.db, "SELECT name, status FROM factory_layouts WHERE id = ?", [theirs]).name, "Theirs");
    await api("englead", "DELETE", `/layouts/${d.id}`);
  });
});
