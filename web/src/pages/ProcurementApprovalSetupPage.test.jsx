import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../components/ChangeWorkflowDesigner.jsx", () => ({ default: ({ title }) => <div>{title}</div> }));
vi.mock("../api.js", () => ({
  procurement: {
    settings: vi.fn(), updateSettings: vi.fn(), approvalRules: vi.fn(), saveApprovalRule: vi.fn(), deleteApprovalRule: vi.fn(), testApprovalRules: vi.fn(),
    costCentres: vi.fn(), saveCostCentre: vi.fn(), exchangeRates: vi.fn(), saveExchangeRate: vi.fn(), workflow: vi.fn(), saveWorkflow: vi.fn(), publishWorkflow: vi.fn(),
  },
}));

import { procurement } from "../api.js";
import ProcurementApprovalSetupPage from "./ProcurementApprovalSetupPage.jsx";

beforeEach(() => {
  vi.clearAllMocks();
  procurement.settings.mockResolvedValue({ default_currency: "INR", approval_rule_match: "PRIORITY" });
  procurement.approvalRules.mockResolvedValue({ items: [{ id: 1, name: "Large", priority: 10, amount_from_minor: 5000000, amount_to_minor: null, vendor_status: "", active: true, stages: [{ role: "buyer-lead" }, { role: "finance" }] }] });
  procurement.costCentres.mockResolvedValue({ items: [{ id: 1, code: "CC-1", name: "Machine shop", budget_minor: 100000, committed_minor: 25000, active: true }] });
  procurement.exchangeRates.mockResolvedValue({ items: [{ id: 1, from_currency: "USD", to_currency: "INR", rate: 83.5, effective_on: "2026-12-01" }] });
  for (const fn of ["updateSettings", "saveApprovalRule", "deleteApprovalRule", "saveCostCentre", "saveExchangeRate"]) procurement[fn].mockResolvedValue({});
});

describe("ProcurementApprovalSetupPage", () => {
  it("shows the matrix, the cost centres with their budgets, the rates and the workflow designer", async () => {
    render(<ProcurementApprovalSetupPage />);
    expect(await screen.findByText("buyer-lead → finance")).toBeInTheDocument();
    expect(screen.getByText(/from 50000/)).toBeInTheDocument();
    expect(screen.getByText(/budget 1000, approved this year 250/)).toBeInTheDocument();
    expect(screen.getByText(/1 USD = 83.5 INR from 2026-12-01/)).toBeInTheDocument();
    expect(screen.getByText("Requisition workflow")).toBeInTheDocument();
  });

  it("changes how rules combine", async () => {
    render(<ProcurementApprovalSetupPage />);
    await userEvent.selectOptions(await screen.findByLabelText("When several rules match"), "ALL");
    await waitFor(() => expect(procurement.updateSettings).toHaveBeenCalledWith({ approval_rule_match: "ALL" }));
  });

  it("adds a rule with amounts in minor units and the roles in order", async () => {
    render(<ProcurementApprovalSetupPage />);
    await userEvent.type(await screen.findByLabelText("Rule name"), "Mid");
    await userEvent.type(screen.getByLabelText("Amount from"), "1000");
    await userEvent.type(screen.getByLabelText("Amount up to"), "50000");
    await userEvent.type(screen.getByLabelText("Approver roles (role codes, in order, comma separated)"), "buyer-lead, finance");
    await userEvent.click(screen.getByRole("button", { name: "Add rule" }));
    await waitFor(() => expect(procurement.saveApprovalRule).toHaveBeenCalledWith({ record_kind: "requisition", name: "Mid", priority: 100, amount_from_minor: 100000, amount_to_minor: 5000000, vendor_status: "", stages: [{ role: "buyer-lead", label: "buyer-lead" }, { role: "finance", label: "finance" }] }));
  });

  it("shows who would approve a requisition of a given value", async () => {
    procurement.testApprovalRules.mockResolvedValue({ stages: [{ role: "buyer-lead" }], used: [{ name: "Small" }] });
    render(<ProcurementApprovalSetupPage />);
    await userEvent.type(await screen.findByLabelText("Requisition value to try"), "800");
    await userEvent.click(screen.getByRole("button", { name: "Show who would approve" }));
    await waitFor(() => expect(procurement.testApprovalRules).toHaveBeenCalledWith({ record_kind: "requisition", amount_minor: 80000 }));
    expect(await screen.findByLabelText("Matrix result")).toHaveTextContent("Approvers: buyer-lead (rules used: Small)");
  });

  it("tries a purchase order value when the rules shown are for purchase orders", async () => {
    procurement.testApprovalRules.mockResolvedValue({ stages: [{ role: "persona.purchasing_approver" }], used: [{ name: "Big orders" }] });
    render(<ProcurementApprovalSetupPage />);
    await userEvent.selectOptions(await screen.findByLabelText("Rules for"), "purchase_order");
    expect(screen.getByRole("heading", { name: "Try a purchase order" })).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Purchase order value to try"), "12000");
    await userEvent.click(screen.getByRole("button", { name: "Show who would approve" }));
    await waitFor(() => expect(procurement.testApprovalRules).toHaveBeenCalledWith({ record_kind: "purchase_order", amount_minor: 1200000 }));
  });

  it("adds a cost centre with a budget and an exchange rate", async () => {
    render(<ProcurementApprovalSetupPage />);
    await userEvent.type(await screen.findByLabelText("Cost centre code"), "CC-2");
    await userEvent.type(screen.getByLabelText("Yearly budget (warning only)"), "500");
    await userEvent.click(screen.getByRole("button", { name: "Add cost centre" }));
    await waitFor(() => expect(procurement.saveCostCentre).toHaveBeenCalledWith({ code: "CC-2", name: "", budget_minor: 50000 }));
    await userEvent.type(screen.getByLabelText("From currency"), "EUR");
    await userEvent.type(screen.getByLabelText("To currency"), "INR");
    await userEvent.type(screen.getByLabelText("Rate"), "90");
    await userEvent.click(screen.getByRole("button", { name: "Add rate" }));
    await waitFor(() => expect(procurement.saveExchangeRate).toHaveBeenCalledWith({ from_currency: "EUR", to_currency: "INR", rate: 90 }));
  });
});
