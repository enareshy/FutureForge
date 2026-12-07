import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({ advancedPlanning: { params: vi.fn(), paramsFor: vi.fn(), saveParams: vi.fn(), coproducts: vi.fn(), saveCoproducts: vi.fn(), settings: vi.fn(), saveSettings: vi.fn() } }));
import { advancedPlanning } from "../api.js";
import AdvancedPlanningSettingsPage from "./AdvancedPlanningSettingsPage.jsx";

const p = (over = {}) => ({ item: "GEAR", item_name: "Gear", configured: true, supply: "MAKE", make_plan_code: "PP-GEAR", preferred_vendor: "", lead_time_days: 5, min_lot: 10, lot_multiple: 5, safety_stock: 20, yield_percent: 95, ...over });

beforeEach(() => {
  vi.clearAllMocks();
  advancedPlanning.params.mockImplementation(async (qs) => (String(qs).includes("missing=true") ? { items: [{ item: "NEW-1", item_name: "Brand new", configured: false, open_demand: 4 }], total: 1 } : { items: [p()], total: 1 }));
  advancedPlanning.saveParams.mockResolvedValue(p({ lead_time_days: 9 }));
  advancedPlanning.coproducts.mockResolvedValue({ item: "GEAR", items: [{ item: "GEAR-B", item_name: "Offcut", quantity: 0.5, kind: "CO" }] });
  advancedPlanning.saveCoproducts.mockResolvedValue({ item: "GEAR", items: [] });
  advancedPlanning.settings.mockResolvedValue({ horizon_days: 90, bucket: "week", number_prefix: "DM", number_digits: 6, count_requisitions: false, forecast_version: "", forecast_fence_days: 14, multi_level: true, include_forecast: true });
  advancedPlanning.saveSettings.mockResolvedValue({ horizon_days: 60, bucket: "day", number_prefix: "PLN", number_digits: 5, count_requisitions: true });
});

describe("AdvancedPlanningSettingsPage", () => {
  it("lists item parameters and saves a change, showing the server's message when refused", async () => {
    advancedPlanning.saveParams.mockRejectedValueOnce(new Error("make_plan_code NO is not a process plan"));
    render(<AdvancedPlanningSettingsPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Edit GEAR" }));
    expect(screen.getByLabelText("Make route (plan code)")).toHaveValue("PP-GEAR");
    await userEvent.clear(screen.getByLabelText("Lead time (days)"));
    await userEvent.type(screen.getByLabelText("Lead time (days)"), "9");
    await userEvent.click(screen.getByRole("button", { name: "Save parameters" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("make_plan_code NO is not a process plan");
    await userEvent.click(screen.getByRole("button", { name: "Save parameters" }));
    await waitFor(() => expect(advancedPlanning.saveParams).toHaveBeenLastCalledWith("GEAR", expect.objectContaining({ supply: "MAKE", make_plan_code: "PP-GEAR", lead_time_days: 9, min_lot: 10, lot_multiple: 5, safety_stock: 20, yield_percent: 95 })));
    expect(await screen.findByText("Parameters for GEAR saved.")).toBeInTheDocument();
  });

  it("lists the items that have demand but no parameters", async () => {
    render(<AdvancedPlanningSettingsPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Items missing parameters" }));
    expect(await screen.findByText("NEW-1")).toBeInTheDocument();
    expect(screen.getByText("4 on order from customers")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Edit NEW-1" }));
    expect(screen.getByLabelText("Item")).toHaveValue("NEW-1");
  });

  it("saves the planning settings", async () => {
    render(<AdvancedPlanningSettingsPage />);
    const horizon = await screen.findByLabelText("Horizon (days)");
    await userEvent.clear(horizon);
    await userEvent.type(horizon, "60");
    await userEvent.selectOptions(screen.getByLabelText("Time bucket"), "day");
    await userEvent.clear(screen.getByLabelText("Demand number prefix"));
    await userEvent.type(screen.getByLabelText("Demand number prefix"), "PLN");
    await userEvent.click(screen.getByLabelText("Count approved requisitions as supply"));
    await userEvent.click(screen.getByRole("button", { name: "Save settings" }));
    await waitFor(() => expect(advancedPlanning.saveSettings).toHaveBeenCalledWith({ horizon_days: 60, bucket: "day", number_prefix: "PLN", number_digits: 6, count_requisitions: true, forecast_version: "", forecast_fence_days: 14, multi_level: true, include_forecast: true }));
    expect(await screen.findByText("Planning settings saved.")).toBeInTheDocument();
  });

  it("offers Stock as a supply and can clear the vendor and the route", async () => {
    advancedPlanning.params.mockResolvedValue({ items: [p({ supply: "STOCK", preferred_vendor: "V-1", make_plan_code: "PP-GEAR" })], total: 1 });
    render(<AdvancedPlanningSettingsPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Edit GEAR" }));
    expect(screen.getByLabelText("Supply")).toHaveValue("STOCK");
    await userEvent.clear(screen.getByLabelText("Preferred vendor"));
    await userEvent.clear(screen.getByLabelText("Make route (plan code)"));
    await userEvent.click(screen.getByRole("button", { name: "Save parameters" }));
    await waitFor(() => expect(advancedPlanning.saveParams).toHaveBeenCalledWith("GEAR", expect.objectContaining({ supply: "STOCK", preferred_vendor: "", make_plan_code: "" })));
  });

  it("marks a made item as a phantom assembly", async () => {
    render(<AdvancedPlanningSettingsPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Edit GEAR" }));
    await userEvent.click(screen.getByLabelText(/Phantom assembly/));
    await userEvent.click(screen.getByRole("button", { name: "Save parameters" }));
    await waitFor(() => expect(advancedPlanning.saveParams).toHaveBeenLastCalledWith("GEAR", expect.objectContaining({ supply: "MAKE", phantom: true })));
  });

  it("saves the forecast and multi-level settings", async () => {
    render(<AdvancedPlanningSettingsPage />);
    await userEvent.type(await screen.findByLabelText("Active forecast version"), "2027 plan");
    await userEvent.clear(screen.getByLabelText("Forecast time fence (days)"));
    await userEvent.type(screen.getByLabelText("Forecast time fence (days)"), "30");
    await userEvent.click(screen.getByLabelText("Plan through bills of materials (multi-level)"));
    await userEvent.click(screen.getByLabelText("Include forecast in planning runs"));
    await userEvent.click(screen.getByRole("button", { name: "Save settings" }));
    await waitFor(() => expect(advancedPlanning.saveSettings).toHaveBeenCalledWith(expect.objectContaining({ forecast_version: "2027 plan", forecast_fence_days: 30, multi_level: false, include_forecast: false })));
  });

  it("shows and saves the co-products of a made item", async () => {
    render(<AdvancedPlanningSettingsPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Edit GEAR" }));
    expect(await screen.findByDisplayValue("GEAR-B")).toBeInTheDocument();
    await userEvent.clear(screen.getByLabelText("Co-product 1 quantity per unit"));
    await userEvent.type(screen.getByLabelText("Co-product 1 quantity per unit"), "0.75");
    await userEvent.click(screen.getByRole("button", { name: "Add a co-product" }));
    await userEvent.type(screen.getByLabelText("Co-product 2 item"), "GEAR-C");
    await userEvent.type(screen.getByLabelText("Co-product 2 quantity per unit"), "2");
    await userEvent.selectOptions(screen.getByLabelText("Co-product 2 kind"), "BY");
    await userEvent.click(screen.getByRole("button", { name: "Save co-products" }));
    await waitFor(() => expect(advancedPlanning.saveCoproducts).toHaveBeenCalledWith("GEAR", { items: [{ item: "GEAR-B", quantity: 0.75, kind: "CO" }, { item: "GEAR-C", quantity: 2, kind: "BY" }] }));
    expect(await screen.findByText("Co-products of GEAR saved.")).toBeInTheDocument();
  });

  it("offers co-products only for an item that is made", async () => {
    advancedPlanning.params.mockResolvedValue({ items: [p({ supply: "BUY", make_plan_code: "" })], total: 1 });
    render(<AdvancedPlanningSettingsPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Edit GEAR" }));
    expect(screen.queryByRole("button", { name: "Add a co-product" })).not.toBeInTheDocument();
  });
});
