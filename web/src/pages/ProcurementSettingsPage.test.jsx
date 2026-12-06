import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  procurement: {
    settings: vi.fn(), updateSettings: vi.fn(), categories: vi.fn(), createCategory: vi.fn(), paymentTerms: vi.fn(), createPaymentTerms: vi.fn(),
    taxProfiles: vi.fn(), createTaxProfile: vi.fn(), createTaxCode: vi.fn(), applyTemplate: vi.fn(), numbering: vi.fn(), updateNumbering: vi.fn(),
  },
}));

import { procurement } from "../api.js";
import ProcurementSettingsPage from "./ProcurementSettingsPage.jsx";

beforeEach(() => {
  vi.clearAllMocks();
  procurement.settings.mockResolvedValue({ order_mode: "PLATFORM", site_sees_amounts: true, default_currency: "INR" });
  procurement.categories.mockResolvedValue({ items: [] });
  procurement.paymentTerms.mockResolvedValue({ items: [{ id: 1, code: "N30", name: "Net 30", net_days: 30 }] });
  procurement.taxProfiles.mockResolvedValue({ items: [{ id: 3, code: "GST", name: "India GST", country: "IN", codes: [{ id: 1, code: "GST18", name: "GST 18%", rate_percent: 18, split: "CGST_SGST", hsn_sac: "8482" }] }] });
  procurement.numbering.mockResolvedValue({ items: [{ key: "PO", label: "Purchase order", prefix: "PO", digits: 6, example: "PO-000001", shipped: true }, { key: "INV", label: "Invoice", prefix: "INV", digits: 6, example: "INV-000001", shipped: true }] });
  procurement.updateNumbering.mockResolvedValue({ items: [{ key: "PO", label: "Purchase order", prefix: "PUR", digits: 5, example: "PUR-00001", shipped: false }, { key: "INV", label: "Invoice", prefix: "INV", digits: 6, example: "INV-000001", shipped: true }] });
  procurement.updateSettings.mockResolvedValue({});
  procurement.createCategory.mockResolvedValue({});
  procurement.createTaxCode.mockResolvedValue({});
});

describe("ProcurementSettingsPage", () => {
  it("shows the order mode, terms and tax codes", async () => {
    render(<ProcurementSettingsPage />);
    expect(await screen.findByText("Net 30 (30 days)", { exact: false })).toBeInTheDocument();
    expect(screen.getByText(/GST 18%: 18% \(CGST \/ SGST\), HSN\/SAC 8482/)).toBeInTheDocument();
    expect(screen.getByLabelText("Who issues purchase orders")).toHaveValue("PLATFORM");
  });

  it("changes the order mode and hides amounts from the plant", async () => {
    render(<ProcurementSettingsPage />);
    await userEvent.selectOptions(await screen.findByLabelText("Who issues purchase orders"), "ERP");
    await waitFor(() => expect(procurement.updateSettings).toHaveBeenCalledWith({ order_mode: "ERP" }));
    await userEvent.click(screen.getByLabelText("The plant sees invoice amounts"));
    await waitFor(() => expect(procurement.updateSettings).toHaveBeenCalledWith({ site_sees_amounts: false }));
  });

  it("adds a category and a tax code", async () => {
    render(<ProcurementSettingsPage />);
    await userEvent.type(await screen.findByLabelText("Category code"), "BRG");
    await userEvent.type(screen.getByLabelText("Category name"), "Bearings");
    await userEvent.click(screen.getByRole("button", { name: "Add category" }));
    await waitFor(() => expect(procurement.createCategory).toHaveBeenCalledWith({ code: "BRG", name: "Bearings" }));
    await userEvent.selectOptions(screen.getByLabelText("Tax profile"), "3");
    await userEvent.type(screen.getByLabelText("Tax code"), "GST5");
    await userEvent.type(screen.getByLabelText("Tax name"), "GST 5%");
    await userEvent.click(screen.getByRole("button", { name: "Add tax code" }));
    await waitFor(() => expect(procurement.createTaxCode).toHaveBeenCalledWith("3", expect.objectContaining({ code: "GST5", rate_percent: 18, split: "CGST_SGST" })));
  });

  it("applies the generic starter template with the approver roles and says what was added", async () => {
    procurement.applyTemplate.mockResolvedValue({ created: { payment_terms: ["NET30"], categories: ["RAW", "COMP"], approval_rules: ["a", "b", "c", "d"] }, skipped: {}, notes: [] });
    render(<ProcurementSettingsPage />);
    await userEvent.type(await screen.findByLabelText("First approver role"), "buyer");
    await userEvent.type(screen.getByLabelText("Second approver role"), "director");
    await userEvent.click(screen.getByRole("button", { name: "Apply the generic template" }));
    await waitFor(() => expect(procurement.applyTemplate).toHaveBeenCalledWith("GENERIC", { roles: { first_approver: "buyer", second_approver: "director" } }));
    expect(await screen.findByText(/Added 1 payment terms, 2 categories and 4 approval rules/)).toBeInTheDocument();
  });

  it("changes the document number format and shows the example", async () => {
    render(<ProcurementSettingsPage />);
    const prefix = await screen.findByLabelText("Purchase order prefix");
    await userEvent.clear(prefix);
    await userEvent.type(prefix, "pur");
    await userEvent.clear(screen.getByLabelText("Purchase order digits"));
    await userEvent.type(screen.getByLabelText("Purchase order digits"), "5");
    expect(screen.getByText("PUR-00001")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Save document numbers" }));
    await waitFor(() => expect(procurement.updateNumbering).toHaveBeenCalledWith([{ key: "PO", prefix: "PUR", digits: 5 }, { key: "INV", prefix: "INV", digits: 6 }]));
  });
});
