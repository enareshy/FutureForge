import { describe, expect, it } from "vitest";
import { VIEWS, axisWidth, barGeometry, buildScheduleBody, canMove, choicesFor, conflictText, fromLocalInput, lanesFor, movedStart, rangeFor, rangeQuery, shiftAnchor, snapMinutes, ticks, toLocalInput } from "./model.js";

const range = rangeFor("day", new Date(2031, 2, 15, 13, 30)); // 15 March 2031, local

describe("the window", () => {
  it("is a day or a week from the start of the anchor day", () => {
    expect(range.from).toEqual(new Date(2031, 2, 15));
    expect(range.to).toEqual(new Date(2031, 2, 16));
    expect(rangeFor("week", new Date(2031, 2, 15, 22)).to).toEqual(new Date(2031, 2, 22));
  });
  it("moves by a day or a week, and back to today", () => {
    const a = new Date(2031, 2, 15);
    expect(shiftAnchor(a, "day", 1)).toEqual(new Date(2031, 2, 16));
    expect(shiftAnchor(a, "week", -1)).toEqual(new Date(2031, 2, 8));
    expect(Math.abs(shiftAnchor(a, "day", 0) - new Date())).toBeLessThan(1000);
  });
  it("asks the dispatch list for the window as instants", () => {
    expect(rangeQuery(range)).toBe(`?from=${range.from.toISOString()}&to=${range.to.toISOString()}`);
  });
});

describe("bars", () => {
  const px = VIEWS.day.pxPerMinute;
  const at = (h, m = 0) => new Date(2031, 2, 15, h, m).toISOString();
  it("sit where they start and are as long as they run", () => {
    const g = barGeometry({ start: at(8), end: at(10) }, range, px);
    expect(g.left).toBeCloseTo(8 * 60 * px);
    expect(g.width).toBeCloseTo(120 * px);
    expect([g.startsBefore, g.endsAfter]).toEqual([false, false]);
  });
  it("are clipped to the window and say so", () => {
    const g = barGeometry({ start: new Date(2031, 2, 14, 22).toISOString(), end: at(2) }, range, px);
    expect(g.left).toBe(0);
    expect(g.width).toBeCloseTo(120 * px);
    expect(g.startsBefore).toBe(true);
    expect(barGeometry({ start: at(23), end: new Date(2031, 2, 16, 3).toISOString() }, range, px).endsAfter).toBe(true);
  });
  it("never vanish: a very short one keeps a minimum width", () => {
    expect(barGeometry({ start: at(8), end: at(8, 1) }, range, px).width).toBe(6);
  });
  it("span the whole axis", () => {
    expect(axisWidth(range, px)).toBeCloseTo(1440 * px);
    expect(ticks(range, "day")).toHaveLength(24);
    expect(ticks(range, "day")[1]).toEqual({ minute: 60, label: "01:00" });
  });
  it("can be moved only while pending", () => {
    expect(canMove({ status: "PENDING" })).toBe(true);
    expect(canMove({ status: "IN_PROGRESS" })).toBe(false);
    expect(canMove(null)).toBe(false);
  });
});

describe("lanes", () => {
  const resources = [{ id: 2, code: "CNC-2", name: "CNC 2", resource_type: "MACHINE" }, { id: 1, code: "ASHA", name: "Asha", resource_type: "OPERATOR" }, { id: 3, code: "CNC-1", name: "CNC 1", resource_type: "MACHINE" }];
  const items = [{ operation_id: 11, resources: [{ id: 3 }, { id: 1 }] }, { operation_id: 12, resources: [{ id: 3 }] }];
  it("show every resource, with the bars booked to it, ordered by type and code", () => {
    const lanes = lanesFor(items, resources);
    expect(lanes.map((l) => l.code)).toEqual(["CNC-1", "CNC-2", "ASHA"]);
    expect(lanes[0].bars.map((b) => b.operation_id)).toEqual([11, 12]);
    expect(lanes[1].bars).toEqual([]); // free capacity is visible
    expect(lanes[2].bars.map((b) => b.operation_id)).toEqual([11]); // an operation shows in each lane it books
  });
  it("can be limited to a kind of resource", () => {
    expect(lanesFor(items, resources, { type: "OPERATOR" }).map((l) => l.code)).toEqual(["ASHA"]);
  });
});

describe("moving", () => {
  it("snaps a drag to the step and turns it into a new start", () => {
    const item = { start: new Date(2031, 2, 15, 8).toISOString() };
    expect(snapMinutes(23, 15)).toBe(30);
    expect(movedStart(item, 1.6 * 60, 1.6, 15)).toBe(new Date(2031, 2, 15, 9).toISOString()); // an hour right
    expect(movedStart(item, -1.6 * 30, 1.6, 15)).toBe(new Date(2031, 2, 15, 7, 30).toISOString()); // half an hour left
    expect(movedStart(item, 2, 1.6, 15)).toBeNull(); // too small to count
  });
});

describe("inputs", () => {
  it("round-trips the planner's own clock", () => {
    const iso = new Date(2031, 2, 15, 8, 5).toISOString();
    expect(toLocalInput(iso)).toBe("2031-03-15T08:05");
    expect(fromLocalInput("2031-03-15T08:05")).toBe(iso);
    expect(fromLocalInput("")).toBe("");
    expect(toLocalInput("nope")).toBe("");
  });
  it("builds the schedule request or says what to fix", () => {
    expect(buildScheduleBody({ start: "", resourceIds: [1] }).errors[0]).toMatch(/starts/);
    expect(buildScheduleBody({ start: "2031-03-15T08:00", resourceIds: [] }).errors[0]).toMatch(/resource/);
    const ok = buildScheduleBody({ start: "2031-03-15T08:00", resourceIds: ["3", 1], allowOverlap: true });
    expect(ok.body).toEqual({ start: new Date(2031, 2, 15, 8).toISOString(), resource_ids: [3, 1], allow_overlap: true });
    expect(buildScheduleBody({ start: "2031-03-15T08:00", resourceIds: [1] }).body.allow_overlap).toBeUndefined();
  });
  it("explains a booking clash in the planner's words", () => {
    const e = { details: { conflicts: [{ resource_code: "CNC-1", work_order: "WO-000002", operation: "OP10", start: "2031-03-15T08:00:00Z", end: "2031-03-15T09:00:00Z" }] } };
    expect(conflictText(e)).toBe("CNC-1 is already booked by WO-000002 OP10 (2031-03-15 08:00 to 2031-03-15 09:00).");
    expect(conflictText({})).toBe("");
  });
  it("offers the resources of the type a need asks for", () => {
    const list = [{ id: 1, resource_type: "OPERATOR" }, { id: 2, resource_type: "MACHINE" }, { id: 3, resource_type: "OPERATOR", status: "RETIRED" }];
    expect(choicesFor(list, { resource_type: "OPERATOR" }).map((r) => r.id)).toEqual([1]);
    expect(choicesFor(list, null)).toHaveLength(2);
  });
});
