import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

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
import AiActionQueue from "./AiActionQueue.jsx";
import AiChangeRequestProposer, { CREATE_REQUEST } from "./AiChangeRequestProposer.jsx";
import AiQualityActionProposer, { CREATE_CORRECTIVE_ACTION } from "./AiQualityActionProposer.jsx";

const action = (over = {}) => ({
  id: 1, action_type: CREATE_REQUEST, target: "change_requests", status: "proposed",
  summary: "Create change request: Thin wall", requested_by_name: "alice", ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  ai.assistantActions.mockResolvedValue({ items: [] });
});

describe("AiActionQueue", () => {
  it("shows only its own kind and offers the next step for each status", async () => {
    ai.assistantActions.mockResolvedValue({
      items: [action({ id: 1 }), action({ id: 2, status: "approved", summary: "second" }), action({ id: 3, action_type: "other" })],
    });
    render(<AiActionQueue actionType={CREATE_REQUEST} />);
    expect(await screen.findByText("Create change request: Thin wall")).toBeInTheDocument();
    expect(screen.getByText("second")).toBeInTheDocument();
    expect(screen.getAllByRole("row")).toHaveLength(3);
    expect(screen.getByRole("button", { name: "Approve" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Apply" })).toBeInTheDocument();
  });

  it("applies an approved proposal and then reports it", async () => {
    const onApplied = vi.fn();
    ai.assistantActions.mockResolvedValue({ items: [action({ status: "approved" })] });
    ai.executeAssistantAction.mockResolvedValue(action({ status: "executed" }));
    render(<AiActionQueue actionType={CREATE_REQUEST} onApplied={onApplied} />);
    await userEvent.click(await screen.findByRole("button", { name: "Apply" }));
    expect(ai.executeAssistantAction).toHaveBeenCalledWith(1);
    await waitFor(() => expect(onApplied).toHaveBeenCalledTimes(1));
  });

  it("will not reject without a reason", async () => {
    ai.assistantActions.mockResolvedValue({ items: [action()] });
    ai.rejectAssistantAction.mockResolvedValue(action({ status: "rejected" }));
    render(<AiActionQueue actionType={CREATE_REQUEST} />);
    const reject = await screen.findByRole("button", { name: "Reject" });
    expect(reject).toBeDisabled();
    await userEvent.type(screen.getByLabelText(/Reason/), "Duplicate");
    await userEvent.click(reject);
    expect(ai.rejectAssistantAction).toHaveBeenCalledWith(1, { reason: "Duplicate" });
  });

  it("renders nothing when there is nothing to show", async () => {
    const { container } = render(<AiActionQueue actionType={CREATE_REQUEST} />);
    await waitFor(() => expect(ai.assistantActions).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });
});

describe("AiChangeRequestProposer", () => {
  it("proposes a change request with exactly what was typed, then clears the form", async () => {
    ai.proposeAssistantAction.mockResolvedValue(action());
    render(<AiChangeRequestProposer onApplied={vi.fn()} />);
    const propose = screen.getByRole("button", { name: "Propose" });
    expect(propose).toBeDisabled();
    await userEvent.type(screen.getByLabelText("Title"), "  Thin wall ");
    await userEvent.type(screen.getByLabelText("Reason"), "NCR-1");
    await userEvent.click(propose);
    expect(ai.proposeAssistantAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action_type: CREATE_REQUEST,
        target: "change_requests",
        arguments: expect.objectContaining({ title: "Thin wall", reason: "NCR-1", category: "OTHER", priority: "NORMAL" }),
      }),
    );
    await waitFor(() => expect(screen.getByLabelText("Title")).toHaveValue(""));
    expect(ai.executeAssistantAction).not.toHaveBeenCalled();
  });
});

describe("AiQualityActionProposer", () => {
  const issue = { id: 9, entity_type: "nonconformance", stable_key: "ncr-1", name: "Cracked housing", properties: { source_ref: "QI-4" } };
  const noRef = { id: 10, entity_type: "quality_issue", stable_key: "ncr-2", name: "No ref" };

  it("offers a corrective action only for issues that carry an enterprise reference", async () => {
    render(<AiQualityActionProposer affected={[{ entity: issue }, { entity: noRef }, { entity: { id: 1, entity_type: "part" } }]} />);
    expect(screen.getByText("Cracked housing")).toBeInTheDocument();
    expect(screen.queryByText("No ref")).not.toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Propose corrective action" })).toHaveLength(1);
  });

  it("proposes against the named issue using the edited title", async () => {
    ai.proposeAssistantAction.mockResolvedValue(action({ action_type: CREATE_CORRECTIVE_ACTION, target: "quality_issue:QI-4" }));
    render(<AiQualityActionProposer affected={[{ entity: issue }]} />);
    const title = screen.getByLabelText("Corrective action title for QI-4");
    await userEvent.clear(title);
    await userEvent.type(title, "Re-cast housing");
    await userEvent.click(screen.getByRole("button", { name: "Propose corrective action" }));
    expect(ai.proposeAssistantAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action_type: CREATE_CORRECTIVE_ACTION,
        target: "quality_issue:QI-4",
        arguments: { issue_ref: "QI-4", title: "Re-cast housing", action_type: "CORRECTIVE" },
      }),
    );
  });

  it("renders nothing when no issue is linked", () => {
    const { container } = render(<AiQualityActionProposer affected={[{ entity: { id: 1, entity_type: "part" } }]} />);
    expect(container).toBeEmptyDOMElement();
  });
});
