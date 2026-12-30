import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({ advancedPlanning: { demandList: vi.fn(), createDemand: vi.fn(), updateDemand: vi.fn(), cancelDemand: vi.fn(), importDemand: vi.fn() }, projects: { list: vi.fn() } }));
import { advancedPlanning, projects } from "../api.js";
import AdvancedPlanningDemandPage from "./AdvancedPlanningDemandPage.jsx";

const row = (over = {}) => ({ id: 1, number: "DM-000001", item: "SHAFT", item_name: "Shaft", customer: "Acme", quantity: 10, uom: "EA", due_date: "2027-04-01", priority: 3, status: "OPEN", source: "MANUAL", external_ref: "SO-1", line_ref: "1", notes: "", ...over });

beforeEach(() => {
  vi.clearAllMocks();
  advancedPlanning.demandList.mockResolvedValue({ items: [row()], total: 1, page: 1, page_size: 50 });
  advancedPlanning.createDemand.mockResolvedValue(row({ id: 2, number: "DM-000002" }));
  advancedPlanning.updateDemand.mockResolvedValue(row({ quantity: 25 }));
  advancedPlanning.cancelDemand.mockResolvedValue(row({ status: "CANCELLED" }));
  projects.list.mockResolvedValue({ items: [{ id: 3, number: "PRJ-000003", name: "Riverside pumps", customer: "Riverside Water", status: "WON" }] });
});

describe("AdvancedPlanningDemandPage", () => {
  it("adds a customer order in its project, and the list shows each order's project", async () => {
    advancedPlanning.demandList.mockResolvedValue({ items: [row({ project: { id: 3, number: "PRJ-000003", name: "Riverside pumps" } })], total: 1, page: 1, page_size: 50 });
    render(<AdvancedPlanningDemandPage />);
    expect(await screen.findByText("PRJ-000003")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Add demand" }));
    await userEvent.type(await screen.findByLabelText("Item"), "SHAFT");
    await userEvent.type(screen.getByLabelText("Quantity"), "5");
    await userEvent.type(screen.getByLabelText("Due date"), "2027-05-01");
    await screen.findByRole("option", { name: /PRJ-000003/ });
    await userEvent.selectOptions(screen.getByLabelText("Project"), "3");
    await userEvent.click(screen.getByRole("button", { name: "Save demand" }));
    await waitFor(() => expect(advancedPlanning.createDemand).toHaveBeenCalledWith(expect.objectContaining({ item: "SHAFT", project_id: 3 })));
  });

  it("lists demand and filters by customer through the server", async () => {
    render(<AdvancedPlanningDemandPage />);
    expect(await screen.findByText("DM-000001")).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Customer"), "acme");
    await userEvent.click(screen.getByRole("button", { name: "Filter" }));
    await waitFor(() => expect(advancedPlanning.demandList).toHaveBeenLastCalledWith(expect.stringContaining("customer=acme")));
  });

  it("adds a line, and shows the server's message when it is refused", async () => {
    advancedPlanning.createDemand.mockRejectedValueOnce(new Error("item NOPE is not one of the customer's items"));
    render(<AdvancedPlanningDemandPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Add demand" }));
    await userEvent.type(await screen.findByLabelText("Item"), "NOPE");
    await userEvent.type(screen.getByLabelText("Quantity"), "5");
    await userEvent.type(screen.getByLabelText("Due date"), "2027-05-01");
    await userEvent.click(screen.getByRole("button", { name: "Save demand" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("item NOPE is not one of the customer's items");
    await userEvent.clear(screen.getByLabelText("Item"));
    await userEvent.type(screen.getByLabelText("Item"), "SHAFT");
    await userEvent.click(screen.getByRole("button", { name: "Save demand" }));
    await waitFor(() => expect(advancedPlanning.createDemand).toHaveBeenLastCalledWith({ item: "SHAFT", quantity: 5, due_date: "2027-05-01", priority: 3 }));
    expect(await screen.findByText("Demand DM-000002 saved.")).toBeInTheDocument();
  });

  it("edits a line and cancels one", async () => {
    render(<AdvancedPlanningDemandPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Edit DM-000001" }));
    expect(screen.getByLabelText("Item")).toHaveValue("SHAFT");
    await userEvent.clear(screen.getByLabelText("Quantity"));
    await userEvent.type(screen.getByLabelText("Quantity"), "25");
    await userEvent.click(screen.getByRole("button", { name: "Save demand" }));
    await waitFor(() => expect(advancedPlanning.updateDemand).toHaveBeenCalledWith("DM-000001", expect.objectContaining({ quantity: 25, item: "SHAFT" })));
    // it asks first: a "no" cancels nothing, a "yes" cancels
    const ask = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    try {
      await userEvent.click(screen.getByRole("button", { name: "Cancel DM-000001" }));
      expect(advancedPlanning.cancelDemand).not.toHaveBeenCalled();
      await userEvent.click(screen.getByRole("button", { name: "Cancel DM-000001" }));
      await waitFor(() => expect(advancedPlanning.cancelDemand).toHaveBeenCalledWith("DM-000001"));
      expect(ask).toHaveBeenCalledTimes(2);
    } finally {
      ask.mockRestore();
    }
  });

  it("imports a file: a dry run shows what would happen, Import saves, and refused rows are listed with their reason", async () => {
    const result = (dry) => ({ dry_run: dry, total: 3, created: 1, updated: 0, unchanged: 1, failed: 1, rows: [{ row: 2, status: "created", number: dry ? undefined : "DM-000009" }, { row: 3, status: "unchanged", number: "DM-000001" }, { row: 4, status: "failed", message: "quantity must be a number above zero" }] });
    advancedPlanning.importDemand.mockImplementation(async (body) => result(body.dry_run));
    render(<AdvancedPlanningDemandPage />);
    const file = new File(["item,qty,due_date\nSHAFT,5,2027-05-01"], "orders.csv", { type: "text/csv" });
    await userEvent.click(await screen.findByRole("button", { name: "Import from a file" }));
    await userEvent.upload(await screen.findByLabelText("Demand file"), file);
    await userEvent.click(screen.getByRole("button", { name: "Dry run" }));
    await waitFor(() => expect(advancedPlanning.importDemand).toHaveBeenCalledWith({ format: "csv", text: "item,qty,due_date\nSHAFT,5,2027-05-01", dry_run: true }));
    const table = await screen.findByRole("table", { name: "Import result" });
    expect(within(table).getByText("quantity must be a number above zero")).toBeInTheDocument();
    expect(screen.getByText(/Dry run: 1 would be created, 0 updated, 1 unchanged, 1 refused/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Import" }));
    await waitFor(() => expect(advancedPlanning.importDemand).toHaveBeenLastCalledWith({ format: "csv", text: "item,qty,due_date\nSHAFT,5,2027-05-01", dry_run: false }));
    expect(await screen.findByText(/Imported: 1 created, 0 updated, 1 unchanged, 1 refused/)).toBeInTheDocument();
    expect(advancedPlanning.demandList.mock.calls.length).toBeGreaterThan(1);
  });

  it("asks for a file before importing", async () => {
    render(<AdvancedPlanningDemandPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Import from a file" }));
    await userEvent.click(await screen.findByRole("button", { name: "Dry run" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Choose a file first");
    expect(advancedPlanning.importDemand).not.toHaveBeenCalled();
  });

  it("pages through a long list and filters by every status", async () => {
    advancedPlanning.demandList.mockResolvedValue({ items: [row()], total: 120, page: 1, page_size: 50 });
    render(<AdvancedPlanningDemandPage />);
    expect(await screen.findByText("Page 1 of 3")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Next page" }));
    await waitFor(() => expect(advancedPlanning.demandList).toHaveBeenLastCalledWith(expect.stringContaining("page=2")));
    expect(screen.getByRole("option", { name: "Planned" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Done" })).toBeInTheDocument();
  });

  it("takes a product variant with a line and shows it in the list", async () => {
    advancedPlanning.demandList.mockResolvedValue({ items: [row({ variant: "EU" })], total: 1, page: 1, page_size: 50 });
    render(<AdvancedPlanningDemandPage />);
    expect(await screen.findByText("EU")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Add demand" }));
    await userEvent.type(screen.getByLabelText("Item"), "SHAFT");
    await userEvent.type(screen.getByLabelText("Quantity"), "5");
    await userEvent.type(screen.getByLabelText("Due date"), "2027-05-01");
    await userEvent.type(screen.getByLabelText("Variant"), "US");
    await userEvent.click(screen.getByRole("button", { name: "Save demand" }));
    await waitFor(() => expect(advancedPlanning.createDemand).toHaveBeenLastCalledWith({ item: "SHAFT", quantity: 5, due_date: "2027-05-01", priority: 3, variant: "US" }));
  });
});
