import { describe, expect, it } from "vitest";
import library from "../../../shared/layout/library.json";
import { exportLayout, importLayout, findIssues, rotateStep, snap, snapCentre } from "../../../shared/layout/geometry.ts";
import { editorReducer, filterParts, initialState, keysInBox, newKey } from "./editorModel.js";

const parts = new Map(library.items.map((i) => [i.key, i]));
const lookup = (k) => parts.get(k) ?? null;
const empty = () => initialState({ id: 1, version: 1, name: "Test", units: "m", grid: 0.5, floor: { w: 40, d: 30 }, objects: [] });
const run = (state, ...actions) => actions.reduce((s, a) => editorReducer(s, { lookup, ...a }), state);
const at = (state, key) => state.layout.objects.find((o) => o.key === key);

describe("snap to grid", () => {
  it("rounds to the nearest grid line, 0.5 m by default", () => {
    expect(snap(1.26)).toBe(1.5);
    expect(snap(1.24)).toBe(1);
    expect(snap(7.3, 1)).toBe(7);
    expect(snap(7.3, 0)).toBe(7.3);
  });
  it("puts a part's edges, not its centre, on the grid; a turned part uses its turned footprint", () => {
    // a 2.4 x 3.0 mill dropped at 5.1, 5.1 has its corner snapped to 4.0, 3.5
    expect(snapCentre({ x: 5.1, y: 5.1, w: 2.4, d: 3, r: 0 })).toEqual({ x: 5.2, y: 5 });
    expect(snapCentre({ x: 5.1, y: 5.1, w: 2.4, d: 3, r: 90 })).toEqual({ x: 5, y: 5.2 });
  });
  it("snaps a part added from the library and a part being dragged", () => {
    let s = run(empty(), { type: "add", part: lookup("cnc_mill"), at: { x: 10.13, y: 8.02 } });
    const key = s.selection[0];
    expect(at(s, key)).toMatchObject({ x: 10.2, y: 8, r: 0, w: 2.4, d: 3, type: "machine", item: "cnc_mill", name: "CNC mill 1" });
    s = run(s, { type: "move", keys: [key], dx: 0.33, dy: -0.2, transient: true });
    expect(at(s, key)).toMatchObject({ x: 10.7, y: 8 });
    s = run(s, { type: "move", keys: [key], dx: 0.33, dy: -0.2, free: true, transient: true });
    expect(at(s, key)).toMatchObject({ x: 10.53, y: 7.8 });
  });
});

describe("rotation", () => {
  it("turns 90 degrees a step, 15 with Shift, both ways, and wraps round", () => {
    expect(rotateStep(0)).toBe(90);
    expect(rotateStep(270)).toBe(0);
    expect(rotateStep(0, -1)).toBe(270);
    expect(rotateStep(0, 1, true)).toBe(15);
    expect(rotateStep(350, 1, true)).toBe(0);
    expect(rotateStep(37, 1, true)).toBe(45);
  });
  it("turns the selection and keeps its edges on the grid", () => {
    let s = run(empty(), { type: "add", part: lookup("lathe"), at: { x: 10, y: 10 } });
    const key = s.selection[0];
    s = run(s, { type: "rotate" });
    expect(at(s, key).r).toBe(90);
    s = run(s, { type: "rotate", fine: true, dir: -1 });
    expect(at(s, key).r).toBe(75);
  });
});

describe("conveyor ports", () => {
  it("a conveyor dropped near the end of another snaps on, turns to carry the same way and is linked both ways", () => {
    let s = run(empty(), { type: "add", part: lookup("conveyor_straight"), at: { x: 10, y: 10 } });
    const first = s.selection[0];
    const out = at(s, first);
    // drop a curve close to the out end (x + 1, y)
    s = run(s, { type: "add", part: lookup("conveyor_curve"), at: { x: out.x + 1.6, y: out.y + 0.3 } });
    const curve = s.selection[0];
    expect(at(s, curve)).toMatchObject({ x: out.x + 1.5, y: out.y, r: 0 });
    expect(at(s, first).ports).toEqual([{ id: "out", to: { key: curve, port: "in" } }]);
    expect(at(s, curve).ports).toEqual([{ id: "in", to: { key: first, port: "out" } }]);
    // a straight after the curve's out end (which points down the floor) is turned a quarter
    const c = at(s, curve);
    s = run(s, { type: "add", part: lookup("conveyor_straight"), at: { x: c.x + 0.2, y: c.y + 1.4 } });
    const third = at(s, s.selection[0]);
    expect(third.r).toBe(90);
    expect(third).toMatchObject({ x: c.x, y: c.y + 0.5 + 1 });
    expect(findIssues({ units: "m", grid: 0.5, floor: s.layout.floor, objects: s.layout.objects }, lookup).filter((i) => i.kind === "port" || i.kind === "overlap")).toEqual([]);
  });
  it("moving a conveyor away drops its links; moving it back snaps them again", () => {
    let s = run(empty(), { type: "add", part: lookup("conveyor_straight"), at: { x: 10, y: 10 } });
    const a = s.selection[0];
    s = run(s, { type: "add", part: lookup("conveyor_straight"), at: { x: 12.2, y: 10 } });
    const b = s.selection[0];
    expect(at(s, b).ports).toEqual([{ id: "in", to: { key: a, port: "out" } }]);
    s = run(s, { type: "move", keys: [b], dx: 5, dy: 3 });
    expect(at(s, b).ports.every((p) => p.to === null)).toBe(true);
    expect(at(s, a).ports.every((p) => p.to === null)).toBe(true);
    s = run(s, { type: "move", keys: [b], dx: -4.8, dy: -3 });
    expect(at(s, b).ports).toEqual([{ id: "in", to: { key: a, port: "out" } }]);
  });
  it("machines do not snap to conveyors", () => {
    let s = run(empty(), { type: "add", part: lookup("conveyor_straight"), at: { x: 10, y: 10 } });
    s = run(s, { type: "add", part: lookup("saw"), at: { x: 12.4, y: 10 } });
    expect(at(s, s.selection[0]).ports).toBeUndefined();
  });
});

describe("undo and redo", () => {
  it("steps back and forward through adds, moves, turns and deletes; a whole drag is one step", () => {
    let s = run(empty(), { type: "add", part: lookup("saw"), at: { x: 5, y: 5 } });
    const key = s.selection[0];
    const placed = at(s, key);
    s = run(s, { type: "move", keys: [key], dx: 1, dy: 0, transient: true }, { type: "move", keys: [key], dx: 2, dy: 0, transient: true }, { type: "move", keys: [key], dx: 3, dy: 1, transient: true }, { type: "commit" });
    expect(at(s, key).x).toBe(placed.x + 3);
    s = run(s, { type: "rotate" }, { type: "remove" });
    expect(s.layout.objects).toHaveLength(0);
    s = run(s, { type: "undo" });
    expect(at(s, key).r).toBe(90);
    s = run(s, { type: "undo" });
    expect(at(s, key).r).toBe(0);
    s = run(s, { type: "undo" });
    expect(at(s, key).x).toBe(placed.x);
    s = run(s, { type: "undo" });
    expect(s.layout.objects).toHaveLength(0);
    expect(run(s, { type: "undo" })).toBe(s);
    s = run(s, { type: "redo" }, { type: "redo" });
    expect(at(s, key).x).toBe(placed.x + 3);
    s = run(s, { type: "add", part: lookup("rack"), at: { x: 20, y: 20 } });
    expect(s.future).toHaveLength(0);
    expect(s.dirty).toBe(true);
  });
  it("duplicates without links or machine records, and aligns and spaces a selection", () => {
    let s = run(empty(), { type: "add", part: lookup("assembly_table"), at: { x: 5, y: 5 } }, { type: "add", part: lookup("assembly_table"), at: { x: 10, y: 7 } }, { type: "add", part: lookup("assembly_table"), at: { x: 20, y: 6 } });
    const keys = s.layout.objects.map((o) => o.key);
    s = run(s, { type: "update", key: keys[0], patch: { resource_id: 7, work_centre_id: 3 } }, { type: "select", keys: [keys[0]] }, { type: "duplicate" });
    const copy = at(s, s.selection[0]);
    expect(copy.resource_id).toBeUndefined();
    expect(copy.work_centre_id).toBe(3);
    s = run(s, { type: "select", keys }, { type: "align", how: "top" }, { type: "distribute", axis: "x" });
    const lined = keys.map((k) => at(s, k));
    expect(new Set(lined.map((o) => o.y)).size).toBe(1);
    expect(lined[1].x - lined[0].x).toBeCloseTo(lined[2].x - lined[1].x);
  });
});

describe("files", () => {
  it("a layout written to JSON reads back the same, links travelling by code", () => {
    let s = run(empty(), { type: "add", part: lookup("cnc_mill"), at: { x: 5, y: 5 } }, { type: "add", part: lookup("conveyor_straight"), at: { x: 10, y: 10 } }, { type: "add", part: lookup("conveyor_straight"), at: { x: 12.1, y: 10 } });
    const mill = s.layout.objects[0].key;
    s = run(s, { type: "update", key: mill, patch: { work_centre_id: 42, props: { cycle_minutes: 7 } } });
    const file = JSON.stringify(exportLayout(s.layout, { workCentres: new Map([[42, "MC"]]) }));
    const back = importLayout(file, { workCentres: new Map([["MC", 99]]) });
    expect(back.notes).toEqual([]);
    expect(back.layout.floor).toEqual({ w: 40, d: 30 });
    expect(back.layout.objects.map(({ work_centre_id, ...o }) => o)).toEqual(s.layout.objects.map(({ work_centre_id, ...o }) => o));
    expect(back.layout.objects[0].work_centre_id).toBe(99);
  });
  it("reads millimetres as metres, and says what it cannot link or read", () => {
    const mm = { format: "futureforge.layout", version: 1, units: "mm", grid: 500, floor: { w: 40000, d: 30000 }, objects: [{ key: "a", type: "machine", item: "saw", name: "Saw", x: 5000, y: 6000, r: 450, w: 2200, d: 2800, h: 2400, work_centre: "NOPE" }] };
    const r = importLayout(mm);
    expect(r.layout.grid).toBe(0.5);
    expect(r.layout.objects[0]).toMatchObject({ x: 5, y: 6, r: 90, w: 2.2 });
    expect(r.notes[0]).toMatch(/NOPE is not in this factory/);
    expect(() => importLayout("{")).toThrow(/not JSON/);
    expect(() => importLayout({ format: "other" })).toThrow(/not a FutureForge layout/);
    expect(() => importLayout({ ...mm, units: "ft" })).toThrow(/Unknown units/);
  });
});

describe("library and selection", () => {
  it("finds parts by words and category", () => {
    expect(filterParts(library.items, { q: "belt" }).map((i) => i.key)).toEqual(["conveyor_straight", "conveyor_curve", "conveyor_junction"]);
    expect(filterParts(library.items, { category: "storage" }).map((i) => i.key)).toContain("dock_in");
    expect(filterParts(library.items, { q: "weld" }).map((i) => i.key)).toEqual(["weld_cell"]);
  });
  it("selects what is inside a box on screen, and keeps keys unique", () => {
    const objs = [{ key: "a", x: 1, y: 1 }, { key: "b", x: 5, y: 5 }, { key: "c", x: 9, y: 9 }];
    expect(keysInBox(objs, { x0: 60, y0: 60, x1: 0, y1: 0 }, (x, y) => ({ x: x * 10, y: y * 10 }))).toEqual(["a", "b"]);
    expect(newKey([{ key: "saw-1" }, { key: "saw-2" }], "saw")).toBe("saw-3");
  });
});
