import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  mes: { stock: vi.fn(), movements: vi.fn(), locations: vi.fn(), receive: vi.fn(), adjust: vi.fn(), requests: vi.fn(), createRequest: vi.fn(), decideRequest: vi.fn(), issue: vi.fn(), inventory: vi.fn() },
}));

import { mes } from "../api.js";
import { MemoryRouter } from "react-router-dom";
import StockPage from "./StockPage.jsx";

const request = (over = {}) => ({ number: "MR-000001", work_order: "WO-000001", purpose: "First five", status: "SUBMITTED", decision_note: null, lines: [{ id: 1, item_number: "NUT-M8", quantity_requested: 10, quantity_issued: 0, pending: 10, uom: "EA" }], ...over });

beforeEach(() => {
  vi.clearAllMocks();
  mes.locations.mockResolvedValue({ items: [{ code: "STORES", name: "Main stores" }] });
  mes.stock.mockResolvedValue({ items: [{ item_number: "NUT-M8", lot_number: "RCV-1", serial_number: null, location: "STORES", quantity: 94, uom: "EA", expires_on: "2020-01-01", expired: true }], total: 1 });
  mes.movements.mockResolvedValue({ items: [{ id: 1, kind: "ISSUE", item_number: "NUT-M8", lot_number: "RCV-1", location: "STORES", quantity: -6, request: "MR-000001", created_at: "2031-03-15 05:00:00" }], total: 1 });
  mes.requests.mockResolvedValue({ items: [request()], total: 1 });
});

describe("StockPage: on hand", () => {
  it("shows what is where, flags an expired lot, and filters through the server", async () => {
    const user = userEvent.setup();
    render(<MemoryRouter><StockPage /></MemoryRouter>);
    const table = await screen.findByRole("table", { name: "On hand" });
    expect(within(table).getByText("94 EA")).toBeInTheDocument();
    expect(within(table).getByText(/2020-01-01 \(expired\)/)).toBeInTheDocument();
    const filter = screen.getAllByLabelText("Item")[0];
    await user.type(filter, "NUT");
    await waitFor(() => expect(mes.stock).toHaveBeenLastCalledWith("?item=NUT"));
  });

  it("receives stock after checking the form", async () => {
    mes.receive.mockResolvedValue({});
    const user = userEvent.setup();
    render(<MemoryRouter><StockPage /></MemoryRouter>);
    await user.click(await screen.findByRole("button", { name: "Receive stock" }));
    const form = await screen.findByRole("region", { name: "Receive stock" });
    await user.click(within(form).getByRole("button", { name: "Receive" }));
    expect(within(form).getByRole("alert")).toHaveTextContent(/Enter the item/);
    await user.type(within(form).getByLabelText("Item"), "NUT-M8");
    await user.type(within(form).getByLabelText("Lot number"), "RCV-2");
    await user.type(within(form).getByLabelText("Location"), "STORES");
    await user.type(within(form).getByLabelText("Quantity"), "40");
    await user.click(within(form).getByRole("button", { name: "Receive" }));
    expect(mes.receive).toHaveBeenCalledWith({ item: "NUT-M8", lot_number: "RCV-2", location: "STORES", quantity: 40 });
  });

  it("corrects stock only with a reason, and shows the refusal the server gives", async () => {
    mes.adjust.mockRejectedValue(Object.assign(new Error("Only 5 on hand at STORES"), { status: 409, method: "POST" }));
    const user = userEvent.setup();
    render(<MemoryRouter><StockPage /></MemoryRouter>);
    await user.click(await screen.findByRole("button", { name: "Correct stock" }));
    const form = await screen.findByRole("region", { name: "Correct stock" });
    await user.type(within(form).getByLabelText("Item"), "BOLT");
    await user.type(within(form).getByLabelText("Location"), "STORES");
    await user.type(within(form).getByLabelText("Quantity"), "-50");
    await user.click(within(form).getByRole("button", { name: "Adjust" }));
    expect(within(form).getByRole("alert")).toHaveTextContent(/why/i);
    await user.type(within(form).getByLabelText("Why (required)"), "Cycle count");
    await user.click(within(form).getByRole("button", { name: "Adjust" }));
    expect(mes.adjust).toHaveBeenCalledWith({ item: "BOLT", location: "STORES", quantity: -50, reason: "Cycle count" });
    expect((await within(form).findAllByRole("alert")).length).toBeGreaterThan(0);
  });
});

describe("StockPage: movements", () => {
  it("lists the ledger with signs and filters by kind", async () => {
    const user = userEvent.setup();
    render(<MemoryRouter><StockPage /></MemoryRouter>);
    await user.click(await screen.findByRole("tab", { name: "Movements" }));
    const table = await screen.findByRole("table", { name: "Movements" });
    expect(within(table).getByText("-6")).toBeInTheDocument();
    expect(within(table).getByText("MR-000001")).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText("Kind"), "RECEIPT");
    await waitFor(() => expect(mes.movements).toHaveBeenLastCalledWith("?kind=RECEIPT"));
  });
});

describe("StockPage: requests", () => {
  const open = async (user) => user.click(await screen.findByRole("tab", { name: "Requests" }));

  it("approves a submitted request", async () => {
    mes.decideRequest.mockResolvedValue({});
    const user = userEvent.setup();
    render(<MemoryRouter><StockPage /></MemoryRouter>);
    await open(user);
    const card = await screen.findByRole("listitem", { name: "MR-000001" });
    expect(within(card).getByText("NUT-M8: 0 of 10 EA issued")).toBeInTheDocument();
    await user.click(within(card).getByRole("button", { name: "Approve" }));
    expect(mes.decideRequest).toHaveBeenCalledWith("MR-000001", "approve");
  });

  it("rejects only with a reason", async () => {
    mes.decideRequest.mockResolvedValue({});
    const user = userEvent.setup();
    render(<MemoryRouter><StockPage /></MemoryRouter>);
    await open(user);
    const card = await screen.findByRole("listitem", { name: "MR-000001" });
    await user.click(within(card).getByRole("button", { name: "Reject" }));
    const send = within(card).getByRole("button", { name: "Reject request" });
    expect(send).toBeDisabled();
    await user.type(within(card).getByLabelText("Why is it rejected?"), "Use the line stock first");
    await user.click(send);
    expect(mes.decideRequest).toHaveBeenCalledWith("MR-000001", "reject", { note: "Use the line stock first" });
  });

  it("issues an approved request from a location and lot", async () => {
    mes.requests.mockResolvedValue({ items: [request({ status: "APPROVED" })], total: 1 });
    mes.issue.mockResolvedValue({});
    const user = userEvent.setup();
    render(<MemoryRouter><StockPage /></MemoryRouter>);
    await open(user);
    const card = await screen.findByRole("listitem", { name: "MR-000001" });
    await user.click(within(card).getByRole("button", { name: "Issue" }));
    const issue = within(card).getByLabelText("Issue MR-000001");
    await user.click(within(issue).getByRole("button", { name: "Issue material" }));
    expect(within(issue).getByRole("alert")).toHaveTextContent(/where NUT-M8 comes from/);
    await user.type(within(issue).getByLabelText("NUT-M8 location"), "STORES");
    await user.type(within(issue).getByLabelText("NUT-M8 lot"), "RCV-1");
    await user.click(within(issue).getByRole("button", { name: "Issue material" }));
    expect(mes.issue).toHaveBeenCalledWith("MR-000001", { lines: [{ item: "NUT-M8", location: "STORES", quantity: 10, lot_number: "RCV-1" }] });
  });

  it("offers nothing for a fulfilled request, and makes a new one", async () => {
    mes.requests.mockResolvedValue({ items: [request({ status: "FULFILLED" })], total: 1 });
    mes.createRequest.mockResolvedValue({});
    const user = userEvent.setup();
    render(<MemoryRouter><StockPage /></MemoryRouter>);
    await open(user);
    const card = await screen.findByRole("listitem", { name: "MR-000001" });
    expect(within(card).queryByRole("button")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "New request" }));
    const form = screen.getByRole("region", { name: "New request" });
    await user.click(within(form).getByRole("button", { name: "Submit request" }));
    expect(within(form).getByRole("alert")).toHaveTextContent(/work order/);
    await user.type(within(form).getByLabelText("Work order"), "WO-000002");
    await user.type(within(form).getByLabelText(/What you need/), "NUT-M8=12");
    await user.click(within(form).getByRole("button", { name: "Submit request" }));
    expect(mes.createRequest).toHaveBeenCalledWith({ work_order: "WO-000002", purpose: "", lines: [{ item: "NUT-M8", quantity: 12 }] });
  });
});

describe("StockPage: against the MBOM", () => {
  it("shows needed against on hand and flags a shortage", async () => {
    mes.inventory.mockResolvedValue({ lines: [{ find_number: "10", item_number: "NUT-M8", required: 10, uom: "EA", inventory_qty: 104, requested_qty: 0, issued_qty: 6, shortage: false, short_by: 0 }, { find_number: "30", item_number: "GHOST", required: 5, uom: "EA", inventory_qty: 0, requested_qty: 0, issued_qty: 0, shortage: true, short_by: 5 }] });
    const user = userEvent.setup();
    render(<MemoryRouter><StockPage /></MemoryRouter>);
    await user.click(await screen.findByRole("tab", { name: "Against the MBOM" }));
    await user.type(screen.getByLabelText("Work order"), "WO-000001");
    await user.click(screen.getByRole("button", { name: "Show" }));
    const table = await screen.findByRole("table", { name: "Inventory against the MBOM" });
    expect(mes.inventory).toHaveBeenCalledWith("?work_order=WO-000001");
    expect(within(table).getByText("Covered")).toBeInTheDocument();
    expect(within(table).getByText("Short by 5")).toBeInTheDocument();
  });
});
