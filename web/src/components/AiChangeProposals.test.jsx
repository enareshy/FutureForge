import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("../aiApi.js", async (importActual) => {
  const actual = await importActual();
  return {
    ...actual,
    ai: {
      graphWhereUsed: vi.fn(),
      assistantActions: vi.fn(),
      proposeAssistantAction: vi.fn(),
      approveAssistantAction: vi.fn(),
      rejectAssistantAction: vi.fn(),
      executeAssistantAction: vi.fn(),
    },
  };
});

import { ai } from "../aiApi.js";
import AiChangeProposals, { findSuggestions, targetFor } from "./AiChangeProposals.jsx";

const REF = "CHG-ECO-ECO-000001";
const part = (id, key) => ({ id, entity_type: "part", stable_key: key.toLowerCase(), name: key, properties: { item_key: key } });
const AFFECTED = [{ entity: part(5, "DEMO-SEAL-004"), impact: "direct", depth: 1 }];
const WHERE_USED = { used_by: [{ entity: part(8, "DEMO-PUMP-ASM"), depth: 1 }, { entity: part(5, "DEMO-SEAL-004"), depth: 1 }] };
const ACTION = (over = {}) => ({
  id: 3, action_type: "change.add_affected_item", target: targetFor(REF), status: "proposed",
  summary: "Add DEMO-PUMP-ASM to this change order as an affected item", requested_by_name: "alice",
  arguments: { object_id: "DEMO-PUMP-ASM" }, ...over,
});

function renderIt(props = {}) {
  return render(
    <AiChangeProposals orderRef={REF} orderEditable affected={AFFECTED} affectedItems={[]} onApplied={vi.fn()} {...props} />,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  ai.graphWhereUsed.mockResolvedValue(WHERE_USED);
  ai.assistantActions.mockResolvedValue({ items: [] });
});

describe("findSuggestions", () => {
  const run = (over = {}) =>
    findSuggestions({ affected: AFFECTED, affectedItems: [], proposals: [], graphWhereUsed: ai.graphWhereUsed, ...over });

  it("suggests consumers of an affected part, using the real item number", async () => {
    const found = await run();
    expect(found).toEqual([{ itemKey: "DEMO-PUMP-ASM", name: "DEMO-PUMP-ASM", reason: "uses DEMO-SEAL-004, which this change affects" }]);
    expect(ai.graphWhereUsed).toHaveBeenCalledWith(5, { max_depth: 1 });
  });

  it("leaves out items already on the order, already proposed, or without a real item number", async () => {
    expect(await run({ affectedItems: [{ object_id: "demo-pump-asm" }] })).toEqual([]);
    expect(await run({ proposals: [{ status: "approved", arguments: { object_id: "DEMO-PUMP-ASM" } }] })).toEqual([]);
    expect(await run({ proposals: [{ status: "rejected", arguments: { object_id: "DEMO-PUMP-ASM" } }] })).toHaveLength(1);
    ai.graphWhereUsed.mockResolvedValue({ used_by: [{ entity: { id: 9, entity_type: "part", stable_key: "x", properties: {} } }] });
    expect(await run()).toEqual([]);
  });

  it("survives a failing where-used call", async () => {
    ai.graphWhereUsed.mockRejectedValue(new Error("boom"));
    expect(await run()).toEqual([]);
  });
});

describe("AiChangeProposals", () => {
  it("renders nothing when there is nothing to suggest or decide", async () => {
    ai.graphWhereUsed.mockResolvedValue({ used_by: [] });
    const { container } = renderIt();
    await waitFor(() => expect(ai.assistantActions).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });

  it("proposes an exact, validated operation and never executes it", async () => {
    ai.proposeAssistantAction.mockResolvedValue(ACTION());
    ai.assistantActions.mockResolvedValueOnce({ items: [] }).mockResolvedValue({ items: [ACTION()] });
    renderIt();
    await userEvent.click(await screen.findByRole("button", { name: "Propose adding" }));
    expect(ai.proposeAssistantAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action_type: "change.add_affected_item",
        target: `change_order:${REF}`,
        arguments: expect.objectContaining({ order_ref: REF, object_type: "pdm_item", object_id: "DEMO-PUMP-ASM", disposition: "NEW_REVISION" }),
      }),
    );
    expect(await screen.findByText("proposed")).toBeInTheDocument();
    expect(ai.executeAssistantAction).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Propose adding" })).not.toBeInTheDocument();
  });

  it("approves, then applies, then refreshes the order", async () => {
    const onApplied = vi.fn();
    ai.assistantActions.mockResolvedValue({ items: [ACTION()] });
    ai.graphWhereUsed.mockResolvedValue({ used_by: [] });
    ai.approveAssistantAction.mockResolvedValue(ACTION({ status: "approved" }));
    renderIt({ onApplied });
    const approveButton = await screen.findByRole("button", { name: "Approve" });
    ai.assistantActions.mockResolvedValue({ items: [ACTION({ status: "approved" })] });
    await userEvent.click(approveButton);
    expect(ai.approveAssistantAction).toHaveBeenCalledWith(3, { reason: undefined });

    ai.executeAssistantAction.mockResolvedValue(ACTION({ status: "executed" }));
    await userEvent.click(await screen.findByRole("button", { name: "Apply to change order" }));
    expect(ai.executeAssistantAction).toHaveBeenCalledWith(3);
    await waitFor(() => expect(onApplied).toHaveBeenCalledTimes(1));
  });

  it("only offers rejection with a reason", async () => {
    ai.assistantActions.mockResolvedValue({ items: [ACTION()] });
    ai.graphWhereUsed.mockResolvedValue({ used_by: [] });
    ai.rejectAssistantAction.mockResolvedValue(ACTION({ status: "rejected" }));
    renderIt();
    const rejectButton = await screen.findByRole("button", { name: "Reject" });
    expect(rejectButton).toBeDisabled();
    await userEvent.type(screen.getByLabelText(/Reason/), "Not part of this change");
    await userEvent.click(rejectButton);
    expect(ai.rejectAssistantAction).toHaveBeenCalledWith(3, { reason: "Not part of this change" });
  });

  it("shows the enterprise outcome of a failed action and blocks proposing on a locked order", async () => {
    ai.assistantActions.mockResolvedValue({ items: [ACTION({ status: "failed", error_class: "ConflictError" })] });
    renderIt({ orderEditable: false });
    expect(await screen.findByText("failed (ConflictError)")).toBeInTheDocument();
    expect(await screen.findByText(/can no longer take affected items/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Propose adding" })).toBeDisabled();
  });

  it("ignores proposals for other orders or other action types", async () => {
    ai.assistantActions.mockResolvedValue({
      items: [ACTION({ id: 4, target: "change_order:OTHER" }), ACTION({ id: 5, action_type: "something.else" })],
    });
    ai.graphWhereUsed.mockResolvedValue({ used_by: [] });
    const { container } = renderIt();
    await waitFor(() => expect(ai.assistantActions).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });
});
