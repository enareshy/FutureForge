import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({ advancedPlanning: { plannedOrders: vi.fn(), updatePlanned: vi.fn(), cancelPlanned: vi.fn(), releasePlanned: vi.fn(), mergePlanned: vi.fn(), splitPlanned: vi.fn() } }));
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
});
