import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  procurement: { portalUsers: vi.fn(), portalInvite: vi.fn(), portalUserAction: vi.fn(), portalActivity: vi.fn(), portalRequests: vi.fn(), portalDecide: vi.fn(), portalSettings: vi.fn(), updatePortalSettings: vi.fn(), portalMail: vi.fn(), portalVendorFiles: vi.fn(), portalFileDownload: vi.fn(), catalogueVendorLists: vi.fn(), ediPartners: vi.fn(), ediSave: vi.fn(), ediRotateKey: vi.fn(), ediDocuments: vi.fn(), ediDocument: vi.fn() },
}));

import { procurement } from "../api.js";
import ProcurementPortalPage from "./ProcurementPortalPage.jsx";

const user = { id: 1, email: "ana@v.example", display_name: "Ana", role: "ADMIN", status: "ACTIVE", last_login_at: null };

beforeEach(() => {
  vi.clearAllMocks();
  procurement.portalUsers.mockResolvedValue({ items: [user] });
  procurement.portalInvite.mockResolvedValue({ user, invite_path: "/portal/accept?token=abc", invite_token: "abc" });
  procurement.portalUserAction.mockResolvedValue({ user });
  procurement.portalRequests.mockResolvedValue({ items: [{ id: 7, vendor: "V1", kind: "PROFILE", requested_by: "Ana", payload: { phone: "123" }, apply_error: "" }] });
  procurement.portalDecide.mockResolvedValue({ id: 7, status: "APPROVED" });
  procurement.portalActivity.mockResolvedValue({ items: [{ at: "2026-12-05 10:00:00", user: "Ana", action: "ACKNOWLEDGE", record_ref: "PO-000001" }] });
});

describe("ProcurementPortalPage", () => {
  it("invites a vendor user and shows the link to pass on, since the platform does not send mail", async () => {
    render(<ProcurementPortalPage />);
    await userEvent.type(screen.getByLabelText("Vendor code"), "v1");
    await userEvent.click(screen.getByRole("button", { name: "Show" }));
    expect(await screen.findByText("ana@v.example")).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Email"), "new@v.example");
    await userEvent.type(screen.getByLabelText("Name"), "New");
    await userEvent.click(screen.getByRole("button", { name: "Invite" }));
    await waitFor(() => expect(procurement.portalInvite).toHaveBeenCalledWith("V1", { email: "new@v.example", display_name: "New", role: "ADMIN" }));
    expect(await screen.findByText(/\/portal\/accept\?token=abc/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Disable ana@v.example" }));
    await waitFor(() => expect(procurement.portalUserAction).toHaveBeenCalledWith("V1", 1, "disable"));
  });

  it("approves a change the vendor asked for and passes the reason when rejecting", async () => {
    render(<ProcurementPortalPage />);
    await userEvent.click(screen.getByRole("tab", { name: "Change requests" }));
    expect(await screen.findByText("phone: 123")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Approve 7" }));
    await waitFor(() => expect(procurement.portalDecide).toHaveBeenCalledWith(7, { decision: "approve", note: "" }));
    await userEvent.type(screen.getByLabelText("Reason (needed to reject)"), "Wrong number");
    await userEvent.click(screen.getByRole("button", { name: "Reject 7" }));
    await waitFor(() => expect(procurement.portalDecide).toHaveBeenLastCalledWith(7, { decision: "reject", note: "Wrong number" }));
  });

  it("shows what a vendor did", async () => {
    render(<ProcurementPortalPage />);
    await userEvent.click(screen.getByRole("tab", { name: "Activity" }));
    await userEvent.type(screen.getByLabelText("Vendor code"), "v1");
    await userEvent.click(screen.getByRole("button", { name: "Show" }));
    expect(await screen.findByRole("table", { name: "Portal activity" })).toHaveTextContent("PO-000001");
  });

  it("sets the portal address and the mail and two-factor switches", async () => {
    procurement.portalSettings.mockResolvedValue({ portal_base_url: "", vendor_mail: false, require_two_factor: false });
    procurement.updatePortalSettings.mockResolvedValue({ portal_base_url: "https://p.example.com", vendor_mail: true, require_two_factor: true });
    render(<ProcurementPortalPage />);
    await userEvent.click(screen.getByRole("tab", { name: "Settings" }));
    await userEvent.type(await screen.findByLabelText("Portal address (the link in messages)"), "https://p.example.com");
    await userEvent.click(screen.getByLabelText(/Send mail to vendors/));
    await userEvent.click(screen.getByLabelText(/Require two-factor sign-in/));
    await userEvent.click(screen.getByRole("button", { name: "Save settings" }));
    await waitFor(() => expect(procurement.updatePortalSettings).toHaveBeenCalledWith({ portal_base_url: "https://p.example.com", vendor_mail: true, require_two_factor: true }));
    expect(await screen.findByText("Settings saved.")).toBeInTheDocument();
  });

  it("shows the mail log and a vendor's files, and downloads one", async () => {
    procurement.portalMail.mockResolvedValue({ items: [{ id: 1, queued_at: "2026-12-05 10:00:00", to: "a@v.example", subject: "Purchase order PO-1", kind: "order-sent", status: "queued" }] });
    procurement.portalVendorFiles.mockResolvedValue({ items: [{ id: 5, name: "iso.pdf", purpose: "DOCUMENT", size_bytes: 200, uploaded_by: "Ana", created_at: "2026-12-05" }] });
    procurement.portalFileDownload.mockResolvedValue({ blob: new Blob(["x"]), filename: "iso.pdf" });
    Object.assign(URL, { createObjectURL: vi.fn(() => "blob:x"), revokeObjectURL: vi.fn() });
    render(<ProcurementPortalPage />);
    await userEvent.click(screen.getByRole("tab", { name: "Mail log" }));
    expect(await screen.findByRole("table", { name: "Mail log" })).toHaveTextContent("Purchase order PO-1");
    await userEvent.click(screen.getByRole("tab", { name: "Vendor files" }));
    await userEvent.type(screen.getByLabelText("Vendor code"), "v1");
    await userEvent.click(screen.getByRole("button", { name: "Show" }));
    await userEvent.click(await screen.findByRole("button", { name: "Download iso.pdf" }));
    await waitFor(() => expect(procurement.portalFileDownload).toHaveBeenCalledWith(5));
  });

  it("offers a password reset link and, for a user with two-factor, a reset of it", async () => {
    procurement.portalUsers.mockResolvedValue({ items: [{ ...user, two_factor: true }] });
    render(<ProcurementPortalPage />);
    await userEvent.type(screen.getByLabelText("Vendor code"), "v1");
    await userEvent.click(screen.getByRole("button", { name: "Show" }));
    await userEvent.click(await screen.findByRole("button", { name: "Reset two-factor for ana@v.example" }));
    await waitFor(() => expect(procurement.portalUserAction).toHaveBeenCalledWith("V1", 1, "reset-two-factor"));
    await userEvent.click(screen.getByRole("button", { name: "Password reset link for ana@v.example" }));
    await waitFor(() => expect(procurement.portalUserAction).toHaveBeenCalledWith("V1", 1, "reinvite"));
  });

  it("lists the prices vendors keep, for one vendor or all", async () => {
    procurement.catalogueVendorLists.mockResolvedValue({ items: [{ vendor: "V1", item: "PT-A", vendor_part_number: "X-1", unit_price: 12.5, currency: "INR", uom: "EA", min_order_quantity: 10, lead_time_days: 14, valid_to: "2027-12-31" }] });
    render(<ProcurementPortalPage />);
    await userEvent.click(screen.getByRole("tab", { name: "Vendor prices" }));
    await userEvent.click(screen.getByRole("button", { name: "Show" }));
    await waitFor(() => expect(procurement.catalogueVendorLists).toHaveBeenCalledWith(""));
    expect(await screen.findByText("12.5 INR")).toBeInTheDocument();
    expect(screen.getByText("14 days")).toBeInTheDocument();
  });

  it("sets up an EDI partner, shows the key once, and opens a document", async () => {
    procurement.ediPartners.mockResolvedValue({ items: [{ vendor: "V1", format: "X12", our_id: "US", their_id: "V1", status: "ACTIVE", key_prefix: "edi_1a2b…", last_used_at: null }] });
    procurement.ediDocuments.mockResolvedValue({ items: [{ id: 5, created_at: "2027-03-01 10:00:00", vendor: "V1", direction: "IN", type: "810", record: "", status: "REJECTED", error: "line 2 is wrong" }] });
    procurement.ediSave.mockResolvedValue({ vendor: "V1", key: "edi_secretkey" });
    procurement.ediDocument.mockResolvedValue({ id: 5, content: "ISA*00*" });
    render(<ProcurementPortalPage />);
    await userEvent.click(screen.getByRole("tab", { name: "EDI" }));
    expect(await screen.findByText("edi_1a2b…")).toBeInTheDocument();
    expect(screen.getByText("line 2 is wrong")).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Vendor code"), "v1");
    await userEvent.type(screen.getByLabelText("Their id"), "V1");
    await userEvent.click(screen.getByRole("button", { name: "Save EDI partner" }));
    await waitFor(() => expect(procurement.ediSave).toHaveBeenCalledWith("V1", { format: "X12", our_id: "", their_id: "V1" }));
    expect(await screen.findByText("edi_secretkey")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Open 5" }));
    expect(await screen.findByLabelText("EDI document")).toHaveTextContent("ISA*00*");
  });
});
