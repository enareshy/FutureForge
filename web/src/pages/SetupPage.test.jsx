import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  mes: {
    factoryTree: vi.fn(), shifts: vi.fn(), addShift: vi.fn(), updateShift: vi.fn(), deleteShift: vi.fn(), closedDates: vi.fn(), addClosedDate: vi.fn(), removeClosedDate: vi.fn(),
    activityKinds: vi.fn(), createActivityKind: vi.fn(), updateActivityKind: vi.fn(), locations: vi.fn(), createLocation: vi.fn(),
  },
}));

import { mes } from "../api.js";
import SetupPage from "./SetupPage.jsx";

beforeEach(() => {
  vi.clearAllMocks();
  mes.factoryTree.mockResolvedValue({ items: [{ id: 1, code: "SITE", name: "Plant", node_type: "SITE", children: [{ id: 4, code: "C1", name: "Cell", node_type: "CELL", children: [] }] }] });
  mes.shifts.mockResolvedValue({ items: [{ id: 9, code: "DAY", name: "Day", weekdays: [1, 2, 3, 4, 5], start_time: "06:00", end_time: "14:00", break_minutes: 30, status: "ACTIVE" }] });
  mes.closedDates.mockResolvedValue({ items: [{ date: "2031-12-25", reason: "Holiday" }] });
  mes.activityKinds.mockResolvedValue({ items: [{ id: 2, code: "WELD", name: "Welding", requires_measurements: true, requires_buyoff: true, status: "ACTIVE" }] });
  mes.locations.mockResolvedValue({ items: [{ id: 3, code: "STORES", name: "Main stores", status: "ACTIVE" }] });
  for (const k of ["addShift", "updateShift", "deleteShift", "addClosedDate", "removeClosedDate", "createActivityKind", "updateActivityKind", "createLocation"]) mes[k].mockResolvedValue({});
});

describe("SetupPage: calendars", () => {
  const open = async (user) => {
    render(<SetupPage />);
    await user.selectOptions(await screen.findByLabelText("Factory node"), "4");
  };

  it("asks for a node first, then shows its shifts and closed dates", async () => {
    const user = userEvent.setup();
    render(<SetupPage />);
    expect(await screen.findByText(/Choose a node to see and change/)).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText("Factory node"), "4");
    const shifts = await screen.findByRole("table", { name: "Shifts" });
    expect(within(shifts).getByText("Mon-Fri")).toBeInTheDocument();
    expect(within(shifts).getByText(/06:00–14:00 \(7.5 h\)/)).toBeInTheDocument();
    expect(within(screen.getByRole("list", { name: "Closed dates" })).getByText(/2031-12-25/)).toBeInTheDocument();
    expect(mes.shifts).toHaveBeenCalledWith("4");
  });

  it("adds a shift after checking it, deactivates and deletes one", async () => {
    const user = userEvent.setup();
    await open(user);
    const form = await screen.findByRole("region", { name: "Add a shift" });
    await user.click(within(form).getByRole("button", { name: "Add shift" }));
    expect(await screen.findByText("Give the shift a code.")).toBeInTheDocument();
    expect(mes.addShift).not.toHaveBeenCalled();
    await user.type(within(form).getByLabelText("Code"), "NIGHT");
    await user.type(within(form).getByLabelText("Name"), "Night");
    await user.click(within(form).getByRole("button", { name: "Add shift" }));
    await waitFor(() => expect(mes.addShift).toHaveBeenCalledWith("4", { code: "NIGHT", name: "Night", weekdays: [1, 2, 3, 4, 5], start_time: "06:00", end_time: "14:00", break_minutes: 30 }));
    await user.click(screen.getByRole("button", { name: "Deactivate DAY" }));
    await waitFor(() => expect(mes.updateShift).toHaveBeenCalledWith("4", 9, { status: "INACTIVE" }));
    await user.click(screen.getByRole("button", { name: "Delete DAY" }));
    await waitFor(() => expect(mes.deleteShift).toHaveBeenCalledWith("4", 9));
  });

  it("closes a date and reopens one", async () => {
    const user = userEvent.setup();
    await open(user);
    const close = await screen.findByRole("group", { name: "Close a date" });
    await user.click(within(close).getByRole("button", { name: "Close date" }));
    expect(await screen.findByText("Choose the date the node is closed.")).toBeInTheDocument();
    await user.type(within(close).getByLabelText("Date"), "2031-01-26");
    await user.type(within(close).getByLabelText("Reason"), "Republic day");
    await user.click(within(close).getByRole("button", { name: "Close date" }));
    await waitFor(() => expect(mes.addClosedDate).toHaveBeenCalledWith("4", { date: "2031-01-26", reason: "Republic day" }));
    await user.click(screen.getByRole("button", { name: "Reopen 2031-12-25" }));
    await waitFor(() => expect(mes.removeClosedDate).toHaveBeenCalledWith("4", "2031-12-25"));
  });

  it("shows the server's refusal, for example overlapping shifts", async () => {
    mes.addShift.mockRejectedValue(Object.assign(new Error("Shift NIGHT overlaps DAY"), { status: 409, method: "POST" }));
    const user = userEvent.setup();
    await open(user);
    const form = await screen.findByRole("region", { name: "Add a shift" });
    await user.type(within(form).getByLabelText("Code"), "NIGHT");
    await user.type(within(form).getByLabelText("Name"), "Night");
    await user.click(within(form).getByRole("button", { name: "Add shift" }));
    expect(await screen.findByText(/Shift NIGHT overlaps DAY/)).toBeInTheDocument();
  });
});

describe("SetupPage: kinds and locations", () => {
  it("lists activity kinds with their rules, adds one and toggles one", async () => {
    const user = userEvent.setup();
    render(<SetupPage />);
    await user.click(screen.getByRole("tab", { name: "Activity kinds" }));
    const table = await screen.findByRole("table", { name: "Activity kinds" });
    expect(within(table).getByText("Requires every dimension measured and signed off at the end")).toBeInTheDocument();
    const form = screen.getByRole("region", { name: "Add an activity kind" });
    await user.click(within(form).getByRole("button", { name: "Add kind" }));
    expect(await screen.findByText("Give the kind a code.")).toBeInTheDocument();
    await user.type(within(form).getByLabelText("Code"), "PAINT");
    await user.type(within(form).getByLabelText("Name"), "Painting");
    await user.click(within(form).getByLabelText("Signed off at the end"));
    await user.click(within(form).getByRole("button", { name: "Add kind" }));
    await waitFor(() => expect(mes.createActivityKind).toHaveBeenCalledWith({ code: "PAINT", name: "Painting", description: "", requires_measurements: false, requires_buyoff: true }));
    await user.click(within(table).getByRole("button", { name: "Deactivate WELD" }));
    await waitFor(() => expect(mes.updateActivityKind).toHaveBeenCalledWith(2, { status: "INACTIVE" }));
  });

  it("lists stock locations and adds one tied to a node", async () => {
    const user = userEvent.setup();
    render(<SetupPage />);
    await user.click(screen.getByRole("tab", { name: "Stock locations" }));
    expect(within(await screen.findByRole("table", { name: "Stock locations" })).getByText("Main stores")).toBeInTheDocument();
    const form = screen.getByRole("region", { name: "Add a stock location" });
    await user.click(within(form).getByRole("button", { name: "Add location" }));
    expect(await screen.findByText("Give the location a code.")).toBeInTheDocument();
    await user.type(within(form).getByLabelText("Code"), "LINE-A");
    await user.type(within(form).getByLabelText("Name"), "Line A rack");
    await user.selectOptions(await within(form).findByLabelText("Where in the factory (optional)"), "4");
    await user.click(within(form).getByRole("button", { name: "Add location" }));
    await waitFor(() => expect(mes.createLocation).toHaveBeenCalledWith({ code: "LINE-A", name: "Line A rack", node_id: 4 }));
  });
});
