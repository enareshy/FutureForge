import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  procurement: {
    vendors: vi.fn(), createVendor: vi.fn(), profile: vi.fn(), updateProfile: vi.fn(), documents: vi.fn(), addDocument: vi.fn(), deleteDocument: vi.fn(),
    approved: vi.fn(), setApproved: vi.fn(), removeApproved: vi.fn(), categories: vi.fn(), paymentTerms: vi.fn(),
  },
}));

import { procurement } from "../api.js";
import ProcurementVendorsPage from "./ProcurementVendorsPage.jsx";

const profile = (over = {}) => ({ id: 1, code: "PV-A", name: "Alpha", status: "QUALIFIED", usable: true, holds: [], qualification_lapses_on: null, legal_name: "", country: "IN", tax_id: "", pan: "", currency: "INR", risk: "", category_id: null, payment_terms_id: null, ...over });

beforeEach(() => {
  vi.clearAllMocks();
  procurement.vendors.mockResolvedValue({ items: [{ id: 1, code: "PV-A", name: "Alpha", status: "QUALIFIED" }] });
  procurement.categories.mockResolvedValue({ items: [{ id: 5, code: "BRG", name: "Bearings" }] });
  procurement.paymentTerms.mockResolvedValue({ items: [{ id: 7, code: "N45", name: "Net 45" }] });
  procurement.profile.mockResolvedValue(profile());
  procurement.documents.mockResolvedValue({ items: [] });
  procurement.approved.mockResolvedValue({ items: [] });
});

describe("ProcurementVendorsPage", () => {
  it("lists the vendors and opens one with its profile", async () => {
    render(<ProcurementVendorsPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Open PV-A" }));
    expect(await screen.findByText(/Can be invited and awarded/)).toBeInTheDocument();
    expect(procurement.profile).toHaveBeenCalledWith("PV-A");
  });

  it("says why a qualified vendor cannot be used and when its qualification lapses", async () => {
    procurement.profile.mockResolvedValue(profile({ usable: false, holds: ["ISO 9001 expired on 2024-01-01"], qualification_lapses_on: "2024-01-01" }));
    render(<ProcurementVendorsPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Open PV-A" }));
    expect(await screen.findByText(/Cannot be used now: ISO 9001 expired on 2024-01-01/)).toBeInTheDocument();
    expect(screen.getByText(/Qualification lapses on 2024-01-01/)).toBeInTheDocument();
  });

  it("adds a document and sets a standing on the approved list", async () => {
    procurement.addDocument.mockResolvedValue({});
    procurement.setApproved.mockResolvedValue({});
    render(<ProcurementVendorsPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Open PV-A" }));
    await userEvent.type(await screen.findByLabelText("Kind"), "ISO 9001");
    await userEvent.type(screen.getByLabelText("Expires (YYYY-MM-DD)"), "2030-01-01");
    await userEvent.click(screen.getByRole("button", { name: "Add document" }));
    await waitFor(() => expect(procurement.addDocument).toHaveBeenCalledWith("PV-A", expect.objectContaining({ kind: "ISO 9001", expires_on: "2030-01-01" })));
    await userEvent.type(screen.getByLabelText("Item number"), "BRG-1");
    await userEvent.click(screen.getByRole("button", { name: "Set standing" }));
    await waitFor(() => expect(procurement.setApproved).toHaveBeenCalledWith("PV-A", expect.objectContaining({ item: "BRG-1", status: "APPROVED" })));
  });

  it("shows the server's refusal", async () => {
    procurement.createVendor.mockRejectedValue(new Error("Vendor X already exists"));
    render(<ProcurementVendorsPage />);
    await userEvent.type(await screen.findByLabelText("Code"), "X");
    await userEvent.type(screen.getByLabelText("Name"), "Vendor X");
    await userEvent.click(screen.getByRole("button", { name: "Add vendor" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Vendor X already exists");
  });
});
