process.env.FILE_STORAGE_PROVIDER = "memory";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startAccessHarness } from "./access-harness.js";
import { assertPlacement } from "../services/mes-core/factory.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = { "iam.mes-core.overview": ["read"], "iam.mes-core.factory": ALL, "iam.mes-core.resources": ALL };

describe("factory placement rules (no database)", () => {
  const row = (node_type) => ({ node_type });
  test("a site is a root, everything else needs a lower-ranked parent", () => {
    assert.doesNotThrow(() => assertPlacement("SITE", null));
    assert.throws(() => assertPlacement("SITE", row("SITE")), /root/);
    assert.throws(() => assertPlacement("AREA", null), /needs a parent/);
    assert.doesNotThrow(() => assertPlacement("AREA", row("SITE")));
    assert.doesNotThrow(() => assertPlacement("LINE", row("SITE"))); // levels may be skipped
    assert.doesNotThrow(() => assertPlacement("CELL", row("LINE")));
    assert.throws(() => assertPlacement("AREA", row("LINE")), /cannot sit under/);
    assert.throws(() => assertPlacement("LINE", row("LINE")), /cannot sit under/);
  });
});

describe("MES core: factory structure and resources", () => {
  let h;
  const base = "/api/v1/mes-core";
  const node = (who, body) => h.api(who, "POST", `${base}/factory/nodes`, body);
  const resource = (who, body) => h.api(who, "POST", `${base}/resources`, body);

  before(async () => {
    h = await startAccessHarness({ prefix: "mescore", grants: GRANTS });
    const put = await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" });
    assert.equal(put.status, 200, JSON.stringify(put.body));
  });
  after(() => h?.close());

  let site;
  let area;
  let line;

  test("a site is created, owned by the creator's department, with the code upper-cased", async () => {
    const res = await node("englead", { node_type: "SITE", code: "pune", name: "Pune plant", time_zone: "Asia/Kolkata" });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    site = res.body;
    assert.equal(site.code, "PUNE");
    assert.equal(site.node_type, "SITE");
    assert.equal(site.organization_id, h.ENG);
    assert.equal(site.parent_id, null);
    assert.equal(site.time_zone, "Asia/Kolkata");
  });

  test("placement and input rules are refused with 422", async () => {
    const orphan = await node("englead", { node_type: "AREA", code: "A0", name: "No parent" });
    assert.equal(orphan.status, 422, JSON.stringify(orphan.body));
    assert.equal(orphan.body.code, "MES_INVALID_NODE");
    assert.equal((await node("englead", { node_type: "SITE", code: "S2", name: "x", parent_id: site.id })).status, 422);
    assert.equal((await node("englead", { node_type: "ROOM", code: "R1", name: "x" })).status, 422);
    assert.equal((await node("englead", { node_type: "SITE", code: "bad code!", name: "x" })).status, 422);
    assert.equal((await node("englead", { node_type: "SITE", code: "S3", name: "" })).status, 422);
    assert.equal((await node("englead", { node_type: "SITE", code: "S4", name: "x", time_zone: "Mars/Olympus" })).status, 422);
  });

  test("a code is unique within the customer", async () => {
    const dup = await node("englead", { node_type: "SITE", code: "Pune", name: "again" });
    assert.equal(dup.status, 409, JSON.stringify(dup.body));
    assert.equal(dup.body.code, "MES_NODE_CONFLICT");
  });

  test("an area can be handed to a department the creator's scope covers; it inherits the parent's owner otherwise", async () => {
    const inherited = await node("englead", { node_type: "AREA", code: "HALL1", name: "Hall 1", parent_id: site.id });
    assert.equal(inherited.status, 201, JSON.stringify(inherited.body));
    assert.equal(inherited.body.organization_id, h.ENG);
    const handed = await node("englead", { node_type: "AREA", code: "DESIGNLAB", name: "Design lab", parent_id: site.id, organization_id: h.DESIGN });
    assert.equal(handed.status, 201, JSON.stringify(handed.body));
    area = handed.body;
    assert.equal(area.organization_id, h.DESIGN);
    const line1 = await node("designer", { node_type: "LINE", code: "L1", name: "Line 1", parent_id: area.id });
    assert.equal(line1.status, 201, JSON.stringify(line1.body));
    line = line1.body;
    assert.equal(line.organization_id, h.DESIGN);
    assert.equal((await node("designer", { node_type: "AREA", code: "BAD", name: "x", parent_id: line.id })).status, 422);
  });

  test("a department user cannot create under, or see, a parent owned by a department outside their scope", async () => {
    // designer holds the role in DESIGN only: the site (owned by ENG, above them) is not reachable.
    const under = await node("designer", { node_type: "AREA", code: "SNEAK", name: "x", parent_id: site.id });
    assert.equal(under.status, 404, JSON.stringify(under.body));
    assert.equal((await h.api("designer", "GET", `${base}/factory/nodes/${site.id}`)).status, 404);
    const other = await node("designer", { node_type: "SITE", code: "ELSEWHERE", name: "x", organization_id: h.MFG });
    assert.equal(other.status, 403, JSON.stringify(other.body));
    assert.equal((await node("nobody", { node_type: "SITE", code: "NOPE", name: "x" })).status, 403);
  });

  test("lists and the tree show each user only what their department may read", async () => {
    const mine = await h.api("designer", "GET", `${base}/factory/nodes`);
    assert.equal(mine.status, 200);
    assert.deepEqual(mine.body.items.map((n) => n.code).sort(), ["DESIGNLAB", "L1"]);
    const tree = await h.api("designer", "GET", `${base}/factory/tree`);
    assert.equal(tree.body.items.length, 1);
    assert.equal(tree.body.items[0].code, "DESIGNLAB");
    assert.equal(tree.body.items[0].parent_hidden, true);
    assert.equal(tree.body.items[0].children[0].code, "L1");

    const lead = await h.api("englead", "GET", `${base}/factory/tree`);
    assert.equal(lead.body.items.length, 1);
    assert.equal(lead.body.items[0].code, "PUNE");
    assert.equal(lead.body.items[0].parent_hidden, undefined);
    assert.deepEqual(lead.body.items[0].children.map((c) => c.code).sort(), ["DESIGNLAB", "HALL1"]);

    const none = await h.api("mfg", "GET", `${base}/factory/nodes`);
    assert.equal(none.body.total, 0);
    assert.equal((await h.api("mfg", "GET", `${base}/factory/nodes/${site.id}`)).status, 404);
    assert.equal((await h.api("mfg", "PATCH", `${base}/factory/nodes/${site.id}`, { name: "hijack" })).status, 404);
  });

  test("list filters: type, parent, root, search", async () => {
    const lines = await h.api("englead", "GET", `${base}/factory/nodes?type=LINE`);
    assert.deepEqual(lines.body.items.map((n) => n.code), ["L1"]);
    const roots = await h.api("englead", "GET", `${base}/factory/nodes?root=true`);
    assert.deepEqual(roots.body.items.map((n) => n.code), ["PUNE"]);
    const children = await h.api("englead", "GET", `${base}/factory/nodes?parent_id=${site.id}`);
    assert.equal(children.body.total, 2);
    const found = await h.api("englead", "GET", `${base}/factory/nodes?q=design`);
    assert.deepEqual(found.body.items.map((n) => n.code), ["DESIGNLAB"]);
    assert.equal((await h.api("englead", "GET", `${base}/factory/nodes?type=ROOM`)).status, 422);
  });

  test("a node is read by code, changed and moved; code and type are fixed", async () => {
    assert.equal((await h.api("englead", "GET", `${base}/factory/nodes/l1`)).body.id, line.id);
    const renamed = await h.api("designer", "PATCH", `${base}/factory/nodes/${line.id}`, { name: "Line One", sort_order: 5 });
    assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
    assert.equal(renamed.body.name, "Line One");
    assert.equal(renamed.body.sort_order, 5);
    assert.equal(renamed.body.code, "L1");
    assert.equal((await h.api("designer", "PATCH", `${base}/factory/nodes/${line.id}`, { code: "L9" })).status, 422);
    assert.equal((await h.api("designer", "PATCH", `${base}/factory/nodes/${line.id}`, { node_type: "CELL" })).status, 422);
    const hall = (await h.api("englead", "GET", `${base}/factory/nodes/HALL1`)).body;
    const moved = await h.api("englead", "PATCH", `${base}/factory/nodes/${line.id}`, { parent_id: hall.id });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.equal(moved.body.parent_id, hall.id);
    assert.equal((await h.api("englead", "PATCH", `${base}/factory/nodes/${line.id}`, { parent_id: line.id })).status, 422);
    assert.equal((await h.api("englead", "PATCH", `${base}/factory/nodes/${line.id}`, { parent_id: null })).status, 422);
    await h.api("englead", "PATCH", `${base}/factory/nodes/${line.id}`, { parent_id: area.id });
  });

  test("moving a node to another department needs the right to create there", async () => {
    const lab = await node("englead", { node_type: "CELL", code: "C1", name: "Cell 1", parent_id: area.id });
    assert.equal(lab.status, 201, JSON.stringify(lab.body));
    const toMfg = await h.api("designer", "PATCH", `${base}/factory/nodes/${lab.body.id}`, { organization_id: h.MFG });
    assert.equal(toMfg.status, 403, JSON.stringify(toMfg.body));
    const gone = await h.api("englead", "DELETE", `${base}/factory/nodes/${lab.body.id}`);
    assert.equal(gone.status, 200, JSON.stringify(gone.body));
    assert.equal((await h.api("englead", "GET", `${base}/factory/nodes/${lab.body.id}`)).status, 404);
  });

  let press;
  test("a machine is created at a node, owned by the node's department", async () => {
    const res = await resource("designer", { code: "press-01", name: "Press 1", resource_type: "MACHINE", node_id: line.id, capacity_per_hour: 120, manufacturer: "Acme", calibration_due_on: "2027-03-01" });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    press = res.body;
    assert.equal(press.code, "PRESS-01");
    assert.equal(press.organization_id, h.DESIGN);
    assert.equal(press.node_id, line.id);
    assert.equal(press.capacity_per_hour, 120);
    assert.equal(press.status, "ACTIVE");
    assert.equal((await resource("designer", { code: "press-01", name: "dup", resource_type: "MACHINE" })).body.code, "MES_RESOURCE_CONFLICT");
  });

  test("resource input rules", async () => {
    const make = (body) => resource("designer", { code: `X${Math.random().toString(36).slice(2, 8)}`, name: "x", resource_type: "TOOL", ...body });
    assert.equal((await make({ resource_type: "ROBOT" })).status, 422);
    assert.equal((await make({ capacity_per_hour: -1 })).status, 422);
    assert.equal((await make({ calibration_due_on: "2027-02-30" })).status, 422);
    assert.equal((await make({ resource_type: "FIXTURE", calibration_due_on: "2027-03-01" })).status, 422);
    assert.equal((await make({ skills: ["welding"] })).status, 422);
    assert.equal((await make({ user_id: h.people.designer.id })).status, 422);
    assert.equal((await make({ status: "RETIRED" })).status, 422);
    assert.equal((await make({ node_id: 999999999 })).status, 404);
    assert.equal((await make({ node_id: site.id })).status, 404); // a node outside the caller's scope is not visible
    assert.equal((await make({ user_id: 999999999, resource_type: "OPERATOR" })).status, 422);
  });

  test("an operator points at a user of the customer and carries skills", async () => {
    const res = await resource("designer", { code: "op-asha", name: "Asha", resource_type: "OPERATOR", user_id: h.people.designer.id, skills: ["welding", "CNC", "welding"] });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.user_id, h.people.designer.id);
    assert.deepEqual(res.body.skills, ["welding", "CNC"]);
  });

  test("resources are listed by type, node (with descendants), search and calibration date, within the caller's scope", async () => {
    await resource("designer", { code: "gauge-7", name: "Caliper 7", resource_type: "GAUGE", node_id: area.id, calibration_due_on: "2026-12-31" });
    const machines = await h.api("designer", "GET", `${base}/resources?type=MACHINE`);
    assert.deepEqual(machines.body.items.map((r) => r.code), ["PRESS-01"]);
    const atArea = await h.api("designer", "GET", `${base}/resources?node_id=${area.id}`);
    assert.deepEqual(atArea.body.items.map((r) => r.code), ["GAUGE-7"]);
    const below = await h.api("designer", "GET", `${base}/resources?node_id=${area.id}&include_descendants=true`);
    assert.deepEqual(below.body.items.map((r) => r.code).sort(), ["GAUGE-7", "PRESS-01"]);
    assert.deepEqual((await h.api("designer", "GET", `${base}/resources?q=caliper`)).body.items.map((r) => r.code), ["GAUGE-7"]);
    assert.deepEqual((await h.api("designer", "GET", `${base}/resources?calibration_due_before=2027-01-01`)).body.items.map((r) => r.code), ["GAUGE-7"]);
    assert.equal((await h.api("mfg", "GET", `${base}/resources`)).body.total, 0);
    assert.equal((await h.api("mfg", "GET", `${base}/resources/${press.id}`)).status, 404);
    assert.equal((await h.api("englead", "GET", `${base}/resources`)).body.total, 3);
  });

  test("a resource is changed, goes into maintenance, and a retired one is final", async () => {
    const changed = await h.api("designer", "PATCH", `${base}/resources/${press.id}`, { status: "MAINTENANCE", capacity_per_hour: 100 });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    assert.equal(changed.body.status, "MAINTENANCE");
    assert.equal(changed.body.capacity_per_hour, 100);
    assert.equal((await h.api("designer", "PATCH", `${base}/resources/${press.id}`, { resource_type: "TOOL" })).status, 422);
    assert.equal((await h.api("designer", "PATCH", `${base}/resources/${press.id}`, { code: "OTHER" })).status, 422);
    assert.equal((await h.api("mfg", "PATCH", `${base}/resources/${press.id}`, { name: "hijack" })).status, 404);
    const retired = await h.api("designer", "PATCH", `${base}/resources/PRESS-01`, { status: "RETIRED" });
    assert.equal(retired.status, 200, JSON.stringify(retired.body));
    assert.equal((await h.api("designer", "PATCH", `${base}/resources/${press.id}`, { status: "ACTIVE" })).status, 422);
  });

  test("a node with children or live resources cannot be deactivated or deleted", async () => {
    const del = await h.api("englead", "DELETE", `${base}/factory/nodes/${area.id}`);
    assert.equal(del.status, 409, JSON.stringify(del.body));
    assert.equal(del.body.code, "MES_NODE_IN_USE");
    const inactive = await h.api("englead", "PATCH", `${base}/factory/nodes/${area.id}`, { status: "INACTIVE" });
    assert.equal(inactive.status, 409, JSON.stringify(inactive.body));
    // line L1 still holds the retired press: retired resources do not block deactivation, but they do block deletion.
    assert.equal((await h.api("designer", "PATCH", `${base}/factory/nodes/${line.id}`, { status: "INACTIVE" })).status, 200);
    assert.equal((await h.api("designer", "DELETE", `${base}/factory/nodes/${line.id}`)).status, 409);
    const onInactive = await resource("designer", { code: "NEWTOOL", name: "x", resource_type: "TOOL", node_id: line.id });
    assert.equal(onInactive.status, 422, JSON.stringify(onInactive.body));
  });

  test("resources and nodes can be deleted once empty; deleting is a department right", async () => {
    assert.equal((await h.api("mfg", "DELETE", `${base}/resources/${press.id}`)).status, 404);
    assert.equal((await h.api("designer", "DELETE", `${base}/resources/${press.id}`)).status, 200);
    assert.equal((await h.api("designer", "GET", `${base}/resources/${press.id}`)).status, 404);
    assert.equal((await h.api("designer", "DELETE", `${base}/factory/nodes/${line.id}`)).status, 200);
  });
});
