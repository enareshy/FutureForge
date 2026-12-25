import React from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  procurement: {
    vendors: vi.fn(), createVendor: vi.fn(), profile: vi.fn(), updateProfile: vi.fn(), documents: vi.fn(), addDocument: vi.fn(), deleteDocument: vi.fn(),
    approved: vi.fn(), setApproved: vi.fn(), removeApproved: vi.fn(), categories: vi.fn(), paymentTerms: vi.fn(), setVendorStatus: vi.fn(),
  },
}));

import { procurement } from "../api.js";
import ProcurementVendorsPage from "./ProcurementVendorsPage.jsx";

const profile = (over = {}) => ({ id: 1, code: "PV-A", name: "Alpha", status: "QUALIFIED", usable: true, holds: [], qualification_lapses_on: null, legal_name: "", country: "IN", tax_id: "", pan: "", currency: "INR", risk: "", category_id: null, payment_terms_id: null, ...over });
const page = (at = "/procurement/vendors") => render(<MemoryRouter initialEntries={[at]}><ProcurementVendorsPage /></MemoryRouter>);

beforeEach(() => {
  vi.clearAllMocks();
  procurement.vendors.mockResolvedValue({ items: [{ id: 1, code: "PV-A", name: "Alpha", status: "QUALIFIED" }, { id: 2, code: "PV-B", name: "Beta", status: "SUSPENDED", status_reason: "Late twice" }] });
  procurement.categories.mockResolvedValue({ items: [{ id: 5, code: "BRG", name: "Bearings" }] });
  procurement.paymentTerms.mockResolvedValue({ items: [{ id: 7, code: "N45", name: "Net 45" }] });
  procurement.profile.mockResolvedValue(profile());
  procurement.documents.mockResolvedValue({ items: [] });
  procurement.approved.mockResolvedValue({ items: [] });
});

describe("ProcurementVendorsPage: the list", () => {
  it("lists the vendors with their status, filters by view and searches", async () => {
    page();
    const table = await screen.findByRole("table");
    expect(await within(table).findByRole("button", { name: /Alpha/ })).toBeInTheDocument();
    expect(within(table).getByText("Late twice")).toBeInTheDocument();
    // Views with no vendors are hidden; the counts are on the chips
    expect(screen.getByRole("tab", { name: "Qualified 1" })).toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: /Candidates/ })).toBeNull();
    await userEvent.click(screen.getByRole("tab", { name: "Suspended 1" }));
    expect(await within(screen.getByRole("table")).findByRole("button", { name: /Beta/ })).toBeInTheDocument();
    expect(within(screen.getByRole("table")).queryByRole("button", { name: /Alpha/ })).toBeNull();
    await userEvent.click(screen.getByRole("tab", { name: "All vendors 2" }));
    await userEvent.type(screen.getByRole("searchbox", { name: "Search vendors" }), "alp");
    expect(within(screen.getByRole("table")).queryByRole("button", { name: /Beta/ })).toBeNull();
  });

  it("adds a vendor from the side panel and opens it; a refusal stays in the panel", async () => {
    procurement.createVendor.mockRejectedValueOnce(new Error("Vendor X already exists")).mockResolvedValueOnce({ code: "X" });
    page();
    await userEvent.click(await screen.findByRole("button", { name: "New vendor" }));
    const panel = await screen.findByRole("dialog", { name: "New vendor" });
    await userEvent.type(within(panel).getByLabelText("Code"), "X");
    await userEvent.type(within(panel).getByLabelText("Name"), "Vendor X");
    await userEvent.click(within(panel).getByRole("button", { name: "Add vendor" }));
    expect(await within(panel).findByRole("alert")).toHaveTextContent("Vendor X already exists");
    await userEvent.click(within(panel).getByRole("button", { name: "Add vendor" }));
    await waitFor(() => expect(procurement.profile).toHaveBeenCalledWith("X"));
    expect(procurement.createVendor).toHaveBeenLastCalledWith({ code: "X", name: "Vendor X", contact: "" });
  });
});

describe("ProcurementVendorsPage: one vendor", () => {
  it("opens a vendor with its profile and summary", async () => {
    page();
    await userEvent.click(await screen.findByRole("button", { name: /Alpha/ }));
    expect(await screen.findByRole("heading", { name: "Alpha" })).toBeInTheDocument();
    expect(procurement.profile).toHaveBeenCalledWith("PV-A");
    expect(screen.getByRole("button", { name: "Save profile" })).toBeDisabled();
  });

  it("says why a qualified vendor cannot be used and when its qualification lapses", async () => {
    procurement.profile.mockResolvedValue(profile({ usable: false, holds: ["ISO 9001 expired on 2024-01-01"], qualification_lapses_on: "2024-01-01" }));
    page("/procurement/vendors?vendor=PV-A");
    expect(await screen.findByText("This vendor cannot be used right now")).toBeInTheDocument();
    expect(screen.getByText("ISO 9001 expired on 2024-01-01")).toBeInTheDocument();
    expect(screen.getByText("2024-01-01")).toBeInTheDocument();
  });

  it("suspends only with a reason", async () => {
    procurement.setVendorStatus.mockResolvedValue({});
    page("/procurement/vendors?vendor=PV-A");
    await userEvent.click(await screen.findByRole("button", { name: "Suspend" }));
    const confirm = screen.getAllByRole("button", { name: "Suspend" }).at(-1);
    expect(confirm).toBeDisabled();
    await userEvent.type(screen.getByLabelText(/Why suspend Alpha/), "Quality escapes");
    await userEvent.click(confirm);
    await waitFor(() => expect(procurement.setVendorStatus).toHaveBeenCalledWith("PV-A", { status: "SUSPENDED", reason: "Quality escapes" }));
  });

  it("adds a document and sets a standing on the approved list", async () => {
    procurement.addDocument.mockResolvedValue({});
    procurement.setApproved.mockResolvedValue({});
    page("/procurement/vendors?vendor=PV-A");
    await userEvent.click(await screen.findByRole("tab", { name: /Documents/ }));
    await userEvent.type(await screen.findByLabelText("Kind"), "ISO 9001");
    fireEvent.change(screen.getByLabelText("Expires"), { target: { value: "2030-01-01" } });
    await userEvent.click(screen.getByRole("button", { name: "Add document" }));
    await waitFor(() => expect(procurement.addDocument).toHaveBeenCalledWith("PV-A", expect.objectContaining({ kind: "ISO 9001", expires_on: "2030-01-01" })));
    await userEvent.click(screen.getByRole("tab", { name: /Approved items/ }));
    await userEvent.type(await screen.findByLabelText("Item number"), "BRG-1");
    await userEvent.click(screen.getByRole("button", { name: "Set standing" }));
    await waitFor(() => expect(procurement.setApproved).toHaveBeenCalledWith("PV-A", expect.objectContaining({ item: "BRG-1", status: "APPROVED" })));
  });

  it("shows the server's refusal when the profile cannot be saved", async () => {
    procurement.updateProfile.mockRejectedValue(new Error("Tax id is not valid"));
    page("/procurement/vendors?vendor=PV-A");
    await userEvent.type(await screen.findByLabelText("Legal name"), "Alpha Pvt Ltd");
    await userEvent.click(screen.getByRole("button", { name: "Save profile" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Tax id is not valid");
  });
});
