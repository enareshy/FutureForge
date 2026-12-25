import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  procurement: {
    requisitions: vi.fn(), requisition: vi.fn(), createRequisition: vi.fn(), updateRequisition: vi.fn(), requisitionStep: vi.fn(), decideRequisition: vi.fn(), requisitionApprovals: vi.fn(),
    copyRequisition: vi.fn(), saveRequisitionTemplate: vi.fn(), addRequisitionAttachment: vi.fn(), removeRequisitionAttachment: vi.fn(), requisitionsFromShortages: vi.fn(), consolidateRequisitions: vi.fn(), costCentres: vi.fn(),
    catalogue: vi.fn(),
  },
}));

import { procurement } from "../api.js";
import ProcurementRequisitionsPage from "./ProcurementRequisitionsPage.jsx";

const row = (extra = {}) => ({ id: 1, number: "REQ-000001", title: "Bearings", status: "DRAFT", status_label: "Draft", status_kind: "start", total_minor: 100000, currency: "INR", need_by: "2026-12-31", warnings: [], ...extra });
const view = (extra = {}) => ({
  ...row(), cost_centre: null, editable: true, steps: [{ code: "submit", label: "Submit for approval", verb: "submit" }, { code: "approve", label: "Approve", verb: "approve" }], my_stage: null,
  warnings: ["Cost centre CC-1 would be over its budget: 2000 against 1000"], lines: [{ id: 5, line_no: 1, kind: "ITEM", item_number: "BRG-1", description: "", quantity: 10, uom: "EA", price_minor: 10000, currency: "INR", line_total_minor: 100000 }],
  stages: [{ id: 9, round: 1, stage_no: 1, label: "Buyer lead", role: "buyer-lead", state: "pending" }], attachments: [], history: [{ id: 1, at: "2026-12-05", actor: "ana", action: "CREATED", details: {} }], ...extra,
});
const page = (at = "/procurement/requisitions") => render(<MemoryRouter initialEntries={[at]}><ProcurementRequisitionsPage /></MemoryRouter>);

beforeEach(() => {
  vi.clearAllMocks();
  procurement.requisitions.mockResolvedValue({ items: [row()] });
  procurement.requisitionApprovals.mockResolvedValue({ items: [] });
  procurement.costCentres.mockResolvedValue({ items: [{ id: 1, code: "CC-1", name: "Machine shop" }] });
  procurement.requisition.mockResolvedValue(view());
});

describe("ProcurementRequisitionsPage: the list", () => {
  it("lists my requisitions with status and value, and opens one", async () => {
    page();
    const open = await screen.findByRole("button", { name: /Bearings/ });
    expect(procurement.requisitions).toHaveBeenCalledWith("?mine=1");
    expect(screen.getByRole("table")).toHaveTextContent("Draft");
    await userEvent.click(open);
    expect(await screen.findByRole("heading", { name: "Bearings" })).toBeInTheDocument();
    expect(procurement.requisition).toHaveBeenCalledWith("REQ-000001");
  });

  it("shows the requisitions waiting for me on their own view, with my step", async () => {
    procurement.requisitionApprovals.mockResolvedValue({ items: [row({ number: "REQ-000009", stage: { label: "Finance" } })] });
    page();
    await userEvent.click(await screen.findByRole("tab", { name: "Waiting for me" }));
    expect(await screen.findByText("REQ-000009")).toBeInTheDocument();
    expect(screen.getByText("Finance")).toBeInTheDocument();
  });

  it("makes one sourcing event from the ticked approved requisitions", async () => {
    procurement.requisitions.mockResolvedValue({ items: [row({ number: "REQ-000007", status_kind: "approved", status_label: "Approved" })] });
    procurement.consolidateRequisitions.mockResolvedValue({ event: { number: "SRC-000001" }, requisitions: ["REQ-000007"] });
    page();
    await userEvent.click(await screen.findByLabelText("Select REQ-000007"));
    await userEvent.click(screen.getByRole("button", { name: /Make one sourcing event from 1 approved/ }));
    await waitFor(() => expect(procurement.consolidateRequisitions).toHaveBeenCalledWith({ requisitions: ["REQ-000007"] }));
    expect(await screen.findByText(/Sourcing event SRC-000001 created/)).toBeInTheDocument();
  });

  it("makes a draft from a work-order shortage and opens it", async () => {
    procurement.requisitionsFromShortages.mockResolvedValue({ requisition: { number: "REQ-000011" } });
    page();
    await userEvent.click(await screen.findByRole("button", { name: "From a shortage" }));
    const panel = await screen.findByRole("dialog", { name: "Requisition from a shortage" });
    await userEvent.type(within(panel).getByLabelText("Work order number"), "WO-000004");
    await userEvent.click(within(panel).getByRole("button", { name: "Create draft" }));
    await waitFor(() => expect(procurement.requisitionsFromShortages).toHaveBeenCalledWith({ work_order: "WO-000004" }));
    await waitFor(() => expect(procurement.requisition).toHaveBeenCalledWith("REQ-000011"));
  });
});

describe("ProcurementRequisitionsPage: the form", () => {
  it("checks what is plainly missing, then creates with the prices as typed", async () => {
    procurement.createRequisition.mockResolvedValue(view({ number: "REQ-000002" }));
    page();
    await userEvent.click(await screen.findByRole("button", { name: "New requisition" }));
    await userEvent.click(await screen.findByRole("button", { name: "Save draft" }));
    expect(screen.getByRole("list", { name: "What to fix" })).toHaveTextContent("Give the requisition a title.");
    expect(procurement.createRequisition).not.toHaveBeenCalled();
    await userEvent.type(screen.getByLabelText("Title"), "Fasteners");
    await userEvent.type(screen.getByLabelText("Line 1 item"), "FST-1");
    await userEvent.clear(screen.getByLabelText("Line 1 quantity"));
    await userEvent.type(screen.getByLabelText("Line 1 quantity"), "20");
    await userEvent.type(screen.getByLabelText("Line 1 price"), "12.5");
    expect(screen.getByText("250.00")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Save draft" }));
    await waitFor(() => expect(procurement.createRequisition).toHaveBeenCalled());
    const body = procurement.createRequisition.mock.calls[0][0];
    expect(body.title).toBe("Fasteners");
    expect(body.lines).toEqual([{ kind: "ITEM", item: "FST-1", description: "", quantity: 20, uom: "EA", price: 12.5 }]);
  });

  it("adds a line from the contract catalogue at its agreed price", async () => {
    procurement.catalogue.mockResolvedValue({ items: [{ agreement: "AGR-1", item_number: "BRG-2", vendor: "SKF", unit_price: 42, currency: "INR", uom: "EA", min_quantity: 5 }] });
    page("/procurement/requisitions?new=1");
    await userEvent.type(await screen.findByRole("searchbox", { name: "Search the catalogue" }), "BRG");
    await userEvent.click(screen.getByRole("button", { name: "Search" }));
    await userEvent.click(await screen.findByRole("button", { name: "Add BRG-2 from SKF" }));
    expect(screen.getByLabelText("Line 1 item")).toHaveValue("BRG-2");
    expect(screen.getByLabelText("Line 1 quantity")).toHaveValue(5);
    expect(screen.getByLabelText("Line 1 price")).toHaveValue(42);
  });

  it("edits a draft and saves it to the same number", async () => {
    procurement.updateRequisition.mockResolvedValue(view());
    page("/procurement/requisitions?edit=REQ-000001");
    const title = await screen.findByLabelText("Title");
    expect(title).toHaveValue("Bearings");
    await userEvent.type(title, " for line 2");
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(procurement.updateRequisition).toHaveBeenCalledWith("REQ-000001", expect.objectContaining({ title: "Bearings for line 2" })));
  });
});

describe("ProcurementRequisitionsPage: one requisition", () => {
  it("shows warnings, lines, the approval route and history; approving is only through the stage", async () => {
    page("/procurement/requisitions?req=REQ-000001");
    expect(await screen.findByLabelText("Warnings")).toHaveTextContent("over its budget");
    expect(screen.getByRole("table", { name: "Lines" })).toHaveTextContent("BRG-1");
    expect(screen.getByRole("button", { name: "Submit for approval" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Approve" }), "approving is only through the stage").not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("tab", { name: "Approval" }));
    expect(await screen.findByRole("list", { name: "Approval route" })).toHaveTextContent("Buyer lead");
    await userEvent.click(screen.getByRole("tab", { name: "History" }));
    expect(await screen.findByRole("list", { name: "History" })).toHaveTextContent("created");
  });

  it("takes a step and says so", async () => {
    procurement.requisitionStep.mockResolvedValue(view({ status_label: "In approval", status_kind: "decision", steps: [] }));
    page("/procurement/requisitions?req=REQ-000001");
    await userEvent.click(await screen.findByRole("button", { name: "Submit for approval" }));
    await waitFor(() => expect(procurement.requisitionStep).toHaveBeenCalledWith("REQ-000001", "submit", { reason: "" }));
    expect(await screen.findByText("In approval")).toBeInTheDocument();
  });

  it("shows the decision card only when it is my stage, and a return needs a reason", async () => {
    procurement.requisition.mockResolvedValue(view({ status_kind: "decision", editable: false, steps: [], my_stage: { label: "Buyer lead", role: "buyer-lead", can_decide: true } }));
    procurement.decideRequisition.mockResolvedValue(view({ status_kind: "working", status_label: "Returned", editable: true, my_stage: null }));
    page("/procurement/requisitions?req=REQ-000001");
    const card = await screen.findByRole("region", { name: "Your decision" });
    await userEvent.click(within(card).getByRole("button", { name: "Return for changes" }));
    const send = within(card).getByRole("button", { name: "Return for changes" });
    expect(send).toBeDisabled();
    await userEvent.type(within(card).getByLabelText("What should be changed?"), "Add drawings");
    await userEvent.click(send);
    await waitFor(() => expect(procurement.decideRequisition).toHaveBeenCalledWith("REQ-000001", { decision: "return", reason: "Add drawings" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Your decision" })).toBeNull());
  });

  it("has no decision card when the stage is someone else's", async () => {
    page("/procurement/requisitions?req=REQ-000001");
    await screen.findByRole("heading", { name: "Bearings" });
    expect(screen.queryByRole("region", { name: "Your decision" })).toBeNull();
  });

  it("copies into a new draft from the More menu and opens the copy", async () => {
    procurement.copyRequisition.mockResolvedValue({ number: "REQ-000012" });
    page("/procurement/requisitions?req=REQ-000001");
    await userEvent.click(await screen.findByRole("button", { name: /More/ }));
    await userEvent.click(screen.getByRole("button", { name: /Copy into a new draft/ }));
    await waitFor(() => expect(procurement.copyRequisition).toHaveBeenCalledWith("REQ-000001"));
    await waitFor(() => expect(procurement.requisition).toHaveBeenCalledWith("REQ-000012"));
  });
});
