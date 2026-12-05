import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  procurement: { reorderProposals: vi.fn(), reorderPoints: vi.fn(), saveReorderPoint: vi.fn(), deleteReorderPoint: vi.fn(), reorderRequisition: vi.fn(), changeProposals: vi.fn(), changeRequisition: vi.fn() },
}));

import { procurement } from "../api.js";
import ProcurementSourcesPage from "./ProcurementSourcesPage.jsx";

beforeEach(() => {
  vi.clearAllMocks();
  procurement.reorderProposals.mockResolvedValue({ note: "Available = on hand + on order", items: [{ item: "NUT", name: "Nut", on_hand: 2, on_order: 0, on_requisition: 0, available: 2, reorder_point: 10, order_up_to: 50, suggested_quantity: 48, preferred_vendor: "V1" }] });
  procurement.reorderPoints.mockResolvedValue({ items: [{ item: "NUT", name: "Nut", reorder_point: 10, order_up_to: 50, preferred_vendor: "V1" }] });
  procurement.changeProposals.mockResolvedValue({ note: "Enter the quantity", items: [{ change: "ECO-1", change_title: "New seal", item: "SEAL", name: "Seal", on_hand: 0, on_order: 0, on_requisition: 0 }], covered: [{ item: "NUT", change: "ECO-1" }] });
  procurement.reorderRequisition.mockResolvedValue({ number: "REQ-000009" });
  procurement.changeRequisition.mockResolvedValue({ number: "REQ-000010" });
  procurement.saveReorderPoint.mockResolvedValue({});
  procurement.deleteReorderPoint.mockResolvedValue({ deleted: true });
});

describe("ProcurementSourcesPage", () => {
  it("makes one requisition from the reorder proposals that are checked, with the quantity as edited", async () => {
    render(<ProcurementSourcesPage />);
    expect(await screen.findByText("Available = on hand + on order")).toBeInTheDocument();
    const make = screen.getByRole("button", { name: "Make a requisition from the checked items" });
    expect(make).toBeDisabled();
    await userEvent.click(screen.getByLabelText("Order NUT"));
    const q = screen.getByLabelText("Quantity of NUT");
    await userEvent.clear(q);
    await userEvent.type(q, "40");
    await userEvent.click(make);
    await waitFor(() => expect(procurement.reorderRequisition).toHaveBeenCalledWith({ items: [{ item: "NUT", quantity: 40 }] }));
    expect(await screen.findByText("Requisition REQ-000009 made from the reorder proposals.")).toBeInTheDocument();
  });

  it("saves and removes reorder points", async () => {
    render(<ProcurementSourcesPage />);
    await userEvent.click(await screen.findByRole("tab", { name: "Reorder points" }));
    await userEvent.type(await screen.findByLabelText("Item"), "BOLT");
    await userEvent.type(screen.getByLabelText("Reorder point"), "5");
    await userEvent.type(screen.getByLabelText("Order up to"), "25");
    await userEvent.click(screen.getByRole("button", { name: "Save reorder point" }));
    await waitFor(() => expect(procurement.saveReorderPoint).toHaveBeenCalledWith({ item: "BOLT", reorder_point: 5, order_up_to: 25 }));
    await userEvent.click(screen.getByRole("button", { name: "Remove NUT" }));
    await waitFor(() => expect(procurement.deleteReorderPoint).toHaveBeenCalledWith("NUT"));
  });

  it("asks for the quantity before making a requisition from a released change", async () => {
    render(<ProcurementSourcesPage />);
    await userEvent.click(await screen.findByRole("tab", { name: "From released changes" }));
    const button = await screen.findByRole("button", { name: "Make a requisition for SEAL" });
    expect(button).toBeDisabled();
    await userEvent.type(screen.getByLabelText("Quantity of SEAL for ECO-1"), "12");
    await userEvent.click(button);
    await waitFor(() => expect(procurement.changeRequisition).toHaveBeenCalledWith({ change: "ECO-1", lines: [{ item: "SEAL", quantity: 12 }] }));
    expect(await screen.findByText("Requisition REQ-000010 made for change ECO-1.")).toBeInTheDocument();
    expect(screen.getByText(/Already covered by stock, an order or a requisition: NUT \(ECO-1\)/)).toBeInTheDocument();
  });
});
