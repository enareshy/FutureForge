import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  procurement: {
    inspections: vi.fn(), decideInspection: vi.fn(), receivingReview: vi.fn(), reviewReceipt: vi.fn(), returns: vi.fn(), createReturn: vi.fn(), shipReturn: vi.fn(), closeReturn: vi.fn(), cancelReturn: vi.fn(),
    inspectionPlans: vi.fn(), savePlan: vi.fn(), deletePlan: vi.fn(), tolerances: vi.fn(), saveTolerance: vi.fn(), deleteTolerance: vi.fn(), updateSettings: vi.fn(),
  },
}));

import { procurement } from "../api.js";
import ProcurementReceivingPage from "./ProcurementReceivingPage.jsx";

const inspection = (extra = {}) => ({ id: 7, order: "PO-000001", vendor: "V1", item: "SHAFT-1", lot_number: "E-1", quantity: 100, sample_size: 20, certificate_ref: "", warnings: ["SHAFT-1 needs a certificate of conformance and none was given"], characteristics: [{ name: "Diameter", spec: "20.00 +/- 0.02" }], ...extra });

beforeEach(() => {
  vi.clearAllMocks();
  procurement.inspections.mockResolvedValue({ items: [inspection()] });
  procurement.receivingReview.mockResolvedValue({ over: [{ receipt_id: 3, order: "PO-000002", vendor: "V1", item: "BRG-1", quantity: 13, note: "13 received against 10 ordered: 30% over, the limit is 10% (customer default)" }], under: [{ order: "PO-000003", vendor: "V2", line_no: 1, item: "NUT-1", ordered: 10, received: 8, short_percent: 20, limit_percent: 5 }] });
  procurement.returns.mockResolvedValue({ items: [{ id: 1, number: "RTV-000001", order: "PO-000001", vendor: "V1", status: "DRAFT", expectation: "REPLACEMENT", lines: [{ quantity: 50, item: "SHAFT-1", lot_number: "E-2" }] }] });
  procurement.inspectionPlans.mockResolvedValue({ items: [{ id: 1, item_number: "SHAFT-1", vendor: null, sample_percent: 20, certificate_required: true, characteristics: [{ name: "Diameter" }] }] });
  procurement.tolerances.mockResolvedValue({ defaults: { over_percent: 10, under_percent: 0 }, items: [{ id: 4, item: "BRG-1", vendor: null, over_percent: 50, under_percent: 0 }] });
  for (const fn of ["reviewReceipt", "shipReturn", "closeReturn", "cancelReturn", "savePlan", "deletePlan", "saveTolerance", "deleteTolerance", "updateSettings", "createReturn"]) procurement[fn].mockResolvedValue({});
});

describe("ProcurementReceivingPage", () => {
  it("lists what waits for inspection, with its warnings and characteristics, and sends the decision with the results", async () => {
    procurement.decideInspection.mockResolvedValue({ id: 7, status: "REJECTED", quality_issue_ref: "QI-1", decision_warnings: [], suggest_return: true });
    render(<MemoryRouter><ProcurementReceivingPage /></MemoryRouter>);
    await userEvent.click(await screen.findByRole("button", { name: "Inspect E-1" }));
    expect(screen.getByText(/needs a certificate of conformance/)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Result for Diameter"), "20.06");
    await userEvent.selectOptions(screen.getByLabelText("Decision"), "REJECT");
    await userEvent.type(screen.getByLabelText("Reason (needed to reject or accept with a deviation)"), "Out of tolerance");
    await userEvent.click(screen.getByRole("button", { name: "Record decision" }));
    await waitFor(() => expect(procurement.decideInspection).toHaveBeenCalledWith(7, { decision: "REJECT", reason: "Out of tolerance", severity: "MEDIUM", results: [{ name: "Diameter", value: "20.06" }] }));
    expect(await screen.findByText(/Quality record QI-1 raised/)).toBeInTheDocument();
    expect(screen.getByText(/You can now return the goods to the vendor/)).toBeInTheDocument();
  });

  it("shows receipts outside the limit and orders closed short, and marks a receipt reviewed with a note", async () => {
    render(<MemoryRouter><ProcurementReceivingPage /></MemoryRouter>);
    await userEvent.click(await screen.findByRole("tab", { name: "Needs review" }));
    expect(await screen.findByText(/30% over, the limit is 10%/)).toBeInTheDocument();
    expect(screen.getByLabelText("Closed short")).toHaveTextContent("20% (limit 5%)");
    await userEvent.type(screen.getByLabelText("Review note for receipt 3"), "Full pallet, keep it");
    await userEvent.click(screen.getByRole("button", { name: "Mark reviewed" }));
    await waitFor(() => expect(procurement.reviewReceipt).toHaveBeenCalledWith(3, { note: "Full pallet, keep it" }));
  });

  it("drafts a return and ships it, and closes a shipped one with its outcome", async () => {
    procurement.createReturn.mockResolvedValue({ warnings: [] });
    render(<MemoryRouter><ProcurementReceivingPage /></MemoryRouter>);
    await userEvent.click(await screen.findByRole("tab", { name: "Returns" }));
    await userEvent.type(await screen.findByLabelText("Order"), "PO-000001");
    await userEvent.type(screen.getByLabelText("Lot"), "E-2");
    await userEvent.type(screen.getByLabelText("Quantity to return"), "50");
    await userEvent.type(screen.getByLabelText("Taken from location"), "STORES");
    await userEvent.type(screen.getByLabelText("Why they go back"), "Out of tolerance");
    await userEvent.selectOptions(screen.getByLabelText("What is expected"), "REPLACEMENT");
    await userEvent.click(screen.getByRole("button", { name: "Draft the return" }));
    await waitFor(() => expect(procurement.createReturn).toHaveBeenCalledWith({ order: "PO-000001", reason: "Out of tolerance", expectation: "REPLACEMENT", lines: [{ line: 1, lot_number: "E-2", quantity: 50, location: "STORES" }] }));
    await userEvent.click(screen.getByRole("button", { name: "Ship RTV-000001" }));
    await waitFor(() => expect(procurement.shipReturn).toHaveBeenCalledWith("RTV-000001"));
    procurement.returns.mockResolvedValue({ items: [{ id: 1, number: "RTV-000001", order: "PO-000001", vendor: "V1", status: "SHIPPED", expectation: "CREDIT", lines: [] }] });
    await userEvent.click(screen.getByRole("tab", { name: "Needs review" }));
    await userEvent.click(screen.getByRole("tab", { name: "Returns" }));
    await userEvent.type(await screen.findByLabelText("Outcome of RTV-000001"), "Credit note received");
    await userEvent.type(screen.getByLabelText("Credit reference of RTV-000001"), "CN-5");
    await userEvent.click(screen.getByRole("button", { name: "Close RTV-000001" }));
    await waitFor(() => expect(procurement.closeReturn).toHaveBeenCalledWith("RTV-000001", { outcome_note: "Credit note received", credit_reference: "CN-5" }));
  });

  it("adds an inspection plan and a limit, and saves the customer-wide limits", async () => {
    render(<MemoryRouter><ProcurementReceivingPage /></MemoryRouter>);
    await userEvent.click(await screen.findByRole("tab", { name: "Plans and limits" }));
    expect(await screen.findByLabelText("Inspection plans")).toHaveTextContent("SHAFT-1");
    await userEvent.type(screen.getByLabelText("Item to inspect"), "GEAR-9");
    await userEvent.clear(screen.getByLabelText("Sample percent"));
    await userEvent.type(screen.getByLabelText("Sample percent"), "10");
    await userEvent.type(screen.getByLabelText("Characteristics (name, specification per line)"), "Hardness, 58-62 HRC");
    await userEvent.click(screen.getByRole("button", { name: "Add plan" }));
    await waitFor(() => expect(procurement.savePlan).toHaveBeenCalledWith({ item: "GEAR-9", name: "", sample_percent: 10, certificate_required: false, characteristics: [{ name: "Hardness", spec: "58-62 HRC" }] }));
    await userEvent.type(screen.getByLabelText("Limit for vendor"), "V2");
    await userEvent.type(screen.getByLabelText("Over by up to (%)"), "5");
    await userEvent.click(screen.getByRole("button", { name: "Add limit" }));
    await waitFor(() => expect(procurement.saveTolerance).toHaveBeenCalledWith({ vendor: "V2", over_percent: 5, under_percent: 0 }));
    await userEvent.type(screen.getByLabelText("Customer-wide under limit (%)"), "3");
    await userEvent.click(screen.getByRole("button", { name: "Save customer-wide limits" }));
    await waitFor(() => expect(procurement.updateSettings).toHaveBeenCalledWith({ default_under_percent: 3 }));
  });
});
