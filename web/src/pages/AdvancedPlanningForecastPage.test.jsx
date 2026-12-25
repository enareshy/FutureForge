import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({ advancedPlanning: { forecast: vi.fn(), saveForecast: vi.fn(), deleteForecast: vi.fn(), forecastVersions: vi.fn(), importForecast: vi.fn() } }));
import { advancedPlanning } from "../api.js";
import AdvancedPlanningForecastPage from "./AdvancedPlanningForecastPage.jsx";

const line = (over = {}) => ({ id: 1, version: "V1", item: "FC-A", item_name: "Part A", period_start: "2027-03-01", quantity: 40, notes: "", ...over });

beforeEach(() => {
  vi.clearAllMocks();
  advancedPlanning.forecastVersions.mockResolvedValue([{ version: "V1", lines: 2, first_period: "2027-03-01", last_period: "2027-03-08" }, { version: "V2", lines: 1, first_period: "2027-06-07", last_period: "2027-06-07" }]);
  advancedPlanning.forecast.mockResolvedValue({ items: [line(), line({ id: 2, item: "FC-B", period_start: "2027-03-08", quantity: 15 })], total: 2, page: 1, page_size: 50 });
  advancedPlanning.saveForecast.mockResolvedValue(line({ change: "created" }));
  advancedPlanning.deleteForecast.mockResolvedValue(line());
});

describe("AdvancedPlanningForecastPage", () => {
  it("lists the lines of a version and reloads when another version is chosen", async () => {
    render(<AdvancedPlanningForecastPage />);
    expect(await screen.findByText("FC-B")).toBeInTheDocument();
    expect(advancedPlanning.forecast).toHaveBeenLastCalledWith("?version=V1");
    await userEvent.selectOptions(screen.getByLabelText("Version"), "V2");
    await waitFor(() => expect(advancedPlanning.forecast).toHaveBeenLastCalledWith("?version=V2"));
  });

  it("saves a line, and shows the server's message when it is refused", async () => {
    advancedPlanning.saveForecast.mockRejectedValueOnce(new Error("item NOPE is not one of the customer's items"));
    render(<AdvancedPlanningForecastPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Add a line" }));
    await userEvent.type(await screen.findByLabelText("Item"), "NOPE");
    await userEvent.type(screen.getByLabelText("Period"), "2027-03-15");
    await userEvent.type(screen.getByLabelText("Quantity"), "25");
    await userEvent.click(screen.getByRole("button", { name: "Save forecast line" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("item NOPE is not one of the customer's items");
    await userEvent.clear(screen.getByLabelText("Item"));
    await userEvent.type(screen.getByLabelText("Item"), "FC-A");
    await userEvent.click(screen.getByRole("button", { name: "Save forecast line" }));
    await waitFor(() => expect(advancedPlanning.saveForecast).toHaveBeenLastCalledWith({ version: "V1", item: "FC-A", period: "2027-03-15", quantity: 25 }));
    expect(await screen.findByText("Forecast line saved.")).toBeInTheDocument();
  });

  it("edits a line by loading it into the form, and deletes one", async () => {
    render(<AdvancedPlanningForecastPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Edit FC-A 2027-03-01" }));
    expect(screen.getByLabelText("Item")).toHaveValue("FC-A");
    await userEvent.clear(screen.getByLabelText("Quantity"));
    await userEvent.type(screen.getByLabelText("Quantity"), "55");
    await userEvent.click(screen.getByRole("button", { name: "Save forecast line" }));
    await waitFor(() => expect(advancedPlanning.saveForecast).toHaveBeenCalledWith({ version: "V1", item: "FC-A", period: "2027-03-01", quantity: 55 }));
    await userEvent.click(screen.getByRole("button", { name: "Delete FC-B 2027-03-08" }));
    await waitFor(() => expect(advancedPlanning.deleteForecast).toHaveBeenCalledWith(2));
  });

  it("imports a file: a dry run reports each row, Import saves, and refused rows show their reason", async () => {
    const result = (dry) => ({ dry_run: dry, total: 2, created: 1, updated: 0, unchanged: 0, failed: 1, rows: [{ row: 2, status: "created" }, { row: 3, status: "failed", message: "item NOPE is not one of the customer's items" }] });
    advancedPlanning.importForecast.mockImplementation(async (body) => result(body.dry_run));
    render(<AdvancedPlanningForecastPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Import from a file" }));
    await userEvent.upload(await screen.findByLabelText("Forecast file"), new File(["item,period,qty\nFC-A,2027-03-01,5"], "fc.csv", { type: "text/csv" }));
    await userEvent.click(screen.getByRole("button", { name: "Dry run" }));
    await waitFor(() => expect(advancedPlanning.importForecast).toHaveBeenCalledWith({ format: "csv", text: "item,period,qty\nFC-A,2027-03-01,5", version: "V1", dry_run: true }));
    const table = await screen.findByRole("table", { name: "Import result" });
    expect(within(table).getByText("item NOPE is not one of the customer's items")).toBeInTheDocument();
    expect(screen.getByText(/Dry run: 1 would be created, 0 updated, 0 unchanged, 1 refused/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Import" }));
    await waitFor(() => expect(advancedPlanning.importForecast).toHaveBeenLastCalledWith({ format: "csv", text: "item,period,qty\nFC-A,2027-03-01,5", version: "V1", dry_run: false }));
    expect(await screen.findByText(/Imported: 1 created, 0 updated, 0 unchanged, 1 refused/)).toBeInTheDocument();
  });

  it("asks for a file before importing", async () => {
    render(<AdvancedPlanningForecastPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Import from a file" }));
    await userEvent.click(await screen.findByRole("button", { name: "Dry run" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Choose a file first");
    expect(advancedPlanning.importForecast).not.toHaveBeenCalled();
  });

  it("says when the version has more lines than the page shows", async () => {
    advancedPlanning.forecast.mockResolvedValue({ items: [line()], total: 120, page: 1, page_size: 50 });
    render(<AdvancedPlanningForecastPage />);
    expect(await screen.findByText("Showing the first 50 of 120 lines. Filter by item to see the rest.")).toBeInTheDocument();
  });

  it("takes a variant with a forecast line", async () => {
    render(<AdvancedPlanningForecastPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Add a line" }));
    await userEvent.type(await screen.findByLabelText("Item"), "FC-A");
    await userEvent.type(screen.getByLabelText("Period"), "2027-03-15");
    await userEvent.type(screen.getByLabelText("Quantity"), "25");
    await userEvent.type(screen.getByLabelText("Variant"), "EU");
    await userEvent.click(screen.getByRole("button", { name: "Save forecast line" }));
    await waitFor(() => expect(advancedPlanning.saveForecast).toHaveBeenLastCalledWith({ version: "V1", item: "FC-A", period: "2027-03-15", quantity: 25, variant: "EU" }));
  });
});
