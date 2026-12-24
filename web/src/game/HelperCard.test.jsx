// D17: one helper card for every AI suggestion. A sample suggestion of each proposer type is said by the right helper; Yes calls the same sequence as the
// AI action queue (approve, then apply) and shows a refusal in words; an expired suggestion or one's own request offers no Yes; "plain" hides the
// characters; renaming a helper changes the card; nothing is applied without a click.
import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";

vi.mock("../aiApi.js", () => ({ ai: { approveAssistantAction: vi.fn(), executeAssistantAction: vi.fn(), approveAgentApproval: vi.fn() } }));
vi.mock("../api.js", () => ({ places: { helpers: vi.fn(() => Promise.resolve(null)) } }));
import { ai } from "../aiApi.js";
import { HelperCard } from "./HelperCard.tsx";
import { placeOfAction, howSure } from "./helperModel.ts";

const settings = (over = {}) => ({
  enabled: true, style: "characters", renaming: false,
  places: [
    { key: "engineering", name: "Engineering lab", helper_name: "Ada", helper_color: "#A78BFA" },
    { key: "planning", name: "Planning tower", helper_name: "Atlas", helper_color: "#4F8CFF" },
    { key: "quality", name: "Quality lab", helper_name: "Iris", helper_color: "#2DD4BF" },
    { key: "buying", name: "Buying gate", helper_name: "Nova", helper_color: "#22D3EE" },
  ],
  ...over,
});
const action = (over = {}) => ({ id: 7, action_type: "change.create_request", target: "change_request:CR-9", status: "proposed", summary: "Create change request: Thin wall", requested_by_name: "ai-assistant", arguments: { confidence: 0.82 }, ...over });
const card = (a, props = {}) => render(<MemoryRouter><HelperCard suggestion={a} me={{ username: "priya" }} settings={settings()} {...props} /></MemoryRouter>);

beforeEach(() => vi.clearAllMocks());

describe("the helper card", () => {
  it("says each proposer type's suggestion with the right helper", () => {
    expect(placeOfAction({ action_type: "change.create_request" })).toBe("engineering");
    expect(placeOfAction({ action_type: "change.approve_order" })).toBe("planning");
    expect(placeOfAction({ action_type: "change.add_affected_item" })).toBe("engineering");
    expect(placeOfAction({ action_type: "quality.create_corrective_action" })).toBe("quality");
    expect(placeOfAction({ action_type: "something.unknown" })).toBe(null);
    card(action());
    expect(document.querySelector("[data-helper-name]")).toHaveTextContent("Ada, your engineering lab helper");
    expect(document.querySelector("[data-how-sure]")).toHaveTextContent("82% sure");
    expect(screen.getByRole("link", { name: "change request CR-9" })).toBeInTheDocument();
    expect(screen.getByText("Nothing changes until you say yes. It runs with your permissions and is saved in the thread.")).toBeInTheDocument();
  });

  it("an unmapped agent speaks as a neutral FutureForge helper", () => {
    card(action({ action_type: "something.unknown" }));
    expect(document.querySelector("[data-helper-name]")).toHaveTextContent("FutureForge helper");
  });

  it("how sure comes only from what the agent returned", () => {
    expect(howSure({ arguments: { evidence: { runs: 100, on_time_runs: 93 } } })).toBe("93 of 100 simulated runs");
    expect(howSure({ arguments: { checked_against: "schedule" } })).toBe("checked against the schedule");
    expect(howSure({ arguments: {} })).toBe(null);
  });

  it("Yes approves and then applies, the same two calls as the action queue", async () => {
    ai.approveAssistantAction.mockResolvedValue({});
    ai.executeAssistantAction.mockResolvedValue({ status: "executed" });
    const onDone = vi.fn();
    card(action(), { onDone });
    expect(ai.approveAssistantAction).not.toHaveBeenCalled(); // nothing happens without a click
    await userEvent.click(screen.getByRole("button", { name: "Yes, create change request: Thin wall" }));
    await waitFor(() => expect(ai.executeAssistantAction).toHaveBeenCalledWith(7));
    expect(ai.approveAssistantAction).toHaveBeenCalledWith(7, {});
    expect(ai.approveAssistantAction.mock.invocationCallOrder[0]).toBeLessThan(ai.executeAssistantAction.mock.invocationCallOrder[0]);
    expect(onDone).toHaveBeenCalled();
  });

  it("a refusal from the server is shown in words, with its reason", async () => {
    ai.approveAssistantAction.mockRejectedValue(Object.assign(new Error("needs the change board role"), { status: 403 }));
    card(action());
    await userEvent.click(screen.getByRole("button", { name: /^Yes,/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent("You may not do this: needs the change board role");
    expect(ai.executeAssistantAction).not.toHaveBeenCalled();
  });

  it("an expired suggestion, or the person's own request, offers no Yes", () => {
    const { unmount } = card(action({ expires_at: "2000-01-01T00:00:00Z" }));
    expect(screen.queryByRole("button", { name: /^Yes,/ })).toBeNull();
    expect(screen.getByText("This suggestion has expired.")).toBeInTheDocument();
    unmount();
    card(action({ requested_by_name: "priya" }));
    expect(screen.queryByRole("button", { name: /^Yes,/ })).toBeNull();
    expect(screen.getByText(/someone else decides it/)).toBeInTheDocument();
  });

  it("style plain hides the characters", () => {
    render(<MemoryRouter><HelperCard suggestion={action()} settings={settings({ style: "plain" })} /></MemoryRouter>);
    expect(document.querySelector('[data-helper="plain"]')).toBeInTheDocument();
    expect(document.querySelector("[data-helper-name]")).toHaveTextContent("Engineering lab");
    expect(screen.queryByText(/Ada/)).toBeNull();
  });

  it("renaming a helper in the settings changes the card", () => {
    const renamed = settings();
    renamed.places[0] = { ...renamed.places[0], helper_name: "Edison" };
    render(<MemoryRouter><HelperCard suggestion={action()} settings={renamed} /></MemoryRouter>);
    expect(document.querySelector("[data-helper-name]")).toHaveTextContent("Edison, your engineering lab helper");
  });

  it("an agent approval's Yes is the agent approval's own approve", async () => {
    ai.approveAgentApproval.mockResolvedValue({ status: "approved" });
    card({ id: 3, kind: "agent_approval", tool_code: "quality.hold_lot", status: "pending", summary: "Hold lot L-7 for a second check" });
    expect(document.querySelector("[data-helper-name]")).toHaveTextContent("Iris");
    await userEvent.click(screen.getByRole("button", { name: "Yes, hold lot L-7 for a second check" }));
    await waitFor(() => expect(ai.approveAgentApproval).toHaveBeenCalledWith(3, {}));
    expect(ai.executeAssistantAction).not.toHaveBeenCalled();
  });
});
