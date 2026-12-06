import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./portalApi.js", () => {
  let token = null;
  return {
    portalToken: () => token,
    setPortalToken: (t) => { token = t; },
    portalApi: { catalogue: vi.fn(), requestCatalogue: vi.fn(), login: vi.fn(), accept: vi.fn(), logout: vi.fn(), me: vi.fn(), rfqs: vi.fn(), rfq: vi.fn(), ask: vi.fn(), bid: vi.fn(), decline: vi.fn(), orders: vi.fn(), order: vi.fn(), acknowledge: vi.fn(), shippingNotice: vi.fn(), invoices: vi.fn(), profile: vi.fn(), requestProfile: vi.fn(), requestDocument: vi.fn(), withdraw: vi.fn(), users: vi.fn(), inviteUser: vi.fn(), reinvite: vi.fn(), setUser: vi.fn(), upload: vi.fn(), files: vi.fn(), enterInvoice: vi.fn(), startTwoFactor: vi.fn(), confirmTwoFactor: vi.fn(), disableTwoFactor: vi.fn(), resetTwoFactor: vi.fn() },
  };
});

import { portalApi, setPortalToken } from "./portalApi.js";
import PortalApp from "./PortalApp.jsx";

const rfq = { number: "SRC-000001", title: "Bearings", scope: "Supply bearings", status: "RFP_ISSUED", bids_due: null, my_status: "INVITED", open: true, lines: [{ item: "PT-A", name: "Bearing", quantity: 100, uom: "EA" }], addenda: [], files: [], questions: [], my_bid: null };
const order = { number: "PO-000001", revision: 0, state: "AWAITING_ACKNOWLEDGEMENT", currency: "INR", total_minor: 10000, ship_to: "Pune", payment_terms: null, revision_in_review: false, lines: [{ line_no: 1, item: "PT-A", quantity: 10, uom: "EA", unit_price_minor: 1000, received_quantity: 0, schedules: [{ due_date: "2999-01-01", quantity: 10, confirmed_date: null, received_quantity: 0 }] }], shipping_notices: [] };

beforeEach(() => {
  vi.clearAllMocks();
  setPortalToken(null);
  window.history.replaceState({}, "", "/portal");
  portalApi.me.mockResolvedValue({ user: { id: 1, display_name: "Ana", role: "ADMIN", email: "a@v.example" }, vendor: { code: "V1", name: "Vendor One" } });
  portalApi.rfqs.mockResolvedValue({ items: [{ number: rfq.number, title: rfq.title, bids_due: null, my_status: "INVITED", open: true }] });
  portalApi.rfq.mockResolvedValue(rfq);
  portalApi.bid.mockResolvedValue({ ...rfq, my_bid: { total: 2000, currency: "INR", lead_time_days: 14, notes: "", lines: [{ item: "PT-A", unit_price: 20 }] } });
  portalApi.orders.mockResolvedValue({ items: [{ number: order.number, revision: 0, state: order.state, total_minor: 10000, currency: "INR" }] });
  portalApi.order.mockResolvedValue(order);
  portalApi.acknowledge.mockResolvedValue({ ...order, state: "ACKNOWLEDGED" });
  portalApi.login.mockResolvedValue({ token: "tok" });
  portalApi.invoices.mockResolvedValue({ items: [] });
  portalApi.accept.mockResolvedValue({ token: "tok2" });
});

describe("PortalApp", () => {
  it("signs a vendor in and shows the company's name", async () => {
    render(<PortalApp />);
    await userEvent.type(await screen.findByLabelText("Email"), "a@v.example");
    await userEvent.type(screen.getByLabelText("Password"), "correct-horse-battery");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() => expect(portalApi.login).toHaveBeenCalledWith({ email: "a@v.example", password: "correct-horse-battery" }));
    expect(await screen.findByText(/Vendor One — supplier portal/)).toBeInTheDocument();
  });

  it("accepts an invitation with a password typed twice", async () => {
    window.history.replaceState({}, "", "/portal/accept?token=abc");
    render(<PortalApp />);
    await userEvent.type(await screen.findByLabelText("Choose a password (10 characters or more)"), "correct-horse-battery");
    await userEvent.type(screen.getByLabelText("Repeat the password"), "different-one-here");
    await userEvent.click(screen.getByRole("button", { name: "Set password and sign in" }));
    expect(await screen.findByText("The two passwords are not the same")).toBeInTheDocument();
    expect(portalApi.accept).not.toHaveBeenCalled();
    await userEvent.clear(screen.getByLabelText("Repeat the password"));
    await userEvent.type(screen.getByLabelText("Repeat the password"), "correct-horse-battery");
    await userEvent.click(screen.getByRole("button", { name: "Set password and sign in" }));
    await waitFor(() => expect(portalApi.accept).toHaveBeenCalledWith({ token: "abc", password: "correct-horse-battery" }));
  });

  it("opens a request for quotation and sends a bid with a price for every item", async () => {
    setPortalToken("tok");
    render(<PortalApp />);
    await userEvent.click(await screen.findByRole("button", { name: "Open SRC-000001" }));
    await userEvent.type(await screen.findByLabelText("Price for PT-A"), "20");
    await userEvent.click(screen.getByRole("button", { name: "Send my bid" }));
    await waitFor(() => expect(portalApi.bid).toHaveBeenCalledWith("SRC-000001", { currency: "INR", lead_time_days: undefined, notes: "", lines: [{ item: "PT-A", unit_price: 20 }] }));
    expect(await screen.findByText(/Your bid was received/)).toBeInTheDocument();
  });

  it("acknowledges an order with the dates the vendor confirms", async () => {
    setPortalToken("tok");
    render(<PortalApp />);
    await userEvent.click(await screen.findByRole("tab", { name: "Purchase orders" }));
    await userEvent.click(await screen.findByRole("button", { name: "Open PO-000001" }));
    await userEvent.click(await screen.findByRole("button", { name: "Acknowledge order" }));
    await waitFor(() => expect(portalApi.acknowledge).toHaveBeenCalledWith("PO-000001", { confirmations: [{ line_no: 1, confirmed_date: "2999-01-01" }] }));
    expect(await screen.findByText("Order acknowledged.")).toBeInTheDocument();
  });

  it("hides the users tab from an ordinary user", async () => {
    setPortalToken("tok");
    portalApi.me.mockResolvedValue({ user: { id: 2, display_name: "Cy", role: "USER", email: "c@v.example" }, vendor: { code: "V1", name: "Vendor One" } });
    render(<PortalApp />);
    await screen.findByText(/supplier portal/);
    expect(screen.queryByRole("tab", { name: "Users" })).toBeNull();
    expect(screen.getByRole("tab", { name: "Company" })).toBeInTheDocument();
  });

  it("asks for the verification code once the password is right, and signs in with it", async () => {
    const need = Object.assign(new Error("Enter the verification code from your authenticator app, or a recovery code"), { status: 401, details: { two_factor_required: true } });
    portalApi.login.mockRejectedValueOnce(need);
    render(<PortalApp />);
    await userEvent.type(await screen.findByLabelText("Email"), "a@v.example");
    await userEvent.type(screen.getByLabelText("Password"), "correct-horse-battery");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await userEvent.type(await screen.findByLabelText("Verification code (or a recovery code)"), "123456");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() => expect(portalApi.login).toHaveBeenLastCalledWith({ email: "a@v.example", password: "correct-horse-battery", code: "123456" }));
    expect(await screen.findByText(/Vendor One — supplier portal/)).toBeInTheDocument();
  });

  it("sets up two-factor and shows the recovery codes once", async () => {
    setPortalToken("tok");
    portalApi.startTwoFactor.mockResolvedValue({ secret: "ABCD EFGH", otpauth_uri: "otpauth://totp/x" });
    portalApi.confirmTwoFactor.mockResolvedValue({ recovery_codes: ["AAAA1", "BBBB2"] });
    render(<PortalApp />);
    await userEvent.click(await screen.findByRole("tab", { name: "Security" }));
    await userEvent.click(await screen.findByRole("button", { name: "Set up two-factor sign-in" }));
    expect(await screen.findByText("ABCD EFGH")).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Code from the app"), "654321");
    await userEvent.click(screen.getByRole("button", { name: "Turn two-factor on" }));
    await waitFor(() => expect(portalApi.confirmTwoFactor).toHaveBeenCalledWith("654321"));
    expect(await screen.findByRole("list", { name: "Recovery codes" })).toHaveTextContent("AAAA1");
  });

  it("opens only the Security tab while the customer requires two-factor and the user has none", async () => {
    setPortalToken("tok");
    portalApi.me.mockResolvedValue({ user: { id: 1, display_name: "Ana", role: "ADMIN", email: "a@v.example", two_factor: false }, vendor: { code: "V1", name: "Vendor One" }, two_factor_required_by_customer: true });
    render(<PortalApp />);
    expect(await screen.findByText("Your customer requires two-factor sign-in. Set it up to continue.")).toBeInTheDocument();
    expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual(["Security"]);
  });

  it("enters an invoice with the price as typed and the uploaded copy", async () => {
    setPortalToken("tok");
    portalApi.upload.mockResolvedValue({ id: 9, name: "inv.pdf", reference: "portal-file:9" });
    portalApi.enterInvoice.mockResolvedValue({ number: "INV-000001", status: "UNDER_REVIEW" });
    render(<PortalApp />);
    await userEvent.click(await screen.findByRole("tab", { name: "Invoices and payments" }));
    await userEvent.click(await screen.findByRole("button", { name: "Enter an invoice" }));
    await userEvent.type(screen.getByLabelText("Your invoice number"), "A-77");
    await userEvent.type(screen.getByLabelText("Order 1"), "PO-000001");
    await userEvent.type(screen.getByLabelText("Quantity 1"), "10");
    await userEvent.type(screen.getByLabelText("Unit price 1 (if different from the order)"), "12.5");
    await userEvent.upload(screen.getByLabelText("A copy of the invoice"), new File(["%PDF-1.4"], "inv.pdf", { type: "application/pdf" }));
    expect(await screen.findByText(/Sent: inv\.pdf/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Send the invoice" }));
    await waitFor(() => expect(portalApi.enterInvoice).toHaveBeenCalledWith({ vendor_invoice_number: "A-77", file: 9, lines: [{ order: "PO-000001", line: 1, quantity: 10, unit_price: 12.5 }] }));
    expect(await screen.findByText(/Invoice INV-000001 was received and is under review by the buyer/)).toBeInTheDocument();
  });

  it("shows the price list, sends a price for approval and shows the request as waiting", async () => {
    portalApi.catalogue.mockResolvedValue({ items: [{ item: "PT-A", vendor_part_number: "X-1", unit_price: 12.5, currency: "INR", uom: "EA", min_order_quantity: null, lead_time_days: 14, valid_to: null }], requests: [{ id: 3, status: "PENDING", payload: { item: "PT-B", unit_price: 9, currency: "INR" }, decision_note: "", apply_error: "" }] });
    portalApi.requestCatalogue.mockResolvedValue({ items: [{ id: 4 }] });
    setPortalToken("tok");
    render(<PortalApp />);
    await userEvent.click(await screen.findByRole("tab", { name: "Price list" }));
    expect(await screen.findByText("X-1")).toBeInTheDocument();
    expect(screen.getByText("14 days")).toBeInTheDocument();
    expect(screen.getByRole("table", { name: "Price requests" })).toHaveTextContent("9 INR");
    await userEvent.type(screen.getByLabelText("Item number"), "PT-C");
    await userEvent.type(screen.getByLabelText("Price"), "7.25");
    await userEvent.click(screen.getByRole("button", { name: "Send price for approval" }));
    await waitFor(() => expect(portalApi.requestCatalogue).toHaveBeenCalledWith({ item: "PT-C", unit_price: "7.25", currency: "INR" }));
    expect(await screen.findByText("Price sent for approval.")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Remove PT-A" }));
    await waitFor(() => expect(portalApi.requestCatalogue).toHaveBeenCalledWith({ action: "REMOVE", item: "PT-A" }));
  });
});
