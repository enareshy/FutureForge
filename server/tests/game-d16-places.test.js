// D16: the factory as home, with ten places.
//   - geometry: a department used twice in one layout is a blocking issue, an unknown department too; a place without an area is found from what is linked
//     to it; a place with nothing linked is off the map;
//   - the ten place keys of the shared geometry are the ten of the game's places;
//   - /api/places gives the ten places, each light equal to its control tower department's, quest counts equal to the quest feed per place, and a
//     department the person may not read comes back restricted with no numbers;
//   - the persona menus are place lists, at most seven entries, with names from the customer's settings.
// REQUIRES the dedicated PostgreSQL test instance.
process.env.FILE_STORAGE_PROVIDER = "memory";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { migrate, openTestDatabase, queryOne, run } from "../db.js";
import { seedDatabase } from "../seed.js";
import { findIssues, placeOutlines, PLACE_KEYS } from "../../shared/layout/geometry.ts";
import { PLACE_KEYS as GAME_KEYS } from "../services/game/places.ts";
import { placesFor, departmentOfObject } from "../services/places/index.ts";
import { controlTower } from "../services/controltower/tower.ts";
import { questsFor } from "../services/quests/index.ts";
import * as shell from "../services/personas/shell.ts";
import * as users from "../services/users.js";

const size = { w: 4, d: 4, h: 2 };
const lib = (key) => ({ area_paint: { type: "area", label: "Painted area", size }, cnc: { type: "machine", label: "Machine", size }, rack: { type: "storage", label: "Rack", size }, dock: { type: "dock", label: "Dock", size } })[key] ?? null;
const obj = (key, type, item, x, y, extra = {}) => ({ key, type, item, name: key, x, y, r: 0, w: 4, d: 4, h: 2, ...extra });

describe("D16: places", () => {
  test("a department is one place: twice, or an unknown one, is a blocking issue", () => {
    const layout = { units: "m", grid: 0.5, floor: { w: 60, d: 40 }, objects: [obj("a1", "area", "area_paint", 10, 10, { props: { place: "buying" } }), obj("a2", "area", "area_paint", 30, 10, { props: { place: "buying" } }), obj("a3", "area", "area_paint", 50, 30, { props: { place: "moon" } })] };
    const issues = findIssues(layout, lib).filter((i) => i.kind === "place");
    assert.equal(issues.length, 2);
    assert.ok(issues.every((i) => i.blocking));
    assert.deepEqual(issues.find((i) => i.keys.length === 2).keys.sort(), ["a1", "a2"]);
    assert.match(issues.find((i) => i.keys.length === 1).message, /not one of the ten/);
  });

  test("a place without an area is found from what is linked to it; with nothing linked it is off the map", () => {
    const layout = { units: "m", grid: 0.5, floor: { w: 60, d: 40 }, objects: [
      obj("m1", "machine", "cnc", 10, 10, { work_centre_id: 5 }), obj("m2", "machine", "cnc", 20, 14, { work_centre_id: 6 }),
      obj("r1", "storage", "rack", 40, 30), obj("q", "area", "area_paint", 50, 10, { w: 8, d: 6, props: { place: "quality" } }),
    ] };
    const found = Object.fromEntries(placeOutlines(layout, (o) => departmentOfObject(o, new Map())).map((p) => [p.key, p]));
    assert.equal(found.shop_floor.from, "derived");
    assert.deepEqual(found.shop_floor.outline, { x0: 7, y0: 7, x1: 23, y1: 17 }, "the two machines plus a metre around");
    assert.equal(found.stores.from, "derived");
    assert.equal(found.quality.from, "area");
    assert.deepEqual(found.quality.outline, { x0: 46, y0: 7, x1: 54, y1: 13 });
    assert.equal(found.sales.outline, null, "nothing is linked to Sales: off the map");
    assert.equal(Object.keys(found).length, 10);
  });

  test("the shared geometry and the game agree on the ten places", () => {
    assert.deepEqual([...PLACE_KEYS], GAME_KEYS);
  });

  describe("on a database", () => {
    let db, helix, admin;
    before(async () => {
      db = openTestDatabase();
      migrate(db);
      seedDatabase(db);
      helix = Number(queryOne(db, "SELECT id FROM organizations WHERE code = 'helix'").id);
      admin = queryOne(db, "SELECT id FROM users WHERE username = 'admin'");
    });
    after(async () => { await db.close(); });

    test("ten places, lights from the control tower, quest counts from the quest feed", async () => {
      // notifications are delivered from the outbox a moment after the seed: compare once two looks in a row agree, so both read the same work
      let out, feed;
      for (let i = 0; i < 10; i += 1) {
        feed = await questsFor(db, helix, admin);
        out = await placesFor(db, helix, admin);
        const again = await questsFor(db, helix, admin);
        const onReadable = feed.items.filter((q) => !out.places.find((p) => p.key === q.place)?.restricted).length;
        if (again.items.length === feed.items.length && out.places.reduce((t, p) => t + p.quest_count, 0) === onReadable) break;
        await new Promise((r) => setTimeout(r, 1000));
      }
      assert.equal(out.places.length, 10);
      const tower = Object.fromEntries((await controlTower(db, helix, admin)).departments.map((d) => [d.key, d]));
      const light = { green: "ok", amber: "attention", red: "alert" };
      const towerOf = { sales: "sales", planning: "planning", buying: "buying", receiving: "receiving", shop_floor: "shop_floor", quality: "quality", shipping: "dispatch" };
      for (const p of out.places) {
        const count = feed.items.filter((q) => q.place === p.key).length;
        // a place the person may not read shows no numbers, even when their own quest belongs there (it stays in their quest log)
        assert.equal(p.quest_count, p.restricted ? 0 : count, `${p.key} quests`);
        const tile = towerOf[p.key] ? tower[towerOf[p.key]] : null;
        // the tower's light, made worse by an event or an urgent quest there (never better)
        const order = ["ok", "attention", "alert"];
        const here = feed.items.filter((q) => q.place === p.key);
        const fromQuests = here.some((q) => q.kind === "event" || q.severity === "act") ? "alert" : here.some((q) => q.severity === "look") ? "attention" : "ok";
        if (tile && !tile.restricted) assert.equal(p.light, order[Math.max(order.indexOf(light[tile.light]), order.indexOf(fromQuests))], `${p.key} light`);
        assert.ok(p.helper.name && /^#[0-9A-F]{6}$/i.test(p.helper.color));
        assert.ok(p.say.length > 0);
      }
    });

    test("a department the person may not read is on the list with no numbers", async () => {
      // a person with no role at all: every department is restricted for them
      const actor = users.createUser(db, { username: "d16.nobody", email: "d16.nobody@example.test", employee_id: "D16N", display_name: "Nobody", organization_id: helix, password: "Nobody!Pass42" });
      const out = await placesFor(db, helix, actor);
      const restricted = out.places.filter((p) => p.restricted);
      assert.equal(restricted.length, 10, "a person with no role may read no department");
      for (const p of restricted) { assert.equal(p.quest_count, 0); assert.equal(p.top_quest, null); assert.ok(!/\d/.test(p.why), "no numbers"); }
    });

    test("names and helpers are the customer's settings", async () => {
      run(db, "INSERT INTO config_values (key, scope, scope_id, value) VALUES ('places.buying.name', 'tenant', ?, 'Purchasing'), ('places.buying.helper_name', 'tenant', ?, 'Max')", [helix, helix]);
      const out = await placesFor(db, helix, admin);
      const buying = out.places.find((p) => p.key === "buying");
      assert.equal(buying.name, "Purchasing");
      assert.equal(buying.helper.name, "Max");
      const menu = await shell.menuOf(db, helix, shell.shellProfiles().buying);
      assert.ok(menu.some((m) => m.label === "Purchasing" && m.place === "buying"));
      run(db, "DELETE FROM config_values WHERE key LIKE 'places.buying.%' AND scope = 'tenant' AND scope_id = ?", [helix]);
    });

    test("persona menus are place lists of at most seven entries, every entry a real page", async () => {
      const app = readFileSync(new URL("../../web/src/App.jsx", import.meta.url), "utf8");
      const routes = new Set([...app.matchAll(/path="([^"]+)"/g)].map((m) => m[1]));
      for (const [key, p] of Object.entries(shell.shellProfiles())) {
        const menu = await shell.menuOf(db, helix, p);
        assert.ok(menu.length <= 7, `${key}: ${menu.length}`);
        for (const m of menu) assert.ok(m.to === "/" || routes.has(m.to.split("?")[0]), `${key}: ${m.to}`);
        if (p.places) assert.deepEqual(menu.slice(0, 2).map((m) => m.to), ["/", "/quests"]);
      }
    });
  });
});
