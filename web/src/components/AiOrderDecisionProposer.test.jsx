import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";

vi.mock("../aiApi.js", async (importActual) => {
  const actual = await importActual();
  return {
    ...actual,
    ai: {
      assistantActions: vi.fn(),
      proposeAssistantAction: vi.fn(),
      approveAssistantAction: vi.fn(),
      rejectAssistantAction: vi.fn(),
      executeAssistantAction: vi.fn(),
    },
  };
});

import { ai } from "../aiApi.js";
import AiOrderDecisionProposer, { APPROVE_ORDER, RELEASE_ORDER } from "./AiOrderDecisionProposer.jsx";

const REF = "CHG-ECO-ECO-000001";
const props = (over = {}) => ({ orderRef: REF, orderNumber: "ECO-000001", status: "IN_REVIEW", onApplied: vi.fn(), ...over });
const action = (over = {}) => ({
  id: 1, action_type: APPROVE_ORDER, target: `change_order:${REF}`, status: "proposed",
  summary: "Approve change order ECO-000001", requested_by_name: "alice", ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  ai.assistantActions.mockResolvedValue({ items: [] });
});

describe("AiOrderDecisionProposer", () => {
  it("proposes an approval only with a reason, and never applies it", async () => {
    ai.proposeAssistantAction.mockResolvedValue(action());
    render(<MemoryRouter><AiOrderDecisionProposer {...props()} /></MemoryRouter>);
    const button = screen.getByRole("button", { name: "Propose approval" });
    expect(button).toBeDisabled();
    await userEvent.type(screen.getByLabelText("Reason for approving"), "CCB agreed");
    await userEvent.click(button);
    expect(ai.proposeAssistantAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action_type: APPROVE_ORDER,
        target: `change_order:${REF}`,
        arguments: { order_ref: REF, reason: "CCB agreed" },
      }),
    );
    await waitFor(() => expect(screen.getByLabelText("Reason for approving")).toHaveValue(""));
    expect(ai.executeAssistantAction).not.toHaveBeenCalled();
  });

  it("offers release only for an approved order", async () => {
    ai.proposeAssistantAction.mockResolvedValue(action({ action_type: RELEASE_ORDER }));
    render(<MemoryRouter><AiOrderDecisionProposer {...props({ status: "APPROVED" })} /></MemoryRouter>);
    expect(screen.queryByRole("button", { name: "Propose approval" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Propose release" }));
    expect(ai.proposeAssistantAction).toHaveBeenCalledWith(
      expect.objectContaining({ action_type: RELEASE_ORDER, arguments: { order_ref: REF } }),
    );
  });

  it("offers nothing for other statuses but still shows existing proposals for this order only", async () => {
    ai.assistantActions.mockResolvedValue({
      items: [action(), action({ id: 2, target: "change_order:OTHER", summary: "Other order" }), action({ id: 3, action_type: "change.add_affected_item", summary: "Not a decision" })],
    });
    render(<MemoryRouter><AiOrderDecisionProposer {...props({ status: "RELEASED" })} /></MemoryRouter>);
    expect(screen.queryByRole("button", { name: /Propose/ })).not.toBeInTheDocument();
    expect(screen.getByText(/can be proposed while the order is in review/)).toBeInTheDocument();
    expect(await screen.findByText(/Approve change order ECO-000001/)).toBeInTheDocument();
    expect(screen.queryByText("Other order")).not.toBeInTheDocument();
    expect(screen.queryByText("Not a decision")).not.toBeInTheDocument();
  });

  it("applies an approved decision and then refreshes the order", async () => {
    const onApplied = vi.fn();
    ai.assistantActions.mockResolvedValue({ items: [action({ status: "approved" })] });
    ai.executeAssistantAction.mockResolvedValue(action({ status: "executed" }));
    render(<MemoryRouter><AiOrderDecisionProposer {...props({ onApplied })} /></MemoryRouter>);
    await userEvent.click(await screen.findByRole("button", { name: /^Yes,/ }));
    await waitFor(() => expect(ai.executeAssistantAction).toHaveBeenCalledWith(1));
    await waitFor(() => expect(onApplied).toHaveBeenCalledTimes(1));
  });
});
