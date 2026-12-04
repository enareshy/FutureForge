import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({ change: { approvals: vi.fn(), decideApproval: vi.fn() } }));

import { change } from "../api.js";
import StepApprovals from "./StepApprovals.jsx";

const ITEM = { id: 7, record_ref: "ECO-9", step_label: "Emergency release", to_status: "READY", reason: "Line down", approval_roles: ["quality.manager"], can_decide: true, mine: false };

beforeEach(() => {
  vi.clearAllMocks();
  change.approvals.mockResolvedValue({ items: [ITEM] });
  change.decideApproval.mockResolvedValue({});
});

describe("steps waiting for approval", () => {
  it("renders nothing when nothing is waiting", async () => {
    change.approvals.mockResolvedValue({ items: [] });
    const { container } = render(<StepApprovals />);
    await waitFor(() => expect(change.approvals).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });

  it("lets someone with the role approve it", async () => {
    const onDecided = vi.fn();
    const user = userEvent.setup();
    render(<StepApprovals onDecided={onDecided} />);
    await user.click(await screen.findByRole("button", { name: "Approve" }));
    await waitFor(() => expect(change.decideApproval).toHaveBeenCalledWith(7, { decision: "approved", reason: "" }));
    expect(onDecided).toHaveBeenCalled();
  });

  it("refusing needs a reason", async () => {
    const user = userEvent.setup();
    render(<StepApprovals />);
    await user.click(await screen.findByRole("button", { name: "Refuse" }));
    const refuse = screen.getAllByRole("button", { name: "Refuse" })[0];
    expect(refuse).toBeDisabled();
    await user.type(screen.getByLabelText("Reason for refusing"), "Not an emergency");
    await user.click(refuse);
    await waitFor(() => expect(change.decideApproval).toHaveBeenCalledWith(7, { decision: "rejected", reason: "Not an emergency" }));
  });

  it("shows the person who asked only who it is waiting for", async () => {
    change.approvals.mockResolvedValue({ items: [{ ...ITEM, can_decide: false, mine: true }] });
    render(<StepApprovals />);
    expect(await screen.findByText("Waiting for quality.manager")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  });

  it("shows the server's refusal", async () => {
    change.decideApproval.mockRejectedValue(new Error("You cannot decide a change that you requested"));
    const user = userEvent.setup();
    render(<StepApprovals />);
    await user.click(await screen.findByRole("button", { name: "Approve" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("You cannot decide a change that you requested");
  });
});
