import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("../api.js", () => ({ mes: { dispatchForm: vi.fn(), setDispatchFormValues: vi.fn(), updateDispatchList: vi.fn() } }));
vi.mock("../feedback/FeedbackProvider.jsx", () => ({ useFeedback: () => ({ success: vi.fn(), error: vi.fn() }) }));
import { mes } from "../api.js";
import CustomerForm from "./CustomerForm.jsx";

const available = [{ key: "a_dispatch_form", name: "A", customers: ["Customer A"] }, { key: "b_dispatch_form", name: "B", customers: ["Customer B"] }];
const formA = {
  list: { number: "DSP-000001", customer: "Customer A", status: "DRAFT" }, previewing: null, available, missing: ["Pallet labels"],
  form: { key: "a_dispatch_form", title: "Customer A delivery form", generic: false },
  sections: [
    { title: "Order", fields: [{ key: "po_number", label: "PO number", type: "text", editable: false, required: true, value: "PO-7788" }] },
    { title: "Packing", fields: [{ key: "pallet_labels", label: "Pallet labels", type: "list", editable: true, required: true, value: [] }] },
  ],
};
const formB = {
  ...formA, previewing: "Customer B", missing: [],
  form: { key: "b_dispatch_form", title: "Customer B delivery form", generic: false },
  sections: [{ title: "Traceability", fields: [{ key: "serial_list", label: "Serial numbers", type: "list", editable: false, value: ["PX-100 S1"] }, { key: "test_certificate", label: "Test certificate", type: "text", editable: true, value: "TC-1" }] }],
};

describe("the customer form on a dispatch list", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mes.dispatchForm.mockImplementation(async (_ref, customer) => (customer === "Customer B" ? formB : formA));
  });

  it("shows the customer's form with the list's own values and warns about what is still empty without blocking", async () => {
    render(<CustomerForm number="DSP-000001" status="DRAFT" customer="Customer A" />);
    expect(await screen.findByRole("heading", { name: "Customer A delivery form", level: 4 })).toBeInTheDocument();
    expect(screen.getByText("PO-7788")).toBeInTheDocument();
    expect(screen.getByText(/Still empty: Pallet labels/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Print the form" })).toBeEnabled();
  });

  it("shows Customer B's form of the same record when another customer is chosen, and switches the list on request", async () => {
    mes.updateDispatchList.mockResolvedValue({});
    const user = userEvent.setup();
    render(<CustomerForm number="DSP-000001" status="DRAFT" customer="Customer A" />);
    await screen.findByText("PO-7788");
    await user.selectOptions(screen.getByLabelText("Show the form of customer"), "Customer B");
    const sheet = await screen.findByRole("article", { name: /Customer B delivery form/ });
    expect(within(sheet).getByText("PX-100 S1")).toBeInTheDocument();
    expect(within(sheet).queryByText("PO number")).toBeNull();
    expect(screen.getByText(/The list is still for Customer A/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Switch this list to Customer B" }));
    await waitFor(() => expect(mes.updateDispatchList).toHaveBeenCalledWith("DSP-000001", { customer: "Customer B" }));
  });

  it("saves what was typed by field key", async () => {
    mes.setDispatchFormValues.mockResolvedValue({});
    const user = userEvent.setup();
    render(<CustomerForm number="DSP-000001" status="DRAFT" customer="Customer A" />);
    await user.type(await screen.findByLabelText(/Pallet labels/), "PAL-1{Enter}PAL-2");
    await user.click(screen.getByRole("button", { name: "Save the form" }));
    await waitFor(() => expect(mes.setDispatchFormValues).toHaveBeenCalledWith("DSP-000001", { pallet_labels: ["PAL-1", "PAL-2"] }));
  });

  it("is read-only once the list has gone out, but still prints", async () => {
    render(<CustomerForm number="DSP-000001" status="DISPATCHED" customer="Customer A" />);
    await screen.findByText("PO-7788");
    expect(screen.queryByRole("button", { name: "Save the form" })).toBeNull();
    expect(screen.getByRole("button", { name: "Print the form" })).toBeInTheDocument();
  });
});
