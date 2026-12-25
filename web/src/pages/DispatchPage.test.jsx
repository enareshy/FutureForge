import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  mes: { dispatchLists: vi.fn(), dispatchList: vi.fn(), createDispatchList: vi.fn(), updateDispatchList: vi.fn(), addDispatchLines: vi.fn(), removeDispatchLine: vi.fn(), dispatchStep: vi.fn(), finishedGoods: vi.fn(), dispatchForm: vi.fn(), setDispatchFormValues: vi.fn() },
}));

import { mes } from "../api.js";
import DispatchPage from "./DispatchPage.jsx";

const show = (url = "/dispatch") => render(<MemoryRouter initialEntries={[url]}><DispatchPage /></MemoryRouter>);

const list = (over = {}) => ({
  id: 1, number: "DSP-000001", customer: "Acme Rail", customer_ref: "PO-1", ship_to: "Pune", carrier: null, tracking_ref: null, planned_date: null, status: "DRAFT", cancel_reason: null,
  line_count: 1, unit_count: 1, work_orders: ["WO-000001"], dispatched_at: null, delivered_at: null,
  lines: [{ id: 7, kind: "SERIAL", item_number: "PUMP", serial_number: "PUMP-001", lot_number: null, quantity: 1, uom: "EA", work_order: "WO-000001" }], ...over,
});
const goods = () => ({
  work_order: { id: 3, number: "WO-000001", quantity: 3, uom: "EA", status: "COMPLETED", customer: "Acme Rail" },
  totals: { ordered: 3, made: 3, on_open_lists: 1, dispatched: 0, free: 2, still_to_make: 0 },
  serials: [
    { id: 11, serial_number: "PUMP-001", item_number: "PUMP", state: "ON_LIST", dispatch_list: "DSP-000001" },
    { id: 12, serial_number: "PUMP-002", item_number: "PUMP", state: "FREE", dispatch_list: null },
  ],
  lots: [{ id: 21, lot_number: "GR-1", item_number: "GREASE", uom: "EA", made: 100, on_open_lists: 0, dispatched: 0, free: 40 }],
  dispatch_lists: [],
});

beforeEach(() => {
  vi.clearAllMocks();
  mes.dispatchLists.mockResolvedValue({ items: [list()], total: 1 });
  mes.dispatchList.mockResolvedValue(list());
  mes.dispatchStep.mockResolvedValue({});
  mes.dispatchForm.mockResolvedValue({ list: { number: "DSP-000001", customer: "Acme", status: "DRAFT" }, previewing: null, available: [], missing: [], form: { key: "generic", title: "Delivery note", generic: true }, sections: [] });
  mes.finishedGoods.mockResolvedValue(goods());
});

describe("DispatchPage", () => {
  it("lists dispatch lists and filters through the server", async () => {
    const user = userEvent.setup();
    show();
    const table = await screen.findByRole("table", { name: "Dispatch lists" });
    expect(within(table).getByText("Acme Rail")).toBeInTheDocument();
    expect(mes.dispatchLists).toHaveBeenCalledWith("?status=DRAFT%2CREADY"); // "To send" first
    await user.click(screen.getByRole("tab", { name: "Delivered" }));
    await waitFor(() => expect(mes.dispatchLists).toHaveBeenLastCalledWith("?status=DELIVERED"));
    await user.click(screen.getByRole("tab", { name: "All" }));
    await user.type(screen.getByLabelText("Search dispatch lists"), "Acme");
    await waitFor(() => expect(mes.dispatchLists).toHaveBeenLastCalledWith("?q=Acme"));
  });

  it("shows an order's finished goods, lets only free units be picked, and creates a list from the picks", async () => {
    mes.createDispatchList.mockResolvedValue(list({ number: "DSP-000002" }));
    const user = userEvent.setup();
    show();
    await user.click(await screen.findByRole("button", { name: "New dispatch list" }));
    const form = await screen.findByRole("region", { name: "New dispatch list" });
    await user.type(within(form).getByLabelText("Work order"), "WO-000001");
    await user.click(within(form).getByRole("button", { name: "Show finished goods" }));
    expect(await within(form).findByRole("table", { name: "Finished units" })).toBeInTheDocument();
    expect(within(form).getByText("Free to list")).toBeInTheDocument();
    expect(within(form).getByLabelText("Pick PUMP-001")).toBeDisabled();
    await user.click(within(form).getByRole("button", { name: "Create dispatch list" }));
    expect(await within(form).findByText("Pick at least one unit or give a quantity of a lot.")).toBeInTheDocument();
    await user.type(within(form).getByLabelText("Quantity of GR-1"), "50");
    await user.click(within(form).getByRole("button", { name: "Create dispatch list" }));
    expect(await within(form).findByText("Lot GR-1 has only 40 EA not yet on a list.")).toBeInTheDocument();
    await user.clear(within(form).getByLabelText("Quantity of GR-1"));
    await user.type(within(form).getByLabelText("Quantity of GR-1"), "30");
    await user.click(within(form).getByLabelText("Pick PUMP-002"));
    await user.type(within(form).getByLabelText("Customer (the order's, when empty)"), "Acme Rail");
    await user.click(within(form).getByRole("button", { name: "Create dispatch list" }));
    await waitFor(() => expect(mes.createDispatchList).toHaveBeenCalledWith({ lines: [{ serial_id: 12 }, { lot_id: 21, quantity: 30 }], customer: "Acme Rail" }));
    await waitFor(() => expect(mes.dispatchList).toHaveBeenCalledWith("DSP-000002"));
  });

  it("marks a draft ready, then dispatches it with a carrier", async () => {
    const user = userEvent.setup();
    show();
    await user.click(await screen.findByRole("button", { name: "DSP-000001" }));
    const detail = await screen.findByRole("region", { name: "Dispatch list DSP-000001" });
    expect(within(detail).getByRole("list", { name: "Progress" })).toBeInTheDocument();
    mes.dispatchList.mockResolvedValue(list({ status: "READY" })); // what the server answers after the step
    await user.click(within(detail).getByRole("button", { name: "Mark ready" }));
    await waitFor(() => expect(mes.dispatchStep).toHaveBeenCalledWith("DSP-000001", "release", {}));
    await user.click(await within(await screen.findByRole("group", { name: "Steps" })).findByRole("button", { name: "Dispatch" }));
    const box = await screen.findByRole("group", { name: "Dispatch" });
    await user.type(within(box).getByLabelText("Carrier"), "BlueDart");
    await user.click(within(box).getByRole("button", { name: "Dispatch now" }));
    await waitFor(() => expect(mes.dispatchStep).toHaveBeenLastCalledWith("DSP-000001", "dispatch", { carrier: "BlueDart" }));
  });

  it("asks why before cancelling", async () => {
    const user = userEvent.setup();
    show("/dispatch?list=DSP-000001");
    const detail = await screen.findByRole("region", { name: "Dispatch list DSP-000001" });
    await user.click(within(detail).getByRole("button", { name: /More/ }));
    await user.click(await screen.findByRole("button", { name: /Cancel list/ }));
    await user.click(within(detail).getByRole("button", { name: "Cancel list" }));
    expect(await within(detail).findByText("Say why it is cancelled.")).toBeInTheDocument();
    expect(mes.dispatchStep).not.toHaveBeenCalled();
    await user.type(within(detail).getByLabelText("Reason for cancelling"), "Customer cut the order");
    await user.click(within(detail).getByRole("button", { name: "Cancel list" }));
    await waitFor(() => expect(mes.dispatchStep).toHaveBeenCalledWith("DSP-000001", "cancel", { reason: "Customer cut the order" }));
  });
});
