import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({ advancedPlanning: { plannedOrders: vi.fn(), updatePlanned: vi.fn(), cancelPlanned: vi.fn(), releasePlanned: vi.fn(), mergePlanned: vi.fn(), splitPlanned: vi.fn(), peggingForOrder: vi.fn(), mrpRuns: vi.fn(), compareRuns: vi.fn(), checkSchedule: vi.fn() } }));
import { advancedPlanning } from "../api.js";
import AdvancedPlanningOrdersPage from "./AdvancedPlanningOrdersPage.jsx";

const order = (over = {}) => ({ id: 1, number: "PL-000001", kind: "MAKE", item: "SHAFT", item_name: "Shaft", quantity: 100, uom: "EA", start_date: "2027-03-01", due_date: "2027-03-08", priority: 3, status: "PROPOSED", pegging: [{ demand_id: 7, number: "DM-000007", quantity: 60 }, { demand_id: 8, number: "DM-000008", quantity: 40 }], warnings: ["MS-C1 would be overloaded in the week of 2027-03-01 (3030 of 2400 minutes)"], notes: "", released_ref: "", ...over });

beforeEach(() => {
  vi.clearAllMocks();
  advancedPlanning.plannedOrders.mockResolvedValue({ items: [order(), order({ id: 2, number: "PL-000002", kind: "BUY", item: "GEAR", quantity: 20, warnings: [] }), order({ id: 3, number: "PL-000003", status: "RELEASED", released_ref: "WO-000009", warnings: [] })], total: 3, page: 1, page_size: 50 });
  advancedPlanning.updatePlanned.mockResolvedValue(order({ status: "FIRM" }));
  advancedPlanning.cancelPlanned.mockResolvedValue(order({ status: "CANCELLED" }));
  advancedPlanning.releasePlanned.mockResolvedValue({ order: order({ status: "RELEASED" }), created: { kind: "WORK_ORDER", number: "WO-000042" } });
  advancedPlanning.mergePlanned.mockResolvedValue(order({ quantity: 120 }));
  advancedPlanning.peggingForOrder.mockResolvedValue({ order: order(), roots: [{ demand_id: 7, forecast_id: null, number: "DM-000007", quantity: 60, kind: "DEMAND" }, { demand_id: null, forecast_id: 3, number: "Forecast 2027-05-03", quantity: 40, kind: "FORECAST" }], parents: [{ number: "PL-000010", item: "TOP", level: 0 }], children: [{ number: "PL-000011", item: "PART", level: 2, quantity: 60 }] });
  advancedPlanning.mrpRuns.mockResolvedValue({ items: [{ id: 4, name: "Monday", kpis: { orders: 12, make: 5, buy: 7, late_starts: 2, warnings: 3, unplanned: 1, levels: 3 } }, { id: 5, name: "Tuesday", kpis: { orders: 10, make: 4, buy: 6, late_starts: 0, warnings: 1, unplanned: 0, levels: 3 } }] });
  advancedPlanning.compareRuns.mockResolvedValue({ runs: [{ id: 4, name: "Monday", kpis: { orders: 12, make: 5, buy: 7, late_starts: 2, warnings: 3, unplanned: 1, levels: 3 } }, { id: 5, name: "Tuesday", kpis: { orders: 10, make: 4, buy: 6, late_starts: 0, warnings: 1, unplanned: 0, levels: 3 } }] });
  advancedPlanning.checkSchedule.mockResolvedValue({ order: order(), fits: true, start: "2027-03-02T08:00:00.000Z", finish: "2027-03-04T12:00:00.000Z", due_date: "2027-03-08", late_by_days: 0, operations: [{ code: "OP10", start: "2027-03-02T08:00:00.000Z", end: "2027-03-04T12:00:00.000Z", resources: ["CNC-1"] }], notes: [] });
  advancedPlanning.splitPlanned.mockResolvedValue({ original: order({ quantity: 70 }), created: order({ id: 9, number: "PL-000009", quantity: 30 }) });
});

describe("AdvancedPlanningOrdersPage", () => {
  it("lists the orders with their warnings, and shows what a released order became", async () => {
    render(<AdvancedPlanningOrdersPage />);
    const table = await screen.findByRole("table", { name: "Planned orders" });
    expect(within(table).getByText("PL-000001")).toBeInTheDocument();
    expect(within(table).getByText(/would be overloaded in the week of 2027-03-01/)).toBeInTheDocument();
    expect(within(table).getByText("Released as WO-000009")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Release PL-000003" })).not.toBeInTheDocument();
  });

  it("shows which demand lines an order serves", async () => {
    render(<AdvancedPlanningOrdersPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Why PL-000001" }));
    const region = await screen.findByRole("region", { name: "Demand behind PL-000001" });
    expect(within(region).getByText("DM-000007")).toBeInTheDocument();
    expect(within(region).getByText("40")).toBeInTheDocument();
  });

  it("edits an order, showing the server's message when it is refused", async () => {
    advancedPlanning.updatePlanned.mockRejectedValueOnce(new Error("quantity must be a number above zero"));
    render(<AdvancedPlanningOrdersPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Edit PL-000001" }));
    await userEvent.clear(screen.getByLabelText("Quantity"));
    await userEvent.type(screen.getByLabelText("Quantity"), "0");
    await userEvent.click(screen.getByRole("button", { name: "Save order" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("quantity must be a number above zero");
    await userEvent.clear(screen.getByLabelText("Quantity"));
    await userEvent.type(screen.getByLabelText("Quantity"), "120");
    await userEvent.click(screen.getByRole("button", { name: "Save order" }));
    await waitFor(() => expect(advancedPlanning.updatePlanned).toHaveBeenLastCalledWith("PL-000001", { quantity: 120, start_date: "2027-03-01", due_date: "2027-03-08", priority: 3, notes: "" }));
  });

  it("firms, cancels and releases an order", async () => {
    render(<AdvancedPlanningOrdersPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Firm PL-000001" }));
    await waitFor(() => expect(advancedPlanning.updatePlanned).toHaveBeenCalledWith("PL-000001", { status: "FIRM" }));
    await userEvent.click(screen.getByRole("button", { name: "Cancel PL-000002" }));
    await waitFor(() => expect(advancedPlanning.cancelPlanned).toHaveBeenCalledWith("PL-000002"));
    await userEvent.click(screen.getByRole("button", { name: "Release PL-000001" }));
    await waitFor(() => expect(advancedPlanning.releasePlanned).toHaveBeenCalledWith("PL-000001"));
    expect(await screen.findByText("PL-000001 released as WO-000042.")).toBeInTheDocument();
  });

  it("merges two selected orders and splits one", async () => {
    render(<AdvancedPlanningOrdersPage />);
    const merge = await screen.findByRole("button", { name: "Merge selected" });
    expect(merge).toBeDisabled();
    await userEvent.click(screen.getByLabelText("Select PL-000001"));
    await userEvent.click(screen.getByLabelText("Select PL-000002"));
    await userEvent.click(merge);
    await waitFor(() => expect(advancedPlanning.mergePlanned).toHaveBeenCalledWith(["PL-000001", "PL-000002"]));
    await userEvent.click(await screen.findByRole("button", { name: "Split PL-000001" }));
    await userEvent.type(screen.getByLabelText("Quantity to split off"), "30");
    await userEvent.click(screen.getByRole("button", { name: "Split" }));
    await waitFor(() => expect(advancedPlanning.splitPlanned).toHaveBeenCalledWith("PL-000001", 30));
    expect(await screen.findByText("Split: PL-000009 takes 30.")).toBeInTheDocument();
  });

  it("filters through the server", async () => {
    render(<AdvancedPlanningOrdersPage />);
    await userEvent.selectOptions(await screen.findByLabelText("Kind"), "MAKE");
    await userEvent.click(screen.getByRole("button", { name: "Filter" }));
    await waitFor(() => expect(advancedPlanning.plannedOrders).toHaveBeenLastCalledWith(expect.stringContaining("kind=MAKE")));
  });

  it("pages through a long list, and a filter applies only when asked for", async () => {
    advancedPlanning.plannedOrders.mockResolvedValue({ items: [order()], total: 120, page: 1, page_size: 50 });
    render(<AdvancedPlanningOrdersPage />);
    expect(await screen.findByText("Page 1 of 3")).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText("Kind"), "BUY");
    await userEvent.click(screen.getByRole("button", { name: "Next page" }));
    await waitFor(() => expect(advancedPlanning.plannedOrders).toHaveBeenLastCalledWith("?page=2"));
  });

  it("clears the selection after a merge or a cancel", async () => {
    render(<AdvancedPlanningOrdersPage />);
    await userEvent.click(await screen.findByLabelText("Select PL-000001"));
    await userEvent.click(screen.getByLabelText("Select PL-000002"));
    await userEvent.click(screen.getByRole("button", { name: "Cancel PL-000001" }));
    await waitFor(() => expect(advancedPlanning.cancelPlanned).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByRole("button", { name: "Merge selected" })).toBeDisabled());
  });

  it("shows the level of each order and, for forecast, where it came from", async () => {
    advancedPlanning.plannedOrders.mockResolvedValue({ items: [order({ level: 2, pegging: [{ demand_id: 7, forecast_id: null, number: "DM-000007", quantity: 60, kind: "DEMAND" }, { demand_id: null, forecast_id: 3, number: "Forecast 2027-05-03", quantity: 40, kind: "FORECAST" }] })], total: 1, page: 1, page_size: 50 });
    render(<AdvancedPlanningOrdersPage />);
    const table = await screen.findByRole("table", { name: "Planned orders" });
    expect(within(table).getByText("Level")).toBeInTheDocument();
    expect(within(table).getByText("2")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Why PL-000001" }));
    const region = await screen.findByRole("region", { name: "Demand behind PL-000001" });
    expect(within(region).getByText("Forecast 2027-05-03")).toBeInTheDocument();
    expect(within(region).getAllByText("Forecast").length).toBeGreaterThan(0);
  });

  it("shows the orders above and below an order", async () => {
    render(<AdvancedPlanningOrdersPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Pegging PL-000001" }));
    const region = await screen.findByRole("region", { name: "Pegging of PL-000001" });
    expect(advancedPlanning.peggingForOrder).toHaveBeenCalledWith("PL-000001");
    expect(within(region).getByText("PL-000010")).toBeInTheDocument();
    expect(within(region).getByText("PL-000011")).toBeInTheDocument();
  });

  it("lists planning runs with their KPIs and compares two", async () => {
    render(<AdvancedPlanningOrdersPage />);
    const runs = await screen.findByRole("region", { name: "Planning runs" });
    expect(within(runs).getByText("Monday")).toBeInTheDocument();
    await userEvent.click(within(runs).getByLabelText("Select run Monday"));
    await userEvent.click(within(runs).getByLabelText("Select run Tuesday"));
    await userEvent.click(within(runs).getByRole("button", { name: "Compare runs" }));
    await waitFor(() => expect(advancedPlanning.compareRuns).toHaveBeenCalledWith([4, 5]));
    const table = await screen.findByRole("table", { name: "Run comparison" });
    expect(within(table).getByText("Late starts")).toBeInTheDocument();
    expect(within(table).getByText("12")).toBeInTheDocument();
  });

  it("refreshes the list of planning runs after an action", async () => {
    render(<AdvancedPlanningOrdersPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Firm PL-000001" }));
    await waitFor(() => expect(advancedPlanning.mrpRuns.mock.calls.length).toBeGreaterThan(1));
  });

  it("checks a make order against the machines and says whether it fits", async () => {
    render(<AdvancedPlanningOrdersPage />);
    expect(screen.queryByRole("button", { name: "Check schedule PL-000002" })).not.toBeInTheDocument();
    await userEvent.click(await screen.findByRole("button", { name: "Check schedule PL-000001" }));
    const region = await screen.findByRole("region", { name: "Schedule check for PL-000001" });
    expect(advancedPlanning.checkSchedule).toHaveBeenCalledWith("PL-000001");
    expect(within(region).getByText(/Fits: it would finish 2027-03-04, before the due date 2027-03-08/)).toBeInTheDocument();
    expect(within(region).getByText("CNC-1")).toBeInTheDocument();
  });

  it("says how late an order would be and why it cannot be placed", async () => {
    advancedPlanning.checkSchedule.mockResolvedValueOnce({ order: order(), fits: false, start: "2027-04-20T08:00:00.000Z", finish: "2027-04-22T12:00:00.000Z", due_date: "2027-03-08", late_by_days: 45, operations: [], notes: [] });
    render(<AdvancedPlanningOrdersPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Check schedule PL-000001" }));
    expect(await screen.findByText(/Does not fit: it would finish 2027-04-22, 45 days after the due date 2027-03-08/)).toBeInTheDocument();
    advancedPlanning.checkSchedule.mockResolvedValueOnce({ order: order(), fits: false, start: null, finish: null, due_date: "2027-03-08", late_by_days: 0, operations: [], notes: ["OP10: no machine can do this"] });
    await userEvent.click(screen.getByRole("button", { name: "Check schedule PL-000001" }));
    expect(await screen.findByText("OP10: no machine can do this")).toBeInTheDocument();
  });

  it("says plainly when an order could only be partly placed, and clears the check when the order changes", async () => {
    advancedPlanning.checkSchedule.mockResolvedValueOnce({ order: order(), fits: false, start: "2027-04-20T08:00:00.000Z", finish: null, due_date: null, late_by_days: 0, operations: [], notes: ["OP20: no free time in the horizon"] });
    render(<AdvancedPlanningOrdersPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Check schedule PL-000001" }));
    expect(await screen.findByText("Does not fit: it cannot be placed on the machines.")).toBeInTheDocument();
    expect(screen.getByText("OP20: no free time in the horizon")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Cancel PL-000002" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Schedule check for PL-000001" })).not.toBeInTheDocument());
  });

  it("shows the variant of an order", async () => {
    advancedPlanning.plannedOrders.mockResolvedValue({ items: [order({ variant: "EU" })], total: 1, page: 1, page_size: 50 });
    render(<AdvancedPlanningOrdersPage />);
    const table = await screen.findByRole("table", { name: "Planned orders" });
    expect(within(table).getByText("Variant")).toBeInTheDocument();
    expect(within(table).getByText("EU")).toBeInTheDocument();
  });
});
