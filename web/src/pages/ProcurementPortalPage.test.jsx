import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  procurement: { portalUsers: vi.fn(), portalInvite: vi.fn(), portalUserAction: vi.fn(), portalActivity: vi.fn(), portalRequests: vi.fn(), portalDecide: vi.fn() },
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
});
