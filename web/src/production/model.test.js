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


import { documentBody as docBody, headerChange as hdrChange, PHASE_LABEL as PHASES } from "./model.js";

describe("work order header and documents", () => {
  it("sends only what changed, and refuses an end before the start", () => {
    const cur = { customer: "Acme", start_date: "2027-05-01", end_date: "2027-05-20" };
    expect(hdrChange({ customer: "Acme", start_date: "2027-05-01", end_date: "2027-05-20" }, cur).errors).toEqual(["Nothing has changed."]);
    expect(hdrChange({ customer: " Acme Corp ", start_date: "2027-05-01", end_date: "2027-05-20" }, cur).body).toEqual({ customer: "Acme Corp" });
    expect(hdrChange({ customer: "Acme", start_date: "2027-06-01", end_date: "2027-05-20" }, cur).errors).toEqual(["The end date must not precede the start date."]);
    expect(hdrChange({ customer: "", start_date: "", end_date: "" }, cur).body).toEqual({ customer: "", start_date: "", end_date: "" });
  });
  it("builds a document link", () => {
    expect(docBody({}).errors).toEqual(["Give the item number of the document."]);
    expect(docBody({ document: " DWG-1 ", kind: "SPECIFICATION", note: " Rev C " }).body).toEqual({ document: "DWG-1", kind: "SPECIFICATION", note: "Rev C" });
    expect(docBody({ document: "DWG-1" }).body).toEqual({ document: "DWG-1", kind: "OTHER" });
  });
  it("names the phases", () => {
    expect(PHASES.QUALITY).toBe("Quality");
  });
});

import { buildWorkOrderBody, orderActions } from "./model.js";

describe("making work orders", () => {
  it("checks a new work order", () => {
    expect(buildWorkOrderBody({}).errors).toEqual(["Choose the process plan to make it from.", "Quantity must be above 0."]);
    expect(buildWorkOrderBody({ plan: "P", quantity: "2", priority: "9" }).errors).toEqual(["Priority is from 1 (most urgent) to 5."]);
    expect(buildWorkOrderBody({ plan: "P", quantity: "2", start_date: "2027-05-10", end_date: "2027-05-01" }).errors).toEqual(["The end date must not precede the start date."]);
    expect(buildWorkOrderBody({ plan: " P@1 ", quantity: "2", name: " Pump ", due_date: "2027-06-01", priority: "2" }).body).toEqual({ plan: "P@1", quantity: 2, name: "Pump", due_date: "2027-06-01", priority: 2 });
  });
  it("says what a status allows", () => {
    expect(orderActions("DRAFT")).toEqual({ release: true, cancel: true });
    expect(orderActions("RELEASED")).toEqual({ release: false, cancel: true });
    expect(orderActions("IN_PROGRESS")).toEqual({ release: false, cancel: false });
  });
});
