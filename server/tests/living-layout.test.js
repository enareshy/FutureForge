process.env.FILE_STORAGE_PROVIDER = "memory";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { startAccessHarness } from "./access-harness.js";
import { connect, legacyItems } from "../../shared/layout/geometry.ts";
import { checkWalkways } from "../services/mes-core/walkways.ts";
import { publishedPlan } from "../services/mes-core/layouts.ts";
import { taskFor } from "../services/mes-core/living.ts";
import { stationPoint } from "../services/simulation/geometry.ts";
import { onLive } from "../services/advanced-planning/live.ts";

// D9 on the D8 layout: the walking floor of a published layout, operators sent to the machine their work order is booked on, and a machine going down
// reaching the live feed (which turns it red on every screen) within two seconds. Positions of people are covered in living-factory.test.js.

const lib = new Map(JSON.parse(readFileSync(new URL("../../shared/layout/library.json", import.meta.url), "utf8")).items.map((i) => [i.key, i]));
const lookup = (k) => lib.get(k) ?? null;

describe("D9: the sample layout's walking floor", () => {
  test("the navigation mesh builds for the sample layout, and every machine and station has a path on foot to its nearest rack", async () => {
    const data = JSON.parse(readFileSync(new URL("../../scripts/sample/sample-company.json", import.meta.url), "utf8")).layout;
    let wc = 0;
    let objects = data.objects.map((o) => {
      const p = lookup(o.item);
      return { key: o.key, type: p.type, item: o.item, name: o.name, x: o.x, y: o.y, r: o.r ?? 0, w: o.w ?? p.size.w, d: o.d ?? p.size.d, h: o.h ?? p.size.h, ...(o.wc ? { work_centre_id: (wc += 1) } : {}) };
    });
    for (const chain of data.chains) for (let i = 1; i < chain.length; i += 1) objects = connect(objects, { key: chain[i - 1], port: "out" }, { key: chain[i], port: "in" });
    const plan = { layout_id: -1, version: 1, ...legacyItems({ units: "m", grid: 0.5, floor: data.floor, objects }, lookup) };
    const first = await checkWalkways(plan);
    assert.ok(first.stations >= 12, `stations: ${first.stations}`);
    assert.ok(first.racks >= 4, `racks: ${first.racks}`);
    assert.deepEqual(first.unreachable, []);
    assert.equal(first.cached, false);
    assert.equal((await checkWalkways(plan)).cached, true, "kept per layout version");
    // a wall right across the hall cuts the machines off from the racks: the check says so
    const walled = { layout_id: -1, version: 2, ...legacyItems({ units: "m", grid: 0.5, floor: data.floor, objects: [...objects, { key: "cut", type: "wall", item: "wall", name: "Cut", x: 30, y: 27, r: 0, w: 60, d: 0.4, h: 4 }] }, lookup) };
    const cut = await checkWalkways(walled);
    assert.ok(cut.unreachable.length >= 10, JSON.stringify(cut.unreachable.slice(0, 3)));
  });
});

const ALL = ["read", "create", "update", "delete"];
const GRANTS = { "iam.mes-core.overview": ["read"], "iam.mes-core.factory": ALL, "iam.mes-core.resources": ALL, "iam.mes-core.layout": ALL };

describe("D9: the living factory on a published layout", () => {
  let h, site, cell, mill, layout;
  const api = (who, method, path, body) => h.api(who, method, `/api/v1/mes-core${path}`, body);

  before(async () => {
    h = await startAccessHarness({ prefix: "d9layout", grants: GRANTS });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    site = (await api("englead", "POST", "/factory/nodes", { node_type: "SITE", code: "L9-SITE", name: "Plant" })).body;
    cell = (await api("englead", "POST", "/factory/nodes", { node_type: "CELL", code: "L9-MC", name: "Machining", parent_id: site.id })).body;
    mill = (await api("englead", "POST", "/resources", { code: "L9-MILL", name: "Mill", resource_type: "MACHINE", node_id: cell.id })).body;
    const draft = (await api("englead", "POST", `/layouts/site/${site.id}/draft`, { floor: { w: 30, d: 20 } })).body;
    const objects = [
      { key: "mill", type: "machine", item: "cnc_mill", name: "Mill on the layout", x: 8, y: 6, r: 0, w: 2.4, d: 3, h: 2.6, work_centre_id: cell.id },
      { key: "rack", type: "storage", item: "rack", name: "Rack", x: 20, y: 15, r: 0, w: 2.7, d: 1.1, h: 3 },
      { key: "aisle", type: "aisle", item: "aisle", name: "Aisle", x: 15, y: 11, r: 0, w: 26, d: 3, h: 0 },
    ];
    const saved = await api("englead", "PUT", `/layouts/${draft.id}`, { version: draft.version, objects });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    layout = await api("englead", "POST", `/layouts/${draft.id}/publish`, { version: saved.body.version });
    assert.equal(layout.status, 200, JSON.stringify(layout.body));
  });
  after(() => h?.close());

  test("publishing builds the walking floor and checks every station can reach a rack", () => {
    assert.deepEqual(layout.body.walkways.unreachable, []);
    assert.equal(layout.body.walkways.stations, 1);
  });

  test("an operator whose work order is booked on a machine is sent to where that machine stands on the published layout", async () => {
    const plan = await publishedPlan(h.db, h.tenant, site.id);
    const item = plan.items.find((i) => i.id === mill.id);
    assert.ok(item, "the machine record stands on the layout object of its work centre");
    assert.equal(item.layoutKey, "mill");
    const task = taskFor({ role: "operator" }, { jobs: [{ operation_id: 1, work_order_id: 1, work_order: "WO-1", operation: "OP10", operation_name: "Mill", starts: null, machine_id: mill.id, open: true }], machineState: new Map(), issuedFor: new Set(), pallets: 0, now: new Date(), lookaheadMinutes: 30 });
    assert.equal(task.kind, "work");
    assert.equal(task.machine_id, mill.id);
    // where the operator stands: in front of that machine, on the layout
    const at = stationPoint(item);
    assert.ok(Math.abs(at.x - 8) < 0.01 && at.z > 6 + 1.5 && at.z < 6 + 3, JSON.stringify(at));
  });

  test("a machine going down reaches the live feed within two seconds, as 'down'", async () => {
    let seen = null;
    const off = onLive((e) => { if (e.tenant === h.tenant && e.type === "MesResourceStatusChanged" && Number(e.payload?.resource_id) === mill.id && !seen) seen = { at: Date.now(), payload: e.payload }; });
    try {
      const started = Date.now();
      assert.equal((await api("englead", "PATCH", `/resources/${mill.id}`, { status: "OUT_OF_SERVICE" })).status, 200);
      while (!seen && Date.now() - started < 2000) await new Promise((r) => setTimeout(r, 25));
      assert.ok(seen, "no machine.state event within 2 seconds");
      assert.ok(seen.at - started <= 2000, `${seen.at - started} ms`);
      assert.equal(seen.payload.event, "machine.state");
      const state = (await api("englead", "GET", "/world/state")).body.machines.find((m) => m.resource_id === mill.id);
      assert.equal(state.state, "down", "the screen reloads this on the event and paints the machine red");
    } finally {
      off();
    }
  });
});
