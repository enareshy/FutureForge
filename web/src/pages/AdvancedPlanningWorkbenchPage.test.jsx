import React from "react";
import { MemoryRouter } from "react-router-dom";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({ advancedPlanning: { coverage: vi.fn(), capacity: vi.fn(), createRun: vi.fn(), planRun: vi.fn(), peggingForDemand: vi.fn(), runs: vi.fn(), compareRuns: vi.fn(), settings: vi.fn() } }));
vi.mock("../live/useLive.ts", () => ({ useLive: vi.fn(), useFloorLive: vi.fn() }));
import { advancedPlanning } from "../api.js";
import AdvancedPlanningWorkbenchPage from "./AdvancedPlanningWorkbenchPage.jsx";

const kpis = { lines: 3, covered: 1, at_risk: 1, short: 1 };
const coverage = {
  as_of: "2027-03-15", purchasing_available: true, kpis,
  lines: [
    { demandId: 1, number: "DM-000001", item: "SHAFT", item_name: "Shaft", customer: "Acme", quantity: 10, due_date: "2027-03-30", status: "COVERED", covered: [{ source: "STOCK", ref: null, quantity: 4, date: null, risks: [] }, { source: "WORK_ORDER", ref: "WO-000001", quantity: 6, date: "2027-03-25", risks: [] }], covered_quantity: 10, shortfall: 0, available_by: "2027-03-25", reasons: [] },
    { demandId: 2, number: "DM-000002", item: "GEAR", item_name: "Gear", customer: "Beta", quantity: 5, due_date: "2027-03-30", status: "AT_RISK", covered: [{ source: "PURCHASE_ORDER", ref: "PO-000007", quantity: 5, date: "2027-04-05", risks: ["unconfirmed"] }], covered_quantity: 5, shortfall: 0, available_by: "2027-04-05", reasons: ["PO-000007 arrives 2027-04-05, after the due date 2027-03-30", "PO-000007: unconfirmed"] },
    { demandId: 3, number: "DM-000003", item: "BOLT", item_name: "Bolt", customer: "Acme", quantity: 50, due_date: "2027-03-31", status: "SHORT", covered: [], covered_quantity: 0, shortfall: 50, available_by: null, reasons: ["nothing in stock or on order", "no planning parameters"] },
  ],
};
const capacity = {
  bucket: "week", from: "2027-03-15", to: "2027-03-29",
  buckets: [{ start: "2027-03-15", end: "2027-03-22", label: "Week of 2027-03-15" }, { start: "2027-03-22", end: "2027-03-29", label: "Week of 2027-03-22" }],
  centres: [{ node_id: 1, code: "CELL-1", name: "Machining", machines: 2, buckets: [
    { available_minutes: 4800, load_minutes: 5400, scheduled_minutes: 3000, unscheduled_minutes: 1000, demand_minutes: 1400, utilisation_percent: 112.5, overloaded: true, notes: [] },
    { available_minutes: 4800, load_minutes: 1200, scheduled_minutes: 1200, unscheduled_minutes: 0, demand_minutes: 0, utilisation_percent: 25, overloaded: false, notes: [] } ] }],
};

beforeEach(() => {
  vi.clearAllMocks();
  advancedPlanning.coverage.mockResolvedValue(coverage);
  advancedPlanning.capacity.mockResolvedValue(capacity);
  advancedPlanning.peggingForDemand.mockResolvedValue({ demand: { number: "DM-000002" }, orders: [{ number: "PL-000007", level: 0, kind: "BUY", item: "GEAR", quantity: 5, status: "PROPOSED", due_date: "2027-03-30" }, { number: "PL-000008", level: 1, kind: "MAKE", item: "HOUSING", quantity: 10, status: "FIRM", due_date: "2027-03-20" }] });
  advancedPlanning.planRun.mockResolvedValue({ run: { id: 8, name: "Plan", kpis: { orders: 2 } }, orders: [{ number: "PL-000001" }, { number: "PL-000002" }] });
  advancedPlanning.runs.mockResolvedValue({ items: [{ id: 3, name: "Before change", status: "SAVED", kpis: { lines: 3, covered: 2, at_risk: 0, short: 1 } }, { id: 4, name: "After change", status: "SAVED", kpis }] });
  advancedPlanning.createRun.mockResolvedValue({ id: 5, name: "Monday plan", kpis });
  advancedPlanning.compareRuns.mockResolvedValue({ runs: [{ id: 3, name: "Before change", kpis: { lines: 3, covered: 2, at_risk: 0, short: 1 } }, { id: 4, name: "After change", kpis }] });
  advancedPlanning.settings.mockResolvedValue({ horizon_days: 90, bucket: "week" });
});

describe("AdvancedPlanningWorkbenchPage", () => {
  it("shows each demand line's coverage status and why, with the totals", async () => {
    render(<MemoryRouter><AdvancedPlanningWorkbenchPage /></MemoryRouter>);
    const table = await screen.findByRole("table", { name: "Coverage" });
    expect(within(table).getByText("DM-000001")).toBeInTheDocument();
    expect(within(table).getByText("Covered")).toBeInTheDocument();
    expect(within(table).getByText("At risk")).toBeInTheDocument();
    expect(within(table).getByText("Short")).toBeInTheDocument();
    expect(within(table).getByText(/nothing in stock or on order; no planning parameters/)).toBeInTheDocument();
    expect(screen.getByText("3 lines: 1 covered, 1 at risk, 1 short")).toBeInTheDocument();
    expect(within(table).getByText("Stock 4, WO-000001 6")).toBeInTheDocument();
  });

  it("opens a line to show every supply behind it, with dates and risks", async () => {
    render(<MemoryRouter><AdvancedPlanningWorkbenchPage /></MemoryRouter>);
    await userEvent.click(await screen.findByRole("button", { name: "Details DM-000002" }));
    const detail = await screen.findByRole("region", { name: "Supply for DM-000002" });
    expect(within(detail).getByText("PO-000007")).toBeInTheDocument();
    expect(within(detail).getByText("2027-04-05")).toBeInTheDocument();
    expect(within(detail).getByText("unconfirmed")).toBeInTheDocument();
  });

  it("filters the coverage through the server", async () => {
    render(<MemoryRouter><AdvancedPlanningWorkbenchPage /></MemoryRouter>);
    await userEvent.type(await screen.findByLabelText("Item"), "GEAR");
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(advancedPlanning.coverage).toHaveBeenLastCalledWith(expect.stringContaining("item=GEAR")));
  });

  it("flags an overloaded bucket in the capacity view and shows the utilisation", async () => {
    render(<MemoryRouter><AdvancedPlanningWorkbenchPage /></MemoryRouter>);
    const table = await screen.findByRole("table", { name: "Capacity" });
    expect(within(table).getByText("CELL-1 Machining")).toBeInTheDocument();
    const over = within(table).getByText("112.5% overloaded");
    expect(over).toHaveClass("overloaded");
    expect(within(table).getByText("25%")).not.toHaveClass("overloaded");
  });

  it("saves a run and compares two saved runs", async () => {
    render(<MemoryRouter><AdvancedPlanningWorkbenchPage /></MemoryRouter>);
    await userEvent.type(await screen.findByLabelText("Run name"), "Monday plan");
    await userEvent.click(screen.getByRole("button", { name: "Save run" }));
    await waitFor(() => expect(advancedPlanning.createRun).toHaveBeenCalledWith({ name: "Monday plan", scope: {} }));
    expect(await screen.findByText("Run Monday plan saved.")).toBeInTheDocument();
    await userEvent.click(await screen.findByLabelText("Select Before change"));
    await userEvent.click(screen.getByLabelText("Select After change"));
    await userEvent.click(screen.getByRole("button", { name: "Compare selected runs" }));
    await waitFor(() => expect(advancedPlanning.compareRuns).toHaveBeenCalledWith([3, 4]));
    const cmp = await screen.findByRole("table", { name: "Comparison" });
    expect(within(cmp).getByText("Before change")).toBeInTheDocument();
  });

  it("says when purchasing is not available", async () => {
    advancedPlanning.coverage.mockResolvedValue({ ...coverage, purchasing_available: false });
    render(<MemoryRouter><AdvancedPlanningWorkbenchPage /></MemoryRouter>);
    expect(await screen.findByText(/Purchasing is not available/)).toBeInTheDocument();
  });

  it("plans the shortages and points to the planned orders", async () => {
    render(<MemoryRouter><AdvancedPlanningWorkbenchPage /></MemoryRouter>);
    await userEvent.type(await screen.findByLabelText("Item"), "GEAR");
    await userEvent.click(screen.getByRole("button", { name: "Plan shortages" }));
    await waitFor(() => expect(advancedPlanning.planRun).toHaveBeenCalledWith({ scope: { item: "GEAR" } }));
    expect(await screen.findByText("Planned: 2 orders.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Review the planned orders" })).toHaveAttribute("href", "/planning/orders");
  });

  it("lists the planned orders that serve a demand line, at every level", async () => {
    render(<MemoryRouter><AdvancedPlanningWorkbenchPage /></MemoryRouter>);
    await userEvent.click(await screen.findByRole("button", { name: "Details DM-000002" }));
    const detail = await screen.findByRole("region", { name: "Supply for DM-000002" });
    await waitFor(() => expect(advancedPlanning.peggingForDemand).toHaveBeenCalledWith("DM-000002"));
    expect(await within(detail).findByText("PL-000008")).toBeInTheDocument();
    expect(within(detail).getByText("HOUSING")).toBeInTheDocument();
  });
});
