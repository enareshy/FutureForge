import { describe, expect, it } from "vitest";
import { analyticsQuery, minutesText, oeeBand, percent, shares, weakestPart } from "./model.js";

const now = new Date("2031-03-15T12:00:00Z");

describe("analyticsQuery", () => {
  it("covers the preset period up to now and asks for the grouping", () => {
    const q = new URLSearchParams(analyticsQuery({ days: 7, group: "machine" }, now));
    expect(q.get("to")).toBe("2031-03-15T12:00:00.000Z");
    expect(q.get("from")).toBe("2031-03-08T12:00:00.000Z");
    expect(q.get("group_by")).toBe("machine");
  });
  it("uses the dates when given, and trimmed filters only when filled in", () => {
    const q = new URLSearchParams(analyticsQuery({ from: "2031-01-01", to: "2031-02-01", work_order: " WO-1 ", machine: "" }, now));
    expect([q.get("from"), q.get("to"), q.get("work_order"), q.has("machine")]).toEqual(["2031-01-01", "2031-02-01", "WO-1", false]);
  });
});

describe("showing figures", () => {
  it("shows a missing figure as a dash and others as percentages", () => {
    expect(percent(null)).toBe("–");
    expect(percent(0.4444)).toBe("44.4%");
    expect(percent(1)).toBe("100%");
  });
  it("shows minutes or hours", () => {
    expect(minutesText(70)).toBe("70 min");
    expect(minutesText(180)).toBe("3 h");
    expect(minutesText(null)).toBe("–");
  });
  it("bands OEE in words", () => {
    expect([oeeBand(null), oeeBand(0.3), oeeBand(0.7), oeeBand(0.9)]).toEqual(["no data", "low", "typical", "world class"]);
  });
  it("names the weakest part of OEE", () => {
    expect(weakestPart({ availability: 0.9, performance: 0.7, quality: 0.8 })).toBe("performance");
    expect(weakestPart({ availability: null, performance: null, quality: 0.5 })).toBe("quality");
    expect(weakestPart({ availability: null, performance: null, quality: null })).toBeNull();
  });
  it("gives each bar its share of the largest", () => {
    expect(shares([{ minutes: 20 }, { minutes: 5 }], "minutes").map((x) => x.share)).toEqual([1, 0.25]);
    expect(shares([], "minutes")).toEqual([]);
  });
});
