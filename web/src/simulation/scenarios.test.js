import { describe, expect, test } from "vitest";
import { changeFrom, compareRuns, draftToChanges, KPI_ROWS, nameFor, sentence, show } from "./scenarios.js";

const run = (id, k) => ({ id, kpis: { throughput_per_day: 10, on_time_percent: 50, late_orders: 5, lead_time_hours: 30, wip_average: 4, travel_metres_per_shift: 100, bottleneck: { station: "WELD-1", utilisation_percent: 90 }, ...k } });

describe("compare: the better value is marked, in the right direction", () => {
  test("higher is better for throughput, lower for late orders and lead time", () => {
    const rows = compareRuns([run(1, {}), run(2, { throughput_per_day: 14, late_orders: 1, lead_time_hours: 12 }), run(3, { throughput_per_day: 12, late_orders: 1 })]);
    const by = (key) => rows.find((r) => r.key === key);
    expect(by("throughput").best).toEqual([1]);
    expect(by("late").best).toEqual([1, 2]); // a tie: both win
    expect(by("lead").best).toEqual([1]);
    expect(by("bottleneck").best).toEqual([]);
  });
  test("nothing is marked when all values are equal or there is one run", () => {
    expect(compareRuns([run(1, {}), run(2, {})]).every((r) => r.best.length === 0)).toBe(true);
    expect(compareRuns([run(1, {})]).every((r) => r.best.length === 0)).toBe(true);
  });
  test("runs without results are left out", () => {
    expect(compareRuns([run(1, {}), { id: 2, kpis: null }])[0].values).toHaveLength(1);
  });
  test("values show with their unit, a missing one as a dash", () => {
    const row = KPI_ROWS.find((r) => r.key === "lead");
    expect(show(row, 12.5)).toBe("12.5 h");
    expect(show(row, undefined)).toBe("–");
    expect(show(KPI_ROWS.find((r) => r.key === "bottleneck"), "WELD-1")).toBe("WELD-1");
  });
});

describe("what-ifs", () => {
  test("a form's values become a change: numbers are numbers, empty optional fields are left out", () => {
    expect(changeFrom("add_shift", { work_centre: "WELD", start: "14:00", end: "22:00", crew: "2" })).toEqual({ kind: "add_shift", work_centre: "WELD", start: "14:00", end: "22:00", crew: 2 });
    expect(changeFrom("batch_size", { size: "5", item: "" })).toEqual({ kind: "batch_size", size: 5 });
  });
  test("each change reads as a sentence", () => {
    expect(sentence({ kind: "move_item", code: "WELD-1", x: 30, y: 20 })).toBe("Move WELD-1 to 30, 20");
    expect(sentence({ kind: "delay_supplier", days: 3 })).toBe("Delay every delivery by 3 days");
    expect(sentence({ kind: "x", text: "From the server" })).toBe("From the server");
  });
  test("a draft layout means moves and additions", () => {
    const items = [
      { code: "A", x: 5, y: 5, r: 0, saved: { x: 5, y: 5, r: 0 } },
      { code: "B", x: 9, y: 4, r: 90, saved: { x: 8, y: 4, r: 0 } },
      { isNew: true, isMachine: true, model: "saw", x: 3, y: 3, nodeId: 7, name: "Saw 1", w: 2, d: 1, h: 1, r: 0 },
    ];
    const changes = draftToChanges(items, [{ id: 7, code: "CUT" }]);
    expect(changes.map((c) => c.kind)).toEqual(["move_item", "add_machine"]);
    expect(changes[1].work_centre).toBe("CUT");
    expect(nameFor(changes)).toBe("2 changes");
    expect(nameFor([])).toBe("Baseline");
  });
});
