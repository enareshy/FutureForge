import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  addWorkingMinutes,
  insideWindows,
  isoWeekday,
  localDate,
  localToUtc,
  overlapMinutes,
  overlaps,
  parseInstant,
  toIso,
  toStore,
  windowsBetween,
  windowsOfDay,
  zoneOffsetMinutes,
} from "../services/mes-core/time.js";

const at = (text) => new Date(text);
const weekdayShift = { code: "DAY", weekdays: "1,2,3,4,5", start_time: "06:00", end_time: "14:00", break_minutes: 0 };

describe("instants", () => {
  test("ISO with Z or an offset, or plain date and time read as UTC; anything else is refused", () => {
    assert.equal(toIso(parseInstant("2027-03-15T06:00:00Z")), "2027-03-15T06:00:00Z");
    assert.equal(toIso(parseInstant("2027-03-15T11:30:00+05:30")), "2027-03-15T06:00:00Z");
    assert.equal(toIso(parseInstant("2027-03-15 06:00")), "2027-03-15T06:00:00Z");
    assert.equal(toStore(parseInstant("2027-03-15 06:00:30")), "2027-03-15 06:00:30");
    assert.throws(() => parseInstant("2027-03-15T06:00:00"), /time zone/);
    assert.throws(() => parseInstant("tomorrow"), /time zone|valid/);
    assert.throws(() => parseInstant(""), /required/);
    assert.throws(() => parseInstant("2027-13-45 10:00"), /valid/);
  });
});

describe("time zones", () => {
  test("offsets, including daylight saving", () => {
    assert.equal(zoneOffsetMinutes(at("2027-03-15T00:00:00Z"), "Asia/Kolkata"), 330);
    assert.equal(zoneOffsetMinutes(at("2027-03-15T00:00:00Z"), "UTC"), 0);
    assert.equal(zoneOffsetMinutes(at("2027-03-13T12:00:00Z"), "America/New_York"), -300); // winter
    assert.equal(zoneOffsetMinutes(at("2027-03-15T12:00:00Z"), "America/New_York"), -240); // summer time began on 14 March
  });

  test("a local wall clock becomes the right UTC instant on both sides of a clock change", () => {
    assert.equal(toIso(localToUtc(2027, 3, 15, 6, 0, "Asia/Kolkata")), "2027-03-15T00:30:00Z");
    assert.equal(toIso(localToUtc(2027, 3, 13, 6, 0, "America/New_York")), "2027-03-13T11:00:00Z");
    assert.equal(toIso(localToUtc(2027, 3, 14, 6, 0, "America/New_York")), "2027-03-14T10:00:00Z");
    assert.equal(localDate(at("2027-03-15T22:00:00Z"), "Asia/Kolkata"), "2027-03-16"); // already the next day in India
    assert.equal(isoWeekday(2027, 3, 14), 7);
    assert.equal(isoWeekday(2027, 3, 15), 1);
  });
});

describe("shift windows", () => {
  test("a weekday shift appears on weekdays only, in the node's zone", () => {
    const monday = windowsOfDay("2027-03-15", [weekdayShift], "Asia/Kolkata");
    assert.equal(monday.length, 1);
    assert.equal(toIso(monday[0].start), "2027-03-15T00:30:00Z");
    assert.equal(toIso(monday[0].end), "2027-03-15T08:30:00Z");
    assert.equal(monday[0].minutes, 480);
    assert.deepEqual(windowsOfDay("2027-03-13", [weekdayShift], "Asia/Kolkata"), []); // Saturday
    assert.deepEqual(windowsOfDay("2027-03-15", [weekdayShift], "Asia/Kolkata", new Set(["2027-03-15"])), []); // closed
  });

  test("the unpaid break is taken from the end of the shift", () => {
    const [w] = windowsOfDay("2027-03-15", [{ ...weekdayShift, break_minutes: 30 }], "UTC");
    assert.equal(w.minutes, 450);
    assert.equal(toIso(w.end), "2027-03-15T13:30:00Z");
    assert.equal(windowsOfDay("2027-03-15", [{ ...weekdayShift, break_minutes: 9999 }], "UTC").length, 0); // a break longer than the shift leaves nothing
  });

  test("a night shift runs past midnight and belongs to the day it starts", () => {
    const night = { code: "NIGHT", weekdays: "5", start_time: "22:00", end_time: "06:00", break_minutes: 0 }; // Fridays
    const [w] = windowsOfDay("2027-03-12", [night], "UTC"); // Friday
    assert.equal(toIso(w.start), "2027-03-12T22:00:00Z");
    assert.equal(toIso(w.end), "2027-03-13T06:00:00Z");
    assert.equal(w.minutes, 480);
    assert.equal(windowsOfDay("2027-03-13", [night], "UTC").length, 0); // none starts on Saturday
    const between = windowsBetween(at("2027-03-13T00:00:00Z"), at("2027-03-13T12:00:00Z"), [night], "UTC");
    assert.equal(between.length, 1); // the tail of Friday's shift is still found
    assert.equal(between[0].minutes, 360); // clipped to the range
  });

  test("a shift is 8 hours long on both sides of a daylight-saving change", () => {
    const daily = { code: "D", weekdays: "1,2,3,4,5,6,7", start_time: "06:00", end_time: "14:00", break_minutes: 0 };
    const before = windowsOfDay("2027-03-13", [daily], "America/New_York")[0];
    const after = windowsOfDay("2027-03-14", [daily], "America/New_York")[0];
    assert.equal(toIso(before.start), "2027-03-13T11:00:00Z");
    assert.equal(toIso(after.start), "2027-03-14T10:00:00Z");
    assert.equal(before.minutes, 480);
    assert.equal(after.minutes, 480);
  });

  test("windows between two instants are clipped and ordered; shifts of one day are ordered by start", () => {
    const early = { code: "EARLY", weekdays: "1", start_time: "06:00", end_time: "10:00", break_minutes: 0 };
    const late = { code: "LATE", weekdays: "1", start_time: "12:00", end_time: "16:00", break_minutes: 0 };
    const ws = windowsBetween(at("2027-03-15T08:00:00Z"), at("2027-03-15T14:00:00Z"), [late, early], "UTC");
    assert.deepEqual(ws.map((w) => [w.shift, w.minutes]), [["EARLY", 120], ["LATE", 120]]);
  });
});

describe("working time", () => {
  test("work spills over the weekend into Monday's shift", () => {
    // Friday 12:00 with 300 minutes of work: 120 left on Friday, 180 on Monday from 06:00.
    const end = addWorkingMinutes(at("2027-03-12T12:00:00Z"), 300, [weekdayShift], "UTC");
    assert.equal(toIso(end), "2027-03-15T09:00:00Z");
  });

  test("a closed date is skipped; work starting outside a shift begins at the next one", () => {
    const closed = new Set(["2027-03-15"]);
    assert.equal(toIso(addWorkingMinutes(at("2027-03-12T12:00:00Z"), 300, [weekdayShift], "UTC", closed)), "2027-03-16T09:00:00Z");
    assert.equal(toIso(addWorkingMinutes(at("2027-03-15T20:00:00Z"), 60, [weekdayShift], "UTC")), "2027-03-16T07:00:00Z");
  });

  test("without a calendar work runs around the clock; no usable working day gives null", () => {
    assert.equal(toIso(addWorkingMinutes(at("2027-03-12T12:00:00Z"), 90, [], "UTC")), "2027-03-12T13:30:00Z");
    assert.equal(toIso(addWorkingMinutes(at("2027-03-12T12:00:00Z"), 0, [weekdayShift], "UTC")), "2027-03-12T12:00:00Z");
    assert.equal(addWorkingMinutes(at("2027-03-12T12:00:00Z"), 60, [{ ...weekdayShift, weekdays: "" }], "UTC", new Set(), 30), null);
  });

  test("long work crosses many days", () => {
    // 5 days x 480 = 2400 minutes: starting Monday 06:00, the end is Friday 14:00.
    assert.equal(toIso(addWorkingMinutes(at("2027-03-15T06:00:00Z"), 2400, [weekdayShift], "UTC")), "2027-03-19T14:00:00Z");
  });

  test("inside / outside a window (end exclusive)", () => {
    assert.equal(insideWindows(at("2027-03-15T06:00:00Z"), [weekdayShift], "UTC"), true);
    assert.equal(insideWindows(at("2027-03-15T13:59:00Z"), [weekdayShift], "UTC"), true);
    assert.equal(insideWindows(at("2027-03-15T14:00:00Z"), [weekdayShift], "UTC"), false);
    assert.equal(insideWindows(at("2027-03-13T08:00:00Z"), [weekdayShift], "UTC"), false);
    assert.equal(insideWindows(at("2027-03-13T08:00:00Z"), [], "UTC"), true); // no calendar: always working
  });
});

describe("intervals", () => {
  test("touching intervals do not overlap; overlap minutes are exact", () => {
    const t = (hh, mm = 0) => at(`2027-03-15T${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:00Z`);
    assert.equal(overlaps(t(8), t(10), t(10), t(12)), false);
    assert.equal(overlaps(t(8), t(10), t(9, 59), t(12)), true);
    assert.equal(overlaps(t(8), t(12), t(9), t(10)), true);
    assert.equal(overlapMinutes(t(8), t(10), t(9), t(12)), 60);
    assert.equal(overlapMinutes(t(8), t(10), t(10), t(12)), 0);
  });
});
