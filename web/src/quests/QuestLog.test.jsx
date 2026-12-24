// D15: the quest log on the web. Events first; a decision runs through the same call My work makes (myWork.perform with the module's own method and path),
// after the same dialog; Not now hides the row and is saved; a quest.changed event reloads the list; a source that failed says so.
import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";

const handlers = {};
vi.mock("../live/useLive.ts", () => ({ useLive: (topic, fn) => { handlers[topic] = fn; } }));
vi.mock("../api.js", () => ({
  quests: { list: vi.fn(), snooze: vi.fn() },
  myWork: { perform: vi.fn() },
}));
vi.mock("../aiApi.js", () => ({ ai: { agentApprovals: vi.fn(), approveAgentApproval: vi.fn(), rejectAgentApproval: vi.fn() } }));
import { quests, myWork } from "../api.js";
import { ai } from "../aiApi.js";
import { QuestLog } from "./QuestLog.tsx";

const decision = {
  key: "requisition_approval:PR-000004", kind: "decision", place: "buying", title: "Approve purchase request PR-000004: Bolts", impact: "Stage: Buyer lead",
  due_at: "2026-12-30", severity: "look", reward: 1, progress: null,
  actions: [{ id: "approve", label: "Approve", method: "POST", path: "/api/v1/procurement/requisitions/PR-000004/decide", body: { decision: "approve" }, comment: "optional", comment_field: "reason", confirm: true }],
  source: { module: "procurement", type: "requisition", id: "PR-000004", link: "/procurement/requisitions?filter=waiting" }, thread_ref: null,
};
const event = {
  key: "plan_alert:7", kind: "event", place: "buying", title: "Work order WO-1 will finish 2 days late — customer order SO-9", impact: "Customer order SO-9",
  due_at: null, severity: "act", reward: 5, progress: null, actions: [{ id: "see_fix", label: "See the fix", method: "GET", path: "/planning/previews?focus=31" }],
  source: { module: "advanced-planning", type: "plan_alert", id: 7, link: "/planning/alerts" }, thread_ref: { type: "plan_alert", id: 7, orders: ["SO-9"] },
};
const mission = {
  key: "mission:clear_dock", kind: "task", place: "receiving", title: "Clear the dock", impact: "Deliveries to receive: 2 left", due_at: "2026-12-24T23:59:59.000Z",
  severity: "ok", reward: 7, progress: { cleared: 1, remaining: 2, share: 1 / 3 }, actions: [{ id: "open", label: "Open", method: "GET", path: "/procurement/dock" }],
  source: { module: "missions", type: "mission", id: "clear_dock", link: "/procurement/dock" }, thread_ref: null,
};
const feed = (items, sources = {}) => ({ day: "2026-12-24", home_place: "buying", items, open: items.length, done_today: 1, sources });

const renderLog = (props = {}) => render(<MemoryRouter><QuestLog {...props} /></MemoryRouter>);

beforeEach(() => {
  vi.clearAllMocks();
  window.innerWidth = 1366;
  quests.list.mockResolvedValue(feed([decision, mission, event]));
  quests.snooze.mockResolvedValue({ key: decision.key, until_date: "2026-12-25" });
  ai.agentApprovals.mockResolvedValue({ items: [] });
});

describe("the quest log", () => {
  it("lists events first, with the reward in gold and a progress bar for missions", async () => {
    renderLog();
    const rows = await screen.findAllByRole("button", { name: /Approve purchase request|Clear the dock|will finish/ });
    expect(rows[0]).toHaveAttribute("data-kind", "event");
    expect(screen.getByRole("heading", { name: "Today's quests" })).toBeInTheDocument();
    expect(document.querySelector("[data-quest-counts]")).toHaveTextContent("3 open · 1 done today");
    expect(screen.getByLabelText("Reward: 5 points")).toHaveTextContent("+5");
    expect(screen.getByRole("progressbar", { name: /Clear the dock/ })).toHaveAttribute("aria-valuenow", "33");
  });

  it("runs an approval through the same call as My work, after the same dialog", async () => {
    myWork.perform.mockResolvedValue({ ok: true });
    renderLog();
    await userEvent.click(await screen.findByRole("button", { name: /Approve purchase request PR-000004/ }));
    const panel = screen.getByRole("complementary", { name: "Quest" });
    expect(within(panel).getByText("What it touches")).toBeInTheDocument();
    await userEvent.click(within(panel).getByRole("button", { name: "Approve" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.type(within(dialog).getByRole("textbox"), "fine");
    await userEvent.click(within(dialog).getByRole("button", { name: /Approve/ }));
    await waitFor(() => expect(myWork.perform).toHaveBeenCalledWith({ method: "POST", path: "/api/v1/procurement/requisitions/PR-000004/decide", body: { decision: "approve", reason: "fine" } }));
  });

  it("Not now hides the row and saves it for this person", async () => {
    renderLog();
    await userEvent.click(await screen.findByRole("button", { name: /Approve purchase request PR-000004/ }));
    await userEvent.click(screen.getByRole("button", { name: "Not now" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: /Approve purchase request PR-000004/ })).toBeNull());
    expect(quests.snooze).toHaveBeenCalledWith("requisition_approval:PR-000004");
  });

  it("reloads when the server says a quest changed", async () => {
    renderLog();
    await screen.findByRole("button", { name: /Clear the dock/ });
    quests.list.mockResolvedValue(feed([event]));
    handlers["quest.changed"]();
    await waitFor(() => expect(screen.queryByRole("button", { name: /Clear the dock/ })).toBeNull());
    expect(quests.list).toHaveBeenCalledTimes(2);
  });

  it("says when a source could not be loaded, and shows AI suggestions as quests", async () => {
    quests.list.mockResolvedValue(feed([decision], { notification: { status: "error", label: "Unread notifications" } }));
    ai.agentApprovals.mockResolvedValue({ items: [{ id: 3, tool_code: "split_order", status: "pending", expected_effect: "Split the order into two deliveries", execution_id: 9, created_at: "2026-12-24T08:00:00Z" }] });
    renderLog();
    expect(await screen.findByText(/Unread notifications could not load/)).toBeInTheDocument();
    const suggestion = await screen.findByRole("button", { name: /split_order/ });
    expect(suggestion).toHaveAttribute("data-kind", "suggestion");
  });

  it("a helper's suggestion (D23) is said by the helper, and its Yes only opens the screen", async () => {
    const helper = { key: "helper:supply:7:PO-000001", kind: "suggestion", place: "buying", helper_name: "Nova", title: "2 lines from Castwell run out before they arrive; 2 customer orders are hit.", impact: "PO-000001 · DM-1, DM-2", due_at: null, severity: "look", reward: 1, progress: null, actions: [{ id: "yes", label: "Open the event", method: "GET", path: "/events/7" }], source: { module: "helpers", type: "supply_triage", id: "7:PO-000001", link: "/events/7" }, thread_ref: { type: "plan_alert", id: 7, orders: ["DM-1", "DM-2"] } };
    quests.list.mockResolvedValue(feed([helper]));
    renderLog();
    await userEvent.click(await screen.findByRole("button", { name: /2 lines from Castwell/ }));
    expect(document.querySelector("[data-helper-suggestion]")).toHaveTextContent("Nova suggests.");
    await userEvent.click(screen.getByRole("button", { name: "Open the event" }));
    expect(myWork.perform).not.toHaveBeenCalled();
  });
});
