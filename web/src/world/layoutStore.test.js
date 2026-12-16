import { describe, expect, it } from "vitest";
import { canPlace, cellsOf, footprint, fromLayoutJson, itemsFromBoxes, layoutPatch, newItem, rotateQuarter, snap, toLayoutJson } from "./layoutStore.js";
import { modelOf } from "./kit.js";

const machine = (over = {}) => ({ key: "r:1", id: 1, code: "M1", name: "Lathe 1", model: "lathe", x: 2, y: 2, w: 3, d: 2, h: 2, r: 0, ...over });

describe("layout JSON", () => {
  it("round-trips: what is written is read back the same", () => {
    const items = [machine(), machine({ key: "r:2", id: 2, code: "M2", name: "Mill", model: "mill", x: 10, y: 4, w: 2, d: 2, r: 90 })];
    const back = fromLayoutJson(JSON.parse(JSON.stringify(toLayoutJson(items, { nodes: [{ code: "C1", name: "Cell", type: "CELL", x: 0, y: 0, w: 20, d: 10 }] }))));
    expect(back.machines.map((m) => ({ code: m.code, name: m.name, model: m.model, x: m.x, y: m.y, w: m.w, d: m.d, r: m.r }))).toEqual(
      items.map((m) => ({ code: m.code, name: m.name, model: m.model, x: m.x, y: m.y, w: m.w, d: m.d, r: m.r }))
    );
    expect(back.nodes).toHaveLength(1);
  });
  it("refuses a file that is not a layout", () => {
    expect(() => fromLayoutJson({ version: 9, machines: [] })).toThrow(/version/);
    expect(() => fromLayoutJson({ version: 1, machines: [{ model: "ufo", x: 0, y: 0, w: 1, d: 1, h: 1 }] })).toThrow(/unknown model/);
    expect(() => fromLayoutJson({ version: 1, machines: [{ model: "mill", x: 0, y: 0, w: 1, d: 1, h: 1, r: 45 }] })).toThrow(/turn/);
    expect(() => fromLayoutJson("[]")).toThrow();
  });
  it("saves a place in metres from its work centre", () => {
    expect(layoutPatch(machine({ x: 12, y: 7 }), { x: 10, y: 5 })).toEqual({ x: 2, y: 2, w: 3, d: 2, h: 2, r: 0, model: "lathe" });
  });
});

describe("the grid", () => {
  it("snaps, turns in quarters and swaps width and depth", () => {
    expect(snap(2.4)).toBe(2);
    expect(snap(2.6)).toBe(3);
    expect(rotateQuarter(270)).toBe(0);
    expect(footprint(machine({ r: 90 }))).toEqual({ w: 2, d: 3 });
  });
  it("lists the cells a machine covers", () => {
    expect(cellsOf(machine({ x: 0, y: 0, w: 2, d: 1 }))).toEqual(["0:0", "1:0"]);
  });
  it("refuses two machines on the same cell, and accepts a free one", () => {
    const placed = [machine()];
    const clash = canPlace(placed, newItem("mill", { x: 3, y: 3 }));
    expect(clash.ok).toBe(false);
    expect(clash.reason).toMatch(/cannot share a cell/);
    expect(canPlace(placed, { ...machine({ key: "new:1", id: null }), x: 20, y: 2 }).ok).toBe(true);
  });
  it("lets a machine move onto its own old place, and refuses leaving the work centre", () => {
    const placed = [machine()];
    expect(canPlace(placed, { ...placed[0], x: 3 }, { ignoreId: "r:1" }).ok).toBe(true);
    expect(canPlace([], machine({ x: 19 }), { bounds: { x: 0, y: 0, w: 20, d: 10 } }).ok).toBe(false);
  });
});

describe("models", () => {
  it("uses the saved model, else a guess from the name, else a plain machine", () => {
    expect(modelOf({ metadata: { layout: { model: "saw" } }, name: "Whatever" })).toBe("saw");
    expect(modelOf({ name: "CNC Lathe 2", code: "L2" })).toBe("lathe");
    expect(modelOf({ name: "Thing", code: "X" })).toBe("mill");
  });
  it("turns plan boxes into items", () => {
    const items = itemsFromBoxes([{ kind: "resource", type: "MACHINE", key: "resource:5", id: 5, code: "C5", label: "Weld 5", x: 1, y: 1, w: 2, d: 2, h: 2, z: 2, nodeId: 3, ox: 0, oy: 0 }, { kind: "node", key: "node:3" }], modelOf);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ id: 5, model: "weld", name: "Weld 5", z: 2 });
  });
});
