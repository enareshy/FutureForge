import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  myWork: { get: vi.fn(), perform: vi.fn() },
}));
vi.mock("../aiApi.js", () => ({
  ai: { agentApprovals: vi.fn(), approveAgentApproval: vi.fn(), rejectAgentApproval: vi.fn() },
}));

import { myWork } from "../api.js";
import { ai } from "../aiApi.js";
import { FeedbackProvider } from "../feedback/FeedbackProvider.jsx";
import MyWorkPage from "./MyWorkPage.jsx";

const me = { display_name: "Avery Chen", username: "avery" };
const http = (status, message = "x", extra = {}) => Object.assign(new Error(message), { status, ...extra });

const COUNTS = { open: 3, tasks: 1, approvals: 2, queues: 0, overdue: 1, due_soon: 1, duplicates_suppressed: 0 };

const approvalItem = (over = {}) => ({
  key: "workflow_approval:9",
  source: "workflow_approval",
  source_label: "Workflow approvals",
  source_id: 9,
  kind: "approval",
  title: "Approve bracket change",
  description: "Step: engineering",
  status: "pending",
  priority: null,
  due_at: null,
  overdue: false,
  due_soon: false,
  initiated_by: "admin",
  reference: { type: "object", id: 4, label: "PROD-1000 · Pump", link: "/objects/4" },
  link: "/workflows",
  actions: [
    { id: "approve", label: "Approve", method: "POST", path: "/api/workflow-approvals/9/approve", confirm: true, comment: "optional" },
    { id: "reject", label: "Reject", method: "POST", path: "/api/workflow-approvals/9/reject", confirm: true, comment: "required" },
    { id: "history", label: "View history", method: "GET", path: "/api/workflow-instances/2/history" },
  ],
  ...over,
});

const taskItem = (over = {}) => ({
  key: "workflow_task:3",
  source: "workflow_task",
  source_label: "Workflow tasks",
  source_id: 3,
  kind: "task",
  title: "Review drawing",
  description: "Check tolerances",
  status: "assigned",
  priority: "high",
  due_at: "2000-01-01 00:00:00",
  overdue: true,
  due_soon: false,
  initiated_by: "admin",
  reference: null,
  link: "/workflows",
  actions: [{ id: "complete", label: "Complete", method: "POST", path: "/api/tasks/3/complete", body: { outcome: "completed" }, comment: "optional" }],
  ...over,
});

function body(over = {}) {
  return {
    due_soon_days: 3,
    sources: { workflow_task: { status: "ok" }, workflow_approval: { status: "ok" } },
    counts: COUNTS,
    total: 2,
    page: 1,
    pageSize: 25,
    items: [taskItem(), approvalItem()],
    completed: [],
    ...over,
  };
}

function renderPage() {
  return render(
    <MemoryRouter>
      <FeedbackProvider>
        <MyWorkPage me={me} />
      </FeedbackProvider>
    </MemoryRouter>
  );
}

const lastQuery = () => myWork.get.mock.calls.filter(([q]) => q !== "?pageSize=1").at(-1)[0];
const item = (title) => screen.getByRole("listitem", { name: title });

beforeEach(() => {
  vi.clearAllMocks();
  myWork.get.mockImplementation(async (qs) => (qs === "?pageSize=1" ? body({ items: [], total: 0 }) : body()));
  myWork.perform.mockResolvedValue({});
  ai.agentApprovals.mockResolvedValue({ items: [], meta: { total: 0 } });
});

describe("what the page shows", () => {
  it("lists work from several modules with source, status, priority, record, requester and overdue marker", async () => {
    renderPage();
    const task = await screen.findByRole("listitem", { name: "Review drawing" });
    expect(within(task).getByText("Workflow tasks")).toBeInTheDocument();
    expect(within(task).getByText("assigned")).toBeInTheDocument();
    expect(within(task).getByText("high")).toBeInTheDocument();
    expect(within(task).getByText("Overdue")).toBeInTheDocument();
    expect(within(task).getByText(/Overdue by/)).toBeInTheDocument();
    const approval = item("Approve bracket change");
    expect(within(approval).getByText("Workflow approvals")).toBeInTheDocument();
    expect(within(approval).getByRole("link", { name: "PROD-1000 · Pump" })).toHaveAttribute("href", "/objects/4");
    expect(within(approval).getByText("From: admin")).toBeInTheDocument();
    expect(within(approval).getByRole("link", { name: "Approve bracket change" })).toHaveAttribute("href", "/workflows");
  });

  it("shows the summary from the server's counts, not from the page of results", async () => {
    renderPage();
    const summary = await screen.findByRole("list", { name: "Summary" });
    await waitFor(() => expect(within(summary).getByText("open items").parentElement).toHaveTextContent("3"));
    expect(within(summary).getByText("approvals waiting").parentElement).toHaveTextContent("2");
    expect(within(summary).getByText("overdue").parentElement).toHaveTextContent("1");
    expect(within(summary).getByText("due soon").parentElement).toHaveTextContent("1");
  });

  it("shows loading first", () => {
    myWork.get.mockReturnValue(new Promise(() => {}));
    renderPage();
    expect(screen.getByText("Loading your work…")).toBeInTheDocument();
  });

  it("distinguishes 'nothing is waiting' from 'we could not check'", async () => {
    myWork.get.mockResolvedValue(body({ items: [], total: 0, counts: { ...COUNTS, open: 0, approvals: 0, overdue: 0, due_soon: 0 } }));
    renderPage();
    expect(await screen.findByText(/You have no pending work/)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("when a source failed, says the list may be incomplete instead of claiming there is nothing", async () => {
    myWork.get.mockResolvedValue(
      body({ items: [], total: 0, sources: { workflow_task: { status: "ok" }, quality_action: { status: "error", request_id: "req-q" } } })
    );
    renderPage();
    expect(await screen.findByText(/this list may be incomplete/)).toBeInTheDocument();
    expect(screen.queryByText(/You have no pending work/)).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent("Reference: req-q");
  });

  it("explains a failed request and retries (reading is safe to repeat)", async () => {
    myWork.get.mockRejectedValueOnce(http(503, "x", { requestId: "req-down", method: "GET" }));
    renderPage();
    await waitFor(() => expect(screen.getAllByRole("status").some((n) => /Temporarily unavailable/.test(n.textContent))).toBe(true));
    myWork.get.mockImplementation(async (qs) => (qs === "?pageSize=1" ? body({ items: [] }) : body()));
    await userEvent.click(screen.getAllByRole("button", { name: "Try again" })[0]);
    expect(await screen.findByRole("listitem", { name: "Review drawing" })).toBeInTheDocument();
  });

  it("tells a delegate who may decide that they can, instead of saying only the assignee can", async () => {
    myWork.get.mockResolvedValue(
      body({
        items: [
          approvalItem({
            delegated: true,
            actions: [{ id: "approve", label: "Approve", method: "POST", path: "/api/workflow-approvals/9/approve", confirm: true, comment: "optional" }],
          }),
        ],
        total: 1,
      })
    );
    renderPage();
    expect(await screen.findByText(/You can decide it for them; the decision is recorded under your name/)).toBeInTheDocument();
    expect(screen.queryByText(/Only they can decide it/)).toBeNull();
    expect(screen.getByRole("button", { name: "Approve" })).toBeInTheDocument();
  });

  it("explains items the user cannot act on instead of offering a button", async () => {
    myWork.get.mockResolvedValue(
      body({
        items: [
          approvalItem({ delegated: true, actions: [] }),
          approvalItem({ key: "lifecycle_approval:2", source_id: 2, title: "Release PROD-1000", own_request: true, actions: [] }),
          approvalItem({ key: "change_queue:request:1", source: "change_queue", source_label: "Change board", kind: "queue", title: "ECR-7", actions: [], link: "/change" }),
        ],
        total: 3,
      })
    );
    renderPage();
    expect(await screen.findByText(/Assigned to someone you cover/)).toBeInTheDocument();
    expect(screen.getByText(/You requested this, so you can’t decide it yourself/)).toBeInTheDocument();
    expect(screen.getByText(/Shared queue/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(within(item("ECR-7")).getByRole("link", { name: "Open" })).toHaveAttribute("href", "/change");
  });
});

describe("views, filters and pagination", () => {
  it("each tab asks the server for the matching view", async () => {
    renderPage();
    await screen.findByRole("listitem", { name: "Review drawing" });
    for (const [name, expected] of [
      ["My tasks", "view=tasks"],
      ["Pending approvals", "view=approvals"],
      ["Overdue & upcoming", "due=attention"],
      ["Completed", "includeCompleted=true"],
    ]) {
      await userEvent.click(screen.getByRole("tab", { name }));
      await waitFor(() => expect(lastQuery()).toContain(expected));
      expect(screen.getByRole("tab", { name })).toHaveAttribute("aria-selected", "true");
    }
  });

  it("filters by source, priority, due and text, and returns to page one", async () => {
    renderPage();
    await screen.findByRole("listitem", { name: "Review drawing" });
    await userEvent.selectOptions(screen.getByLabelText("Source"), "workflow_task");
    await waitFor(() => expect(lastQuery()).toContain("source=workflow_task"));
    await userEvent.selectOptions(screen.getByLabelText("Priority"), "high");
    await waitFor(() => expect(lastQuery()).toContain("priority=high"));
    await userEvent.selectOptions(screen.getByLabelText("Due"), "overdue");
    await waitFor(() => expect(lastQuery()).toContain("due=overdue"));
    await userEvent.type(screen.getByLabelText("Search"), "pump");
    await waitFor(() => expect(lastQuery()).toContain("q=pump"));
    expect(lastQuery()).not.toContain("page=");
  });

  it("pages through results", async () => {
    myWork.get.mockImplementation(async (qs) =>
      qs === "?pageSize=1" ? body({ items: [] }) : body({ total: 60, pageSize: 25, page: qs.includes("page=2") ? 2 : 1 })
    );
    renderPage();
    expect(await screen.findByText(/Page 1 of 3 · 60 items/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Previous" })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    await waitFor(() => expect(lastQuery()).toContain("page=2"));
    expect(await screen.findByText(/Page 2 of 3/)).toBeInTheDocument();
  });

  it("lists recently completed work with its outcome and date", async () => {
    myWork.get.mockImplementation(async (qs) =>
      qs === "?pageSize=1"
        ? body({ items: [] })
        : body({
            items: [],
            completed: [
              { key: "workflow_approval:4", source_label: "Workflow approvals", title: "Approve ECO", outcome: "approved", completed_at: "2026-03-04 10:00:00", reference: { label: "PROD-1", link: "/objects/1" }, link: "/workflows" },
            ],
          })
    );
    renderPage();
    await screen.findByText("Loading your work…").catch(() => {});
    await userEvent.click(await screen.findByRole("tab", { name: "Completed" }));
    const done = within(await screen.findByRole("list", { name: "Completed work" })).getByRole("listitem");
    expect(within(done).getByText("approved")).toBeInTheDocument();
    expect(within(done).getByText(/Completed: 2026-03-04 10:00/)).toBeInTheDocument();
    expect(within(done).getByRole("link", { name: "PROD-1" })).toHaveAttribute("href", "/objects/1");
  });
});

describe("acting on an item (original APIs, confirmed, comment rules, no double submit)", () => {
  it("approve asks first, calls the original API once, confirms with a toast and refreshes", async () => {
    renderPage();
    await userEvent.click(within(await screen.findByRole("listitem", { name: "Approve bracket change" })).getByRole("button", { name: "Approve" }));
    const dialog = await screen.findByRole("dialog", { name: "Approve?" });
    expect(within(dialog).getByText("Approve bracket change")).toBeInTheDocument();
    expect(myWork.perform).not.toHaveBeenCalled();
    await userEvent.type(within(dialog).getByLabelText(/Comment/), "Looks right");
    const before = myWork.get.mock.calls.length;
    await userEvent.click(within(dialog).getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(myWork.perform).toHaveBeenCalledTimes(1));
    expect(myWork.perform).toHaveBeenCalledWith({ method: "POST", path: "/api/workflow-approvals/9/approve", body: { comment: "Looks right" } });
    expect(await screen.findByText(/Approve recorded for “Approve bracket change”/)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(myWork.get.mock.calls.length).toBeGreaterThan(before));
  });

  it("an optional comment may be left out", async () => {
    renderPage();
    await userEvent.click(within(await screen.findByRole("listitem", { name: "Approve bracket change" })).getByRole("button", { name: "Approve" }));
    await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(myWork.perform).toHaveBeenCalledWith({ method: "POST", path: "/api/workflow-approvals/9/approve", body: {} }));
  });

  it("a required comment blocks the call until it is given", async () => {
    renderPage();
    await userEvent.click(within(await screen.findByRole("listitem", { name: "Approve bracket change" })).getByRole("button", { name: "Reject" }));
    const dialog = await screen.findByRole("dialog", { name: "Reject?" });
    expect(within(dialog).getByText("required")).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("button", { name: "Reject" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("A comment is required to reject.");
    expect(myWork.perform).not.toHaveBeenCalled();
    await userEvent.type(within(dialog).getByLabelText(/Comment/), "Not ready");
    await userEvent.click(within(dialog).getByRole("button", { name: "Reject" }));
    await waitFor(() =>
      expect(myWork.perform).toHaveBeenCalledWith({ method: "POST", path: "/api/workflow-approvals/9/reject", body: { comment: "Not ready" } })
    );
  });

  it("keeps the fixed part of a lifecycle decision body", async () => {
    myWork.get.mockImplementation(async (qs) =>
      qs === "?pageSize=1"
        ? body({ items: [] })
        : body({
            items: [
              approvalItem({
                key: "lifecycle_approval:8",
                source: "lifecycle_approval",
                source_id: 8,
                title: "Release PROD-1000",
                actions: [{ id: "reject", label: "Reject", method: "POST", path: "/api/objects/3/approvals/8", body: { decision: "reject" }, comment: "required" }],
              }),
            ],
            total: 1,
          })
    );
    renderPage();
    await userEvent.click(within(await screen.findByRole("listitem", { name: "Release PROD-1000" })).getByRole("button", { name: "Reject" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.type(within(dialog).getByLabelText(/Comment/), "No");
    await userEvent.click(within(dialog).getByRole("button", { name: "Reject" }));
    await waitFor(() =>
      expect(myWork.perform).toHaveBeenCalledWith({ method: "POST", path: "/api/objects/3/approvals/8", body: { decision: "reject", comment: "No" } })
    );
  });

  it("completes a task through the task API", async () => {
    renderPage();
    await userEvent.click(within(await screen.findByRole("listitem", { name: "Review drawing" })).getByRole("button", { name: "Complete" }));
    await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Complete" }));
    await waitFor(() => expect(myWork.perform).toHaveBeenCalledWith({ method: "POST", path: "/api/tasks/3/complete", body: { outcome: "completed" } }));
  });

  it("cancelling does nothing", async () => {
    renderPage();
    await userEvent.click(within(await screen.findByRole("listitem", { name: "Approve bracket change" })).getByRole("button", { name: "Approve" }));
    await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(myWork.perform).not.toHaveBeenCalled();
  });

  it("Escape closes the dialog without acting", async () => {
    renderPage();
    await userEvent.click(within(await screen.findByRole("listitem", { name: "Approve bracket change" })).getByRole("button", { name: "Approve" }));
    await screen.findByRole("dialog");
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(myWork.perform).not.toHaveBeenCalled();
  });

  it("a double click submits once", async () => {
    let finish;
    myWork.perform.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    renderPage();
    await userEvent.click(within(await screen.findByRole("listitem", { name: "Approve bracket change" })).getByRole("button", { name: "Approve" }));
    const dialog = await screen.findByRole("dialog");
    const submit = within(dialog).getByRole("button", { name: "Approve" });
    await userEvent.dblClick(submit);
    await userEvent.keyboard("{Enter}");
    expect(myWork.perform).toHaveBeenCalledTimes(1);
    expect(await within(dialog).findByRole("button", { name: "Working…" })).toBeDisabled();
    finish({});
  });

  it("shows the owning API's refusal in the dialog and lets the user try again or cancel", async () => {
    myWork.perform.mockRejectedValueOnce(http(403, "You are not the assigned approver for this step", { method: "POST" }));
    renderPage();
    await userEvent.click(within(await screen.findByRole("listitem", { name: "Approve bracket change" })).getByRole("button", { name: "Approve" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Approve" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(/permission|not the assigned approver/i);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    myWork.perform.mockResolvedValueOnce({});
    await userEvent.click(within(dialog).getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(myWork.perform).toHaveBeenCalledTimes(2));
  });

  it("when someone else already decided (409) it explains and refreshes the list", async () => {
    myWork.perform.mockRejectedValueOnce(http(409, "Approval is already approved", { method: "POST" }));
    renderPage();
    await userEvent.click(within(await screen.findByRole("listitem", { name: "Approve bracket change" })).getByRole("button", { name: "Approve" }));
    const dialog = await screen.findByRole("dialog");
    const before = myWork.get.mock.calls.length;
    await userEvent.click(within(dialog).getByRole("button", { name: "Approve" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Approval is already approved");
    await waitFor(() => expect(myWork.get.mock.calls.length).toBeGreaterThan(before));
  });

  it("shows an item's history from the owning module", async () => {
    myWork.perform.mockResolvedValueOnce({ items: [{ id: 1, message: "Approval step engineering pending", created_at: "2026-03-01 09:30:00" }] });
    renderPage();
    await userEvent.click(within(await screen.findByRole("listitem", { name: "Approve bracket change" })).getByRole("button", { name: "View history" }));
    const dialog = await screen.findByRole("dialog", { name: "History" });
    expect(await within(dialog).findByText("Approval step engineering pending")).toBeInTheDocument();
    expect(myWork.perform).toHaveBeenCalledWith({ method: "GET", path: "/api/workflow-instances/2/history", body: undefined });
  });
});

describe("AI agent approvals", () => {
  const agent = (over = {}) => ({
    id: 5,
    execution_id: 40,
    step_key: "publish",
    tool_code: "draft_document",
    target: "DOC-1",
    expected_effect: "Create a draft",
    risk_class: "medium",
    requested_by_name: "agent.runner",
    status: "pending",
    expires_at: "2099-01-01T00:00:00Z",
    created_at: "2026-06-09T12:00:00Z",
    input_summary: { secret: "do not show" },
    ...over,
  });

  async function openAgents() {
    renderPage();
    await userEvent.click(await screen.findByRole("tab", { name: /AI agent approvals/ }));
  }

  it("lists agent, execution, requested action, risk and deadline, and links to the execution", async () => {
    ai.agentApprovals.mockResolvedValue({ items: [agent()], meta: { total: 1 } });
    await openAgents();
    const row = await screen.findByRole("listitem", { name: /draft_document/ });
    expect(within(row).getByText("medium risk")).toBeInTheDocument();
    expect(within(row).getByText("Create a draft")).toBeInTheDocument();
    expect(within(row).getByText("From: agent.runner")).toBeInTheDocument();
    expect(within(row).getByText(/Expires:/)).toBeInTheDocument();
    expect(within(row).getByRole("link", { name: "Execution #40" })).toHaveAttribute("href", "/ai/agents/admin");
    expect(screen.queryByText(/do not show/)).toBeNull();
    expect(ai.agentApprovals).toHaveBeenCalledWith({ status: "pending", limit: 100 });
  });

  it("approves through the AI service's own API", async () => {
    ai.agentApprovals.mockResolvedValue({ items: [agent()], meta: { total: 1 } });
    ai.approveAgentApproval.mockResolvedValue({});
    await openAgents();
    await userEvent.click(within(await screen.findByRole("listitem", { name: /draft_document/ })).getByRole("button", { name: "Approve" }));
    await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(ai.approveAgentApproval).toHaveBeenCalledWith(5, {}));
    expect(myWork.perform).not.toHaveBeenCalled();
  });

  it("rejection needs a reason, then goes to the AI service", async () => {
    ai.agentApprovals.mockResolvedValue({ items: [agent()], meta: { total: 1 } });
    ai.rejectAgentApproval.mockResolvedValue({});
    await openAgents();
    await userEvent.click(within(await screen.findByRole("listitem", { name: /draft_document/ })).getByRole("button", { name: "Reject" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Reject" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("A comment is required");
    expect(ai.rejectAgentApproval).not.toHaveBeenCalled();
    await userEvent.type(within(dialog).getByLabelText(/Comment/), "Too risky");
    await userEvent.click(within(dialog).getByRole("button", { name: "Reject" }));
    await waitFor(() => expect(ai.rejectAgentApproval).toHaveBeenCalledWith(5, { reason: "Too risky" }));
  });

  it("offers nothing on an operation the user requested, or one that has expired", async () => {
    ai.agentApprovals.mockResolvedValue({
      items: [agent({ id: 6, requested_by_name: "avery", tool_code: "own_tool" }), agent({ id: 7, tool_code: "old_tool", expires_at: "2000-01-01T00:00:00Z" })],
      meta: { total: 2 },
    });
    await openAgents();
    const own = await screen.findByRole("listitem", { name: /own_tool/ });
    expect(within(own).queryByRole("button", { name: "Approve" })).toBeNull();
    const old = screen.getByRole("listitem", { name: /old_tool/ });
    expect(within(old).queryByRole("button", { name: "Approve" })).toBeNull();
    expect(within(old).getByText("expired")).toBeInTheDocument();
  });

  it("stops offering decisions once the AI service says the user may not make them", async () => {
    ai.agentApprovals.mockResolvedValue({ items: [agent()], meta: { total: 1 } });
    ai.approveAgentApproval.mockRejectedValue(Object.assign(http(403, "not authorized to decide agent approvals", { method: "POST" }), { name: "AiApiError", code: "forbidden" }));
    await openAgents();
    await userEvent.click(within(await screen.findByRole("listitem", { name: /draft_document/ })).getByRole("button", { name: "Approve" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Approve" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(/permission/i);
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(within(screen.getByRole("listitem", { name: /draft_document/ })).queryByRole("button", { name: "Approve" })).toBeNull();
  });

  it("distinguishes none waiting, unavailable and not permitted", async () => {
    ai.agentApprovals.mockResolvedValueOnce({ items: [], meta: { total: 0 } });
    await openAgents();
    expect(await screen.findByText("No AI agent approvals are waiting for a decision.")).toBeInTheDocument();
  });

  it("explains when the AI service cannot be reached, with a retry, without hiding the rest of My work", async () => {
    ai.agentApprovals.mockRejectedValue(Object.assign(http(503, "x", { requestId: "ai-9" }), { name: "AiApiError", code: "service_unavailable", method: "GET" }));
    await openAgents();
    expect(await screen.findByText("The AI service isn't available")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("tab", { name: "All open" }));
    expect(await screen.findByRole("listitem", { name: "Review drawing" })).toBeInTheDocument();
  });

  it("says agent approvals aren't available when the AI service refuses the user", async () => {
    ai.agentApprovals.mockRejectedValue(http(403, "Forbidden"));
    await openAgents();
    expect(await screen.findByText(/aren’t available to your account/)).toBeInTheDocument();
  });

  it("adds agent approvals to the summary and the tab count", async () => {
    ai.agentApprovals.mockResolvedValue({ items: [agent()], meta: { total: 1 } });
    renderPage();
    const summary = await screen.findByRole("list", { name: "Summary" });
    await waitFor(() => expect(within(summary).getByText("approvals waiting").parentElement).toHaveTextContent("3"));
    expect(within(summary).getByText("open items").parentElement).toHaveTextContent("4");
    expect(screen.getByRole("tab", { name: "AI agent approvals (1)" })).toBeInTheDocument();
  });

  it("agent approvals that are close to or past expiry appear under Overdue & upcoming", async () => {
    ai.agentApprovals.mockResolvedValue({ items: [agent({ expires_at: "2000-01-01T00:00:00Z", tool_code: "lapsed_tool", id: 11 })], meta: { total: 1 } });
    renderPage();
    await userEvent.click(await screen.findByRole("tab", { name: "Overdue & upcoming" }));
    expect(await screen.findByRole("listitem", { name: /lapsed_tool/ })).toBeInTheDocument();
  });
});
