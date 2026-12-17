import { describe, expect, test } from "vitest";
import fixture from "./fixtures/log-small.json";
import { alongPath, buildTimeline, clockText, kpisAt, lastAt, machineAt, makePathOf, personAt, placeCounts, SPEEDS } from "./playback.js";

// The fixture is a real run of the simulator (4 days, 10 orders); the KPIs the service returned must be what the timeline works out from the log.
const log = { meta: fixture.result.meta, events: fixture.result.events, layout: { stations: fixture.snapshot_stations } };
const kpis = fixture.result.kpis;
const tl = buildTimeline(log);

describe("playback: the timeline gives the same answers as the service's KPIs", () => {
  test("at the end of the run the strip equals the KPIs the service returned", () => {
    const k = kpisAt(tl, tl.end);
    expect(k.units).toBeCloseTo(kpis.units_delivered, 1);
    expect(k.throughput_per_day).toBeCloseTo(kpis.throughput_per_day, 1);
    expect(k.finished).toBe(kpis.orders_finished);
    expect(k.late_orders).toBe(kpis.late_orders);
    expect(k.on_time_percent).toBeCloseTo(kpis.on_time_percent, 1);
    expect(k.lead_time_hours).toBeCloseTo(kpis.lead_time_hours, 1);
    expect(k.travel_metres).toBeCloseTo(kpis.walking_metres_total + kpis.forklift_metres_total, 0);
  });

  test("a machine's utilisation so far reaches the service's figure", () => {
    for (const [code, m] of Object.entries(kpis.machines)) expect(Math.abs(machineAt(tl, code, tl.end).utilisation - m.utilisation_percent)).toBeLessThanOrEqual(1);
  });

  test("the strip grows with time: nothing is done at the start, everything counted at the end", () => {
    expect(kpisAt(tl, 0).units).toBe(0);
    let last = 0;
    for (let t = 0; t <= tl.end; t += 240) { const k = kpisAt(tl, t); expect(k.units).toBeGreaterThanOrEqual(last); last = k.units; }
    expect(kpisAt(tl, tl.end).wip).toBeGreaterThanOrEqual(0);
  });
});

describe("playback: machines, people, places", () => {
  test("a machine shows its state, queue and job at any minute, found by search", () => {
    const states = new Set();
    let sawQueue = false;
    for (let t = 0; t <= tl.end; t += 30) {
      const m = machineAt(tl, "WELD-1", t);
      states.add(m.state);
      expect(m.queue).toBeGreaterThanOrEqual(0);
      for (const code of tl.machines.keys()) if (machineAt(tl, code, t).queue > 0) sawQueue = true;
    }
    expect(states.has("run")).toBe(true);
    expect(states.has("off")).toBe(true);
    expect(sawQueue).toBe(true);
  });

  test("people walk between stations: in between they are on the line, before and after at a station", () => {
    const walk = fixture.result.events.find((e) => e[1] === "walk");
    const [t, , to, person, , d] = walk;
    const mid = personAt(tl, person, t + d.dur / 2);
    const a = tl.stations[d.from];
    const b = tl.stations[d.to];
    expect(mid.moving).toBe(true);
    expect(mid.x).toBeCloseTo((a.x + b.x) / 2, 1);
    expect(mid.z).toBeCloseTo((a.y + b.y) / 2, 1);
    const after = personAt(tl, person, t + d.dur + 0.001);
    expect(after.moving).toBe(false);
    expect([after.x, after.z]).toEqual([tl.stations[to].x, tl.stations[to].y]);
    expect(personAt(tl, person, 0).visible).toBe(false); // off shift at the start
  });

  test("the forklift carries a load while it drives loaded, and pallets are counted at the goods-in place and the racks", () => {
    const haul = fixture.result.events.find((e) => e[1] === "haul" && e[5].loaded);
    const mid = personAt(tl, haul[3], haul[0] + haul[5].dur / 2);
    expect(mid.carrying).toBe(true);
    expect(mid.state).toBe("driving");
    const stored = fixture.result.events.find((e) => e[1] === "pallet_stored");
    expect((placeCounts(tl, stored[0] + 0.01).get(stored[2]) || 0)).toBeGreaterThan(0);
  });

  test("a route along the floor is walked at an even pace", () => {
    const path = { points: [{ x: 0, z: 0 }, { x: 10, z: 0 }, { x: 10, z: 10 }], cum: [0, 10, 20], len: 20 };
    expect(alongPath(path, 0.25)).toEqual({ x: 5, z: 0 });
    expect(alongPath(path, 0.75)).toEqual({ x: 10, z: 5 });
    const query = { computePath: () => ({ success: true, path: [{ x: 0, z: 0 }, { x: 10, z: 0 }, { x: 10, z: 10 }] }) };
    const pathOf = makePathOf(query, { A: { x: 0, y: 0 }, B: { x: 10, y: 10 } });
    expect(pathOf("A", "B").len).toBe(20);
    expect(makePathOf(null, {})("A", "B")).toBeNull();
  });

  test("small helpers: search, speeds, the day clock", () => {
    expect(lastAt([[1], [5], [9]], 6)).toBe(1);
    expect(lastAt([[1], [5], [9]], 0)).toBe(-1);
    expect(SPEEDS.map((s) => s.label)).toEqual(["1×", "10×", "60×", "600×"]);
    expect(clockText(1440 + 8 * 60 + 15)).toBe("Day 2, 08:15");
  });
});
