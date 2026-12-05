import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  procurement: {
    invoices: vi.fn(), invoice: vi.fn(), captureInvoice: vi.fn(), invoiceAction: vi.fn(), siteInvoices: vi.fn(), siteInvoice: vi.fn(), siteInvoiceAction: vi.fn(),
    paymentProposals: vi.fn(), createPaymentProposal: vi.fn(), exportPaymentProposal: vi.fn(), receivedNotInvoiced: vi.fn(),
  },
}));

import { procurement } from "../api.js";
import ProcurementInvoicesPage from "./ProcurementInvoicesPage.jsx";

const row = (extra = {}) => ({ id: 1, number: "INV-000001", vendor: "V1", vendor_invoice_number: "VI-1", total_minor: 118000, currency: "INR", status: "ROUTED", site_status: "PENDING", match_status: "MATCHED", hold: false, hold_reason: "", ...extra });
const view = (extra = {}) => ({
  ...row(), subtotal_minor: 100000, tax_minor: 18000, tds_minor: 0, tds_section: "", e_invoice_ref: "", due_date: "2026-12-20", warnings: [], match: [], tax: [{ code: "GST18", cgst_minor: 9000, sgst_minor: 9000, igst_minor: 0 }],
  lines: [{ id: 1, line_no: 1, order: "PO-000001", order_line_no: 1, quantity: 10, unit_price_minor: 10000, tax_code: "GST18", line_total_minor: 100000 }], history: [{ id: 1, at: "2026-12-05", by: "ana", kind: "ROUTED", note: "Routed" }], ...extra,
});

beforeEach(() => {
  vi.clearAllMocks();
  procurement.invoices.mockResolvedValue({ items: [row()] });
  procurement.siteInvoices.mockResolvedValue({ items: [row({ number: "INV-000002", total_minor: null })] });
  procurement.invoice.mockResolvedValue(view());
  procurement.siteInvoice.mockResolvedValue(view({ number: "INV-000002", total_minor: null }));
  procurement.paymentProposals.mockResolvedValue({ items: [] });
  procurement.receivedNotInvoiced.mockResolvedValue({ lines: [{ order: "PO-000003", vendor: "V2", line_no: 1, item: "NUT-1", currency: "INR", received: 20, invoiced: 12, open: 8, value_minor: 4000 }], by_vendor: [{ vendor: "V2", currency: "INR", value_minor: 4000 }] });
  for (const fn of ["invoiceAction", "siteInvoiceAction", "createPaymentProposal", "exportPaymentProposal"]) procurement[fn].mockResolvedValue(view());
});

describe("ProcurementInvoicesPage", () => {
  it("enters an invoice against an order and says where it went and how it matched", async () => {
    procurement.captureInvoice.mockResolvedValue(view({ match_status: "MISMATCH", warnings: ["Entered by a person who received goods on these orders"] }));
    render(<ProcurementInvoicesPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Enter invoice" }));
    await userEvent.type(screen.getByLabelText("Vendor"), "V1");
    await userEvent.type(screen.getByLabelText("Vendor's invoice number"), "VI-77");
    await userEvent.type(screen.getByLabelText("TDS section"), "194C");
    await userEvent.type(screen.getByLabelText("TDS deducted"), "10.5");
    await userEvent.type(screen.getByLabelText("Invoice line 1 order"), "PO-000001");
    await userEvent.type(screen.getByLabelText("Invoice line 1 quantity"), "10");
    await userEvent.type(screen.getByLabelText("Invoice line 1 price"), "100.50");
    await userEvent.click(screen.getByRole("button", { name: "Route the invoice" }));
    await waitFor(() => expect(procurement.captureInvoice).toHaveBeenCalledWith({ vendor: "V1", vendor_invoice_number: "VI-77", tds_section: "194C", tds_minor: 1050, lines: [{ order: "PO-000001", line: 1, quantity: 10, unit_price_minor: 10050 }] }));
    expect(await screen.findByText(/routed to finance and to the receiving plant. Match: mismatch/)).toBeInTheDocument();
    expect(screen.getAllByText(/person who received goods/).length).toBeGreaterThan(0);
  });

  it("opens an invoice with its tax split, match differences, hold and history, and hands it to finance with the warnings said", async () => {
    procurement.invoice.mockResolvedValue(view({ hold: true, hold_reason: "Three-way match differences", match_status: "MISMATCH", match: [{ line_no: 1, issue: "Line 1: price 11 against 10 ordered" }] }));
    procurement.invoiceAction.mockResolvedValue({ ...view({ status: "HANDED_OFF" }), hand_off_warnings: ["On hold: Three-way match differences"] });
    render(<ProcurementInvoicesPage />);
    await userEvent.click(await screen.findByRole("button", { name: "INV-000001" }));
    expect(await screen.findByLabelText("Hold")).toHaveTextContent("Three-way match differences");
    expect(screen.getByLabelText("Match differences")).toHaveTextContent("price 11 against 10 ordered");
    expect(screen.getByText(/CGST 90.00 INR, SGST 90.00 INR, IGST 0.00 INR/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Hand off to finance" }));
    await waitFor(() => expect(procurement.invoiceAction).toHaveBeenCalledWith("INV-000001", "hand-off", {}));
    expect(await screen.findByText(/Handed to finance. Note: On hold/)).toBeInTheDocument();
  });

  it("waives differences and releases a hold only with a reason", async () => {
    procurement.invoice.mockResolvedValue(view({ hold: true, hold_reason: "x", match_status: "MISMATCH" }));
    procurement.invoiceAction.mockResolvedValue(view({ hold: true, hold_reason: "x", match_status: "WAIVED" }));
    render(<ProcurementInvoicesPage />);
    await userEvent.click(await screen.findByRole("button", { name: "INV-000001" }));
    expect(await screen.findByRole("button", { name: "Waive the differences" })).toBeDisabled();
    await userEvent.type(screen.getByLabelText("Note or reason"), "Price list changed");
    await userEvent.click(screen.getByRole("button", { name: "Waive the differences" }));
    await waitFor(() => expect(procurement.invoiceAction).toHaveBeenCalledWith("INV-000001", "match/waive", { reason: "Price list changed" }));
    expect(screen.getByRole("button", { name: "Release the hold" })).toBeDisabled();
    await userEvent.type(screen.getByLabelText("Note or reason"), "Agreed with the vendor");
    await userEvent.click(screen.getByRole("button", { name: "Release the hold" }));
    await waitFor(() => expect(procurement.invoiceAction).toHaveBeenCalledWith("INV-000001", "release", { note: "Agreed with the vendor" }));
  });

  it("lets the plant confirm, comment or dispute, and sees no amounts when the customer hides them", async () => {
    procurement.siteInvoiceAction.mockResolvedValue(view({ number: "INV-000002", site_status: "DISPUTED", total_minor: null }));
    render(<ProcurementInvoicesPage />);
    await userEvent.click(await screen.findByRole("tab", { name: "For my plant" }));
    await userEvent.click(await screen.findByRole("button", { name: "INV-000002" }));
    expect(screen.queryByRole("button", { name: "Hand off to finance" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Dispute" })).toBeDisabled();
    await userEvent.type(screen.getByLabelText("Note or reason"), "Two boxes missing");
    await userEvent.click(screen.getByRole("button", { name: "Dispute" }));
    await waitFor(() => expect(procurement.siteInvoiceAction).toHaveBeenCalledWith("INV-000002", { action: "DISPUTE", note: "Two boxes missing" }));
    await userEvent.click(screen.getByRole("button", { name: "Confirm: received as invoiced" }));
    await waitFor(() => expect(procurement.siteInvoiceAction).toHaveBeenCalledWith("INV-000002", { action: "CONFIRM", note: "" }));
  });

  it("makes a payment proposal, shows what was left out, and exports the file", async () => {
    procurement.paymentProposals.mockResolvedValue({ items: [{ id: 1, number: "PAY-000001", status: "DRAFT", due_by: "2026-12-31", totals: [{ currency: "INR", amount_minor: 113000 }], lines: [{ invoice: "INV-000001" }], excluded: [{ invoice: "INV-000009", reasons: ["on hold: Disputed"] }] }] });
    procurement.exportPaymentProposal.mockResolvedValue({ csv: "proposal,invoice\nPAY-000001,INV-000001" });
    render(<ProcurementInvoicesPage />);
    await userEvent.click(await screen.findByRole("tab", { name: "Payment proposals" }));
    expect(await screen.findByText(/INV-000009 \(on hold: Disputed\)/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Make a payment proposal" }));
    await waitFor(() => expect(procurement.createPaymentProposal).toHaveBeenCalledWith({}));
    await userEvent.click(screen.getByRole("button", { name: "Export PAY-000001" }));
    expect(await screen.findByLabelText("Export file")).toHaveTextContent("PAY-000001,INV-000001");
  });

  it("shows goods received and not yet invoiced", async () => {
    render(<ProcurementInvoicesPage />);
    await userEvent.click(await screen.findByRole("tab", { name: "Received, not invoiced" }));
    expect(await screen.findByLabelText("Received not invoiced")).toHaveTextContent("PO-000003");
    expect(screen.getByText(/V2: 40.00 INR/)).toBeInTheDocument();
  });
});
