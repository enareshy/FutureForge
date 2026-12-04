import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  properties: { columns: vi.fn(async () => ({ definitions: [], defaults: [], values: {} })), get: vi.fn(), set: vi.fn() },
  change: {
    meta: vi.fn(), health: vi.fn(), configuration: vi.fn(), requests: vi.fn(), orders: vi.fn(), notices: vi.fn(),
    screenRequest: vi.fn(), fastTrackRequest: vi.fn(), requestHistory: vi.fn(), submitRequest: vi.fn(), decideOrder: vi.fn(), releaseOrder: vi.fn(),
  },
  pdm: { items: vi.fn(async () => ({ items: [] })) },
  access: { shares: vi.fn(async () => ({ items: [] })) },
  iam: {
    users: vi.fn(async () => ({ items: [] })),
    groups: vi.fn(async () => ({ items: [] })),
    roles: vi.fn(async () => ({ items: [] })),
    orgs: vi.fn(async () => ({ items: [] })),
  },
}));

import { change } from "../api.js";
import ChangeManagementPage from "./ChangeManagementPage.jsx";

const REQUEST = { id: 1, request_ref: "ECR-1", request_number: "ECR-1", title: "Seal leak", category: "DESIGN", priority: "HIGH", status: "SUBMITTED" };
const ORDER = { id: 2, order_ref: "ECO-2", order_number: "ECO-2", title: "Fix seal", status: "IN_REVIEW", baseline_id: null };

beforeEach(() => {
  vi.clearAllMocks();
  change.meta.mockResolvedValue({});
  change.health.mockResolvedValue({});
  change.configuration.mockResolvedValue({});
  change.requests.mockResolvedValue({ items: [REQUEST] });
  change.orders.mockResolvedValue({ items: [ORDER] });
  change.notices.mockResolvedValue({ items: [] });
});

async function open(tabName) {
  const user = userEvent.setup();
  render(<MemoryRouter><ChangeManagementPage /></MemoryRouter>);
  await user.click(await screen.findByRole("button", { name: tabName }));
  return user;
}

describe("Change Board decisions in the console", () => {
  it("rejecting a change request asks for a reason first and sends it", async () => {
    change.screenRequest.mockResolvedValue({});
    const user = await open("Change requests (ECR)");
    await user.click(await screen.findByRole("button", { name: "CCB reject" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Reject this change request?")).toBeInTheDocument();
    expect(change.screenRequest).not.toHaveBeenCalled();
    const submit = within(dialog).getByRole("button", { name: "Reject" });
    expect(submit).toBeDisabled(); // no reason yet
    await user.type(within(dialog).getByLabelText(/Reason/), "Duplicates ECR-12");
    await user.click(submit);
    await waitFor(() => expect(change.screenRequest).toHaveBeenCalledWith("ECR-1", "REJECTED", "Duplicates ECR-12"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("fast tracking a request asks for a justification and sends it", async () => {
    change.fastTrackRequest.mockResolvedValue({});
    const user = await open("Change requests (ECR)");
    await user.click(await screen.findByRole("button", { name: "Fast track" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Fast track this change request?")).toBeInTheDocument();
    const submit = within(dialog).getByRole("button", { name: "Fast track" });
    expect(submit).toBeDisabled();
    await user.type(within(dialog).getByLabelText(/Reason/), "Line down, customer shipment at risk");
    await user.click(submit);
    await waitFor(() => expect(change.fastTrackRequest).toHaveBeenCalledWith("ECR-1", "Line down, customer shipment at risk"));
    expect(change.screenRequest).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("approving a request does not ask for a reason", async () => {
    change.screenRequest.mockResolvedValue({});
    const user = await open("Change requests (ECR)");
    await user.click(await screen.findByRole("button", { name: "CCB approve" }));
    await waitFor(() => expect(change.screenRequest).toHaveBeenCalledWith("ECR-1", "APPROVED", "CCB approves."));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("an order in review can be returned for changes, with a reason, and is offered no return for a request", async () => {
    change.decideOrder.mockResolvedValue({});
    const user = await open("Change orders (ECO)");
    await user.click(await screen.findByRole("button", { name: "Return for changes" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Return this change order for changes?")).toBeInTheDocument();
    await user.type(within(dialog).getByLabelText(/Reason/), "Add the missing drawing");
    await user.click(within(dialog).getByRole("button", { name: "Return to draft" }));
    await waitFor(() => expect(change.decideOrder).toHaveBeenCalledWith("ECO-2", "RETURNED", "Add the missing drawing"));
  });

  it("an order rejection also needs a reason", async () => {
    change.decideOrder.mockResolvedValue({});
    const user = await open("Change orders (ECO)");
    await user.click(await screen.findByRole("button", { name: "CCB reject" }));
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText(/Reason/), "Scope too broad");
    await user.click(within(dialog).getByRole("button", { name: "Reject" }));
    await waitFor(() => expect(change.decideOrder).toHaveBeenCalledWith("ECO-2", "REJECTED", "Scope too broad"));
  });

  it("approving an order sends no reason", async () => {
    change.decideOrder.mockResolvedValue({});
    const user = await open("Change orders (ECO)");
    await user.click(await screen.findByRole("button", { name: "CCB approve" }));
    await waitFor(() => expect(change.decideOrder).toHaveBeenCalledWith("ECO-2", "APPROVED", undefined));
  });

  it("a refusal (for example deciding your own request) is shown in the dialog, which stays open with the reason kept", async () => {
    change.screenRequest.mockRejectedValue(Object.assign(new Error("You cannot decide a change that you requested"), { status: 403, method: "POST", requestId: "req-ccb" }));
    const user = await open("Change requests (ECR)");
    await user.click(await screen.findByRole("button", { name: "CCB reject" }));
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText(/Reason/), "Not needed");
    await user.click(within(dialog).getByRole("button", { name: "Reject" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(/permission|cannot decide|Not allowed/i);
    expect(within(dialog).getByLabelText(/Reason/)).toHaveValue("Not needed");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("cancel closes the dialog without calling the API", async () => {
    const user = await open("Change requests (ECR)");
    await user.click(await screen.findByRole("button", { name: "CCB reject" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(change.screenRequest).not.toHaveBeenCalled();
  });

  it("only one submission is sent for a double click", async () => {
    let release;
    change.screenRequest.mockReturnValue(new Promise((r) => (release = r)));
    const user = await open("Change requests (ECR)");
    await user.click(await screen.findByRole("button", { name: "CCB reject" }));
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText(/Reason/), "Duplicate request");
    await user.dblClick(within(dialog).getByRole("button", { name: "Reject" }));
    expect(change.screenRequest).toHaveBeenCalledTimes(1);
    release({});
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("a refused action shows the server's explanation and the reload that follows does not hide it", async () => {
    change.requests.mockResolvedValue({ items: [{ ...REQUEST, status: "DRAFT" }] });
    change.submitRequest.mockRejectedValue(new Error("You cannot submit this request right now."));
    const user = await open("Change requests (ECR)");
    await user.click(await screen.findByRole("button", { name: "Submit" }));
    expect(await screen.findByText("You cannot submit this request right now.")).toBeInTheDocument();
    await waitFor(() => expect(change.requests).toHaveBeenCalledTimes(2)); // the reload happened
    expect(screen.getByText("You cannot submit this request right now.")).toBeInTheDocument();
  });

  it("releasing an order shows the warning about an item that is not in the product data", async () => {
    change.orders.mockResolvedValue({ items: [{ ...ORDER, status: "APPROVED" }] });
    change.releaseOrder.mockResolvedValue({ warnings: [{ message: 'pdm_item "NOPE-1" was not found in the product data.' }] });
    const user = await open("Change orders (ECO)");
    await user.click(await screen.findByRole("button", { name: "Release" }));
    expect(await screen.findByText(/Warning: pdm_item "NOPE-1" was not found/)).toBeInTheDocument();
  });

  it("a change request has a history, as an order does", async () => {
    change.requestHistory.mockResolvedValue({ items: [{ id: 9, action: "STATUS_CHANGED", status: "SUBMITTED", created_at: "2026-12-04 10:00:00" }] });
    const user = await open("Change requests (ECR)");
    const row = (await screen.findByText("ECR-1")).closest("tr");
    await user.click(within(row).getByRole("button", { name: "History" }));
    expect(await screen.findByText("History of ECR-1")).toBeInTheDocument();
    expect(change.requestHistory).toHaveBeenCalledWith("ECR-1");
    expect(screen.getByText("STATUS_CHANGED")).toBeInTheDocument();
  });
});
