import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  workflow: {
    tasks: vi.fn(), approvals: vi.fn(), decideApproval: vi.fn(), instances: vi.fn(), templates: vi.fn(), startInstance: vi.fn(),
    designer: vi.fn(), validateDesigner: vi.fn(), saveDesigner: vi.fn(), publish: vi.fn(),
  },
}));

import { workflow } from "../api.js";
import { FeedbackProvider } from "../feedback/FeedbackProvider.jsx";
import WorkflowPage from "./WorkflowPage.jsx";
import WorkflowDesigner from "../components/WorkflowDesigner.jsx";
import { approvalRefusalText, canDecide, offeredDecisions } from "../workflow/model.js";

const wrap = (ui) => render(<FeedbackProvider><MemoryRouter>{ui}</MemoryRouter></FeedbackProvider>);

describe("what the approval list offers comes from the server's answer", () => {
  const pending = (over = {}) => ({ id: 1, status: "pending", ...over });

  it("uses the server's flags when present", () => {
    expect(offeredDecisions(pending({ can_decide: true, can_reject: true }))).toEqual({ approve: true, reject: true });
    // A person who started the workflow: no approving, but rejecting is still allowed.
    expect(offeredDecisions(pending({ can_decide: false, can_reject: true, cannot_decide_reason: "self_approval" }))).toEqual({ approve: false, reject: true });
    expect(offeredDecisions(pending({ can_decide: false, can_reject: false }))).toEqual({ approve: false, reject: false });
    expect(canDecide(pending({ can_decide: false, can_reject: true }), new Set())).toBe(true);
    expect(canDecide(pending({ can_decide: false, can_reject: false }), new Set([1]))).toBe(false);
  });

  it("offers nothing on an approval that is no longer pending", () => {
    expect(offeredDecisions({ id: 1, status: "approved", can_decide: true, can_reject: true })).toEqual({ approve: false, reject: false });
  });

  it("falls back to the older 'mine' list when the flags are absent", () => {
    expect(offeredDecisions(pending(), new Set([1]))).toEqual({ approve: true, reject: true });
    expect(offeredDecisions(pending(), new Set([2]))).toEqual({ approve: false, reject: false });
  });

  it("explains why approving is not offered, in words", () => {
    expect(approvalRefusalText({ cannot_decide_reason: "self_approval" })).toMatch(/started this workflow/);
    expect(approvalRefusalText({ cannot_decide_reason: "delegate_is_initiator" })).toMatch(/started this workflow/);
    expect(approvalRefusalText({ cannot_decide_reason: "delegator_is_initiator" })).toMatch(/cover for started/);
    expect(approvalRefusalText({ cannot_decide_reason: "not_approver" })).toBe("");
    expect(approvalRefusalText({})).toBe("");
  });
});

describe("Approvals inbox", () => {
  const ROWS = [
    { id: 1, title: "Mine", status: "pending", approver_username: "me", instance_id: 10, can_decide: true, can_reject: true, decide_via: "direct" },
    { id: 2, title: "Covered", status: "pending", approver_username: "dana", instance_id: 11, can_decide: true, can_reject: true, decide_via: "delegation" },
    { id: 3, title: "Own submission", status: "pending", approver_username: "me", instance_id: 12, can_decide: false, can_reject: true, cannot_decide_reason: "self_approval" },
    { id: 4, title: "Somebody else", status: "pending", approver_username: "erin", instance_id: 13, can_decide: false, can_reject: false, cannot_decide_reason: "not_approver" },
  ];
  beforeEach(() => {
    vi.clearAllMocks();
    workflow.tasks.mockResolvedValue({ items: [] });
    workflow.approvals.mockResolvedValue({ items: ROWS });
  });
  async function open() {
    const user = userEvent.setup();
    wrap(<WorkflowPage mode="user" />);
    await user.click(screen.getByRole("button", { name: "Approvals" }));
    return user;
  }

  it("offers exactly what the server says will be accepted", async () => {
    await open();
    const row = async (t) => (await screen.findByText(t)).closest("tr");
    const mine = await row("Mine");
    expect(within(mine).getByRole("button", { name: "Approve" })).toBeInTheDocument();
    const covered = await row("Covered");
    expect(within(covered).getByRole("button", { name: "Approve" })).toBeInTheDocument();
    const own = await row("Own submission");
    expect(within(own).queryByRole("button", { name: "Approve" })).toBeNull();
    expect(within(own).getByRole("button", { name: "Reject" })).toBeInTheDocument();
    expect(within(own).getByRole("button", { name: "Request changes" })).toBeInTheDocument();
    expect(own).toHaveTextContent("You started this workflow, so you cannot approve it");
    const other = await row("Somebody else");
    expect(within(other).queryByRole("button")).toBeNull();
    expect(other).toHaveTextContent("Only the assigned approver, or someone they have delegated to");
  });
});

describe("designer: the self-approval switch", () => {
  const CTX = (config) => ({
    editable: true,
    version: { version: 1 },
    definition: { id: 1, name: "Flow" },
    validation: { valid: true, errors: [], warnings: [] },
    graph: {
      nodes: [
        { id: 1, node_key: "start", type: "start", name: "Start", description: "", config, position_x: 0, position_y: 0 },
        { id: 2, node_key: "end", type: "end", name: "End", description: "", config: {}, position_x: 300, position_y: 0 },
      ],
      transitions: [{ id: 1, transition_key: "t", from_node_id: 1, to_node_id: 2 }],
    },
  });
  async function openStartNode(config) {
    workflow.designer.mockResolvedValue(CTX(config));
    const user = userEvent.setup();
    const { container } = render(<WorkflowDesigner templateId={1} onClose={() => {}} onChanged={() => {}} />);
    await screen.findByText("Start", { selector: ".wf-node *, .wf-node" });
    await user.click(container.querySelector(".wf-node"));
    return user;
  }

  it("is a single unchecked checkbox by default, with the default-off behaviour explained", async () => {
    await openStartNode({});
    const box = await screen.findByRole("checkbox", { name: /Allow the person who starts this workflow to approve it/ });
    expect(box).not.toBeChecked();
    expect(screen.getByText(/Off by default/)).toBeInTheDocument();
    expect(screen.getByText(/needs permission to update workflow configuration/)).toBeInTheDocument();
  });

  it("only the boolean true shows as checked", async () => {
    await openStartNode({ allow_self_approval: "true" });
    expect(await screen.findByRole("checkbox", { name: /Allow the person/ })).not.toBeChecked();
  });

  it("shows checked when enabled, and toggling writes a real boolean", async () => {
    const user = await openStartNode({ allow_self_approval: true });
    const box = await screen.findByRole("checkbox", { name: /Allow the person/ });
    expect(box).toBeChecked();
    await user.click(box);
    await waitFor(() => expect(screen.getByRole("checkbox", { name: /Allow the person/ })).not.toBeChecked());
  });

  it("is not offered on other node types", async () => {
    workflow.designer.mockResolvedValue(CTX({}));
    const user = userEvent.setup();
    const { container } = render(<WorkflowDesigner templateId={1} onClose={() => {}} onChanged={() => {}} />);
    await waitFor(() => expect(container.querySelectorAll(".wf-node").length).toBe(2));
    await user.click(container.querySelectorAll(".wf-node")[1]);
    await screen.findByText("Inspector");
    expect(screen.queryByRole("checkbox", { name: /Allow the person/ })).toBeNull();
  });
});
