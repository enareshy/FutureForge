import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./portalApi.js", () => {
  let token = null;
  return {
    portalToken: () => token,
    setPortalToken: (t) => { token = t; },
    portalApi: { login: vi.fn(), accept: vi.fn(), logout: vi.fn(), me: vi.fn(), rfqs: vi.fn(), rfq: vi.fn(), ask: vi.fn(), bid: vi.fn(), decline: vi.fn(), orders: vi.fn(), order: vi.fn(), acknowledge: vi.fn(), shippingNotice: vi.fn(), invoices: vi.fn(), profile: vi.fn(), requestProfile: vi.fn(), requestDocument: vi.fn(), withdraw: vi.fn(), users: vi.fn(), inviteUser: vi.fn(), reinvite: vi.fn(), setUser: vi.fn() },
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
});
