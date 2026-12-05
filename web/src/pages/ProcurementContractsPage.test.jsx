import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  procurement: { contracts: vi.fn(), contract: vi.fn(), createContract: vi.fn(), updateContract: vi.fn(), importContractLines: vi.fn(), agreementPrice: vi.fn(), agreementAction: vi.fn(), catalogue: vi.fn(), vendors: vi.fn() },
}));

import { procurement } from "../api.js";
import ProcurementContractsPage from "./ProcurementContractsPage.jsx";

const contract = (extra = {}) => ({
  id: 1, number: "PC-000001", title: "Annual fasteners", status: "DRAFT", kind: "CONTRACT", vendor: { code: "V1", name: "Vendor One" }, currency: "INR", valid_from: "2026-01-01", valid_to: "2026-12-31", days_left: 26, expired: false, terms: "",
  lines: [{ id: 1, item_number: "PS-A", unit_price: 10, min_quantity: 5, quantity: 1000, breaks: [{ from_quantity: 100, unit_price: 9 }] }], ...extra,
});

beforeEach(() => {
  vi.clearAllMocks();
  procurement.contracts.mockResolvedValue({ items: [contract()] });
  procurement.vendors.mockResolvedValue({ items: [{ code: "V1", name: "Vendor One" }] });
  procurement.contract.mockResolvedValue(contract());
  procurement.catalogue.mockResolvedValue({ items: [] });
});

describe("ProcurementContractsPage", () => {
  it("lists contracts with the days left and opens one with its breaks", async () => {
    render(<ProcurementContractsPage />);
    expect(await screen.findByText("26 days")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "PC-000001" }));
    expect(await screen.findByText("100+ at 9")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send to the ERP" })).toBeInTheDocument();
  });

  it("creates a contract from typed lines, and refuses a bad line without calling the server", async () => {
    procurement.createContract.mockResolvedValue(contract({ number: "PC-000002" }));
    render(<ProcurementContractsPage />);
    await userEvent.click(await screen.findByRole("button", { name: "New contract" }));
    await userEvent.selectOptions(screen.getByLabelText("Vendor"), "V1");
    await userEvent.type(screen.getByLabelText("Title"), "Bolts");
    await userEvent.type(screen.getByLabelText("Valid to"), "2026-12-31");
    await userEvent.type(screen.getByLabelText("Lines (item, unit price, minimum, maximum, breaks)"), "PS-A");
    await userEvent.click(screen.getByRole("button", { name: "Save contract" }));
    expect(await screen.findByText("Row 1: PS-A needs a unit price")).toBeInTheDocument();
    expect(procurement.createContract).not.toHaveBeenCalled();
    await userEvent.type(screen.getByLabelText("Lines (item, unit price, minimum, maximum, breaks)"), ", 12, , , 50:11");
    await userEvent.click(screen.getByRole("button", { name: "Save contract" }));
    await waitFor(() => expect(procurement.createContract).toHaveBeenCalled());
    const body = procurement.createContract.mock.calls[0][0];
    expect(body.vendor).toBe("V1");
    expect(body.lines).toEqual([{ item: "PS-A", unit_price: 12, breaks: [{ from_quantity: 50, unit_price: 11 }] }]);
  });

  it("prices a quantity and shows the warnings", async () => {
    procurement.agreementPrice.mockResolvedValue({ quantity: 2, uom: "EA", unit_price: 10, currency: "INR", amount: 20, break_from: null, warnings: ["Below the minimum quantity 5"] });
    render(<ProcurementContractsPage />);
    await userEvent.click(await screen.findByRole("button", { name: "PC-000001" }));
    await userEvent.type(await screen.findByLabelText("Item to price"), "PS-A");
    await userEvent.clear(screen.getByLabelText("Quantity"));
    await userEvent.type(screen.getByLabelText("Quantity"), "2");
    await userEvent.click(screen.getByRole("button", { name: "Price this quantity" }));
    expect(await screen.findByLabelText("Price result")).toHaveTextContent("Below the minimum quantity 5");
    expect(procurement.agreementPrice).toHaveBeenCalledWith("PC-000001", "PS-A", "2");
  });

  it("sends a draft to the ERP and confirms a sent one with its reference", async () => {
    procurement.agreementAction.mockResolvedValue({});
    render(<ProcurementContractsPage />);
    await userEvent.click(await screen.findByRole("button", { name: "PC-000001" }));
    await userEvent.click(await screen.findByRole("button", { name: "Send to the ERP" }));
    await waitFor(() => expect(procurement.agreementAction).toHaveBeenCalledWith("PC-000001", "send", {}));
    procurement.contract.mockResolvedValue(contract({ status: "SENT" }));
    await userEvent.click(screen.getByRole("button", { name: "PC-000001" }));
    await userEvent.type(await screen.findByLabelText("ERP reference"), "BPA-1");
    await userEvent.click(screen.getByRole("button", { name: "Confirm executed" }));
    await waitFor(() => expect(procurement.agreementAction).toHaveBeenCalledWith("PC-000001", "confirm", { erp_reference: "BPA-1" }));
  });

  it("shows the catalogue with the price at the quantity asked", async () => {
    procurement.catalogue.mockResolvedValue({ items: [{ agreement: "PC-000001", vendor: "V1", item_number: "PS-A", item_name: "Bolt", uom: "EA", currency: "INR", unit_price: 9, base_price: 10, breaks: [{ from_quantity: 100, unit_price: 9 }], min_quantity: 5, max_quantity: null, valid_to: "2026-12-31" }] });
    render(<ProcurementContractsPage />);
    await userEvent.click(await screen.findByRole("tab", { name: "Catalogue" }));
    expect(await screen.findByText("PS-A Bolt")).toBeInTheDocument();
    expect(screen.getByText("100+ at 9")).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Price for a quantity"), "150");
    await waitFor(() => expect(procurement.catalogue).toHaveBeenLastCalledWith("?quantity=150"));
  });
});
