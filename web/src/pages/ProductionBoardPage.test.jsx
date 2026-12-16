import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  mes: { planningMaterial: vi.fn(), wip: vi.fn(), dispatch: vi.fn(), workOrder: vi.fn(), executions: vi.fn(), identities: vi.fn(), asBuilt: vi.fn(), nonConformances: vi.fn(), configurationCheck: vi.fn(), raiseConfigurationNc: vi.fn(), updateWorkOrder: vi.fn(), createWorkOrder: vi.fn(), workOrderStep: vi.fn(), plans: vi.fn(), workOrderDocuments: vi.fn(), addWorkOrderDocument: vi.fn(), removeWorkOrderDocument: vi.fn() },
}));

vi.mock("../live/useLive.ts", () => ({ useLive: vi.fn(), useFloorLive: vi.fn() }));
import { mes } from "../api.js";
import ProductionBoardPage from "./ProductionBoardPage.jsx";

const op = (over = {}) => ({ code: "OP10", name: "Turn", sequence: 10, status: "PENDING", received: 10, accepted: 0, rejected: 0, available: 10, awaiting_rework: 0, working: [], ...over });
const order = (over = {}) => ({ id: 1, number: "WO-000001", name: "Late shafts", status: "IN_PROGRESS", priority: 3, due_date: "2020-01-01", overdue: true, quantity: 10, uom: "EA", progress_percent: 40, current_operation: "OP10", working_now: 1, operations: [op({ status: "IN_PROGRESS", accepted: 6, rejected: 1, working: [{ execution_id: 5, operator: "Asha", machines: "CNC-1", paused: false, minutes: 30 }] }), op({ code: "OP20", name: "Finish", received: 6 })], ...over });
const board = (items, summary) => mes.wip.mockResolvedValue({ items, total: items.length, summary: summary || { orders: items.length, in_progress: 1, overdue: 1, working_now: 1 } });

beforeEach(() => {
  vi.clearAllMocks();
  mes.dispatch.mockResolvedValue({ items: [], total: 0 });
  mes.planningMaterial.mockResolvedValue({ status: "not_checked", lines: [] });
  mes.workOrder.mockResolvedValue({ number: "WO-000001", name: "Late shafts", quantity: 10, uom: "EA", status: "IN_PROGRESS", due_date: "2020-01-01", plan: { code: "PP-1", revision: 1 }, operations: [{ code: "OP10", name: "Turn", status: "IN_PROGRESS", planned_start: "2031-03-15T05:00:00Z", planned_end: "2031-03-15T06:00:00Z", planned_minutes: 60 }] });
  mes.executions.mockResolvedValue({ items: [{ id: 5, operation: "OP10", operator: { name: "Asha" }, started_at: "2031-03-15T05:00:00Z", duration: "1h 05m", status: "OPEN", qty_accepted: null, qty_rejected: null, time_source: "SERVER" }, { id: 4, operation: "OP10", operator: { name: "Bob" }, started_at: "2031-03-14T05:00:00Z", duration: "2h 00m", status: "ENDED", qty_accepted: 6, qty_rejected: 1, time_source: "MANUAL" }], total: 2 });
  mes.identities.mockResolvedValue({ serials: [{ serial_number: "SHAFT-0001", status: "FINISHED" }], lots: [{ lot_number: "LOT-WO-000001", quantity_remaining: 4, quantity_initial: 4 }] });
  mes.asBuilt.mockResolvedValue({ lines: [{ find_number: "10", item: "NUT-M8", required: 20, uom: "EA", consumed: 12, status: "SHORT", sources: [{ lot: "RCV-1", quantity: 12 }] }], not_in_mbom: [{ item: "WASHER", consumed: 3 }], matches: false });
  mes.nonConformances.mockResolvedValue({ items: [{ issue_code: "NC-1", title: "Burr on the edge", status: "OPEN" }] });
});

describe("ProductionBoardPage: on the floor", () => {
  it("shows the summary and each order with progress, steps and who is working", async () => {
    board([order(), order({ id: 2, number: "WO-000002", name: "Future shafts", overdue: false, due_date: "2099-01-01", progress_percent: 0, working_now: 0, status: "RELEASED", operations: [op()] })]);
    render(<ProductionBoardPage />);
    const tiles = await screen.findByLabelText("Summary");
    expect(within(tiles).getByText("Overdue")).toBeInTheDocument();
    const list = screen.getByRole("list", { name: "Work orders" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(within(rows[0]).getByText("Overdue")).toBeInTheDocument();
    expect(within(rows[0]).getByRole("progressbar", { name: "WO-000001 progress" })).toHaveAttribute("aria-valuenow", "40");
    expect(within(rows[0]).getByText(/OP10/)).toHaveTextContent("6/10");
    expect(within(rows[0]).getByText(/Asha/)).toBeInTheDocument();
    expect(within(rows[1]).queryByText("Overdue")).not.toBeInTheDocument();
  });

  it("searches and filters through the server", async () => {
    board([order()]);
    const user = userEvent.setup();
    render(<ProductionBoardPage />);
    await screen.findByRole("list", { name: "Work orders" });
    expect(mes.wip).toHaveBeenLastCalledWith("");
    await user.click(screen.getByLabelText("Overdue only"));
    await waitFor(() => expect(mes.wip).toHaveBeenLastCalledWith("?overdue=true"));
    await user.type(screen.getByLabelText("Search work orders"), "shaft");
    await waitFor(() => expect(mes.wip).toHaveBeenLastCalledWith("?q=shaft&overdue=true"));
  });

  it("says so when nothing is on the floor, and when a failure happens", async () => {
    board([], { orders: 0, in_progress: 0, overdue: 0, working_now: 0 });
    const { unmount } = render(<ProductionBoardPage />);
    expect(await screen.findByText("Nothing on the floor")).toBeInTheDocument();
    unmount();
    mes.wip.mockRejectedValue(Object.assign(new Error("down"), { status: 500, method: "GET" }));
    render(<ProductionBoardPage />);
    expect(await screen.findByRole("alert")).toBeInTheDocument();
  });
});

describe("ProductionBoardPage: a work order in full", () => {
  it("opens the detail with what was done, what it made, the as-built record and the non-conformances", async () => {
    board([order()]);
    const user = userEvent.setup();
    render(<ProductionBoardPage />);
    await user.click(await screen.findByRole("button", { name: "Open WO-000001" }));
    const detail = await screen.findByRole("complementary", { name: "Work order WO-000001" });
    expect(mes.executions).toHaveBeenCalledWith("?work_order=WO-000001&pageSize=100");
    const who = await within(detail).findByRole("region", { name: "Who did what" });
    expect(within(who).getByText("Asha")).toBeInTheDocument();
    expect(within(who).getByText("running")).toBeInTheDocument();
    expect(within(who).getByText(/entered by hand/)).toBeInTheDocument();
    const made = within(detail).getByRole("region", { name: "What it made" });
    expect(await within(made).findByText(/SHAFT-0001 \(Finished\)/)).toBeInTheDocument();
    expect(within(made).getByText(/LOT-WO-000001: 4 of 4/)).toBeInTheDocument();
    const built = within(detail).getByRole("region", { name: "As built against the MBOM" });
    expect(await within(built).findByText("Short")).toBeInTheDocument();
    expect(within(built).getByText(/Not in the MBOM: WASHER × 3/)).toBeInTheDocument();
    const nc = within(detail).getByRole("region", { name: "Non-conformances" });
    expect(await within(nc).findByText(/NC-1: Burr on the edge/)).toBeInTheDocument();
    await user.click(within(detail).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("complementary", { name: "Work order WO-000001" })).not.toBeInTheDocument();
  });

  it("shows a part the user may not see as unavailable without hiding the rest", async () => {
    board([order()]);
    mes.asBuilt.mockRejectedValue(Object.assign(new Error("Forbidden"), { status: 403, method: "GET" }));
    const user = userEvent.setup();
    render(<ProductionBoardPage />);
    await user.click(await screen.findByRole("button", { name: "Open WO-000001" }));
    const detail = await screen.findByRole("complementary", { name: "Work order WO-000001" });
    const built = within(detail).getByRole("region", { name: "As built against the MBOM" });
    await waitFor(() => expect(within(built).queryByText(/Loading/i)).not.toBeInTheDocument());
    expect(await within(detail).findByText(/SHAFT-0001/)).toBeInTheDocument(); // the other parts still show
  });
});

describe("ProductionBoardPage: header and documents", () => {
  const openDetail = async () => {
    const user = userEvent.setup();
    render(<ProductionBoardPage />);
    await user.click(await screen.findByRole("button", { name: "Open WO-000001" }));
    return { user, detail: await screen.findByRole("complementary", { name: "Work order WO-000001" }) };
  };

  it("shows the phase and the project manager, and saves only what changed; the end may not precede the start", async () => {
    board([order()]);
    mes.workOrder.mockResolvedValue({ number: "WO-000001", name: "Pump batch", quantity: 10, uom: "EA", status: "IN_PROGRESS", phase: "QUALITY", customer: "Acme", project_manager: { name: "Priya" }, start_date: "2027-05-01", end_date: "2027-05-20", operations: [], plan: { code: "PP", revision: 1 } });
    mes.updateWorkOrder.mockResolvedValue({});
    const { user, detail } = await openDetail();
    const header = await within(detail).findByRole("region", { name: "Header" });
    expect(within(header).getByText("Quality")).toBeInTheDocument();
    expect(within(header).getByText("Project manager Priya")).toBeInTheDocument();
    await user.click(within(header).getByRole("button", { name: "Save header" }));
    expect(await within(header).findByText("Nothing has changed.")).toBeInTheDocument();
    const end = within(header).getByLabelText("End date");
    await user.clear(end);
    await user.type(end, "2027-04-01");
    await user.click(within(header).getByRole("button", { name: "Save header" }));
    expect(await within(header).findByText("The end date must not precede the start date.")).toBeInTheDocument();
    await user.clear(end);
    await user.type(end, "2027-06-01");
    await user.click(within(header).getByRole("button", { name: "Save header" }));
    await waitFor(() => expect(mes.updateWorkOrder).toHaveBeenCalledWith("WO-000001", { end_date: "2027-06-01" }));
  });

  it("lists the attached documents, attaches one after checking, and removes one", async () => {
    board([order()]);
    mes.workOrderDocuments.mockResolvedValue({ items: [{ id: 3, item_number: "DWG-100", name: "Assembly drawing", kind: "DRAWING", note: "Rev C", missing: false }, { id: 4, item_number: "SPEC-1", name: "Spec", kind: "SPECIFICATION", missing: true }] });
    mes.addWorkOrderDocument.mockResolvedValue({});
    mes.removeWorkOrderDocument.mockResolvedValue({});
    const { user, detail } = await openDetail();
    const list = await within(detail).findByRole("list", { name: "Attached documents" });
    expect(within(list).getByText(/Rev C/)).toBeInTheDocument();
    expect(within(list).getByText("(no longer a document)")).toBeInTheDocument();
    const docs = within(detail).getByRole("region", { name: "Documents" });
    await user.click(within(docs).getByRole("button", { name: "Attach" }));
    expect(await within(docs).findByText("Give the item number of the document.")).toBeInTheDocument();
    await user.type(within(docs).getByLabelText("Document item number"), "DWG-200");
    await user.click(within(docs).getByRole("button", { name: "Attach" }));
    await waitFor(() => expect(mes.addWorkOrderDocument).toHaveBeenCalledWith("WO-000001", { document: "DWG-200", kind: "DRAWING" }));
    await user.click(within(list).getByRole("button", { name: "Remove DWG-100" }));
    await waitFor(() => expect(mes.removeWorkOrderDocument).toHaveBeenCalledWith("WO-000001", 3));
  });
});

describe("ProductionBoardPage: making and releasing work orders", () => {
  it("checks a new work order, creates it as a draft from a released plan, and opens it", async () => {
    board([order()]);
    mes.plans.mockResolvedValue({ items: [{ id: 1, code: "PP-1", revision: 2, name: "Pump" }] });
    mes.createWorkOrder.mockResolvedValue({ number: "WO-000009" });
    mes.wip.mockResolvedValue({ items: [], total: 0, summary: {} });
    mes.workOrder.mockResolvedValue({ number: "WO-000009", name: "Pump", quantity: 5, uom: "EA", status: "DRAFT", operations: [], plan: { code: "PP-1", revision: 2 } });
    const user = userEvent.setup();
    render(<ProductionBoardPage />);
    await user.click(await screen.findByRole("tab", { name: "New work order" }));
    const form = await screen.findByRole("region", { name: "New work order" });
    await user.click(within(form).getByRole("button", { name: "Create work order" }));
    expect(await within(form).findByText("Choose the process plan to make it from.")).toBeInTheDocument();
    expect(mes.createWorkOrder).not.toHaveBeenCalled();
    await user.selectOptions(within(form).getByLabelText("Process plan"), "PP-1@2");
    await user.type(within(form).getByLabelText("Quantity"), "5");
    await user.type(within(form).getByLabelText("Customer"), "Acme");
    await user.click(within(form).getByRole("button", { name: "Create work order" }));
    await waitFor(() => expect(mes.createWorkOrder).toHaveBeenCalledWith({ plan: "PP-1@2", quantity: 5, customer: "Acme", priority: 3 }));
    await waitFor(() => expect(mes.workOrder).toHaveBeenCalledWith("WO-000009"));
    expect(await screen.findByRole("complementary", { name: "Work order WO-000009" })).toBeInTheDocument();
  });

  it("lists drafts, and a draft can be released or cancelled with a reason", async () => {
    mes.wip.mockImplementation(async (qs) => (qs === "?status=DRAFT" ? { items: [{ id: 9, number: "WO-000009", name: "Pump", quantity: 5, uom: "EA", due_date: "2031-04-01" }], total: 1 } : { items: [], total: 0, summary: {} }));
    mes.workOrder.mockResolvedValue({ number: "WO-000009", name: "Pump", quantity: 5, uom: "EA", status: "DRAFT", operations: [], plan: { code: "PP-1", revision: 2 } });
    mes.workOrderStep.mockResolvedValue({});
    const user = userEvent.setup();
    render(<ProductionBoardPage />);
    await user.click(await screen.findByRole("tab", { name: "Drafts" }));
    await user.click(await screen.findByRole("button", { name: "WO-000009" }));
    const actions = await screen.findByRole("region", { name: "Actions" });
    await user.click(within(actions).getByRole("button", { name: "Release to the floor" }));
    await waitFor(() => expect(mes.workOrderStep).toHaveBeenCalledWith("WO-000009", "release", {}));
    await waitFor(() => expect(mes.wip.mock.calls.filter(([q]) => q === "?status=DRAFT").length).toBe(2)); // the drafts list reloads: the released order leaves it
    await user.click(within(actions).getByRole("button", { name: "Cancel work order" }));
    expect(await within(actions).findByText("Say why it is cancelled.")).toBeInTheDocument();
    await user.type(within(actions).getByLabelText("Reason for cancelling"), "Customer withdrew");
    await user.click(within(actions).getByRole("button", { name: "Cancel work order" }));
    await waitFor(() => expect(mes.workOrderStep).toHaveBeenLastCalledWith("WO-000009", "cancel", { reason: "Customer withdrew" }));
  });

  it("a started work order offers no release or cancel", async () => {
    board([order()]);
    mes.workOrder.mockResolvedValue({ number: "WO-000001", name: "Late shafts", quantity: 10, uom: "EA", status: "IN_PROGRESS", operations: [], plan: { code: "PP", revision: 1 } });
    const user = userEvent.setup();
    render(<ProductionBoardPage />);
    await user.click(await screen.findByRole("button", { name: "Open WO-000001" }));
    await screen.findByRole("complementary", { name: "Work order WO-000001" });
    expect(screen.queryByRole("region", { name: "Actions" })).toBeNull();
  });
});

describe("ProductionBoardPage: configuration check", () => {
  const open = async () => {
    const user = userEvent.setup();
    render(<ProductionBoardPage />);
    await user.click(await screen.findByRole("button", { name: "Open WO-000001" }));
    const detail = await screen.findByRole("complementary", { name: "Work order WO-000001" });
    return { user, check: await within(detail).findByRole("region", { name: "Configuration check" }) };
  };

  it("shows a verified configuration and offers nothing to raise", async () => {
    board([order()]);
    mes.configurationCheck.mockResolvedValue({ verdict: "VERIFIED", message: "What was built matches the MBOM.", discrepancies: [], non_conformances: [] });
    const { check } = await open();
    expect(await within(check).findByText("Verified")).toBeInTheDocument();
    expect(within(check).queryByRole("button", { name: "Raise a non-conformance" })).toBeNull();
  });

  it("says not enough data is not a pass", async () => {
    board([order()]);
    mes.configurationCheck.mockResolvedValue({ verdict: "INSUFFICIENT_DATA", message: "No material has been recorded against this work order yet; there is nothing to compare, which is not a pass.", discrepancies: [], non_conformances: [] });
    const { check } = await open();
    expect(await within(check).findByText("Not enough data")).toBeInTheDocument();
    expect(within(check).getByText(/not a pass/)).toBeInTheDocument();
  });

  it("lists the discrepancies in words and raises a non-conformance, then reloads", async () => {
    board([order()]);
    const found = { verdict: "DISCREPANCIES", message: "2 discrepancy(ies) between what was built and the MBOM", discrepancies: [{ kind: "SHORT", item: "BOLT", required: 8, consumed: 6 }, { kind: "UNAPPROVED_PART", item: "RIVET", required: 0, consumed: 5 }], non_conformances: [] };
    mes.configurationCheck.mockResolvedValueOnce(found).mockResolvedValue({ ...found, non_conformances: [{ code: "NC-9", status: "OPEN" }] });
    mes.raiseConfigurationNc.mockResolvedValue({});
    const { user, check } = await open();
    const list = await within(check).findByRole("list", { name: "Discrepancies" });
    expect(within(list).getByText("BOLT: short (8 needed, 6 used)")).toBeInTheDocument();
    expect(within(list).getByText(/RIVET \(5\) went in but is neither in the MBOM nor an approved substitute/)).toBeInTheDocument();
    await user.click(within(check).getByRole("button", { name: "Raise a non-conformance" }));
    await waitFor(() => expect(mes.raiseConfigurationNc).toHaveBeenCalledWith("WO-000001", {}));
    expect(await within(check).findByText(/NC-9 \(OPEN\)/)).toBeInTheDocument();
  });
});

describe("ProductionBoardPage: dispatch", () => {
  it("lists the dispatched operations by day, and opens the work order", async () => {
    board([order()]);
    mes.dispatch.mockResolvedValue({
      items: [
        { operation_id: 11, work_order: "WO-000001", work_order_name: "Late shafts", operation: "OP10", operation_name: "Turn", work_centre: "C1", start: "2031-03-15T05:00:00Z", planned_minutes: 70, resources: [{ code: "CNC-1" }, { code: "ASHA" }] },
        { operation_id: 12, work_order: "WO-000002", work_order_name: "Other", operation: "OP10", operation_name: "Turn", work_centre: "C1", start: "2031-03-16T05:00:00Z", planned_minutes: 60, resources: [] },
      ],
      total: 2,
    });
    const user = userEvent.setup();
    render(<ProductionBoardPage />);
    await user.click(await screen.findByRole("tab", { name: "Dispatch" }));
    const first = await screen.findByRole("region", { name: "2031-03-15" });
    expect(within(first).getByText("1h 10m")).toBeInTheDocument();
    expect(within(first).getByText("CNC-1, ASHA")).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "2031-03-16" })).toBeInTheDocument();
    expect(mes.dispatch.mock.calls[0][0]).toMatch(/^\?from=.*&to=/);
    await user.click(screen.getByRole("button", { name: "Next 7 days" }));
    await waitFor(() => expect(mes.dispatch).toHaveBeenCalledTimes(2));
    await user.click(within(first).getByRole("button", { name: "WO-000001" }));
    expect(await screen.findByRole("complementary", { name: "Work order WO-000001" })).toBeInTheDocument();
  });

  it("shows what purchasing says about the material of each dispatched operation", async () => {
    const user = userEvent.setup();
    mes.dispatch.mockResolvedValue({ items: [{ operation_id: 31, work_order: "WO-000007", work_order_name: "Gears", operation: "OP10", operation_name: "Cut", work_centre: "C1", start: new Date().toISOString(), end: new Date(Date.now() + 3600000).toISOString(), planned_minutes: 60, resources: [{ id: 1, code: "CNC-1" }] }], total: 1 });
    mes.planningMaterial.mockResolvedValue({ status: "short", purchasingAvailable: true, lines: [{ item: "NUT", status: "short", shortfall: 4, risks: ["nothing on order"], supply: [] }] });
    render(<ProductionBoardPage />);
    await user.click(await screen.findByRole("tab", { name: "Dispatch" }));
    expect(await screen.findByText("Short: nothing on order")).toBeInTheDocument();
    expect(mes.planningMaterial).toHaveBeenCalledWith(31);
  });

  it("says so when nothing is dispatched", async () => {
    board([order()]);
    const user = userEvent.setup();
    render(<ProductionBoardPage />);
    await user.click(await screen.findByRole("tab", { name: "Dispatch" }));
    expect(await screen.findByText("Nothing dispatched")).toBeInTheDocument();
  });
});
