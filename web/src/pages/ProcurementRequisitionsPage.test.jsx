import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  procurement: {
    requisitions: vi.fn(), requisition: vi.fn(), createRequisition: vi.fn(), updateRequisition: vi.fn(), requisitionStep: vi.fn(), decideRequisition: vi.fn(), requisitionApprovals: vi.fn(),
    copyRequisition: vi.fn(), saveRequisitionTemplate: vi.fn(), addRequisitionAttachment: vi.fn(), removeRequisitionAttachment: vi.fn(), requisitionsFromShortages: vi.fn(), consolidateRequisitions: vi.fn(), costCentres: vi.fn(),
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

beforeEach(() => {
  vi.clearAllMocks();
  procurement.requisitions.mockResolvedValue({ items: [row()] });
  procurement.requisitionApprovals.mockResolvedValue({ items: [] });
  procurement.costCentres.mockResolvedValue({ items: [{ id: 1, code: "CC-1", name: "Machine shop" }] });
  procurement.requisition.mockResolvedValue(view());
});

describe("ProcurementRequisitionsPage", () => {
  it("lists my requisitions and opens one with its warnings, lines, stages and history", async () => {
    render(<MemoryRouter><ProcurementRequisitionsPage /></MemoryRouter>);
    await userEvent.click(await screen.findByRole("button", { name: "REQ-000001" }));
    expect(procurement.requisitions).toHaveBeenCalledWith("?mine=1");
    expect(await screen.findByLabelText("Warnings")).toHaveTextContent("over its budget");
    expect(screen.getByLabelText("Approval stages")).toHaveTextContent("Buyer lead (buyer-lead): pending");
    expect(screen.getByLabelText("History")).toHaveTextContent("created");
    expect(screen.getByRole("button", { name: "Submit for approval" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Approve" }), "approving is only through the stage").not.toBeInTheDocument();
  });

  it("creates a requisition with prices turned into minor units", async () => {
    procurement.createRequisition.mockResolvedValue(view({ number: "REQ-000002" }));
    render(<MemoryRouter><ProcurementRequisitionsPage /></MemoryRouter>);
    await userEvent.click(await screen.findByRole("button", { name: "New requisition" }));
    await userEvent.type(screen.getByLabelText("Title"), "Fasteners");
    await userEvent.type(screen.getByLabelText("Line 1 item"), "FST-1");
    await userEvent.clear(screen.getByLabelText("Line 1 quantity"));
    await userEvent.type(screen.getByLabelText("Line 1 quantity"), "20");
    await userEvent.type(screen.getByLabelText("Line 1 price"), "12.5");
    await userEvent.click(screen.getByRole("button", { name: "Save requisition" }));
    await waitFor(() => expect(procurement.createRequisition).toHaveBeenCalled());
    const body = procurement.createRequisition.mock.calls[0][0];
    expect(body.title).toBe("Fasteners");
    expect(body.lines).toEqual([{ kind: "ITEM", item: "FST-1", description: "", quantity: 20, uom: "EA", price: 12.5 }]);
  });

  it("shows the decision controls only when it is my stage, and sends the reason with a return", async () => {
    procurement.requisition.mockResolvedValue(view({ status_kind: "decision", editable: false, steps: [], my_stage: { label: "Buyer lead", role: "buyer-lead", can_decide: true } }));
    procurement.decideRequisition.mockResolvedValue(view({ status_kind: "working", status_label: "Returned", editable: true, my_stage: null }));
    render(<MemoryRouter><ProcurementRequisitionsPage /></MemoryRouter>);
    await userEvent.click(await screen.findByRole("button", { name: "REQ-000001" }));
    await userEvent.type(await screen.findByLabelText("Reason (needed to reject or return)"), "Add drawings");
    await userEvent.click(screen.getByRole("button", { name: "Return for changes" }));
    await waitFor(() => expect(procurement.decideRequisition).toHaveBeenCalledWith("REQ-000001", { decision: "return", reason: "Add drawings" }));
  });

  it("consolidates ticked approved requisitions into a sourcing event", async () => {
    procurement.requisitions.mockResolvedValue({ items: [row({ number: "REQ-000007", status_kind: "approved", status_label: "Approved" })] });
    procurement.consolidateRequisitions.mockResolvedValue({ event: { number: "SRC-000001" }, requisitions: ["REQ-000007"] });
    render(<MemoryRouter><ProcurementRequisitionsPage /></MemoryRouter>);
    await userEvent.click(await screen.findByLabelText("Select REQ-000007"));
    await userEvent.click(screen.getByRole("button", { name: /Consolidate 1 into a sourcing event/ }));
    await waitFor(() => expect(procurement.consolidateRequisitions).toHaveBeenCalledWith({ requisitions: ["REQ-000007"] }));
    expect(await screen.findByText("Sourcing event SRC-000001 created")).toBeInTheDocument();
  });

  it("shows the requisitions waiting for me on their own tab", async () => {
    procurement.requisitionApprovals.mockResolvedValue({ items: [row({ number: "REQ-000009", stage: { label: "Finance" } })] });
    render(<MemoryRouter><ProcurementRequisitionsPage /></MemoryRouter>);
    await userEvent.click(await screen.findByRole("tab", { name: "Waiting for me" }));
    expect(await screen.findByText("REQ-000009")).toBeInTheDocument();
    expect(screen.getByText("Finance")).toBeInTheDocument();
  });
});
