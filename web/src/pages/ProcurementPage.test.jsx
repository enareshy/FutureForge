import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  mes: {
    vendors: vi.fn(), createVendor: vi.fn(), setVendorStatus: vi.fn(), sourcing: vi.fn(), sourcingEvent: vi.fn(), createSourcing: vi.fn(), updateSourcing: vi.fn(),
    removeBidder: vi.fn(), sourcingStep: vi.fn(), agreements: vi.fn(), agreement: vi.fn(), agreementStep: vi.fn(),
  },
}));

import { mes } from "../api.js";
import ProcurementPage from "./ProcurementPage.jsx";

const vendor = (over = {}) => ({ id: 1, code: "PV-A", name: "Alpha Supplies", status: "QUALIFIED", contact: "a@example.com", status_reason: null, ...over });
const bid = (code, over = {}) => ({ id: code === "PV-A" ? 1 : 2, vendor: { code, name: `Vendor ${code}` }, currency: "INR", lead_time_days: 14, total: 3300, notes: null, prices: [], technical: { acceptable: null, score: null, note: null }, commercial: { reviewed: false, note: null, rank: null }, recommended: false, ...over });
const event = (over = {}) => ({
  id: 1, number: "SRC-000001", title: "Bearings and shafts", scope: "Supply 200 bearings", status: "DRAFT", work_order: null, bids_due: null, recommendation: null, recommended_by: null, decision_note: null,
  lines: [{ id: 1, item_number: "BEARING", quantity: 200, uom: "EA" }, { id: 2, item_number: "SHAFT", quantity: 50, uom: "EA" }],
  bidders: [{ id: 1, code: "PV-A", name: "Alpha Supplies", status: "INVITED" }], bids: [], ...over,
});
const agreement = (over = {}) => ({ id: 1, number: "PA-000001", status: "DRAFT", event: { number: "SRC-000001" }, vendor: { code: "PV-A", name: "Alpha Supplies" }, total: 3300, currency: "INR", terms: "Net 30", erp_reference: null, lines: [{ item_number: "BEARING", quantity: 200, uom: "EA", unit_price: 9, amount: 1800 }], ...over });

beforeEach(() => {
  vi.clearAllMocks();
  mes.vendors.mockResolvedValue({ items: [vendor(), vendor({ id: 2, code: "PV-B", name: "Beta", status: "CANDIDATE" })], total: 2 });
  mes.sourcing.mockResolvedValue({ items: [{ id: 1, number: "SRC-000001", title: "Bearings and shafts", status: "DRAFT", bidders: 1, bids: 0 }], total: 1 });
  mes.sourcingEvent.mockResolvedValue(event());
  mes.sourcingStep.mockResolvedValue({});
  mes.agreements.mockResolvedValue({ items: [{ id: 1, number: "PA-000001", status: "DRAFT", total: 3300, currency: "INR", vendor: { code: "PV-A", name: "Alpha Supplies" }, event: "SRC-000001", erp_reference: null }], total: 1 });
  mes.agreement.mockResolvedValue(agreement());
  mes.agreementStep.mockResolvedValue({});
});

describe("ProcurementPage: sourcing", () => {
  it("checks a new event, then starts it and opens it", async () => {
    mes.createSourcing.mockResolvedValue({ number: "SRC-000002" });
    const user = userEvent.setup();
    render(<ProcurementPage />);
    const form = await screen.findByRole("region", { name: "New sourcing event" });
    await user.click(within(form).getByRole("button", { name: "Start" }));
    expect(await screen.findByText("Give the sourcing event a title.")).toBeInTheDocument();
    expect(mes.createSourcing).not.toHaveBeenCalled();
    await user.type(within(form).getByLabelText("Title"), "Seals");
    await user.type(within(form).getByLabelText(/What to buy/), "SEAL=40");
    await user.click(within(form).getByRole("button", { name: "Start" }));
    await waitFor(() => expect(mes.createSourcing).toHaveBeenCalledWith({ title: "Seals", scope: "", lines: [{ item: "SEAL", quantity: 40 }] }));
    await waitFor(() => expect(mes.sourcingEvent).toHaveBeenCalledWith("SRC-000002"));
  });

  it("a draft: invites a qualified vendor, saves the due date, issues the RFP", async () => {
    const user = userEvent.setup();
    render(<ProcurementPage />);
    await user.click(await screen.findByRole("button", { name: "SRC-000001" }));
    const detail = await screen.findByRole("region", { name: "Sourcing SRC-000001" });
    expect(within(within(detail).getByRole("table", { name: "Items to buy" })).getByText("BEARING")).toBeInTheDocument();
    await waitFor(() => expect(mes.vendors).toHaveBeenCalledWith("?status=QUALIFIED"));
    await user.click(within(detail).getByRole("button", { name: "Save due date" }));
    expect(await within(detail).findByText("Choose when bids are due.")).toBeInTheDocument();
    await user.type(within(detail).getByLabelText("Bids due"), "2031-04-01T12:00");
    await user.click(within(detail).getByRole("button", { name: "Save due date" }));
    await waitFor(() => expect(mes.updateSourcing).toHaveBeenCalledWith("SRC-000001", { bids_due: expect.any(String) }));
    await user.click(within(detail).getByRole("button", { name: "Issue RFP" }));
    await waitFor(() => expect(mes.sourcingStep).toHaveBeenCalledWith("SRC-000001", "issue", {}));
    await user.click(within(detail).getByRole("button", { name: "Remove PV-A" }));
    await waitFor(() => expect(mes.removeBidder).toHaveBeenCalledWith("SRC-000001", "PV-A"));
  });

  it("with the RFP out: records a bid that prices every item, and closes bidding", async () => {
    mes.sourcingEvent.mockResolvedValue(event({ status: "RFP_ISSUED" }));
    const user = userEvent.setup();
    render(<ProcurementPage />);
    await user.click(await screen.findByRole("button", { name: "SRC-000001" }));
    const form = await screen.findByRole("region", { name: "Record a bid" });
    await user.selectOptions(within(form).getByLabelText("Vendor that bid"), "PV-A");
    await user.type(within(form).getByLabelText(/Unit prices/), "BEARING=9");
    await user.click(within(form).getByRole("button", { name: "Record bid" }));
    expect(await within(form).findByText("Price every item: missing SHAFT.")).toBeInTheDocument();
    expect(mes.sourcingStep).not.toHaveBeenCalled();
    await user.type(within(form).getByLabelText(/Unit prices/), "{enter}SHAFT=30");
    await user.click(within(form).getByRole("button", { name: "Record bid" }));
    await waitFor(() => expect(mes.sourcingStep).toHaveBeenCalledWith("SRC-000001", "bids", expect.objectContaining({ vendor: "PV-A", currency: "INR", lines: [{ item: "BEARING", unit_price: 9 }, { item: "SHAFT", unit_price: 30 }] })));
    await user.click(screen.getByRole("button", { name: "Close bidding" }));
    await waitFor(() => expect(mes.sourcingStep).toHaveBeenLastCalledWith("SRC-000001", "close-bidding", {}));
  });

  it("under review: saves a technical and a commercial review, and recommends with a letter", async () => {
    mes.sourcingEvent.mockResolvedValue(event({ status: "UNDER_REVIEW", bids: [bid("PV-A")] }));
    const user = userEvent.setup();
    render(<ProcurementPage />);
    await user.click(await screen.findByRole("button", { name: "SRC-000001" }));
    const tech = await screen.findByRole("group", { name: "Technical review of PV-A" });
    await user.click(within(tech).getByRole("button", { name: "Save technical review of PV-A" }));
    expect(await screen.findByText("Say whether the bid is technically acceptable.")).toBeInTheDocument();
    await user.selectOptions(within(tech).getByLabelText("Acceptable (PV-A)"), "true");
    await user.type(within(tech).getByLabelText("Score (PV-A)"), "88");
    await user.click(within(tech).getByRole("button", { name: "Save technical review of PV-A" }));
    await waitFor(() => expect(mes.sourcingStep).toHaveBeenCalledWith("SRC-000001", "technical-review", { vendor: "PV-A", acceptable: true, score: 88, note: "" }));
    await user.click(screen.getByRole("button", { name: "Mark commercial review of PV-A done" }));
    await waitFor(() => expect(mes.sourcingStep).toHaveBeenLastCalledWith("SRC-000001", "commercial-review", { vendor: "PV-A", note: "" }));
    const rec = screen.getByRole("region", { name: "Recommend" });
    expect(within(rec).getByText("Still to review: PV-A.")).toBeInTheDocument();
    await user.click(within(rec).getByRole("button", { name: "Recommend" }));
    expect(await screen.findByText("Choose the vendor you recommend.")).toBeInTheDocument();
    await user.selectOptions(within(rec).getByLabelText("Recommended vendor"), "PV-A");
    await user.type(within(rec).getByLabelText("Letter"), "Best value");
    await user.click(within(rec).getByRole("button", { name: "Recommend" }));
    await waitFor(() => expect(mes.sourcingStep).toHaveBeenLastCalledWith("SRC-000001", "recommend", { vendor: "PV-A", recommendation: "Best value" }));
  });

  it("recommended: shows the letter; approving, returning (needs a reason) and awarding", async () => {
    mes.sourcingEvent.mockResolvedValue(event({ status: "RECOMMENDED", recommendation: "Best value", recommended_by: "Priya", bids: [bid("PV-A", { recommended: true, technical: { acceptable: true, score: 88 }, commercial: { reviewed: true, rank: 1 } })] }));
    const user = userEvent.setup();
    render(<ProcurementPage />);
    await user.click(await screen.findByRole("button", { name: "SRC-000001" }));
    const detail = await screen.findByRole("region", { name: "Sourcing SRC-000001" });
    expect(within(detail).getByText(/Best value/)).toBeInTheDocument();
    expect(within(detail).getByText(/by Priya/)).toBeInTheDocument();
    expect(within(detail).getByText("(recommended)")).toBeInTheDocument();
    await user.click(within(detail).getByRole("button", { name: "Return for review" }));
    expect(await within(detail).findByText("Say why it is returned.")).toBeInTheDocument();
    await user.type(within(detail).getByLabelText("Note or reason"), "Re-bid");
    await user.click(within(detail).getByRole("button", { name: "Return for review" }));
    await waitFor(() => expect(mes.sourcingStep).toHaveBeenCalledWith("SRC-000001", "return", { reason: "Re-bid" }));
    await user.click(within(detail).getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(mes.sourcingStep).toHaveBeenLastCalledWith("SRC-000001", "approve", { note: "Re-bid" }));
  });

  it("approved: awards with terms", async () => {
    mes.sourcingEvent.mockResolvedValue(event({ status: "APPROVED" }));
    const user = userEvent.setup();
    render(<ProcurementPage />);
    await user.click(await screen.findByRole("button", { name: "SRC-000001" }));
    const award = await screen.findByRole("group", { name: "Award" });
    await user.type(within(award).getByLabelText("Terms"), "Net 30");
    await user.click(within(award).getByRole("button", { name: /Award and create/ }));
    await waitFor(() => expect(mes.sourcingStep).toHaveBeenCalledWith("SRC-000001", "award", { terms: "Net 30" }));
  });

  it("an awarded event offers no further steps", async () => {
    mes.sourcingEvent.mockResolvedValue(event({ status: "AWARDED" }));
    const user = userEvent.setup();
    render(<ProcurementPage />);
    await user.click(await screen.findByRole("button", { name: "SRC-000001" }));
    const detail = await screen.findByRole("region", { name: "Sourcing SRC-000001" });
    expect(within(detail).queryByRole("button", { name: "Cancel event" })).toBeNull();
    expect(within(detail).queryByRole("button", { name: "Issue RFP" })).toBeNull();
  });
});

describe("ProcurementPage: vendors and agreements", () => {
  it("lists vendors, adds one after checking, and changes a status with a reason", async () => {
    mes.createVendor.mockResolvedValue({});
    mes.setVendorStatus.mockResolvedValue({});
    const user = userEvent.setup();
    render(<ProcurementPage />);
    await user.click(screen.getByRole("tab", { name: "Vendors" }));
    const table = await screen.findByRole("table", { name: "Vendors" });
    expect(within(table).getByText("Alpha Supplies")).toBeInTheDocument();
    const form = screen.getByRole("region", { name: "New vendor" });
    await user.click(within(form).getByRole("button", { name: "Add vendor" }));
    expect(await screen.findByText("Give the vendor a code.")).toBeInTheDocument();
    await user.type(within(form).getByLabelText("Code"), "PV-C");
    await user.type(within(form).getByLabelText("Name"), "Gamma");
    await user.click(within(form).getByRole("button", { name: "Add vendor" }));
    await waitFor(() => expect(mes.createVendor).toHaveBeenCalledWith({ code: "PV-C", name: "Gamma", contact: "" }));
    await user.type(screen.getByLabelText("Reason for a suspension or disqualification"), "Failed audit");
    await user.click(within(table).getByRole("button", { name: "Suspended PV-A" }));
    await waitFor(() => expect(mes.setVendorStatus).toHaveBeenCalledWith("PV-A", { status: "SUSPENDED", reason: "Failed audit" }));
    await user.click(within(table).getByRole("button", { name: "Qualified PV-B" }));
    await waitFor(() => expect(mes.setVendorStatus).toHaveBeenLastCalledWith("PV-B", { status: "QUALIFIED", reason: "Failed audit" }));
  });

  it("a draft agreement is sent to the ERP; a sent one needs the ERP's reference to be confirmed", async () => {
    const user = userEvent.setup();
    render(<ProcurementPage />);
    await user.click(screen.getByRole("tab", { name: "Purchase agreements" }));
    await user.click(await screen.findByRole("button", { name: "PA-000001" }));
    const detail = await screen.findByRole("region", { name: "Agreement PA-000001" });
    expect(within(within(detail).getByRole("table", { name: "Agreement lines" })).getByText("1800")).toBeInTheDocument();
    await user.click(within(detail).getByRole("button", { name: "Send to ERP" }));
    await waitFor(() => expect(mes.agreementStep).toHaveBeenCalledWith("PA-000001", "send", {}));
  });

  it("confirming needs the ERP reference", async () => {
    mes.agreement.mockResolvedValue(agreement({ status: "SENT" }));
    const user = userEvent.setup();
    render(<ProcurementPage />);
    await user.click(screen.getByRole("tab", { name: "Purchase agreements" }));
    await user.click(await screen.findByRole("button", { name: "PA-000001" }));
    const detail = await screen.findByRole("region", { name: "Agreement PA-000001" });
    await user.click(within(detail).getByRole("button", { name: "Confirm executed" }));
    expect(await within(detail).findByText("Enter the reference the ERP gave.")).toBeInTheDocument();
    expect(mes.agreementStep).not.toHaveBeenCalled();
    await user.type(within(detail).getByLabelText("ERP reference"), "ERP-PO-1");
    await user.click(within(detail).getByRole("button", { name: "Confirm executed" }));
    await waitFor(() => expect(mes.agreementStep).toHaveBeenCalledWith("PA-000001", "confirm", { erp_reference: "ERP-PO-1" }));
  });
});
