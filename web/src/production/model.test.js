import { describe, expect, it } from "vitest";
import { dispatchRange, dueLabel, groupByDay, minutesLabel, statusLabel, stepState, whenLabel, wipQuery } from "./model.js";

describe("labels", () => {
  it("formats times and durations", () => {
    expect(whenLabel("2031-03-15T05:00:00Z")).toBe("2031-03-15 05:00");
    expect(whenLabel(null)).toBe("");
    expect(minutesLabel(125)).toBe("2h 05m");
    expect(minutesLabel(undefined)).toBe("0h 00m");
    expect(statusLabel("IN_PROGRESS")).toBe("In progress");
  });
  it("says what is due", () => {
    expect(dueLabel({})).toBe("No due date");
    expect(dueLabel({ due_date: "2020-01-01", overdue: true })).toBe("Overdue (was due 2020-01-01)");
    expect(dueLabel({ due_date: "2099-01-01", overdue: false })).toBe("Due 2099-01-01");
  });
});

describe("stepState", () => {
  it("tells done, working, current and waiting apart", () => {
    expect(stepState({ code: "OP10", status: "COMPLETED", working: [] }, "OP20")).toBe("done");
    expect(stepState({ code: "OP20", status: "IN_PROGRESS", working: [{}] }, "OP20")).toBe("working");
    expect(stepState({ code: "OP20", status: "PENDING", working: [] }, "OP20")).toBe("current");
    expect(stepState({ code: "OP30", status: "PENDING", working: [] }, "OP20")).toBe("waiting");
  });
});

describe("wipQuery", () => {
  it("sends only what was asked", () => {
    expect(wipQuery({})).toBe("");
    expect(wipQuery({ q: "  shaft " })).toBe("?q=shaft");
    expect(wipQuery({ q: "x", overdue: true })).toBe("?q=x&overdue=true");
    expect(wipQuery({ status: "DRAFT" })).toBe("?status=DRAFT");
  });
});

describe("dispatch", () => {
  const now = new Date("2031-03-15T13:30:00Z");
  it("asks for today or for seven days from the start of today (UTC)", () => {
    expect(dispatchRange("today", now)).toBe("?from=2031-03-15T00:00:00.000Z&to=2031-03-16T00:00:00.000Z");
    expect(dispatchRange("week", now)).toBe("?from=2031-03-15T00:00:00.000Z&to=2031-03-22T00:00:00.000Z");
  });
  it("groups rows by day, in order", () => {
    const rows = [{ start: "2031-03-16T05:00:00Z", id: 3 }, { start: "2031-03-15T09:00:00Z", id: 2 }, { start: "2031-03-15T05:00:00Z", id: 1 }];
    const days = groupByDay(rows);
    expect(days.map((d) => d.day)).toEqual(["2031-03-15", "2031-03-16"]);
    expect(days[0].rows.map((r) => r.id)).toEqual([2, 1]); // within a day, as the server ordered them
    expect(groupByDay(undefined)).toEqual([]);
  });
});
