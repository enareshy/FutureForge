import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  mes: { lots: vi.fn(), serials: vi.fn(), trace: vi.fn(), label: vi.fn(), renumberSerial: vi.fn(), splitLot: vi.fn() },
}));

import { mes } from "../api.js";
import TracePage from "./TracePage.jsx";

const lotRow = { id: 1, lot_number: "RCV-1", item_number: "NUT-M8", status: "AVAILABLE", quantity_remaining: 90, uom: "EA", expires_on: "2020-01-01", expired: true };
const serialRow = { id: 7, serial_number: "SN-1", item_number: "SHAFT", status: "FINISHED", work_order: "WO-000001" };

const lotTrace = {
  type: "lot", id: 1, item_number: "NUT-M8", lot_number: "RCV-1", status: "AVAILABLE", quantity_initial: 100, quantity_remaining: 90, expires_on: "2031-01-01",
  forward: [{ work_order: "WO-000001", execution_id: 5, quantity: 10, uom: "EA", at: "2031-03-15 05:00:00", produced: [{ type: "serial", id: 7, item_number: "SHAFT", serial_number: "SN-1", status: "FINISHED", used_in: [{ work_order: "WO-000002", execution_id: 8, quantity: 1, uom: "EA", at: "2031-03-16 05:00:00", produced: [{ type: "lot", id: 9, item_number: "TOP", lot_number: "TOP-1", status: "AVAILABLE", used_in: [] }] }] }] }],
  backward: null, split_from: null, split_into: [{ type: "lot", id: 3, item_number: "NUT-M8", lot_number: "RCV-A", status: "AVAILABLE", used_in: [] }],
};
const serialTrace = {
  type: "serial", id: 7, item_number: "SHAFT", serial_number: "SN-1", status: "FINISHED", previous_numbers: [{ serial_number: "OLD-1" }],
  forward: [], split_into: undefined,
  backward: { work_order: "WO-000001", consumed: [{ type: "lot", id: 1, item_number: "NUT-M8", lot_number: "RCV-1", status: "AVAILABLE", quantity_used: 10, made_by: null }] },
};

beforeEach(() => {
  vi.clearAllMocks();
  mes.lots.mockResolvedValue({ items: [lotRow], total: 1 });
  mes.serials.mockResolvedValue({ items: [serialRow], total: 1 });
  mes.label.mockResolvedValue({ code: "LOT:NUT-M8:RCV-1" });
  mes.trace.mockResolvedValue(lotTrace);
});

describe("TracePage: finding", () => {
  it("traces a lot from its item and number, forward and backward", async () => {
    const user = userEvent.setup();
    render(<MemoryRouter initialEntries={["/trace"]}><TracePage /></MemoryRouter>);
    const find = screen.getByRole("region", { name: "Find" });
    await user.type(within(find).getByLabelText("Item"), "NUT-M8");
    await user.type(within(find).getByLabelText("Number"), "RCV-1");
    await user.click(within(find).getByRole("button", { name: "Trace" }));
    const result = await screen.findByRole("region", { name: "Trace result" });
    expect(mes.trace).toHaveBeenCalledWith("lot", "RCV-1", "NUT-M8");
    expect(within(result).getByText(/label LOT:NUT-M8:RCV-1/)).toBeInTheDocument();
    const forward = within(result).getByRole("region", { name: "Where it went" });
    expect(within(forward).getByText(/Reached 2 work orders, 1 unit and 2 lots/)).toBeInTheDocument();
    expect(within(forward).getByText("SHAFT serial SN-1")).toBeInTheDocument();
    expect(within(forward).getByText("TOP lot TOP-1")).toBeInTheDocument();
    expect(within(forward).getByText("NUT-M8 lot RCV-A")).toBeInTheDocument(); // split off
    expect(within(result).getByText("Received from outside the factory.")).toBeInTheDocument();
  });

  it("asks for the item and number, and understands a scanned label", async () => {
    const user = userEvent.setup();
    render(<MemoryRouter initialEntries={["/trace"]}><TracePage /></MemoryRouter>);
    const find = screen.getByRole("region", { name: "Find" });
    await user.click(within(find).getByRole("button", { name: "Trace" }));
    expect(within(find).getByRole("alert")).toHaveTextContent("Enter the item and the number.");
    await user.type(within(find).getByLabelText(/scan or paste/i), "LOC:STORES");
    await user.click(within(find).getByRole("button", { name: "Look up" }));
    expect(within(find).getByRole("alert")).toHaveTextContent(/not a lot or serial number label/);
    expect(mes.trace).not.toHaveBeenCalled();
    await user.clear(within(find).getByLabelText(/scan or paste/i));
    await user.type(within(find).getByLabelText(/scan or paste/i), "LOT:NUT-M8:RCV-1");
    await user.click(within(find).getByRole("button", { name: "Look up" }));
    await waitFor(() => expect(mes.trace).toHaveBeenCalledWith("lot", "RCV-1", "NUT-M8"));
  });

  it("shows a failure with the words the server gave", async () => {
    mes.trace.mockRejectedValue(Object.assign(new Error("Serial or lot not found"), { status: 404, method: "GET" }));
    const user = userEvent.setup();
    render(<MemoryRouter initialEntries={["/trace"]}><TracePage /></MemoryRouter>);
    const find = screen.getByRole("region", { name: "Find" });
    await user.type(within(find).getByLabelText("Item"), "X");
    await user.type(within(find).getByLabelText("Number"), "Y");
    await user.click(within(find).getByRole("button", { name: "Trace" }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
  });
});

describe("TracePage: browsing", () => {
  it("lists lots with expiry, and opens one by its id", async () => {
    const user = userEvent.setup();
    render(<MemoryRouter initialEntries={["/trace"]}><TracePage /></MemoryRouter>);
    const browse = await screen.findByRole("region", { name: "Browse" });
    expect(await within(browse).findByText(/2020-01-01 \(expired\)/)).toBeInTheDocument();
    await user.click(within(browse).getByRole("button", { name: "RCV-1" }));
    await screen.findByRole("region", { name: "Trace result" });
    expect(mes.trace).toHaveBeenCalledWith("lot", "1", undefined);
  });

  it("switches to serial numbers and filters through the server", async () => {
    const user = userEvent.setup();
    render(<MemoryRouter initialEntries={["/trace"]}><TracePage /></MemoryRouter>);
    const browse = await screen.findByRole("region", { name: "Browse" });
    await user.click(within(browse).getByRole("tab", { name: "Serial numbers" }));
    expect(await within(browse).findByRole("button", { name: "SN-1" })).toBeInTheDocument();
    await user.selectOptions(within(browse).getByLabelText("Status"), "FINISHED");
    await waitFor(() => expect(mes.serials).toHaveBeenLastCalledWith("?status=FINISHED"));
  });
});

describe("TracePage: corrections made at stock", () => {
  it("renumbers a finished unit, with a reason, and shows the earlier numbers", async () => {
    mes.trace.mockResolvedValue(serialTrace);
    mes.renumberSerial.mockResolvedValue({});
    const user = userEvent.setup();
    render(<MemoryRouter initialEntries={["/trace"]}><TracePage /></MemoryRouter>);
    const browse = await screen.findByRole("region", { name: "Browse" });
    await user.click(within(browse).getByRole("tab", { name: "Serial numbers" }));
    await user.click(await within(browse).findByRole("button", { name: "SN-1" }));
    const result = await screen.findByRole("region", { name: "Trace result" });
    expect(within(result).getByText(/Earlier numbers: OLD-1/)).toBeInTheDocument();
    await user.click(within(result).getByRole("button", { name: /Correct/ }));
    await user.click(await screen.findByRole("button", { name: /^Renumber/ }));
    const form = within(result).getByRole("region", { name: "Renumber" });
    await user.click(within(form).getByRole("button", { name: "Renumber" }));
    expect(within(form).getByRole("alert")).toHaveTextContent(/new serial number/);
    expect(mes.renumberSerial).not.toHaveBeenCalled();
    await user.type(within(form).getByLabelText("New serial number"), "CUST-77");
    await user.type(within(form).getByLabelText("Why"), "Customer label");
    await user.click(within(form).getByRole("button", { name: "Renumber" }));
    expect(mes.renumberSerial).toHaveBeenCalledWith(7, { serial_number: "CUST-77", reason: "Customer label" });
  });

  it("splits a lot, checking the quantity first", async () => {
    mes.splitLot.mockResolvedValue({});
    const user = userEvent.setup();
    render(<MemoryRouter initialEntries={["/trace"]}><TracePage /></MemoryRouter>);
    const find = screen.getByRole("region", { name: "Find" });
    await user.type(within(find).getByLabelText("Item"), "NUT-M8");
    await user.type(within(find).getByLabelText("Number"), "RCV-1");
    await user.click(within(find).getByRole("button", { name: "Trace" }));
    await user.click(await screen.findByRole("button", { name: /Correct/ }));
    await user.click(await screen.findByRole("button", { name: /Split the lot/ }));
    const form = await screen.findByRole("region", { name: "Split" });
    await user.type(within(form).getByLabelText("New lot number"), "RCV-A");
    await user.click(within(form).getByRole("button", { name: "Split" }));
    expect(within(form).getByRole("alert")).toHaveTextContent(/above 0/);
    await user.type(within(form).getByLabelText("Quantity"), "30");
    await user.type(within(form).getByLabelText(/Location/), "STORES");
    await user.click(within(form).getByRole("button", { name: "Split" }));
    expect(mes.splitLot).toHaveBeenCalledWith(1, { lot_number: "RCV-A", quantity: 30, location: "STORES" });
  });
});
