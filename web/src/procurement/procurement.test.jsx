import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";

vi.mock("../api.js", () => ({
  getToken: () => "token",
  procurement: { planRequisitions: vi.fn(), approveSupplier: vi.fn(), dock: vi.fn(), dockOrder: vi.fn(), receiveLine: vi.fn(), decideLot: vi.fn(), inspections: vi.fn() },
}));
vi.mock("../live/useLive.ts", () => ({ useLive: vi.fn() }));
import { procurement } from "../api.js";
import { BuyingList } from "./BuyingList.tsx";
import { Dock } from "./Dock.tsx";

const list = {
  suppliers: [{ vendor: "CASTWELL", name: "Castwell Foundry", requisitions: 2, approvable: 2, needs: [{ need_by: "2026-12-23", lines: [
    { requisition: "REQ-000001", line_no: 1, item: "CAST-IMP", item_name: "Casing, stainless", quantity: 6, uom: "EA", status: "DRAFT", why: "customer order DM-000001 needs 6", can_approve: true },
  ] }] }],
};

describe("the buying list", () => {
  beforeEach(() => { vi.clearAllMocks(); procurement.planRequisitions.mockResolvedValue(list); });

  it("groups the plan's requisitions by supplier and need date and says why each line exists", async () => {
    render(<BuyingList />);
    expect(await screen.findByText("Castwell Foundry")).toBeInTheDocument();
    expect(screen.getByText(/Needed by 2026-12-23/)).toBeInTheDocument();
    expect(screen.getByText("customer order DM-000001 needs 6")).toBeInTheDocument();
  });

  it("approves everything for a supplier in one tap and says what could not be approved, and why", async () => {
    procurement.approveSupplier.mockResolvedValue({ vendor: "CASTWELL", submitted: ["REQ-000001", "REQ-000002"], approved: ["REQ-000001"], skipped: [{ requisition: "REQ-000002", why: "Your limit is lower than this amount" }] });
    render(<BuyingList />);
    await userEvent.click(await screen.findByRole("button", { name: "Approve all for Castwell Foundry" }));
    await waitFor(() => expect(procurement.approveSupplier).toHaveBeenCalledWith("CASTWELL"));
    const result = await screen.findByRole("status");
    expect(within(result).getByText(/1 requisition approved/)).toBeInTheDocument();
    expect(within(result).getByText(/Your limit is lower than this amount/)).toBeInTheDocument();
  });

  it("says so when nothing is waiting", async () => {
    procurement.planRequisitions.mockResolvedValue({ suppliers: [] });
    render(<BuyingList />);
    expect(await screen.findByText(/Nothing is waiting to be bought/)).toBeInTheDocument();
  });
});

const view = {
  order: "PO-000003", vendor: "STEELCO", matched: false, flags: 1,
  lines: [{
    line_no: 1, item: "TUBE-MS", item_name: "Tube, mild steel", uom: "EA", ordered: 120, delivered: 60, in_transit: 60, in_transit_expected: "2026-12-30", carrier: "DHL", invoiced: 60,
    ordered_price_minor: 10000, invoiced_price_minor: 10500, price_diff_percent: 5, tolerance: { price_percent: 2, quantity_percent: 0, over_percent: 10, under_percent: 0 },
    flags: [{ kind: "price", text: "Invoiced at 105 against 100 ordered: 5% (the limit is 2%)" }], matched: false,
    lots: [{ receipt_id: 1, lot_number: "TB-1", quantity: 30, lot_status: "QUARANTINED", inspection_id: 9, inspection_status: "PENDING", reject_reason: "" }],
  }],
};

describe("the dock", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    procurement.dock.mockResolvedValue({ items: [{ order: "PO-000003", vendor: "STEELCO", vendor_name: "Steelco", next_date: "2026-12-30", in_transit: true, lines: 1 }] });
    procurement.dockOrder.mockResolvedValue(view);
  });

  it("lists what is expected, then shows ordered, delivered, on the way and invoiced side by side with the check that failed", async () => {
    render(<MemoryRouter><Dock /></MemoryRouter>);
    await userEvent.click(await screen.findByRole("button", { name: /PO-000003/ }));
    expect(await screen.findByText("Tube, mild steel")).toBeInTheDocument();
    for (const [k, v] of [["ordered", "120"], ["delivered", "60"], ["on-the-way", "60"], ["invoiced", "60"]]) expect(document.querySelector(`[data-figure="${k}"]`)).toHaveTextContent(v);
    expect(screen.getByText(/5% \(the limit is 2%\)/)).toBeInTheDocument();
    expect(screen.getByText(/with DHL, expected 2026-12-30/)).toBeInTheDocument();
  });

  it("receives a quantity against the line", async () => {
    procurement.receiveLine.mockResolvedValue({ receipt_warnings: [], inspection_id: null });
    render(<MemoryRouter><Dock /></MemoryRouter>);
    await userEvent.click(await screen.findByRole("button", { name: /PO-000003/ }));
    await userEvent.type(await screen.findByLabelText(/Quantity received/), "30");
    await userEvent.click(screen.getByRole("button", { name: "Receive" }));
    await waitFor(() => expect(procurement.receiveLine).toHaveBeenCalledWith("PO-000003", expect.objectContaining({ line: 1, quantity: 30, location: "STORES" })));
  });

  it("accepts a lot at once, and rejects only with a reason", async () => {
    procurement.decideLot.mockResolvedValue({ return: "RTV-000001" });
    render(<MemoryRouter><Dock /></MemoryRouter>);
    await userEvent.click(await screen.findByRole("button", { name: /PO-000003/ }));
    await userEvent.click(await screen.findByRole("button", { name: "Reject" }));
    const confirm = screen.getByRole("button", { name: "Reject this lot" });
    expect(confirm).toBeDisabled();
    await userEvent.type(screen.getByLabelText("Why is it rejected?"), "wall too thin");
    await userEvent.click(confirm);
    await waitFor(() => expect(procurement.decideLot).toHaveBeenCalledWith(9, { decision: "REJECT", reason: "wall too thin" }));
    expect(await screen.findByText(/Return RTV-000001 made/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Accept" }));
    await waitFor(() => expect(procurement.decideLot).toHaveBeenCalledWith(9, { decision: "ACCEPT" }));
  });

  it("is the one receiving screen: due this week, lots to inspect and the details of the full receiving page (D14)", async () => {
    const soon = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
    procurement.dock.mockResolvedValue({ items: [
      { order: "PO-000003", vendor: "STEELCO", vendor_name: "Steelco", next_date: soon, in_transit: true, lines: 1 },
      { order: "PO-000009", vendor: "BOLTS", vendor_name: "Bolts Ltd", next_date: "2099-01-01", in_transit: false, lines: 2 },
    ] });
    procurement.inspections.mockResolvedValue({ items: [{ id: 9, order: "PO-000003", item: "TUBE-1", lot_number: "TB-1", quantity: 30 }] });
    render(<MemoryRouter initialEntries={["/procurement/dock?due=week&show=inspect"]}><Dock /></MemoryRouter>);
    expect(await screen.findByRole("heading", { name: "Due this week (1)" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /PO-000009/ })).toBeNull();
    expect(await screen.findByRole("heading", { name: "Waiting for inspection (1)" })).toBeInTheDocument();
    expect(procurement.inspections).toHaveBeenCalledWith("?status=PENDING");
    await userEvent.click(screen.getByRole("button", { name: "Show everything expected" }));
    expect(await screen.findByRole("button", { name: /PO-000009/ })).toBeInTheDocument();
    for (const tab of ["returns", "review", "inspect", "setup"]) expect(document.querySelector(`[data-detail="${tab}"]`)).toHaveAttribute("href", `/procurement/receiving?tab=${tab}`);
  });
});
