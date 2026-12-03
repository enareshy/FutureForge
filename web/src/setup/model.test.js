import { describe, expect, it } from "vitest";
import { buildClosedBody, buildKindBody, buildLocationBody, buildShiftBody, daysText, kindRules, shiftHours } from "./model.js";

describe("setup model", () => {
  it("checks a shift", () => {
    expect(buildShiftBody({}).errors).toEqual(["Give the shift a code.", "Give the shift a name.", "Choose the days of the week it runs.", "Start and end are times like 06:00."]);
    expect(buildShiftBody({ code: "A", name: "Day", weekdays: [1], start_time: "06:00", end_time: "06:00" }).errors).toEqual(["A shift cannot start and end at the same time."]);
    expect(buildShiftBody({ code: "A", name: "Day", weekdays: [1], start_time: "06:00", end_time: "14:00", break_minutes: "x" }).errors).toEqual(["The break is a whole number of minutes."]);
    expect(buildShiftBody({ code: " A ", name: " Day ", weekdays: [5, 1, 3], start_time: "06:00", end_time: "14:00", break_minutes: "30" }).body).toEqual({ code: "A", name: "Day", weekdays: [1, 3, 5], start_time: "06:00", end_time: "14:00", break_minutes: 30 });
  });
  it("writes days and hours", () => {
    expect(daysText([1, 2, 3, 4, 5])).toBe("Mon-Fri");
    expect(daysText([1, 3, 6])).toBe("Mon, Wed, Sat");
    expect(daysText([1, 2, 3, 4, 5, 6, 7])).toBe("Every day");
    expect(shiftHours({ start_time: "06:00", end_time: "14:00", break_minutes: 30 })).toBe(7.5);
    expect(shiftHours({ start_time: "22:00", end_time: "06:00", break_minutes: 0 })).toBe(8);
  });
  it("checks a closed date, a kind and a location", () => {
    expect(buildClosedBody({}).errors).toEqual(["Choose the date the node is closed."]);
    expect(buildClosedBody({ date: "2031-12-25", reason: " Holiday " }).body).toEqual({ date: "2031-12-25", reason: "Holiday" });
    expect(buildKindBody({}).errors).toEqual(["Give the kind a code.", "Give the kind a name."]);
    expect(buildKindBody({ code: " K ", name: " Weld ", requires_buyoff: true }).body).toEqual({ code: "K", name: "Weld", description: "", requires_measurements: false, requires_buyoff: true });
    expect(buildLocationBody({}).errors).toEqual(["Give the location a code.", "Give the location a name."]);
    expect(buildLocationBody({ code: "ST", name: "Stores", node_id: "4" }).body).toEqual({ code: "ST", name: "Stores", node_id: 4 });
  });
  it("says what a kind requires", () => {
    expect(kindRules({})).toBe("No extra rules");
    expect(kindRules({ requires_measurements: true, requires_buyoff: true })).toBe("Requires every dimension measured and signed off at the end");
  });
});
