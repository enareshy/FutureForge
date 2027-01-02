import React from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  procurement: {
    orders: vi.fn(), order: vi.fn(), createOrder: vi.fn(), updateOrder: vi.fn(), orderFromRequisition: vi.fn(), orderFromAgreement: vi.fn(), orderApprovals: vi.fn(), orderStep: vi.fn(), decideOrder: vi.fn(),
    acknowledgeOrder: vi.fn(), remindVendor: vi.fn(), amendOrder: vi.fn(), decideRevision: vi.fn(), receiveOrder: vi.fn(), orderPrint: vi.fn(), vendors: vi.fn(), orderFromOperation: vi.fn(), outside: vi.fn(), sendOutside: vi.fn(), returnOutside: vi.fn(),
    addAsn: vi.fn(), requisitions: vi.fn(),
  },
  mes: { agreements: vi.fn() },
}));

import { mes, procurement } from "../api.js";
import ProcurementOrdersPage from "./ProcurementOrdersPage.jsx";

const row = (extra = {}) => ({ id: 1, number: "PO-000001", vendor_code: "V1", vendor_name: "Vendor One", status: "DRAFT", status_label: "Draft", status_kind: "start", total_minor: 118000, currency: "INR", next_due: "2999-01-10", warnings: [], mode: "PLATFORM", ...extra });
const view = (extra = {}) => ({
  ...row(), revision: 0, subtotal_minor: 100000, tax_minor: 18000, source_kind: "MANUAL", source_ref: "", erp_reference: "", status_kind: "start", editable: true, approved_at: null, sent_at: null,
  warnings: ["Line 1 has no delivery date"], steps: [{ code: "submit", label: "Submit for approval", verb: "submit" }, { code: "approve", label: "Approve", verb: "approve" }], my_stage: null, my_revision_stage: null,
  lines: [{ id: 5, line_no: 1, kind: "ITEM", item_number: "BRG-1", description: "", quantity: 10, uom: "EA", received_quantity: 0, unit_price_minor: 10000, tax_minor: 18000, line_total_minor: 100000, schedules: [{ id: 1, due_date: "2999-01-10", quantity: 10, confirmed_date: null }] }],
  stages: [], revisions: [], history: [{ id: 1, at: "2026-12-05", actor: "ana", action: "CREATED", details: {} }], events: [], ...extra,
});

let location;
function Where() {
  location = useLocation();
  return null;
}
const open = (path = "/procurement/orders") =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/procurement/orders" element={<><ProcurementOrdersPage /><Where /></>} />
      </Routes>
    </MemoryRouter>
  );
const openOrder = (extra) => {
  procurement.order.mockResolvedValue(view(extra));
  return open("/procurement/orders?order=PO-000001");
};
const pick = async (label, typed, option) => {
  await userEvent.type(screen.getByRole("combobox", { name: label }), typed);
  await userEvent.click(await screen.findByRole("option", { name: option }));
};

beforeEach(() => {
  vi.clearAllMocks();
  procurement.orders.mockResolvedValue({ items: [row()], total: 1 });
  procurement.orderApprovals.mockResolvedValue({ items: [] });
  procurement.vendors.mockResolvedValue({ items: [{ code: "V1", name: "Vendor One" }, { code: "V2", name: "Acme Castings" }] });
  procurement.order.mockResolvedValue(view());
});

describe("ProcurementOrdersPage: the list", () => {
  it("lists my orders a page at a time, previews one beside the list and opens it", async () => {
    open();
    await userEvent.click(await screen.findByRole("button", { name: "PO-000001" }));
    expect(procurement.orders).toHaveBeenCalledWith("?mine=1&page=1&pageSize=25");
    const preview = await screen.findByRole("dialog", { name: "Preview of PO-000001" });
    expect(await within(preview).findByText("Draft")).toBeInTheDocument();
    expect(within(preview).getByLabelText("Preview warnings")).toHaveTextContent("no delivery date");
    await userEvent.click(within(preview).getByRole("button", { name: "Open order" }));
    expect(location.search).toBe("?order=PO-000001");
    expect(await screen.findByRole("heading", { level: 1, name: "PO-000001" })).toBeInTheDocument();
  });

  it("searches on the server after typing stops, and filters by vendor", async () => {
    open();
    await screen.findByRole("button", { name: "PO-000001" });
    await userEvent.type(screen.getByRole("searchbox", { name: "Search orders" }), "acme");
    await waitFor(() => expect(procurement.orders).toHaveBeenLastCalledWith("?mine=1&q=acme&page=1&pageSize=25"));
    await userEvent.selectOptions(await screen.findByRole("combobox", { name: "Vendor filter" }), "V2");
    await waitFor(() => expect(procurement.orders).toHaveBeenLastCalledWith("?mine=1&q=acme&vendor=V2&page=1&pageSize=25"));
  });

  it("keeps the chosen view in the address and returns to it from an order", async () => {
    procurement.orders.mockResolvedValue({ items: [row({ sent_at: "2026-12-01", next_due: "2020-01-01" })], total: 1 });
    open();
    await userEvent.click(await screen.findByRole("tab", { name: "Late" }));
    expect(location.search).toBe("?view=late");
    await waitFor(() => expect(procurement.orders).toHaveBeenLastCalledWith("?view=late&page=1&pageSize=25"));
    expect(await screen.findByText("Late", { selector: "span" })).toBeInTheDocument();
    await userEvent.click(await screen.findByRole("button", { name: "PO-000001" }));
    await userEvent.click(await screen.findByRole("button", { name: "Open order" }));
    expect(location.search).toBe("?view=late&order=PO-000001");
    await userEvent.click(await screen.findByRole("button", { name: "Purchase orders" }));
    expect(location.search).toBe("?view=late");
    expect(screen.getByRole("tab", { name: "Late" })).toHaveAttribute("aria-selected", "true");
  });

  it("shows the orders waiting for me on their own view", async () => {
    procurement.orderApprovals.mockResolvedValue({ items: [row({ number: "PO-000011", stage: { label: "Finance" }, revision_no: 2 })] });
    open();
    await userEvent.click(await screen.findByRole("tab", { name: "Waiting for me" }));
    expect(await screen.findByText("PO-000011")).toBeInTheDocument();
    expect(screen.getByText("Finance (amendment 2)")).toBeInTheDocument();
  });

  it("lists what is at vendors on its own view", async () => {
    procurement.outside.mockResolvedValue({ items: [{ order: "PO-000030", vendor: "V1", line_no: 1, work_order: "WO-000007", operation: "HEAT", operation_name: "Heat treat", item: "GEAR-1", sent: 60, returned_good: 20, returned_rejected: 0, at_vendor: 40, next_due: "2020-01-01", late: true }] });
    open();
    await userEvent.click(await screen.findByRole("tab", { name: "At vendors" }));
    expect(procurement.outside).toHaveBeenCalledWith("?view=at_vendor");
    expect(await screen.findByLabelText("At vendors")).toHaveTextContent("HEAT Heat treat");
    expect(screen.getByLabelText("At vendors")).toHaveTextContent("2020-01-01 (late)");
  });

  it("says plainly when a view is empty", async () => {
    procurement.orders.mockResolvedValue({ items: [], total: 0 });
    open();
    expect(await screen.findByText("You have no purchase orders yet.")).toBeInTheDocument();
  });
});

describe("ProcurementOrdersPage: an order", () => {
  it("shows its warnings, totals, lines, progress and history, and only the steps it can take", async () => {
    openOrder();
    expect(await screen.findByLabelText("Warnings")).toHaveTextContent("no delivery date");
    expect(screen.getByLabelText("Order lines")).toHaveTextContent("BRG-1");
    expect(screen.getByLabelText("History")).toHaveTextContent("created");
    expect(screen.getByRole("list", { name: "Order progress" })).toHaveTextContent("Created (done)");
    expect(screen.getByRole("button", { name: "Submit for approval" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Approve" }), "approving is only through the stage").not.toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: "Vendor & receiving" }), "nothing to receive before it is sent").not.toBeInTheDocument();
  });

  it("says which projects the shared order serves: planned for and used", async () => {
    openOrder({ projects: [{ project: { id: 3, number: "PRJ-000003", name: "Riverside" }, planned_quantity: 70, used_quantity: 60 }] });
    const served = await screen.findByLabelText("For projects");
    expect(served).toHaveTextContent("PRJ-000003");
    expect(served).toHaveTextContent("planned 70");
    expect(served).toHaveTextContent("used 60");
  });

  it("shows the decision controls only for my stage and sends the reason with a return", async () => {
    procurement.decideOrder.mockResolvedValue(view({ status_label: "Returned" }));
    openOrder({ status_kind: "decision", editable: false, steps: [], stages: [{ id: 1, round: 1, revision_no: 0, label: "Lead", role: "lead", state: "pending" }], my_stage: { label: "Lead", can_decide: true } });
    await userEvent.type(await screen.findByLabelText("Reason (needed to reject or return)"), "Fix the dates");
    await userEvent.click(screen.getByRole("button", { name: "Return for changes" }));
    await waitFor(() => expect(procurement.decideOrder).toHaveBeenCalledWith("PO-000001", { decision: "return", reason: "Fix the dates" }));
    expect(await screen.findByText("Order returned")).toBeInTheDocument();
  });

  it("for a sent order: records the vendor's dates, receives goods and reminds, showing the receiving warnings", async () => {
    const sent = { sent_at: "2026-12-05", approved_at: "2026-12-05" };
    procurement.acknowledgeOrder.mockResolvedValue(view({ status_label: "Acknowledged", ...sent }));
    procurement.receiveOrder.mockResolvedValue({ ...view({ status_label: "Received", ...sent }), receipt_warnings: ["12 received against 10 ordered"] });
    procurement.remindVendor.mockResolvedValue(view(sent));
    openOrder({ status: "SENT", status_label: "Sent to vendor", status_kind: "working", editable: false, steps: [], ...sent });
    await userEvent.click(await screen.findByRole("tab", { name: "Vendor & receiving" }));
    expect(screen.getByLabelText("Confirmed line")).toHaveDisplayValue("1 · BRG-1 (0/10 EA received)");
    await userEvent.type(screen.getByLabelText("Confirmed date"), "2999-01-12");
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
    procurement.amendOrder.mockResolvedValue({ ...view({ approved_at: "2026-12-05", sent_at: "2026-12-05" }), amendment: { revision_no: 1, state: "PENDING", change_percent: 40 } });
    openOrder({ status: "SENT", status_kind: "working", approved_at: "2026-12-05", sent_at: "2026-12-05", editable: false, steps: [] });
    await userEvent.click(await screen.findByRole("tab", { name: "Amendments" }));
    expect(screen.getByLabelText("New quantity")).toHaveAttribute("placeholder", "Now 10");
    await userEvent.type(screen.getByLabelText("New quantity"), "14");
    await userEvent.type(screen.getByLabelText("Reason for the amendment"), "Demand went up");
    await userEvent.click(screen.getByRole("button", { name: "Amend" }));
    await waitFor(() => expect(procurement.amendOrder).toHaveBeenCalledWith("PO-000001", { reason: "Demand went up", lines: [{ line_no: 1, quantity: 14 }] }));
    expect(await screen.findByText("Amendment 1 (40%) waits for approval")).toBeInTheDocument();
  });

  it("shows a pending amendment as was and would be, with its decision for my stage", async () => {
    procurement.decideRevision.mockResolvedValue(view());
    openOrder({ approved_at: "2026-12-05", sent_at: "2026-12-05", editable: false, steps: [], my_revision_stage: { label: "Finance", can_decide: true }, revisions: [{ revision_no: 1, state: "PENDING", change_percent: 40, total_before_minor: 118000, total_after_minor: 165200, reason: "Demand went up" }] });
    const pending = await screen.findByRole("region", { name: "Pending amendment" });
    expect(pending).toHaveTextContent("1,180.00 INR");
    expect(pending).toHaveTextContent("1,652.00 INR");
    await userEvent.click(within(pending).getByRole("button", { name: "Approve amendment" }));
    await waitFor(() => expect(procurement.decideRevision).toHaveBeenCalledWith("PO-000001", 1, { decision: "approve", reason: "" }));
  });

  it("shows the printed order and goes back to the order", async () => {
    procurement.orderPrint.mockResolvedValue({ number: "PO-000001", revision: 0, date: "2026-12-05", currency: "INR", incoterms: "", vendor: { name: "Vendor One" }, ship_to: "Plant 1", lines: [{ line_no: 1, item: "BRG-1", quantity: 10, uom: "EA", unit_price_minor: 10000, line_total_minor: 100000, tax_code: "GST18", deliveries: [{ due_date: "2999-01-10", quantity: 10 }] }], subtotal_minor: 100000, total_minor: 118000, tax_split: { cgst: 9000, sgst: 9000, igst: 0 }, notes: "" });
    openOrder();
    await userEvent.click(await screen.findByRole("button", { name: "Print order" }));
    expect(await screen.findByLabelText("Print PO-000001")).toHaveTextContent("CGST 90.00 INR, SGST 90.00 INR");
    await userEvent.click(screen.getByRole("button", { name: "Back to the order" }));
    expect(await screen.findByLabelText("Order lines")).toBeInTheDocument();
  });

  it("sends material out for an outside operation and receives the parts back", async () => {
    const outsideLine = { ...view().lines[0], outside: { work_order: "WO-000007", operation: "HEAT", sent: 60, at_vendor: 60, returned_good: 0, returned_rejected: 0 } };
    procurement.sendOutside.mockResolvedValue({ ...view({ lines: [outsideLine] }), outside_warnings: ["Purchase order PO-000001 is not approved yet"] });
    procurement.returnOutside.mockResolvedValue({ ...view({ lines: [outsideLine] }), outside_warnings: [], operation: { code: "HEAT", work_order: "WO-000007", completed: true }, non_conformance_suggested: true });
    openOrder({ sent_at: "2026-12-05", approved_at: "2026-12-05", lines: [outsideLine] });
    expect(await screen.findByText(/Outside: WO-000007 HEAT, sent 60, at vendor 60/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("tab", { name: "Outside processing" }));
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
});

describe("ProcurementOrdersPage: raising an order", () => {
  it("creates an order by hand with a vendor picked by name, then opens it", async () => {
    procurement.createOrder.mockResolvedValue(view({ number: "PO-000002" }));
    open();
    await userEvent.click(await screen.findByRole("button", { name: "New order" }));
    expect(location.search).toBe("?new=manual");
    await pick("Vendor", "vendor", /Vendor One/);
    await userEvent.type(screen.getByLabelText("Line 1 item"), "BRG-1");
    await userEvent.clear(screen.getByLabelText("Line 1 quantity"));
    await userEvent.type(screen.getByLabelText("Line 1 quantity"), "5");
    await userEvent.type(screen.getByLabelText("Line 1 price"), "20.5");
    await userEvent.type(screen.getByLabelText("Line 1 tax code"), "GST18");
    expect(screen.getByRole("complementary", { name: "Order summary" })).toHaveTextContent("102.50");
    await userEvent.click(screen.getByRole("button", { name: "Save order" }));
    await waitFor(() => expect(procurement.createOrder).toHaveBeenCalled());
    expect(procurement.createOrder.mock.calls[0][0]).toMatchObject({ vendor: "V1", lines: [{ kind: "ITEM", item: "BRG-1", quantity: 5, unit_price: 20.5, tax_code: "GST18" }] });
    expect(location.search).toBe("?order=PO-000002");
    expect(await screen.findByText("Order created: PO-000002")).toBeInTheDocument();
  });

  it("finds a vendor typed before the vendor list has arrived", async () => {
    let arrive;
    procurement.vendors.mockReturnValue(new Promise((resolve) => { arrive = resolve; }));
    open("/procurement/orders?new=manual");
    await userEvent.type(await screen.findByRole("combobox", { name: "Vendor" }), "seal");
    expect(await screen.findByText("Nothing matches.")).toBeInTheDocument();
    arrive({ items: [{ code: "SEALTEC", name: "SealTec Industrial" }] });
    expect(await screen.findByRole("option", { name: /SealTec Industrial/ })).toBeInTheDocument();
  });

  it("says what is missing instead of sending an order that cannot be saved", async () => {
    open("/procurement/orders?new=manual");
    await userEvent.click(await screen.findByRole("button", { name: "Save order" }));
    const fix = await screen.findByRole("list", { name: "What to fix" });
    expect(fix).toHaveTextContent("Choose a vendor.");
    expect(fix).toHaveTextContent("Line 1: name the item.");
    expect(screen.getByRole("combobox", { name: "Vendor" })).toHaveAttribute("aria-invalid", "true");
    expect(procurement.createOrder).not.toHaveBeenCalled();
  });

  it("fills lines from rows pasted out of a spreadsheet", async () => {
    open("/procurement/orders?new=manual");
    const cell = await screen.findByLabelText("Line 1 item");
    fireEvent.paste(cell, { clipboardData: { getData: () => "BRG-1\t10\t20.5\t2999-01-10\nGEAR-2\t4\t3" } });
    expect(screen.getByLabelText("Line 1 item")).toHaveValue("BRG-1");
    expect(screen.getByLabelText("Line 1 quantity")).toHaveValue(10);
    expect(screen.getByLabelText("Line 1 delivery date")).toHaveValue("2999-01-10");
    expect(screen.getByLabelText("Line 2 item")).toHaveValue("GEAR-2");
    expect(screen.getByLabelText("Line 2 price")).toHaveValue(3);
  });

  it("names the operation on an order line", async () => {
    procurement.createOrder.mockResolvedValue(view());
    open("/procurement/orders?new=manual");
    await pick("Vendor", "V1", /Vendor One/);
    await userEvent.type(screen.getByLabelText("Line 1 item"), "GEAR-1");
    await userEvent.click(screen.getByRole("button", { name: "Line 1: done by the vendor as an operation of a work order" }));
    await userEvent.type(screen.getByLabelText("Line 1 work order"), "WO-000007");
    await userEvent.type(screen.getByLabelText("Line 1 operation"), "HEAT");
    await userEvent.click(screen.getByRole("button", { name: "Save order" }));
    await waitFor(() => expect(procurement.createOrder).toHaveBeenCalled());
    expect(procurement.createOrder.mock.calls[0][0].lines[0].outside).toEqual({ work_order: "WO-000007", operation: "HEAT" });
  });

  it("edits an order that has not been sent, keeping its vendor", async () => {
    procurement.updateOrder.mockResolvedValue(view());
    openOrder();
    await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
    expect(location.search).toBe("?edit=PO-000001");
    expect(await screen.findByRole("combobox", { name: "Vendor" })).toBeDisabled();
    await waitFor(() => expect(screen.getByLabelText("Line 1 item")).toHaveValue("BRG-1"));
    await userEvent.clear(screen.getByLabelText("Line 1 quantity"));
    await userEvent.type(screen.getByLabelText("Line 1 quantity"), "12");
    await userEvent.click(screen.getByRole("button", { name: "Save order" }));
    await waitFor(() => expect(procurement.updateOrder).toHaveBeenCalledWith("PO-000001", expect.objectContaining({ vendor: "V1", lines: [expect.objectContaining({ item: "BRG-1", quantity: 12 })] })));
  });

  it("makes an order from a requisition picked by searching", async () => {
    procurement.requisitions.mockResolvedValue({ items: [{ number: "REQ-000004", title: "Bearings", status: "APPROVED", approved_at: "2026-12-01" }] });
    procurement.orderFromRequisition.mockResolvedValue(view({ number: "PO-000009", source_kind: "REQUISITION", source_ref: "REQ-000004" }));
    open();
    await userEvent.click(await screen.findByRole("button", { name: /Create from/ }));
    await userEvent.click(screen.getByRole("button", { name: /An approved requisition/ }));
    expect(location.search).toBe("?new=requisition");
    await pick("Approved requisition", "REQ", /REQ-000004 Bearings/);
    expect(procurement.requisitions).toHaveBeenLastCalledWith("?status=APPROVED&q=REQ&pageSize=20"); // only approved requisitions can become an order
    await userEvent.click(screen.getByRole("button", { name: "Create order" }));
    await waitFor(() => expect(procurement.orderFromRequisition).toHaveBeenCalledWith({ requisition: "REQ-000004" }));
    expect(location.search).toBe("?order=PO-000009");
  });

  it("releases lines from a contract", async () => {
    mes.agreements.mockResolvedValue({ items: [{ number: "PC-000001", title: "Bearings 2027", vendor_name: "Vendor One" }] });
    procurement.orderFromAgreement.mockResolvedValue(view({ number: "PO-000010" }));
    open("/procurement/orders?new=agreement");
    await pick("Award agreement or contract", "PC", /PC-000001/);
    await userEvent.type(screen.getByLabelText("Release 1 item"), "BRG-1");
    await userEvent.type(screen.getByLabelText("Release 1 quantity"), "10");
    await userEvent.type(screen.getByLabelText("Release 1 due date"), "2999-01-10");
    await userEvent.click(screen.getByRole("button", { name: "Create order" }));
    await waitFor(() => expect(procurement.orderFromAgreement).toHaveBeenCalledWith({ agreement: "PC-000001", lines: [{ item: "BRG-1", quantity: 10, due_date: "2999-01-10" }] }));
  });

  it("orders an operation for a vendor straight from the work order", async () => {
    procurement.orderFromOperation.mockResolvedValue(view({ number: "PO-000020" }));
    open("/procurement/orders?new=operation");
    await userEvent.type(await screen.findByLabelText("Work order"), "WO-000007");
    await userEvent.type(screen.getByLabelText("Operation (code or number)"), "HEAT");
    await userEvent.click(screen.getByRole("button", { name: "Create order" }));
    expect(await screen.findByRole("list", { name: "What to fix" })).toHaveTextContent("Choose the processing vendor.");
    await pick("Processing vendor", "Vendor", /Vendor One/);
    await userEvent.type(screen.getByLabelText("Processing price per part"), "45.5");
    await userEvent.click(screen.getByRole("button", { name: "Create order" }));
    await waitFor(() => expect(procurement.orderFromOperation).toHaveBeenCalledWith({ work_order: "WO-000007", operation: "HEAT", vendor: "V1", unit_price: 45.5 }));
  });
});
