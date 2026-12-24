import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  procurement: {
    orders: vi.fn(), order: vi.fn(), createOrder: vi.fn(), updateOrder: vi.fn(), orderFromRequisition: vi.fn(), orderFromAgreement: vi.fn(), orderApprovals: vi.fn(), orderStep: vi.fn(), decideOrder: vi.fn(),
    acknowledgeOrder: vi.fn(), remindVendor: vi.fn(), amendOrder: vi.fn(), decideRevision: vi.fn(), receiveOrder: vi.fn(), orderPrint: vi.fn(), vendors: vi.fn(), orderFromOperation: vi.fn(), outside: vi.fn(), sendOutside: vi.fn(), returnOutside: vi.fn(),
  },
}));

import { procurement } from "../api.js";
import ProcurementOrdersPage from "./ProcurementOrdersPage.jsx";

const row = (extra = {}) => ({ id: 1, number: "PO-000001", vendor_code: "V1", vendor_name: "Vendor One", status: "DRAFT", status_label: "Draft", total_minor: 118000, currency: "INR", next_due: "2999-01-10", warnings: [], mode: "PLATFORM", ...extra });
const view = (extra = {}) => ({
  ...row(), revision: 0, subtotal_minor: 100000, tax_minor: 18000, source_kind: "MANUAL", source_ref: "", erp_reference: "", status_kind: "start", editable: true, approved_at: null, sent_at: null,
  warnings: ["Line 1 has no delivery date"], steps: [{ code: "submit", label: "Submit for approval", verb: "submit" }, { code: "approve", label: "Approve", verb: "approve" }], my_stage: null, my_revision_stage: null,
  lines: [{ id: 5, line_no: 1, item_number: "BRG-1", description: "", quantity: 10, uom: "EA", received_quantity: 0, unit_price_minor: 10000, tax_minor: 18000, line_total_minor: 100000, schedules: [{ id: 1, due_date: "2999-01-10", quantity: 10, confirmed_date: null }] }],
  stages: [], revisions: [], history: [{ id: 1, at: "2026-12-05", actor: "ana", action: "CREATED", details: {} }], events: [], ...extra,
});

beforeEach(() => {
  vi.clearAllMocks();
  procurement.orders.mockResolvedValue({ items: [row()] });
  procurement.orderApprovals.mockResolvedValue({ items: [] });
  procurement.vendors.mockResolvedValue({ items: [{ code: "V1", name: "Vendor One" }] });
  procurement.order.mockResolvedValue(view());
});

describe("ProcurementOrdersPage", () => {
  it("lists my orders and opens one with its warnings, totals, lines and history", async () => {
    render(<MemoryRouter><ProcurementOrdersPage /></MemoryRouter>);
    await userEvent.click(await screen.findByRole("button", { name: "PO-000001" }));
    expect(procurement.orders).toHaveBeenCalledWith("?mine=1");
    expect(await screen.findByLabelText("Warnings")).toHaveTextContent("no delivery date");
    expect(screen.getByLabelText("Order lines")).toHaveTextContent("BRG-1");
    expect(screen.getByLabelText("History")).toHaveTextContent("created");
    expect(screen.getByRole("button", { name: "Submit for approval" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Approve" }), "approving is only through the stage").not.toBeInTheDocument();
    expect(screen.queryByText("Receive goods")).not.toBeInTheDocument();
  });

  it("creates an order with prices in minor units", async () => {
    procurement.createOrder.mockResolvedValue(view({ number: "PO-000002" }));
    render(<MemoryRouter><ProcurementOrdersPage /></MemoryRouter>);
    await userEvent.click(await screen.findByRole("button", { name: "New order" }));
    await userEvent.selectOptions(screen.getByLabelText("Vendor"), "V1");
    await userEvent.type(screen.getByLabelText("Line 1 item"), "BRG-1");
    await userEvent.clear(screen.getByLabelText("Line 1 quantity"));
    await userEvent.type(screen.getByLabelText("Line 1 quantity"), "5");
    await userEvent.type(screen.getByLabelText("Line 1 price"), "20.5");
    await userEvent.type(screen.getByLabelText("Line 1 tax code"), "GST18");
    await userEvent.click(screen.getByRole("button", { name: "Save order" }));
    await waitFor(() => expect(procurement.createOrder).toHaveBeenCalled());
    expect(procurement.createOrder.mock.calls[0][0]).toMatchObject({ vendor: "V1", lines: [{ kind: "ITEM", item: "BRG-1", quantity: 5, unit_price: 20.5, tax_code: "GST18" }] });
  });

  it("shows the decision controls only for my stage and sends the reason with a return", async () => {
    procurement.order.mockResolvedValue(view({ status_kind: "decision", editable: false, steps: [], stages: [{ id: 1, round: 1, revision_no: 0, label: "Lead", role: "lead", state: "pending" }], my_stage: { label: "Lead", can_decide: true } }));
    procurement.decideOrder.mockResolvedValue(view({ status_label: "Returned" }));
    render(<MemoryRouter><ProcurementOrdersPage /></MemoryRouter>);
    await userEvent.click(await screen.findByRole("button", { name: "PO-000001" }));
    await userEvent.type(await screen.findByLabelText("Reason (needed to reject or return)"), "Fix the dates");
    await userEvent.click(screen.getByRole("button", { name: "Return for changes" }));
    await waitFor(() => expect(procurement.decideOrder).toHaveBeenCalledWith("PO-000001", { decision: "return", reason: "Fix the dates" }));
  });

  it("for a sent order: records the vendor's dates, receives goods and reminds, showing the receiving warnings", async () => {
    procurement.order.mockResolvedValue(view({ status: "SENT", status_label: "Sent to vendor", status_kind: "working", sent_at: "2026-12-05", approved_at: "2026-12-05", editable: false, steps: [] }));
    procurement.acknowledgeOrder.mockResolvedValue(view({ status_label: "Acknowledged", sent_at: "2026-12-05", approved_at: "2026-12-05" }));
    procurement.receiveOrder.mockResolvedValue({ ...view({ status_label: "Received", sent_at: "2026-12-05", approved_at: "2026-12-05" }), receipt_warnings: ["12 received against 10 ordered"] });
    procurement.remindVendor.mockResolvedValue(view({ sent_at: "2026-12-05", approved_at: "2026-12-05" }));
    render(<MemoryRouter><ProcurementOrdersPage /></MemoryRouter>);
    await userEvent.click(await screen.findByRole("button", { name: "PO-000001" }));
    await userEvent.type(await screen.findByLabelText("Confirmed date"), "2999-01-12");
    await userEvent.click(screen.getByRole("button", { name: "Record acknowledgement" }));
    await waitFor(() => expect(procurement.acknowledgeOrder).toHaveBeenCalledWith("PO-000001", { confirmations: [{ line_no: 1, confirmed_date: "2999-01-12" }], note: "" }));
    await userEvent.type(screen.getByLabelText("Quantity received"), "12");
    await userEvent.type(screen.getByLabelText("Lot number"), "L-1");
    await userEvent.click(screen.getByRole("button", { name: "Receive" }));
    await waitFor(() => expect(procurement.receiveOrder).toHaveBeenCalledWith("PO-000001", { line: 1, quantity: 12, lot_number: "L-1" }));
    expect(await screen.findByText(/12 received against 10 ordered/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Remind vendor" }));
    await waitFor(() => expect(procurement.remindVendor).toHaveBeenCalledWith("PO-000001"));
  });

  it("amends an approved order and says whether it applied or waits", async () => {
    procurement.order.mockResolvedValue(view({ status: "SENT", status_kind: "working", approved_at: "2026-12-05", sent_at: "2026-12-05", editable: false, steps: [] }));
    procurement.amendOrder.mockResolvedValue({ ...view({ approved_at: "2026-12-05", sent_at: "2026-12-05" }), amendment: { revision_no: 1, state: "PENDING", change_percent: 40 } });
    render(<MemoryRouter><ProcurementOrdersPage /></MemoryRouter>);
    await userEvent.click(await screen.findByRole("button", { name: "PO-000001" }));
    await userEvent.type(await screen.findByLabelText("New quantity"), "14");
    await userEvent.type(screen.getByLabelText("Reason for the amendment"), "Demand went up");
    await userEvent.click(screen.getByRole("button", { name: "Amend" }));
    await waitFor(() => expect(procurement.amendOrder).toHaveBeenCalledWith("PO-000001", { reason: "Demand went up", lines: [{ line_no: 1, quantity: 14 }] }));
    expect(await screen.findByText("Amendment 1 (40%) waits for approval")).toBeInTheDocument();
  });

  it("makes orders from a requisition and from a contract release, and shows the printed order", async () => {
    procurement.orderFromRequisition.mockResolvedValue(view({ number: "PO-000009", source_kind: "REQUISITION", source_ref: "REQ-000004" }));
    procurement.orderFromAgreement.mockResolvedValue(view({ number: "PO-000010" }));
    procurement.orderPrint.mockResolvedValue({ number: "PO-000010", revision: 0, date: "2026-12-05", currency: "INR", incoterms: "", vendor: { name: "Vendor One" }, ship_to: "Plant 1", lines: [{ line_no: 1, item: "BRG-1", quantity: 10, uom: "EA", unit_price_minor: 10000, line_total_minor: 100000, tax_code: "GST18", deliveries: [{ due_date: "2999-01-10", quantity: 10 }] }], subtotal_minor: 100000, total_minor: 118000, tax_split: { cgst: 9000, sgst: 9000, igst: 0 }, notes: "" });
    render(<MemoryRouter><ProcurementOrdersPage /></MemoryRouter>);
    await userEvent.type(await screen.findByLabelText("Approved requisition"), "REQ-000004");
    await userEvent.click(screen.getByRole("button", { name: "Order from requisition" }));
    await waitFor(() => expect(procurement.orderFromRequisition).toHaveBeenCalledWith({ requisition: "REQ-000004" }));
    await userEvent.type(screen.getByLabelText("Award agreement or contract"), "PC-000001");
    await userEvent.type(screen.getByLabelText("Release lines (item, quantity, due date), for a contract"), "BRG-1, 10, 2999-01-10");
    await userEvent.click(screen.getByRole("button", { name: "Order from agreement" }));
    await waitFor(() => expect(procurement.orderFromAgreement).toHaveBeenCalledWith({ agreement: "PC-000001", lines: [{ item: "BRG-1", quantity: 10, due_date: "2999-01-10" }] }));
    await userEvent.click(await screen.findByRole("button", { name: "Print order" }));
    expect(await screen.findByLabelText("Print PO-000010")).toHaveTextContent("CGST 90.00 INR, SGST 90.00 INR");
  });

  it("shows the orders waiting for me on their own tab", async () => {
    procurement.orderApprovals.mockResolvedValue({ items: [row({ number: "PO-000011", stage: { label: "Finance" }, revision_no: 2 })] });
    render(<MemoryRouter><ProcurementOrdersPage /></MemoryRouter>);
    await userEvent.click(await screen.findByRole("tab", { name: "Waiting for me" }));
    expect(await screen.findByText("PO-000011")).toBeInTheDocument();
    expect(screen.getByText("Finance (amendment 2)")).toBeInTheDocument();
  });

  it("orders an operation for a vendor straight from the work order", async () => {
    procurement.orderFromOperation.mockResolvedValue(view({ number: "PO-000020" }));
    render(<MemoryRouter><ProcurementOrdersPage /></MemoryRouter>);
    await userEvent.type(await screen.findByLabelText("Work order"), "WO-000007");
    await userEvent.type(screen.getByLabelText("Operation (code or number)"), "HEAT");
    await userEvent.selectOptions(screen.getByLabelText("Processing vendor"), "V1");
    await userEvent.type(screen.getByLabelText("Processing price per part"), "45.5");
    await userEvent.click(screen.getByRole("button", { name: "Order the operation" }));
    await waitFor(() => expect(procurement.orderFromOperation).toHaveBeenCalledWith({ work_order: "WO-000007", operation: "HEAT", vendor: "V1", unit_price: 45.5 }));
  });

  it("names the operation on an order line, sends material out and receives the parts back", async () => {
    procurement.createOrder.mockResolvedValue(view());
    render(<MemoryRouter><ProcurementOrdersPage /></MemoryRouter>);
    await userEvent.click(await screen.findByRole("button", { name: "New order" }));
    await userEvent.selectOptions(screen.getByLabelText("Vendor"), "V1");
    await userEvent.type(screen.getByLabelText("Line 1 item"), "GEAR-1");
    await userEvent.type(screen.getByLabelText("Line 1 work order"), "WO-000007");
    await userEvent.type(screen.getByLabelText("Line 1 operation"), "HEAT");
    await userEvent.click(screen.getByRole("button", { name: "Save order" }));
    await waitFor(() => expect(procurement.createOrder).toHaveBeenCalled());
    expect(procurement.createOrder.mock.calls[0][0].lines[0].outside).toEqual({ work_order: "WO-000007", operation: "HEAT" });

    const outsideLine = { ...view().lines[0], outside: { work_order: "WO-000007", operation: "HEAT", sent: 60, at_vendor: 60, returned_good: 0, returned_rejected: 0 } };
    procurement.order.mockResolvedValue(view({ sent_at: "2026-12-05", approved_at: "2026-12-05", lines: [outsideLine] }));
    procurement.sendOutside.mockResolvedValue({ ...view({ lines: [outsideLine] }), outside_warnings: ["Purchase order PO-000001 is not approved yet"] });
    procurement.returnOutside.mockResolvedValue({ ...view({ lines: [outsideLine] }), outside_warnings: [], operation: { code: "HEAT", work_order: "WO-000007", completed: true }, non_conformance_suggested: true });
    await userEvent.click(await screen.findByRole("button", { name: "PO-000001" }));
    expect(await screen.findByText(/outside: WO-000007 HEAT, sent 60, at vendor 60/)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Send: lot"), "G-1");
    await userEvent.type(screen.getByLabelText("Send: quantity"), "60");
    await userEvent.type(screen.getByLabelText("Send: from location"), "STORES");
    await userEvent.click(screen.getByRole("button", { name: "Send material to the vendor" }));
    await waitFor(() => expect(procurement.sendOutside).toHaveBeenCalledWith("PO-000001", { line: 1, quantity: 60, location: "STORES", lot_number: "G-1" }));
    expect(await screen.findByText(/not approved yet/)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Back: good parts"), "58");
    await userEvent.type(screen.getByLabelText("Back: spoiled parts"), "2");
    await userEvent.type(screen.getByLabelText("Why they were spoiled"), "Cracked");
    await userEvent.type(screen.getByLabelText("Back: lot of the processed parts"), "HT-1");
    await userEvent.click(screen.getByRole("button", { name: "Receive parts back" }));
    await waitFor(() => expect(procurement.returnOutside).toHaveBeenCalledWith("PO-000001", { line: 1, accepted: 58, rejected: 2, reject_reason: "Cracked", lot_number: "HT-1" }));
    expect(await screen.findByText(/Operation HEAT of WO-000007 is complete. Parts were spoiled: raise a non-conformance/)).toBeInTheDocument();
  });

  it("lists what is at vendors on its own tab", async () => {
    procurement.outside.mockResolvedValue({ items: [{ order: "PO-000030", vendor: "V1", line_no: 1, work_order: "WO-000007", operation: "HEAT", operation_name: "Heat treat", item: "GEAR-1", sent: 60, returned_good: 20, returned_rejected: 0, at_vendor: 40, next_due: "2020-01-01", late: true }] });
    render(<MemoryRouter><ProcurementOrdersPage /></MemoryRouter>);
    await userEvent.click(await screen.findByRole("tab", { name: "At vendors" }));
    expect(procurement.outside).toHaveBeenCalledWith("?view=at_vendor");
    expect(await screen.findByLabelText("At vendors")).toHaveTextContent("HEAT Heat treat");
    expect(screen.getByLabelText("At vendors")).toHaveTextContent("2020-01-01 (late)");
  });
});
