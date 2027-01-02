import React from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  mes: { planningMaterial: vi.fn(), wip: vi.fn(), dispatch: vi.fn(), workOrder: vi.fn(), executions: vi.fn(), identities: vi.fn(), asBuilt: vi.fn(), nonConformances: vi.fn(), configurationCheck: vi.fn(), raiseConfigurationNc: vi.fn(), updateWorkOrder: vi.fn(), createWorkOrder: vi.fn(), workOrderStep: vi.fn(), plans: vi.fn(), workOrderDocuments: vi.fn(), addWorkOrderDocument: vi.fn(), removeWorkOrderDocument: vi.fn() },
  projects: { list: () => Promise.resolve({ items: [{ id: 3, number: "PRJ-000003", name: "Riverside pumps", customer: "Riverside Water", status: "WON" }] }) },
}));

vi.mock("../live/useLive.ts", () => ({ useLive: vi.fn(), useFloorLive: vi.fn() }));
import { mes } from "../api.js";
import ProductionBoardPage from "./ProductionBoardPage.jsx";

const op = (over = {}) => ({ code: "OP10", name: "Turn", sequence: 10, status: "PENDING", received: 10, accepted: 0, rejected: 0, available: 10, awaiting_rework: 0, working: [], ...over });
const order = (over = {}) => ({ id: 1, number: "WO-000001", name: "Late shafts", status: "IN_PROGRESS", priority: 3, due_date: "2020-01-01", overdue: true, quantity: 10, uom: "EA", progress_percent: 40, current_operation: "OP10", working_now: 1, operations: [op({ status: "IN_PROGRESS", accepted: 6, rejected: 1, working: [{ execution_id: 5, operator: "Asha", machines: "CNC-1", paused: false, minutes: 30 }] }), op({ code: "OP20", name: "Finish", received: 6 })], ...over });
const board = (items, summary) => mes.wip.mockResolvedValue({ items, total: items.length, summary: summary || { orders: items.length, in_progress: 1, overdue: 1, working_now: 1 } });
const page = (at = "/production") => render(<MemoryRouter initialEntries={[at]}><ProductionBoardPage /></MemoryRouter>);
const record = (at = "/production?wo=WO-000001") => page(at);

beforeEach(() => {
  vi.clearAllMocks();
  mes.dispatch.mockResolvedValue({ items: [], total: 0 });
  mes.planningMaterial.mockResolvedValue({ status: "not_checked", lines: [] });
  mes.workOrder.mockResolvedValue({ number: "WO-000001", name: "Late shafts", quantity: 10, uom: "EA", status: "IN_PROGRESS", due_date: "2020-01-01", plan: { code: "PP-1", revision: 1 }, operations: [{ code: "OP10", name: "Turn", status: "IN_PROGRESS", planned_start: "2031-03-15T05:00:00Z", planned_end: "2031-03-15T06:00:00Z", planned_minutes: 60 }] });
  mes.executions.mockResolvedValue({ items: [{ id: 5, operation: "OP10", operator: { name: "Asha" }, started_at: "2031-03-15T05:00:00Z", duration: "1h 05m", status: "OPEN", qty_accepted: null, qty_rejected: null, time_source: "SERVER" }, { id: 4, operation: "OP10", operator: { name: "Bob" }, started_at: "2031-03-14T05:00:00Z", duration: "2h 00m", status: "ENDED", qty_accepted: 6, qty_rejected: 1, time_source: "MANUAL" }], total: 2 });
  mes.identities.mockResolvedValue({ serials: [{ serial_number: "SHAFT-0001", status: "FINISHED" }], lots: [{ lot_number: "LOT-WO-000001", quantity_remaining: 4, quantity_initial: 4 }] });
  mes.asBuilt.mockResolvedValue({ lines: [{ find_number: "10", item: "NUT-M8", required: 20, uom: "EA", consumed: 12, status: "SHORT", sources: [{ lot: "RCV-1", quantity: 12 }] }], not_in_mbom: [{ item: "WASHER", consumed: 3 }], matches: false });
  mes.nonConformances.mockResolvedValue({ items: [{ issue_code: "NC-1", title: "Burr on the edge", status: "OPEN" }] });
  mes.workOrderDocuments.mockResolvedValue({ items: [] });
  mes.configurationCheck.mockResolvedValue({ verdict: "VERIFIED", message: "What was built matches the MBOM.", discrepancies: [], non_conformances: [] });
});

describe("ProductionBoardPage: on the floor", () => {
  it("shows the summary and each order with progress, routing and who is working", async () => {
    board([order(), order({ id: 2, number: "WO-000002", name: "Future shafts", overdue: false, due_date: "2099-01-01", progress_percent: 0, working_now: 0, status: "RELEASED", operations: [op()] })]);
    page();
    const tiles = await screen.findByLabelText("Summary");
    expect(within(tiles).getByText("Overdue")).toBeInTheDocument();
    const table = await screen.findByRole("table");
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows).toHaveLength(2);
    expect(within(rows[0]).getByText("Overdue")).toBeInTheDocument();
    expect(within(rows[0]).getByRole("progressbar", { name: "WO-000001 progress" })).toHaveAttribute("aria-valuenow", "40");
    const step = within(rows[0]).getByText(/OP10 6\/10/);
    expect(step.getAttribute("title")).toMatch(/Asha working/);
    expect(within(rows[1]).queryByText("Overdue")).not.toBeInTheDocument();
  });

  it("searches through the server, and the Overdue view asks the server for overdue orders", async () => {
    board([order()]);
    const user = userEvent.setup();
    page();
    await screen.findByRole("table");
    expect(mes.wip).toHaveBeenLastCalledWith("");
    await user.type(screen.getByRole("searchbox", { name: "Search work orders" }), "shaft");
    await waitFor(() => expect(mes.wip).toHaveBeenLastCalledWith("?q=shaft"));
    await user.click(screen.getByRole("tab", { name: "Overdue" }));
    await waitFor(() => expect(mes.wip).toHaveBeenLastCalledWith("?overdue=true"));
  });

  it("says so when nothing is on the floor, and when a failure happens", async () => {
    board([], { orders: 0, in_progress: 0, overdue: 0, working_now: 0 });
    const { unmount } = page();
    expect(await screen.findByText(/Nothing on the floor/)).toBeInTheDocument();
    unmount();
    mes.wip.mockRejectedValue(Object.assign(new Error("down"), { status: 500, method: "GET" }));
    page();
    expect(await screen.findByRole("alert")).toBeInTheDocument();
  });
});

describe("ProductionBoardPage: a work order in full", () => {
  it("opens from the list on its own page, with what was done, what it made, the as-built record and the non-conformances", async () => {
    board([order()]);
    const user = userEvent.setup();
    page();
    await user.click(await screen.findByRole("button", { name: "Open WO-000001" }));
    expect(await screen.findByRole("heading", { name: "Late shafts" })).toBeInTheDocument();
    expect(screen.getByRole("list", { name: "Routing" })).toHaveTextContent("OP10 Turn");
    await user.click(screen.getByRole("tab", { name: "Who did what" }));
    const who = await screen.findByRole("region", { name: "Who did what" });
    expect(await within(who).findByText("Asha")).toBeInTheDocument();
    expect(within(who).getByText("running")).toBeInTheDocument();
    expect(within(who).getByText(/entered by hand/)).toBeInTheDocument();
    expect(mes.executions).toHaveBeenCalledWith("?work_order=WO-000001&pageSize=100");
    await user.click(screen.getByRole("tab", { name: "What it made" }));
    const made = await screen.findByRole("region", { name: "What it made" });
    expect(await within(made).findByText(/SHAFT-0001 · Finished/)).toBeInTheDocument();
    expect(within(made).getByText(/4 of 4 left/)).toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: "Materials" }));
    const built = await screen.findByRole("region", { name: "As built against the MBOM" });
    expect(await within(built).findByText("Short")).toBeInTheDocument();
    expect(within(built).getByText(/Not in the MBOM: WASHER × 3/)).toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: "Non-conformances" }));
    const nc = await screen.findByRole("region", { name: "Non-conformances" });
    expect(await within(nc).findByText("NC-1")).toBeInTheDocument();
    expect(within(nc).getByText(/Burr on the edge/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Work orders" }));
    expect(await screen.findByRole("heading", { name: "Work orders" })).toBeInTheDocument();
  });

  it("shows a part the user may not see as unavailable without hiding the rest", async () => {
    mes.asBuilt.mockRejectedValue(Object.assign(new Error("Forbidden"), { status: 403, method: "GET" }));
    const user = userEvent.setup();
    record();
    await screen.findByRole("heading", { name: "Late shafts" });
    await user.click(screen.getByRole("tab", { name: "Materials" }));
    expect(await screen.findByText("You may not see the as-built record.")).toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: "What it made" }));
    expect(await screen.findByText(/SHAFT-0001/)).toBeInTheDocument(); // the other parts still show
  });
});

describe("ProductionBoardPage: details and documents", () => {
  it("shows the phase and the project manager, and saves only what changed; the end may not precede the start", async () => {
    mes.workOrder.mockResolvedValue({ number: "WO-000001", name: "Pump batch", quantity: 10, uom: "EA", status: "IN_PROGRESS", phase: "QUALITY", customer: "Acme", project_manager: { name: "Priya" }, start_date: "2027-05-01", end_date: "2027-05-20", operations: [], plan: { code: "PP", revision: 1 } });
    mes.updateWorkOrder.mockResolvedValue({});
    const user = userEvent.setup();
    record();
    const details = await screen.findByRole("region", { name: "Header" });
    expect(within(details).getByText("Quality")).toBeInTheDocument();
    expect(within(details).getByText("Priya")).toBeInTheDocument();
    expect(within(details).queryByRole("button", { name: "Save details" }), "nothing to save until something changes").toBeNull();
    const end = within(details).getByLabelText("End date");
    fireEvent.change(end, { target: { value: "2027-04-01" } });
    await user.click(within(details).getByRole("button", { name: "Save details" }));
    expect(await within(details).findByText("The end date must not precede the start date.")).toBeInTheDocument();
    expect(mes.updateWorkOrder).not.toHaveBeenCalled();
    fireEvent.change(end, { target: { value: "2027-06-01" } });
    await user.click(within(details).getByRole("button", { name: "Save details" }));
    await waitFor(() => expect(mes.updateWorkOrder).toHaveBeenCalledWith("WO-000001", { end_date: "2027-06-01" }));
  });

  it("lists the attached documents, attaches one after checking, and removes one", async () => {
    mes.workOrderDocuments.mockResolvedValue({ items: [{ id: 3, item_number: "DWG-100", name: "Assembly drawing", kind: "DRAWING", note: "Rev C", missing: false }, { id: 4, item_number: "SPEC-1", name: "Spec", kind: "SPECIFICATION", missing: true }] });
    mes.addWorkOrderDocument.mockResolvedValue({});
    mes.removeWorkOrderDocument.mockResolvedValue({});
    const user = userEvent.setup();
    record();
    await user.click(await screen.findByRole("tab", { name: "Documents" }));
    const docs = await screen.findByRole("region", { name: "Documents" });
    const list = await within(docs).findByRole("list", { name: "Attached documents" });
    expect(within(list).getByText(/Rev C/)).toBeInTheDocument();
    expect(within(list).getByText(/no longer a document/)).toBeInTheDocument();
    await user.click(within(docs).getByRole("button", { name: "Attach" }));
    expect(await within(docs).findByText("Give the item number of the document.")).toBeInTheDocument();
    await user.type(within(docs).getByLabelText("Document item number"), "DWG-200");
    await user.click(within(docs).getByRole("button", { name: "Attach" }));
    await waitFor(() => expect(mes.addWorkOrderDocument).toHaveBeenCalledWith("WO-000001", { document: "DWG-200", kind: "DRAWING" }));
    await user.click(within(await within(docs).findByRole("list", { name: "Attached documents" })).getByRole("button", { name: "Remove DWG-100" }));
    await waitFor(() => expect(mes.removeWorkOrderDocument).toHaveBeenCalledWith("WO-000001", 3));
  });
});

describe("ProductionBoardPage: making and releasing work orders", () => {
  it("checks a new work order in the side panel, creates it as a draft from a released plan, and opens it", async () => {
    board([order()]);
    mes.plans.mockResolvedValue({ items: [{ id: 1, code: "PP-1", revision: 2, name: "Pump" }] });
    mes.createWorkOrder.mockResolvedValue({ number: "WO-000009" });
    mes.workOrder.mockResolvedValue({ number: "WO-000009", name: "Pump", quantity: 5, uom: "EA", status: "DRAFT", operations: [], plan: { code: "PP-1", revision: 2 } });
    const user = userEvent.setup();
    page();
    await user.click(await screen.findByRole("button", { name: "New work order" }));
    const form = await screen.findByRole("form", { name: "New work order" });
    await user.click(within(form).getByRole("button", { name: "Create work order" }));
    expect(await within(form).findByText("Choose the process plan to make it from.")).toBeInTheDocument();
    expect(mes.createWorkOrder).not.toHaveBeenCalled();
    await within(form).findByRole("option", { name: /PP-1 rev 2/ });
    await user.selectOptions(within(form).getByLabelText("Process plan"), "PP-1@2");
    await user.type(within(form).getByLabelText("Quantity"), "5");
    await user.click(within(form).getByRole("button", { name: /More options/ }));
    await user.type(within(form).getByLabelText("Customer"), "Acme");
    await user.click(within(form).getByRole("button", { name: "Create work order" }));
    await waitFor(() => expect(mes.createWorkOrder).toHaveBeenCalledWith({ plan: "PP-1@2", quantity: 5, customer: "Acme", priority: 3 }));
    await waitFor(() => expect(mes.workOrder).toHaveBeenCalledWith("WO-000009"));
    expect(await screen.findByRole("heading", { name: "Pump" })).toBeInTheDocument();
  });

  it("a new work order is made for its project", async () => {
    board([order()]);
    mes.plans.mockResolvedValue({ items: [{ id: 1, code: "PP-1", revision: 2, name: "Pump" }] });
    mes.createWorkOrder.mockResolvedValue({ number: "WO-000010" });
    mes.workOrder.mockResolvedValue({ number: "WO-000010", name: "Pump", quantity: 2, uom: "EA", status: "DRAFT", operations: [], plan: { code: "PP-1", revision: 2 } });
    const user = userEvent.setup();
    page();
    await user.click(await screen.findByRole("button", { name: "New work order" }));
    const form = await screen.findByRole("form", { name: "New work order" });
    await within(form).findByRole("option", { name: /PP-1 rev 2/ });
    await user.selectOptions(within(form).getByLabelText("Process plan"), "PP-1@2");
    await user.type(within(form).getByLabelText("Quantity"), "2");
    await within(form).findByRole("option", { name: /PRJ-000003/ });
    await user.selectOptions(within(form).getByLabelText("Project"), "3");
    await user.click(within(form).getByRole("button", { name: "Create work order" }));
    await waitFor(() => expect(mes.createWorkOrder).toHaveBeenCalledWith(expect.objectContaining({ plan: "PP-1@2", quantity: 2, project_id: 3 })));
  });

  it("lists drafts, and a draft can be released, or cancelled only with a reason", async () => {
    mes.wip.mockImplementation(async (qs) => (qs === "?status=DRAFT" ? { items: [{ id: 9, number: "WO-000009", name: "Pump", status: "DRAFT", quantity: 5, uom: "EA", due_date: "2031-04-01", operations: [] }], total: 1 } : { items: [], total: 0, summary: {} }));
    mes.workOrder.mockResolvedValue({ number: "WO-000009", name: "Pump", quantity: 5, uom: "EA", status: "DRAFT", operations: [], plan: { code: "PP-1", revision: 2 } });
    mes.workOrderStep.mockResolvedValue({});
    const user = userEvent.setup();
    page();
    await user.click(await screen.findByRole("tab", { name: "Drafts" }));
    await user.click(await screen.findByRole("button", { name: "Open WO-000009" }));
    expect(await screen.findByText(/A draft is not on the floor yet/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Release to the floor" }));
    await waitFor(() => expect(mes.workOrderStep).toHaveBeenCalledWith("WO-000009", "release", {}));
    await user.click(await screen.findByRole("button", { name: /More/ }));
    await user.click(screen.getByRole("button", { name: /Cancel work order/ }));
    const confirm = screen.getByRole("button", { name: "Cancel work order" });
    expect(confirm).toBeDisabled();
    await user.type(screen.getByLabelText("Why cancel it?"), "Customer withdrew");
    await user.click(confirm);
    await waitFor(() => expect(mes.workOrderStep).toHaveBeenLastCalledWith("WO-000009", "cancel", { reason: "Customer withdrew" }));
  });

  it("a started work order offers no release or cancel", async () => {
    record();
    await screen.findByRole("heading", { name: "Late shafts" });
    expect(screen.queryByRole("button", { name: "Release to the floor" })).toBeNull();
    expect(screen.queryByRole("button", { name: /More/ })).toBeNull();
  });
});

describe("ProductionBoardPage: configuration check", () => {
  const open = async () => {
    const user = userEvent.setup();
    record();
    await user.click(await screen.findByRole("tab", { name: "Materials" }));
    return { user, check: await screen.findByRole("region", { name: "Configuration check" }) };
  };

  it("shows a verified configuration and offers nothing to raise", async () => {
    const { check } = await open();
    expect(await within(check).findByText("Verified")).toBeInTheDocument();
    expect(within(check).queryByRole("button", { name: "Raise a non-conformance" })).toBeNull();
  });

  it("says not enough data is not a pass", async () => {
    mes.configurationCheck.mockResolvedValue({ verdict: "INSUFFICIENT_DATA", message: "No material has been recorded against this work order yet; there is nothing to compare, which is not a pass.", discrepancies: [], non_conformances: [] });
    const { check } = await open();
    expect(await within(check).findByText("Not enough data")).toBeInTheDocument();
    expect(within(check).getByText(/not a pass/)).toBeInTheDocument();
  });

  it("lists the discrepancies in words and raises a non-conformance, then reloads", async () => {
    const found = { verdict: "DISCREPANCIES", message: "2 discrepancy(ies) between what was built and the MBOM", discrepancies: [{ kind: "SHORT", item: "BOLT", required: 8, consumed: 6 }, { kind: "UNAPPROVED_PART", item: "RIVET", required: 0, consumed: 5 }], non_conformances: [] };
    mes.configurationCheck.mockResolvedValueOnce(found).mockResolvedValue({ ...found, non_conformances: [{ code: "NC-9", status: "OPEN" }] });
    mes.raiseConfigurationNc.mockResolvedValue({});
    const { user, check } = await open();
    const list = await within(check).findByRole("list", { name: "Discrepancies" });
    expect(within(list).getByText("BOLT: short (8 needed, 6 used)")).toBeInTheDocument();
    expect(within(list).getByText(/RIVET \(5\) went in but is neither in the MBOM nor an approved substitute/)).toBeInTheDocument();
    await user.click(within(check).getByRole("button", { name: "Raise a non-conformance" }));
    await waitFor(() => expect(mes.raiseConfigurationNc).toHaveBeenCalledWith("WO-000001", {}));
    expect(await screen.findByText(/NC-9 \(OPEN\)/)).toBeInTheDocument();
  });
});

describe("ProductionBoardPage: dispatch", () => {
  it("lists the dispatched operations by day, and opens the work order", async () => {
    mes.dispatch.mockResolvedValue({
      items: [
        { operation_id: 11, work_order: "WO-000001", work_order_name: "Late shafts", operation: "OP10", operation_name: "Turn", work_centre: "C1", start: "2031-03-15T05:00:00Z", planned_minutes: 70, resources: [{ code: "CNC-1" }, { code: "ASHA" }] },
        { operation_id: 12, work_order: "WO-000002", work_order_name: "Other", operation: "OP10", operation_name: "Turn", work_centre: "C1", start: "2031-03-16T05:00:00Z", planned_minutes: 60, resources: [] },
      ],
      total: 2,
    });
    const user = userEvent.setup();
    page("/production?view=dispatch");
    const first = await screen.findByRole("region", { name: "2031-03-15" });
    expect(within(first).getByText("1h 10m")).toBeInTheDocument();
    expect(within(first).getByText("CNC-1, ASHA")).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "2031-03-16" })).toBeInTheDocument();
    expect(mes.dispatch.mock.calls[0][0]).toMatch(/^\?from=.*&to=/);
    await user.click(screen.getByRole("button", { name: "Next 7 days" }));
    await waitFor(() => expect(mes.dispatch).toHaveBeenCalledTimes(2));
    await user.click(within(first).getByRole("button", { name: "WO-000001" }));
    expect(await screen.findByRole("heading", { name: "Late shafts" })).toBeInTheDocument();
  });

  it("shows what purchasing says about the material of each dispatched operation", async () => {
    mes.dispatch.mockResolvedValue({ items: [{ operation_id: 31, work_order: "WO-000007", work_order_name: "Gears", operation: "OP10", operation_name: "Cut", work_centre: "C1", start: new Date().toISOString(), end: new Date(Date.now() + 3600000).toISOString(), planned_minutes: 60, resources: [{ id: 1, code: "CNC-1" }] }], total: 1 });
    mes.planningMaterial.mockResolvedValue({ status: "short", purchasingAvailable: true, lines: [{ item: "NUT", status: "short", shortfall: 4, risks: ["nothing on order"], supply: [] }] });
    page("/production?view=dispatch");
    expect(await screen.findByText("Short: nothing on order")).toBeInTheDocument();
    expect(mes.planningMaterial).toHaveBeenCalledWith(31);
  });

  it("says so when nothing is dispatched", async () => {
    page("/production?view=dispatch");
    expect(await screen.findByText("No operation is scheduled in this range.")).toBeInTheDocument();
  });
});
