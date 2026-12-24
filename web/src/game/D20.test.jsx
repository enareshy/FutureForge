// D20: the dock challenge, job missions and quick decisions. The challenge walks a three-line arrival through Count, Check and Put away with the Dock's own
// calls; "Not sure" asks the Quality lab and leaves the lot held; a rejection needs a reason first; the big buttons meet the size rule; receipts made
// without a network are sent in order. The job mission's Start, Pause and End are the terminal's own; no screen shows other people's points. On a phone,
// a decision's Yes is the source's own approve, and the quests count is on the bottom bar.
import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";

vi.mock("../live/useLive.ts", () => ({ useLive: () => {} }));
vi.mock("../api.js", () => ({
  procurement: { dock: vi.fn(), dockOrder: vi.fn(), receiveLine: vi.fn(), decideLot: vi.fn() },
  mes: { locations: vi.fn(() => Promise.resolve({ items: [{ id: 1, code: "STORES" }, { id: 2, code: "RACK-A" }] })) },
  gameDock: { askQuality: vi.fn() },
  quests: { list: vi.fn() },
  myWork: { perform: vi.fn() },
  places: { helpers: vi.fn(() => Promise.resolve(null)) },
}));
vi.mock("../aiApi.js", () => ({ ai: { agentApprovals: vi.fn(() => Promise.resolve({ items: [] })), approveAgentApproval: vi.fn() } }));
import { procurement, gameDock, quests, myWork } from "../api.js";
import { DockChallenge, flushDockQueue } from "./DockChallenge.tsx";
import { JobMission } from "./JobMission.tsx";
import { QuickDecisions } from "./QuickDecisions.tsx";
import { PersonaShell } from "../ui/PersonaShell.tsx";

const line = (n, item) => ({ line_no: n, item, item_name: item, ordered: 10, delivered: 0, in_transit: 10, invoiced: 0, flags: [], lots: [], tolerance: {}, price_diff_percent: null });
const truck = { order: "PO-000007", vendor: "Steelco", lines: [line(1, "TUBE"), line(2, "BOLT"), line(3, "NUT")], matched: true, flags: 0 };

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  procurement.dock.mockResolvedValue({ items: [{ order: "PO-000007", vendor: "STEELCO", vendor_name: "Steelco", next_date: "2026-12-24", in_transit: true, lines: 3 }] });
  procurement.dockOrder.mockResolvedValue(truck);
});

describe("the dock challenge", () => {
  it("walks a three-line truck through Count, Check and Put away with the Dock's own calls", async () => {
    procurement.receiveLine.mockImplementation(async (_o, b) => (b.line === 2 ? { inspection_id: 55, receipt_warnings: [] } : { receipt_warnings: [] }));
    procurement.decideLot.mockResolvedValue({});
    render(<MemoryRouter><DockChallenge /></MemoryRouter>);
    await userEvent.click(await screen.findByRole("button", { name: /Steelco/ }));
    expect(await screen.findByRole("heading", { name: "Dock challenge: truck from Steelco" })).toBeInTheDocument();
    expect(screen.getByText("“3 crates on this truck. Clear them and the order road moves on.”")).toBeInTheDocument();
    for (const n of [1, 2, 3]) {
      const crate = document.querySelector(`[data-crate="${n}"]`);
      if (n === 1) { await userEvent.click(within(crate).getByRole("button", { name: "One less" })); expect(within(crate).getByText(/Fewer than expected/)).toBeInTheDocument(); }
      await userEvent.click(within(crate).getByRole("button", { name: /^Counted/ }));
      if (n === 2) await userEvent.click(await within(document.querySelector('[data-crate="2"]')).findByRole("button", { name: "All good" }));
      await userEvent.click(await within(document.querySelector(`[data-crate="${n}"]`)).findByRole("button", { name: "Done: put away" }));
    }
    expect(procurement.receiveLine).toHaveBeenCalledWith("PO-000007", expect.objectContaining({ line: 1, quantity: 9 }));
    expect(procurement.receiveLine).toHaveBeenCalledTimes(3);
    expect(procurement.decideLot).toHaveBeenCalledWith(55, { decision: "ACCEPT" });
    expect(await screen.findByText("Truck done: +3 for the dock team.")).toBeInTheDocument();
  });

  it("Not sure asks the Quality lab and leaves the lot held", async () => {
    procurement.receiveLine.mockResolvedValue({ inspection_id: 56, receipt_warnings: [] });
    gameDock.askQuality.mockResolvedValue({ held: true, asked: 2 });
    render(<MemoryRouter><DockChallenge /></MemoryRouter>);
    await userEvent.click(await screen.findByRole("button", { name: /Steelco/ }));
    const crate = await screen.findByText("TUBE", { selector: "h3", exact: false }).then((h) => h.closest("[data-crate]"));
    await userEvent.click(within(crate).getByRole("button", { name: /^Counted/ }));
    await userEvent.click(await within(crate).findByRole("button", { name: "Not sure: ask Iris" }));
    await userEvent.type(within(crate).getByLabelText("What are you not sure about?"), "dents on two tubes");
    await userEvent.click(within(crate).getByRole("button", { name: "Ask Iris" }));
    await waitFor(() => expect(gameDock.askQuality).toHaveBeenCalledWith(56, "dents on two tubes"));
    expect(procurement.decideLot).not.toHaveBeenCalled();
  });

  it("a rejection asks why before it calls the Dock's decision", async () => {
    procurement.receiveLine.mockResolvedValue({ inspection_id: 57, receipt_warnings: [] });
    procurement.decideLot.mockResolvedValue({ return: "RTV-000002" });
    render(<MemoryRouter><DockChallenge /></MemoryRouter>);
    await userEvent.click(await screen.findByRole("button", { name: /Steelco/ }));
    const crate = document.querySelector('[data-crate="1"]') ?? (await screen.findByText("TUBE", { exact: false })).closest("[data-crate]");
    await userEvent.click(within(crate).getByRole("button", { name: /^Counted/ }));
    await userEvent.click(await within(crate).findByRole("button", { name: "Something is wrong" }));
    const reject = within(crate).getByRole("button", { name: "Reject this lot" });
    expect(reject).toBeDisabled();
    await userEvent.type(within(crate).getByLabelText("What is wrong with it?"), "cracked");
    await userEvent.click(reject);
    await waitFor(() => expect(procurement.decideLot).toHaveBeenCalledWith(57, { decision: "REJECT", reason: "cracked" }));
  });

  it("its count buttons are at least 100 px and its main buttons at least 72 px (the tablet rule)", async () => {
    render(<MemoryRouter><DockChallenge /></MemoryRouter>);
    await userEvent.click(await screen.findByRole("button", { name: /Steelco/ }));
    const crate = await screen.findByText("TUBE", { exact: false }).then((h) => h.closest("[data-crate]"));
    expect(within(crate).getByRole("button", { name: "One more" }).className).toMatch(/h-\[100px\] w-\[100px\]/);
    expect(within(crate).getByRole("button", { name: /^Counted/ }).className).toMatch(/min-h-\[72px\]/);
  });

  it("receipts made without a network are kept and sent in order", async () => {
    procurement.receiveLine.mockRejectedValueOnce(new TypeError("Failed to fetch")).mockRejectedValueOnce(new TypeError("Failed to fetch"));
    render(<MemoryRouter><DockChallenge /></MemoryRouter>);
    await userEvent.click(await screen.findByRole("button", { name: /Steelco/ }));
    for (const n of [1, 2]) {
      const crate = document.querySelector(`[data-crate="${n}"]`);
      await userEvent.click(within(crate).getByRole("button", { name: /^Counted/ }));
      expect(await within(crate).findByText(/kept on this device/)).toBeInTheDocument();
    }
    const sent = [];
    const out = await flushDockQueue(async (order, body) => { sent.push(body.line); });
    expect(out).toEqual({ sent: 2, left: 0 });
    expect(sent).toEqual([1, 2]);
  });
});

describe("the job mission", () => {
  const item = { work_order: "WO-1", operation: "OP10", operation_name: "Turn", quantity: 6, uom: "EA", ready: true, machines_and_tools: [{ type: "MACHINE", name: "CNC lathe 1" }], blockers: [] };
  it("Start, Pause and End are the terminal's own actions, at 72 px", async () => {
    const terminal = { start: vi.fn(() => Promise.resolve({})), pause: vi.fn(() => Promise.resolve({})), resume: vi.fn() };
    const onEnd = vi.fn();
    const { rerender } = render(<JobMission item={item} terminal={terminal} onEnd={onEnd} onChanged={() => {}} />);
    const start = screen.getByRole("button", { name: "Start the job" });
    expect(start.className).toMatch(/min-h-\[72px\]/);
    await userEvent.click(start);
    expect(terminal.start).toHaveBeenCalledWith("WO-1", "OP10");
    rerender(<JobMission item={{ ...item, open_execution: { id: 9, state: "RUNNING" }, ready: false }} terminal={terminal} onEnd={onEnd} onChanged={() => {}} />);
    await userEvent.click(screen.getByRole("button", { name: "Pause the job" }));
    expect(terminal.pause).toHaveBeenCalledWith(9, { kind: "BREAK" });
    await userEvent.click(screen.getByRole("button", { name: "End the job" }));
    expect(onEnd).toHaveBeenCalled();
    expect(document.body).not.toHaveTextContent(/rank|leader|top operator/i);
  });

  it("Bolt says what is missing when the job is not ready", () => {
    render(<JobMission item={{ ...item, ready: false, blockers: ["material is missing"] }} terminal={{}} onEnd={() => {}} onChanged={() => {}} />);
    expect(screen.getByText("“This job is not ready: material is missing.”")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Start the job" })).toBeDisabled();
  });
});

describe("quick decisions on a phone", () => {
  it("a decision's Yes is the source's own approve", async () => {
    quests.list.mockResolvedValue({ home_place: "buying", items: [{ key: "requisition_approval:PR-4", kind: "decision", place: "buying", title: "Approve purchase request PR-4", impact: "Stage: Buyer lead", due_at: "2026-12-30", severity: "look", reward: 1, progress: null, actions: [{ id: "approve", label: "Approve", method: "POST", path: "/api/v1/procurement/requisitions/PR-4/decide", body: { decision: "approve" }, comment_field: "reason" }], source: { module: "procurement", type: "requisition", id: "PR-4", link: "/procurement/requisitions" }, thread_ref: null }] });
    myWork.perform.mockResolvedValue({});
    render(<MemoryRouter><QuickDecisions /></MemoryRouter>);
    expect(await screen.findByRole("heading", { name: "1 quick decision" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Approve purchase request PR-4?" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Yes, approve" }));
    await waitFor(() => expect(myWork.perform).toHaveBeenCalledWith({ method: "POST", path: "/api/v1/procurement/requisitions/PR-4/decide", body: { decision: "approve" } }));
  });

  it("the phone bar is Factory, Quests with the count, Orders and Me", () => {
    const shell = { persona: { code: "planner", name: "Planner" }, home_key: "planning", menu: [{ to: "/", label: "Home" }, { to: "/quests", label: "Quests" }, { to: "/planning/workbench", label: "Planning tower" }], brand: { name: "Acme", logo_url: "", accent_color: "" } };
    render(<MemoryRouter><PersonaShell shell={shell} userName="P" canOpenAllApps={false} onAllApps={() => {}} onLogout={() => {}} layout="phone" questCount={5}><p>x</p></PersonaShell></MemoryRouter>);
    const bar = screen.getAllByRole("navigation", { name: "Menu" }).at(-1);
    expect(within(bar).getByRole("link", { name: "Quests, 5 open" })).toHaveAttribute("href", "/quests");
    for (const [name, to] of [["Factory", "/"], ["Orders", "/orders"], ["Me", "/me"]]) expect(within(bar).getByRole("link", { name })).toHaveAttribute("href", to);
    expect(document.querySelector("[data-phone-alerts]")).toBeNull();
  });
});
