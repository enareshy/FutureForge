process.env.FILE_STORAGE_PROVIDER = "memory";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startAccessHarness } from "./access-harness.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = { "iam.mes-core.overview": ["read"], "iam.mes-core.factory": ALL, "iam.mes-core.resources": ALL };

describe("MES core: floor-plan layout of nodes and resources", () => {
  let h, site, area;
  const api = (who, method, path, body) => h.api(who, method, `/api/v1/mes-core${path}`, body);

  before(async () => {
    h = await startAccessHarness({ prefix: "meslay", grants: GRANTS });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    site = (await api("englead", "POST", "/factory/nodes", { node_type: "SITE", code: "LY-SITE", name: "Site", metadata: { layout: { x: 0, y: 0, w: 80, d: 50, h: 12 } } })).body;
    area = (await api("englead", "POST", "/factory/nodes", { node_type: "AREA", code: "LY-HALL", name: "Hall", parent_id: site.id, organization_id: h.DESIGN })).body;
  });
  after(() => h?.close());

  test("a node and a resource keep their place in the floor plan and return it", async () => {
    assert.deepEqual(site.metadata.layout, { x: 0, y: 0, w: 80, d: 50, h: 12 });
    const machine = await api("designer", "POST", "/resources", { code: "LY-CNC", name: "CNC", resource_type: "MACHINE", node_id: area.id, metadata: { layout: { x: 4, y: 6, w: 3, d: 2 } } });
    assert.equal(machine.status, 201, JSON.stringify(machine.body));
    assert.deepEqual(machine.body.metadata.layout, { x: 4, y: 6, w: 3, d: 2 });
    const moved = await api("designer", "PATCH", `/resources/${machine.body.id}`, { metadata: { layout: { x: 10, y: 6, w: 3, d: 2 } } });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.equal((await api("designer", "GET", `/resources/${machine.body.id}`)).body.metadata.layout.x, 10);
    const tree = (await api("englead", "GET", "/factory/tree")).body.items[0];
    assert.deepEqual(tree.metadata.layout, { x: 0, y: 0, w: 80, d: 50, h: 12 });
  });

  test("a malformed layout is refused, and a node without one is fine", async () => {
    const bad = [
      { x: -1, y: 0, w: 1, d: 1 },
      { x: 0, y: 0, w: 0, d: 1 },
      { x: 0, y: 0, w: 1 },
      { x: "0", y: 0, w: 1, d: 1 },
      { x: 0, y: 0, w: 1, d: 1, h: 0 },
      { x: 0, y: 0, w: 1, d: 1, z: 3 },
      [1, 2, 3, 4],
    ];
    for (const layout of bad) {
      const res = await api("designer", "POST", "/resources", { code: `LY-B${Math.random().toString(36).slice(2, 7)}`, name: "x", resource_type: "TOOL", node_id: area.id, metadata: { layout } });
      assert.equal(res.status, 422, JSON.stringify(layout));
    }
    const res = await api("designer", "PATCH", `/factory/nodes/${area.id}`, { metadata: { note: "no layout" } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.metadata.layout, undefined);
  });
});
