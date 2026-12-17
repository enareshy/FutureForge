import { describe, expect, it } from "vitest";
import { buildNavMesh, forgetNavMeshes, keptNavMeshes, layoutVersion, pathExists, nearestWalkable } from "./navmesh.js";
import { nearestRack, obstaclesOf, placesOf, stationPoint } from "./stations.js";
import { planFor } from "./behaviour.js";
import { LivingCrowd } from "./crowd.js";
import { samplePlant } from "./fixtures.js";

const world = () => {
  const p = samplePlant();
  const places = placesOf(p.items);
  places.byResource = new Map(places.machines.map((m) => [m.id, m]));
  return { ...p, places };
};

describe("the walking floor", () => {
  it("builds for the sample layout, and every station has a path to its nearest rack", async () => {
    const { bounds, items, places } = world();
    expect(places.machines).toHaveLength(8);
    expect(places.racks.length).toBeGreaterThanOrEqual(3);
    const nav = await buildNavMesh(bounds, obstaclesOf(items));
    for (const m of places.machines) {
      const station = stationPoint(m);
      const rack = nearestRack(places.racks, station);
      expect(rack, `a rack near ${m.code}`).toBeTruthy();
      expect(pathExists(nav.query, station, stationPoint(rack)), `${m.code} to ${rack.code}`).toBe(true);
    }
    expect(pathExists(nav.query, stationPoint(places.goodsIn), stationPoint(places.racks[0]))).toBe(true);
  }, 60000);

  it("keeps one mesh per layout version and builds another when the layout changes", async () => {
    forgetNavMeshes();
    const { bounds, items } = world();
    const a = await buildNavMesh(bounds, obstaclesOf(items));
    const again = await buildNavMesh(bounds, obstaclesOf(items));
    expect(again.cached).toBe(true);
    expect(again.version).toBe(a.version);
    const moved = obstaclesOf(items).map((o, i) => (i === 0 ? { ...o, x: o.x + 1 } : o));
    expect(layoutVersion(bounds, moved)).not.toBe(a.version);
    const b = await buildNavMesh(bounds, moved);
    expect(b.cached).toBe(false);
    expect(keptNavMeshes()).toBe(2);
  }, 60000);

  it("does not put a person where a machine stands", async () => {
    const { bounds, items, places } = world();
    const nav = await buildNavMesh(bounds, obstaclesOf(items));
    const m = places.machines[0];
    const inside = nearestWalkable(nav.query, { x: m.x + m.w / 2, z: m.y + m.d / 2 }, 0.1);
    expect(inside === null || Math.hypot(inside.x - (m.x + m.w / 2), inside.z - (m.y + m.d / 2)) > 0.2 || !pathExists(nav.query, { x: bounds.x + 1, z: bounds.y + 1 }, inside)).toBe(true);
  }, 60000);
});

describe("what people do, from their task", () => {
  it("sends an operator with a running job to the front of that machine to work", () => {
    const { places } = world();
    const m = places.machines[3];
    const plan = planFor({ role: "operator", task: { kind: "work", machine_id: m.id } }, places, { x: 0, z: 0 });
    expect(plan.waypoints).toHaveLength(1);
    expect(plan.waypoints[0].action).toBe("work");
    expect(plan.waypoints[0].point).toEqual(stationPoint(m));
  });
  it("sends an operator to the rack first when material was issued, then carries it to the machine", () => {
    const { places } = world();
    const m = places.machines[1];
    const plan = planFor({ role: "operator", task: { kind: "fetch", machine_id: m.id } }, places, { x: 0, z: 0 });
    expect(plan.waypoints).toHaveLength(2);
    expect(plan.waypoints[0].point).toEqual(stationPoint(nearestRack(places.racks, stationPoint(m))));
    expect(plan.waypoints[1]).toMatchObject({ action: "work", carry: true });
  });
  it("sends someone with nothing assigned to the break area, and a forklift driver to goods-in", () => {
    const { places } = world();
    expect(planFor({ role: "operator", task: { kind: "break" } }, places, { x: 0, z: 0 }).waypoints[0].point).toEqual(stationPoint(places.breakArea));
    expect(planFor({ role: "forklift", task: { kind: "idle" } }, places, { x: 0, z: 0 }).waypoints[0].point).toEqual(stationPoint(places.goodsIn));
  });
  it("has a forklift take a pallet from goods-in to a rack and come back", () => {
    const { places } = world();
    const plan = planFor({ role: "forklift", task: { kind: "haul" } }, places, { x: 0, z: 0 });
    expect(plan.waypoints.map((w) => !!w.carry)).toEqual([false, true, false]);
  });
});

describe("the crowd", () => {
  it("walks an operator from the break area to the machine they are assigned, and shows the work clip there", async () => {
    const { bounds, items, places } = world();
    const nav = await buildNavMesh(bounds, obstaclesOf(items));
    const crowd = new LivingCrowd(nav);
    const target = places.machines[5];
    const person = { id: 1, name: "Asha", role: "operator", task: { kind: "work", machine_id: target.id } };
    crowd.sync([person], places, stationPoint(places.breakArea));
    for (let i = 0; i < 20 * 120; i += 1) crowd.update(1 / 20);
    const me = crowd.snapshot()[0];
    const station = stationPoint(target);
    expect(Math.hypot(me.x - station.x, me.z - station.z)).toBeLessThan(1);
    expect(me.action).toBe("work");
    // the machine goes down: the operator is given the next machine and walks there instead
    const next = places.machines[1];
    crowd.sync([{ ...person, task: { kind: "ready", machine_id: next.id } }], places, stationPoint(places.breakArea));
    for (let i = 0; i < 20 * 120; i += 1) crowd.update(1 / 20);
    const moved = crowd.snapshot()[0];
    const s2 = stationPoint(next);
    expect(Math.hypot(moved.x - s2.x, moved.z - s2.z)).toBeLessThan(1);
    crowd.destroy();
  }, 120000);

  it("has the forklift store a pallet at a rack", async () => {
    const { bounds, items, places } = world();
    const nav = await buildNavMesh(bounds, obstaclesOf(items));
    const crowd = new LivingCrowd(nav);
    crowd.sync([{ id: 9, name: "Ravi", role: "forklift", task: { kind: "haul" } }], places, stationPoint(places.goodsIn));
    let stored = [];
    for (let i = 0; i < 20 * 120 && !stored.length; i += 1) {
      crowd.update(1 / 20);
      stored = crowd.takeDelivered();
    }
    expect(stored).toHaveLength(1);
    expect(stored[0].role).toBe("forklift");
    crowd.destroy();
  }, 120000);
});
