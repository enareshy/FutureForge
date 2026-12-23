import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  properties: { columns: vi.fn(async () => ({ definitions: [], defaults: [], values: {} })), get: vi.fn(), set: vi.fn() },
  change: {
    meta: vi.fn(), health: vi.fn(), configuration: vi.fn(), requests: vi.fn(), orders: vi.fn(), notices: vi.fn(),
    requestHistory: vi.fn(), orderHistory: vi.fn(async () => ({ items: [] })), noticeHistory: vi.fn(async () => ({ items: [] })),
    workflowsInUse: vi.fn(), takeStep: vi.fn(), approvals: vi.fn(async () => ({ items: [] })),
    affectedItems: vi.fn(async () => ({ items: [] })), request: vi.fn(), order: vi.fn(), notice: vi.fn(),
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

// The shipped workflow, as the server serves it: the buttons on a row are the steps of the record's own workflow.
const step = (code, label, verb, from_status, to_status, extra = {}) => ({ code, label, verb, from_status, to_status, guard: "update", roles: [], requires_reason: false, is_skip: false, skips: [], approval_roles: [], ...extra });
const REQUEST_WF = {
  id: 1,
  version: 1,
  statuses: ["DRAFT", "SUBMITTED", "SCREENING", "APPROVED", "REJECTED", "WITHDRAWN", "PROMOTED"].map((code) => ({ code, label: code, kind: "working" })),
  steps: [
    step("submit", "Submit", "submit", "DRAFT", "SUBMITTED"),
    step("approve", "Approve", "approve", "SUBMITTED", "APPROVED", { guard: "board" }),
    step("reject", "Reject", "reject", "SUBMITTED", "REJECTED", { guard: "board", requires_reason: true }),
    step("fast_track", "Fast track", "fast_track", "SUBMITTED", "APPROVED", { guard: "board", is_skip: true, requires_reason: true, skips: ["screen"] }),
  ],
};
const ORDER_WF = {
  id: 2,
  version: 1,
  statuses: ["DRAFT", "IN_REVIEW", "APPROVED", "REJECTED", "RELEASED"].map((code) => ({ code, label: code, kind: "working" })),
  steps: [
    step("approve", "Approve", "approve", "IN_REVIEW", "APPROVED", { guard: "board" }),
    step("reject", "Reject", "reject", "IN_REVIEW", "REJECTED", { guard: "board", requires_reason: true }),
    step("return", "Return for changes", "return", "IN_REVIEW", "DRAFT", { guard: "board", requires_reason: true }),
    step("release", "Release", "release", "APPROVED", "RELEASED", { guard: "execute" }),
  ],
};
const NOTICE_WF = { id: 3, version: 1, statuses: [], steps: [] };

const REQUEST = { id: 1, request_ref: "ECR-1", request_number: "ECR-1", title: "Seal leak", category: "DESIGN", priority: "HIGH", status: "SUBMITTED", status_kind: "working", workflow_id: 1 };
const ORDER = { id: 2, order_ref: "ECO-2", order_number: "ECO-2", title: "Fix seal", status: "IN_REVIEW", status_kind: "decision", workflow_id: 2, baseline_id: null };

beforeEach(() => {
  vi.clearAllMocks();
  change.meta.mockResolvedValue({});
  change.health.mockResolvedValue({});
  change.configuration.mockResolvedValue({});
  change.requests.mockResolvedValue({ items: [REQUEST] });
  change.orders.mockResolvedValue({ items: [ORDER] });
  change.notices.mockResolvedValue({ items: [] });
  change.workflowsInUse.mockImplementation(async (kind) => ({ published_id: { request: 1, order: 2, notice: 3 }[kind], workflows: [{ request: REQUEST_WF, order: ORDER_WF, notice: NOTICE_WF }[kind]] }));
  change.takeStep.mockResolvedValue({});
});

// Opens the list of that kind and then the record: the steps are in the record's header.
async function open(tabName) {
  const user = userEvent.setup();
  const order = tabName === "Change orders (ECO)";
  render(<MemoryRouter initialEntries={[order ? "/change?view=orders" : "/change"]}><ChangeManagementPage /></MemoryRouter>);
  await user.click(await screen.findByRole("button", { name: order ? "Open ECO-2" : "Open ECR-1" }));
  return user;
}
const header = async () => screen.findByRole("group", { name: "Workflow steps" });

describe("the change screens offer the steps of the customer's own workflow", () => {
  it("shows only the steps of the record's current status", async () => {
    await open("Change requests (ECR)");
    const steps = await header();
    await waitFor(() => expect(within(steps).getByRole("button", { name: "Approve" })).toBeInTheDocument());
    expect(within(steps).queryByRole("button", { name: "Submit" })).toBeNull(); // that step starts from DRAFT, not SUBMITTED
  });

  it("a step marked reason-required asks for a reason first and sends it", async () => {
    const user = await open("Change requests (ECR)");
    await user.click(await screen.findByRole("button", { name: "Reject" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Reject?")).toBeInTheDocument();
    expect(change.takeStep).not.toHaveBeenCalled();
    const submit = within(dialog).getByRole("button", { name: "Reject" });
    expect(submit).toBeDisabled(); // no reason yet
    await user.type(within(dialog).getByLabelText(/Reason/), "Duplicates ECR-12");
    await user.click(submit);
    await waitFor(() => expect(change.takeStep).toHaveBeenCalledWith("request", "ECR-1", "reject", { reason: "Duplicates ECR-12" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("a skip says what it skips, asks for a justification, and sends it", async () => {
    const user = await open("Change requests (ECR)");
    await user.click(await screen.findByRole("button", { name: /Fast track/ }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/This skips: screen/)).toBeInTheDocument();
    const submit = within(dialog).getByRole("button", { name: "Fast track" });
    expect(submit).toBeDisabled();
    await user.type(within(dialog).getByLabelText(/Reason/), "Line down, customer shipment at risk");
    await user.click(submit);
    await waitFor(() => expect(change.takeStep).toHaveBeenCalledWith("request", "ECR-1", "fast_track", { reason: "Line down, customer shipment at risk" }));
  });

  it("a step with no reason needed is taken at once", async () => {
    const user = await open("Change requests (ECR)");
    await user.click(await screen.findByRole("button", { name: "Approve" }));
    await waitFor(() => expect(change.takeStep).toHaveBeenCalledWith("request", "ECR-1", "approve", { reason: undefined }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("an order in review can be returned for changes, with a reason", async () => {
    const user = await open("Change orders (ECO)");
    await user.click(await screen.findByRole("button", { name: "Return for changes" }));
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText(/Reason/), "Add the missing drawing");
    await user.click(within(dialog).getByRole("button", { name: "Return for changes" }));
    await waitFor(() => expect(change.takeStep).toHaveBeenCalledWith("order", "ECO-2", "return", { reason: "Add the missing drawing" }));
  });

  it("a refusal (for example deciding your own request) is shown in the dialog, which stays open with the reason kept", async () => {
    change.takeStep.mockRejectedValue(Object.assign(new Error("You cannot decide a change that you requested"), { status: 403, method: "POST", requestId: "req-ccb" }));
    const user = await open("Change requests (ECR)");
    await user.click(await screen.findByRole("button", { name: "Reject" }));
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText(/Reason/), "Not needed");
    await user.click(within(dialog).getByRole("button", { name: "Reject" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(/permission|cannot decide|Not allowed/i);
    expect(within(dialog).getByLabelText(/Reason/)).toHaveValue("Not needed");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("cancel closes the dialog without calling the API", async () => {
    const user = await open("Change requests (ECR)");
    await user.click(await screen.findByRole("button", { name: "Reject" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(change.takeStep).not.toHaveBeenCalled();
  });

  it("only one submission is sent for a double click", async () => {
    let release;
    change.takeStep.mockReturnValue(new Promise((r) => (release = r)));
    const user = await open("Change requests (ECR)");
    await user.click(await screen.findByRole("button", { name: "Reject" }));
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText(/Reason/), "Duplicate request");
    await user.dblClick(within(dialog).getByRole("button", { name: "Reject" }));
    expect(change.takeStep).toHaveBeenCalledTimes(1);
    release({});
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("a refused action shows the server's explanation and the reload that follows does not hide it", async () => {
    change.takeStep.mockRejectedValue(new Error("You cannot approve this request right now."));
    const user = await open("Change requests (ECR)");
    await user.click(await screen.findByRole("button", { name: "Approve" }));
    expect(await screen.findByText("You cannot approve this request right now.")).toBeInTheDocument();
    expect(screen.getByText("You cannot approve this request right now.")).toBeInTheDocument();
  });

  it("releasing an order shows the warning about an item that is not in the product data", async () => {
    change.orders.mockResolvedValue({ items: [{ ...ORDER, status: "APPROVED", status_kind: "approved" }] });
    change.takeStep.mockResolvedValue({ warnings: [{ message: 'pdm_item "NOPE-1" was not found in the product data.' }] });
    const user = await open("Change orders (ECO)");
    await user.click(await screen.findByRole("button", { name: "Release" }));
    expect(await screen.findByText(/Warning: pdm_item "NOPE-1" was not found/)).toBeInTheDocument();
  });

  it("a step that needs a second person says it is waiting for approval", async () => {
    change.takeStep.mockResolvedValue({ pending_approval: { id: 5 } });
    change.workflowsInUse.mockImplementation(async (kind) => ({
      published_id: 1,
      workflows: [kind === "request" ? { ...REQUEST_WF, steps: [step("approve", "Approve", "approve", "SUBMITTED", "APPROVED", { approval_roles: ["quality.manager"] })] } : { id: 1, version: 1, statuses: [], steps: [] }],
    }));
    const user = await open("Change requests (ECR)");
    await user.click(await screen.findByRole("button", { name: "Approve" }));
    expect(await screen.findByText(/waiting for approval by quality.manager/)).toBeInTheDocument();
  });

  it("shows the customer's own status names and a step with its own label", async () => {
    const own = { id: 9, version: 4, statuses: [{ code: "INTAKE", label: "Intake", kind: "start" }, { code: "TRIAGE", label: "Triage", kind: "decision" }], steps: [step("hand_over", "Hand over to triage", "", "INTAKE", "TRIAGE")] };
    change.requests.mockResolvedValue({ items: [{ ...REQUEST, status: "INTAKE", status_label: "Intake", status_kind: "start", workflow_id: 9 }] });
    change.workflowsInUse.mockImplementation(async (kind) => ({ published_id: 9, workflows: kind === "request" ? [own] : [{ id: 9, version: 1, statuses: [], steps: [] }] }));
    await open("Change requests (ECR)");
    expect((await screen.findAllByText("Intake")).length).toBeGreaterThan(0);
    expect(await screen.findByRole("button", { name: "Hand over to triage" })).toBeInTheDocument();
  });

  it("a change request has a history, as an order does", async () => {
    change.requestHistory.mockResolvedValue({ items: [{ id: 9, action: "STATUS_CHANGED", status: "SUBMITTED", created_at: "2026-12-04 10:00:00" }] });
    const user = await open("Change requests (ECR)");
    await user.click(await screen.findByRole("tab", { name: "History" }));
    const list = await screen.findByRole("list", { name: "History" });
    expect(change.requestHistory).toHaveBeenCalledWith("ECR-1");
    expect(within(list).getByText(/status changed/)).toBeInTheDocument();
  });
});

describe("the change screens: list first, record on its own page", () => {
  it("lists open requests with their status and priority in words, and counts each list", async () => {
    render(<MemoryRouter initialEntries={["/change"]}><ChangeManagementPage /></MemoryRouter>);
    const table = await screen.findByRole("table", { name: /Change requests/ });
    expect(within(table).getByRole("button", { name: "Open ECR-1" })).toBeInTheDocument();
    expect(within(table).getByText("High")).toBeInTheDocument();
    expect(within(table).getByText("Design")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Requests 1" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tab", { name: "Orders 1" })).toBeInTheDocument();
  });

  it("a new request is made in a side panel and opens when created", async () => {
    const made = { ...REQUEST, id: 7, request_ref: "ECR-7", request_number: "ECR-7", title: "Thicker gasket", status: "DRAFT" };
    change.createRequest = vi.fn(async () => { change.requests.mockResolvedValue({ items: [REQUEST, made] }); return made; });
    const user = userEvent.setup();
    render(<MemoryRouter initialEntries={["/change"]}><ChangeManagementPage /></MemoryRouter>);
    await user.click(await screen.findByRole("button", { name: "New change request" }));
    const form = await screen.findByRole("form", { name: "New change request" });
    const create = within(form).getByRole("button", { name: "Create request" });
    expect(create).toBeDisabled();
    await user.type(within(form).getByLabelText("Title"), "Thicker gasket");
    await user.click(create);
    await waitFor(() => expect(change.createRequest).toHaveBeenCalledWith(expect.objectContaining({ title: "Thicker gasket", category: "OTHER", priority: "NORMAL" })));
    expect(await screen.findByRole("heading", { name: "Thicker gasket" })).toBeInTheDocument();
    expect(screen.getByText("Change request created.")).toBeInTheDocument();
  });

  it("an order opens on its affected items, and its path through the workflow is shown", async () => {
    change.affectedItems.mockResolvedValue({ items: [{ id: 3, object_type: "pdm_item", object_id: "SEAL-4", disposition: "NEW_REVISION" }] });
    await open("Change orders (ECO)");
    expect(await screen.findByRole("tab", { name: "Affected items (1)" })).toHaveAttribute("aria-selected", "true");
    expect(within(screen.getByRole("table", { name: "Affected items" })).getByText("New revision")).toBeInTheDocument();
    const path = screen.getByRole("list", { name: "Workflow" });
    expect(within(path).getByText("IN_REVIEW")).toBeInTheDocument();
  });

  it("a link to a record opens it directly, and the breadcrumb leads back to its list", async () => {
    const user = userEvent.setup();
    render(<MemoryRouter initialEntries={["/change?view=orders&eco=ECO-2"]}><ChangeManagementPage /></MemoryRouter>);
    expect(await screen.findByRole("heading", { name: "Fix seal" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Change orders" }));
    expect(await screen.findByRole("table", { name: /Change orders/ })).toBeInTheDocument();
  });

  it("closed records are hidden until “All” is chosen", async () => {
    change.requests.mockResolvedValue({ items: [REQUEST, { ...REQUEST, id: 5, request_ref: "ECR-5", request_number: "ECR-5", title: "Old one", status: "REJECTED", status_kind: "closed-negative" }] });
    const user = userEvent.setup();
    render(<MemoryRouter initialEntries={["/change"]}><ChangeManagementPage /></MemoryRouter>);
    await screen.findByRole("button", { name: "Open ECR-1" });
    expect(screen.queryByRole("button", { name: "Open ECR-5" })).toBeNull();
    await user.selectOptions(screen.getByLabelText("Show"), "all");
    expect(screen.getByRole("button", { name: "Open ECR-5" })).toBeInTheDocument();
  });
});
