import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  procurement: {
    invoices: vi.fn(), invoice: vi.fn(), captureInvoice: vi.fn(), invoiceAction: vi.fn(), siteInvoices: vi.fn(), siteInvoice: vi.fn(), siteInvoiceAction: vi.fn(),
    paymentProposals: vi.fn(), createPaymentProposal: vi.fn(), exportPaymentProposal: vi.fn(), receivedNotInvoiced: vi.fn(), vendors: vi.fn(),
  },
}));

import { procurement } from "../api.js";
import ProcurementInvoicesPage from "./ProcurementInvoicesPage.jsx";

const row = (extra = {}) => ({ id: 1, number: "INV-000001", vendor: "V1", vendor_name: "Vendor One", vendor_invoice_number: "VI-1", total_minor: 118000, currency: "INR", status: "ROUTED", site_status: "PENDING", match_status: "MATCHED", hold: false, hold_reason: "", orders: ["PO-000001"], ...extra });
const view = (extra = {}) => ({
  ...row(), subtotal_minor: 100000, tax_minor: 18000, tds_minor: 0, tds_section: "", e_invoice_ref: "", due_date: "2026-12-20", warnings: [], match: [], tax: [{ code: "GST18", cgst_minor: 9000, sgst_minor: 9000, igst_minor: 0 }],
  lines: [{ id: 1, line_no: 1, order: "PO-000001", order_line_no: 1, quantity: 10, unit_price_minor: 10000, tax_code: "GST18", line_total_minor: 100000 }], history: [{ id: 1, at: "2026-12-05", by: "ana", kind: "ROUTED", note: "Routed" }], ...extra,
});
const page = (at = "/procurement/invoices") => render(<MemoryRouter initialEntries={[at]}><ProcurementInvoicesPage /></MemoryRouter>);

beforeEach(() => {
  vi.clearAllMocks();
  procurement.invoices.mockResolvedValue({ items: [row()] });
  procurement.siteInvoices.mockResolvedValue({ items: [row({ number: "INV-000002", total_minor: null })] });
  procurement.invoice.mockResolvedValue(view());
  procurement.siteInvoice.mockResolvedValue(view({ number: "INV-000002", total_minor: null }));
  procurement.paymentProposals.mockResolvedValue({ items: [] });
  procurement.vendors.mockResolvedValue({ items: [{ code: "V1", name: "Vendor One" }, { code: "V2", name: "Second Supply" }] });
  procurement.receivedNotInvoiced.mockResolvedValue({ lines: [{ order: "PO-000003", vendor: "V2", line_no: 1, item: "NUT-1", currency: "INR", received: 20, invoiced: 12, open: 8, value_minor: 4000 }], by_vendor: [{ vendor: "V2", currency: "INR", value_minor: 4000 }] });
  for (const fn of ["invoiceAction", "siteInvoiceAction", "createPaymentProposal", "exportPaymentProposal"]) procurement[fn].mockResolvedValue(view());
});

describe("ProcurementInvoicesPage: the list", () => {
  it("lists the open invoices with their checks, and the attention view merges differences and holds", async () => {
    procurement.invoices.mockImplementation((qs) => Promise.resolve({ items: qs === "?view=hold" ? [row({ hold: true, hold_reason: "Disputed" }), row({ id: 3, number: "INV-000003" })] : qs === "?view=mismatch" ? [row({ match_status: "MISMATCH" })] : [row()] }));
    page();
    expect(await screen.findByRole("button", { name: /Vendor One VI-1/ })).toBeInTheDocument();
    expect(procurement.invoices).toHaveBeenCalledWith("?view=open");
    expect(screen.getByRole("table")).toHaveTextContent("Matched");
    await userEvent.click(screen.getByRole("tab", { name: "Needs attention" }));
    await waitFor(() => expect(within(screen.getByRole("table")).getAllByRole("button", { name: /Vendor One/ })).toHaveLength(2));
  });

  it("makes a payment proposal, shows what was left out, and exports the file", async () => {
    procurement.paymentProposals.mockResolvedValue({ items: [{ id: 1, number: "PAY-000001", status: "DRAFT", due_by: "2026-12-31", totals: [{ currency: "INR", amount_minor: 113000 }], lines: [{ invoice: "INV-000001" }], excluded: [{ invoice: "INV-000009", reasons: ["on hold: Disputed"] }] }] });
    procurement.exportPaymentProposal.mockResolvedValue({ csv: "proposal,invoice\nPAY-000001,INV-000001" });
    page();
    await userEvent.click(await screen.findByRole("tab", { name: "Payment proposals" }));
    expect(await screen.findByText(/INV-000009: on hold: Disputed/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Make a proposal" }));
    await waitFor(() => expect(procurement.createPaymentProposal).toHaveBeenCalledWith({}));
    await userEvent.click(screen.getByRole("button", { name: "Export PAY-000001" }));
    expect(await screen.findByLabelText("Export file")).toHaveTextContent("PAY-000001,INV-000001");
  });

  it("shows goods received and not yet invoiced, with the total per vendor", async () => {
    page("/procurement/invoices?view=grni");
    expect(await screen.findByRole("table")).toHaveTextContent("PO-000003");
    expect(screen.getByLabelText("By vendor")).toHaveTextContent("40.00");
  });
});

describe("ProcurementInvoicesPage: entering one", () => {
  it("picks the vendor by name, checks what is missing, routes it and says how it matched", async () => {
    procurement.captureInvoice.mockResolvedValue(view({ match_status: "MISMATCH", warnings: ["Entered by a person who received goods on these orders"] }));
    page();
    await userEvent.click(await screen.findByRole("button", { name: "Enter invoice" }));
    await userEvent.click(await screen.findByRole("button", { name: "Route the invoice" }));
    expect(screen.getByRole("list", { name: "What to fix" })).toHaveTextContent("Choose the vendor.");
    await userEvent.type(screen.getByRole("combobox", { name: "Vendor" }), "one");
    await userEvent.click(await screen.findByRole("option", { name: /Vendor One/ }));
    await userEvent.type(screen.getByLabelText("Vendor's invoice number"), "VI-77");
    await userEvent.click(screen.getByRole("button", { name: /Tax deducted at source/ }));
    await userEvent.type(screen.getByLabelText("TDS section"), "194C");
    await userEvent.type(screen.getByLabelText("TDS deducted"), "10.5");
    await userEvent.type(screen.getByLabelText("Invoice line 1 order"), "PO-000001");
    await userEvent.type(screen.getByLabelText("Invoice line 1 quantity"), "10");
    await userEvent.type(screen.getByLabelText("Invoice line 1 price"), "100.50");
    await userEvent.click(screen.getByRole("button", { name: "Route the invoice" }));
    await waitFor(() => expect(procurement.captureInvoice).toHaveBeenCalledWith({ vendor: "V1", vendor_invoice_number: "VI-77", tds_section: "194C", tds: 10.5, lines: [{ order: "PO-000001", line: 1, quantity: 10, unit_price: 100.5 }] }));
    expect(await screen.findByText(/routed to finance and the receiving plant. Match: mismatch/)).toBeInTheDocument();
    expect(screen.getAllByText(/person who received goods/).length).toBeGreaterThan(0);
  });
});

describe("ProcurementInvoicesPage: one invoice", () => {
  it("shows the tax split, match differences, hold and history, and hands it to finance with the warnings said", async () => {
    procurement.invoice.mockResolvedValue(view({ match_status: "MISMATCH", match: [{ line_no: 1, issue: "Line 1: price 11 against 10 ordered" }] }));
    procurement.invoiceAction.mockResolvedValue({ ...view({ status: "HANDED_OFF" }), hand_off_warnings: ["Vendor bank details changed last week"] });
    page();
    await userEvent.click(await screen.findByRole("button", { name: /Vendor One VI-1/ }));
    expect(await screen.findByLabelText("Match differences")).toHaveTextContent("price 11 against 10 ordered");
    expect(screen.getByRole("table", { name: "Tax" })).toHaveTextContent("90.00");
    await userEvent.click(screen.getByRole("button", { name: "Hand off to finance" }));
    await waitFor(() => expect(procurement.invoiceAction).toHaveBeenCalledWith("INV-000001", "hand-off", {}));
    expect(await screen.findByText(/Handed to finance. Note: Vendor bank details changed/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("tab", { name: /History/ }));
    expect(await screen.findByRole("list", { name: "History" })).toHaveTextContent("routed");
  });

  it("shows each project's share of the invoice and what is still in stock", async () => {
    procurement.invoice.mockResolvedValue(view({ projects: { lines: [{ line_no: 1, total: 1000, shares: [
      { project: { id: 3, number: "PRJ-000003", name: "Riverside" }, actual: { quantity: 60, amount: 600 }, planned: { quantity: 70, amount: 700 }, after_close: false },
      { project: { id: 4, number: "PRJ-000004", name: "Valley" }, actual: { quantity: 25, amount: 250 }, planned: { quantity: 0, amount: 0 }, after_close: true },
    ], in_stock: { quantity: 15, amount: 150 }, without_project: { quantity: 0, amount: 0 } }] } }));
    page();
    await userEvent.click(await screen.findByRole("button", { name: /Vendor One VI-1/ }));
    await userEvent.click(await screen.findByRole("tab", { name: /Projects/ }));
    const table = await screen.findByRole("table", { name: "Project shares" });
    expect(table).toHaveTextContent("PRJ-000003");
    expect(table).toHaveTextContent("600.00");
    expect(table).toHaveTextContent("700.00");
    expect(table).toHaveTextContent("after close");
    expect(table).toHaveTextContent("Still in stock");
    expect(table).toHaveTextContent("150.00");
  });

  it("an invoice on hold cannot be handed off until the hold is released", async () => {
    procurement.invoice.mockResolvedValue(view({ hold: true, hold_reason: "Three-way match differences" }));
    page("/procurement/invoices?invoice=INV-000001");
    expect(await screen.findByLabelText("Hold")).toHaveTextContent("Three-way match differences");
    expect(screen.getByRole("button", { name: "Hand off to finance" })).toBeDisabled();
  });

  it("waives differences and releases a hold only with a reason", async () => {
    procurement.invoice.mockResolvedValue(view({ hold: true, hold_reason: "x", match_status: "MISMATCH", match: [{ issue: "Line 1: price" }] }));
    procurement.invoiceAction.mockResolvedValue(view({ hold: true, hold_reason: "x", match_status: "WAIVED", match: [{ issue: "Line 1: price" }] }));
    page("/procurement/invoices?invoice=INV-000001");
    await userEvent.click(await screen.findByRole("button", { name: /More/ }));
    await userEvent.click(screen.getByRole("button", { name: /Waive the differences/ }));
    const waive = screen.getByRole("button", { name: "Waive the differences" });
    expect(waive).toBeDisabled();
    await userEvent.type(screen.getByLabelText("Why are the differences acceptable?"), "Price list changed");
    await userEvent.click(waive);
    await waitFor(() => expect(procurement.invoiceAction).toHaveBeenCalledWith("INV-000001", "match/waive", { reason: "Price list changed" }));
    await userEvent.click(await screen.findByRole("button", { name: "Release the hold" }));
    const release = screen.getAllByRole("button", { name: "Release the hold" }).at(0);
    await userEvent.type(screen.getByLabelText("Why release it?"), "Agreed with the vendor");
    await userEvent.click(release);
    await waitFor(() => expect(procurement.invoiceAction).toHaveBeenCalledWith("INV-000001", "release", { note: "Agreed with the vendor" }));
  });

  it("records a handed-off invoice as paid with the payment reference", async () => {
    procurement.invoice.mockResolvedValue(view({ status: "HANDED_OFF", handed_off_at: "2026-12-06" }));
    page("/procurement/invoices?invoice=INV-000001");
    const pay = await screen.findByRole("button", { name: "Record as paid" });
    expect(pay).toBeDisabled();
    await userEvent.type(screen.getByLabelText("Payment reference"), "UTR-991");
    await userEvent.click(pay);
    await waitFor(() => expect(procurement.invoiceAction).toHaveBeenCalledWith("INV-000001", "paid", { payment_reference: "UTR-991" }));
  });

  it("lets the plant confirm, comment or dispute, and sees no amounts when the customer hides them", async () => {
    procurement.siteInvoiceAction.mockResolvedValue(view({ number: "INV-000002", site_status: "DISPUTED", total_minor: null }));
    page();
    await userEvent.click(await screen.findByRole("tab", { name: "For my plant" }));
    await userEvent.click(await screen.findByRole("button", { name: /Vendor One VI-1/ }));
    expect(await screen.findByRole("button", { name: "Confirm: received as invoiced" })).toBeInTheDocument();
    expect(procurement.siteInvoice).toHaveBeenCalledWith("INV-000002");
    expect(screen.queryByRole("button", { name: "Hand off to finance" })).not.toBeInTheDocument();
    expect(screen.queryByText("Amounts")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: /More/ }));
    await userEvent.click(screen.getByRole("button", { name: /Dispute/ }));
    const dispute = screen.getByRole("button", { name: "Dispute" });
    expect(dispute).toBeDisabled();
    await userEvent.type(screen.getByLabelText("What is wrong with it?"), "Two boxes missing");
    await userEvent.click(dispute);
    await waitFor(() => expect(procurement.siteInvoiceAction).toHaveBeenCalledWith("INV-000002", { action: "DISPUTE", note: "Two boxes missing" }));
    await userEvent.click(screen.getByRole("button", { name: "Confirm: received as invoiced" }));
    await waitFor(() => expect(procurement.siteInvoiceAction).toHaveBeenCalledWith("INV-000002", { action: "CONFIRM", note: "" }));
  });
});
