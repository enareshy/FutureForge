import React from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  mes: { dispatch: vi.fn(), resources: vi.fn(), scheduleQueue: vi.fn(), schedule: vi.fn(), unschedule: vi.fn(), planningMaterial: vi.fn(), planningProfiles: vi.fn(), planningRuns: vi.fn(), planningRun: vi.fn(), planningApply: vi.fn(), planningDiscard: vi.fn(), planningRunGet: vi.fn(), planningCompare: vi.fn(), planningSettings: vi.fn() },
}));

import { mes } from "../api.js";
import SchedulePage from "./SchedulePage.jsx";
import { toLocalInput } from "../schedule/model.js";

// jsdom has no PointerEvent: a mouse event with a pointer id is enough for the drag.
class FakePointerEvent extends MouseEvent {
  constructor(type, init = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 1;
  }
}
window.PointerEvent = FakePointerEvent;

const todayAt = (h, m = 0) => {
  const d = new Date();
  d.setHours(h, m, 0, 0);
  return d.toISOString();
};
const bar = (over = {}) => ({ operation_id: 11, work_order: "WO-000001", work_order_name: "Shafts", operation: "OP10", operation_name: "Turn", work_centre: "C1", start: todayAt(8), end: todayAt(10), planned_minutes: 120, quantity: 6, uom: "EA", status: "PENDING", resources: [{ id: 1, code: "CNC-1", type: "MACHINE" }, { id: 3, code: "ASHA", type: "OPERATOR" }], ...over });
const queueItem = (over = {}) => ({ operation_id: 21, work_order: "WO-000002", work_order_name: "Spares", operation: "OP10", operation_name: "Turn", sequence: 10, work_centre: "C1", planned_minutes: 45, quantity: 3, uom: "EA", due_date: "2099-01-01", default_resource_ids: [1], needs: [{ resource_type: "MACHINE", resource_id: 1, resource_code: "CNC-1", skill: null, quantity: 1 }], ...over });
const resources = [{ id: 1, code: "CNC-1", name: "CNC lathe", resource_type: "MACHINE", status: "ACTIVE" }, { id: 2, code: "CNC-2", name: "CNC mill", resource_type: "MACHINE", status: "ACTIVE" }, { id: 3, code: "ASHA", name: "Asha", resource_type: "OPERATOR", status: "ACTIVE" }];

beforeEach(() => {
  vi.clearAllMocks();
  mes.dispatch.mockResolvedValue({ items: [bar()], total: 1 });
  mes.resources.mockResolvedValue({ items: resources, total: 3 });
  mes.scheduleQueue.mockResolvedValue({ items: [queueItem()], total: 1 });
  mes.schedule.mockResolvedValue({ warnings: [] });
  mes.unschedule.mockResolvedValue({});
  mes.planningMaterial.mockResolvedValue({ status: "not_checked", lines: [] });
  mes.planningProfiles.mockResolvedValue({ items: [{ id: 1, name: "Due date, forward", rule: "EDD", direction: "FORWARD", mode: "KEEP", material: "WARN", horizonDays: 60 }] });
  mes.planningRuns.mockResolvedValue({ items: [] });
});

const chart = async () => screen.findByRole("region", { name: "Schedule" });

describe("SchedulePage: the chart", () => {
  it("shows a lane per resource, free ones too, and an operation in each lane it books", async () => {
    render(<SchedulePage />);
    const gantt = await chart();
    expect(within(gantt).getAllByRole("group").map((g) => g.getAttribute("aria-label"))).toEqual(["Lane CNC-1", "Lane CNC-2", "Lane ASHA"]);
    expect(within(within(gantt).getByRole("group", { name: "Lane CNC-1" })).getByRole("button", { name: "WO-000001 OP10" })).toBeInTheDocument();
    expect(within(within(gantt).getByRole("group", { name: "Lane ASHA" })).getByRole("button", { name: "WO-000001 OP10" })).toBeInTheDocument();
    expect(within(within(gantt).getByRole("group", { name: "Lane CNC-2" })).queryByRole("button")).not.toBeInTheDocument();
  });

  it("asks for the window it shows, and for the next one", async () => {
    const user = userEvent.setup();
    render(<SchedulePage />);
    await chart();
    const first = mes.dispatch.mock.calls[0][0];
    expect(first).toMatch(/^\?from=.*&to=/);
    await user.click(screen.getByRole("button", { name: "Week" }));
    await waitFor(() => expect(mes.dispatch).toHaveBeenCalledTimes(2));
    const [from, to] = mes.dispatch.mock.calls[1][0].replace("?from=", "").split("&to=");
    expect((Date.parse(to) - Date.parse(from)) / 86400000).toBeCloseTo(7, 0);
    await user.click(screen.getByRole("button", { name: "Later" }));
    await waitFor(() => expect(mes.dispatch).toHaveBeenCalledTimes(3));
  });

  it("limits the lanes to a kind of resource", async () => {
    const user = userEvent.setup();
    render(<SchedulePage />);
    await chart();
    await user.selectOptions(screen.getByLabelText("Show"), "OPERATOR");
    expect(within(screen.getByRole("region", { name: "Schedule" })).getAllByRole("group")).toHaveLength(1);
  });
});

describe("SchedulePage: moving", () => {
  it("opens the editor from a bar, with the start and booked resources, and moves it", async () => {
    const user = userEvent.setup();
    render(<SchedulePage />);
    const lane = within(await chart()).getByRole("group", { name: "Lane CNC-1" });
    await user.click(within(lane).getByRole("button", { name: "WO-000001 OP10" }));
    const editor = await screen.findByRole("region", { name: "Schedule WO-000001 OP10" });
    expect(within(editor).getByLabelText("Starts")).toHaveValue(toLocalInput(todayAt(8)));
    expect(within(editor).getByRole("checkbox", { name: /CNC-1/ })).toBeChecked();
    expect(within(editor).getByRole("checkbox", { name: /CNC-2/ })).not.toBeChecked();
    await user.click(within(editor).getByRole("checkbox", { name: /CNC-2/ }));
    await user.click(within(editor).getByRole("button", { name: "Move" }));
    expect(mes.schedule).toHaveBeenCalledTimes(1);
    const [wo, op, body] = mes.schedule.mock.calls[0];
    expect([wo, op]).toEqual(["WO-000001", "OP10"]);
    expect(body.resource_ids.sort()).toEqual([1, 2, 3]);
    expect(Date.parse(body.start)).toBe(Date.parse(todayAt(8)));
  });

  it("can unschedule it", async () => {
    const user = userEvent.setup();
    render(<SchedulePage />);
    const lane = within(await chart()).getByRole("group", { name: "Lane CNC-1" });
    await user.click(within(lane).getByRole("button", { name: "WO-000001 OP10" }));
    const editor = await screen.findByRole("region", { name: "Schedule WO-000001 OP10" });
    await user.click(within(editor).getByRole("button", { name: "Unschedule" }));
    expect(mes.unschedule).toHaveBeenCalledWith("WO-000001", "OP10");
  });

  it("will not move an operation that has started", async () => {
    mes.dispatch.mockResolvedValue({ items: [bar({ status: "IN_PROGRESS" })], total: 1 });
    const user = userEvent.setup();
    render(<SchedulePage />);
    const lane = within(await chart()).getByRole("group", { name: "Lane CNC-1" });
    await user.click(within(lane).getByRole("button", { name: "WO-000001 OP10" }));
    const editor = await screen.findByRole("region", { name: "Schedule WO-000001 OP10" });
    expect(within(editor).getByText(/can no longer be moved/)).toBeInTheDocument();
    expect(within(editor).queryByRole("button", { name: "Move" })).not.toBeInTheDocument();
  });

  it("moves a bar dragged sideways, snapped to the step, keeping its resources", async () => {
    render(<SchedulePage />);
    const lane = within(await chart()).getByRole("group", { name: "Lane CNC-1" });
    const el = within(lane).getByRole("button", { name: "WO-000001 OP10" });
    fireEvent.pointerDown(el, { clientX: 100, pointerId: 1 });
    fireEvent.pointerMove(el, { clientX: 196, pointerId: 1 }); // 96 px is an hour at 1.6 px a minute
    fireEvent.pointerUp(el, { clientX: 196, pointerId: 1 });
    await waitFor(() => expect(mes.schedule).toHaveBeenCalledTimes(1));
    const [wo, op, body] = mes.schedule.mock.calls[0];
    expect([wo, op]).toEqual(["WO-000001", "OP10"]);
    expect(Date.parse(body.start)).toBe(Date.parse(todayAt(9)));
    expect(body.resource_ids).toEqual([1, 3]);
    expect(body.end).toBeUndefined(); // the end is the server's to work out from the calendar
  });

  it("does not move a bar that has started, however it is dragged", async () => {
    mes.dispatch.mockResolvedValue({ items: [bar({ status: "IN_PROGRESS" })], total: 1 });
    render(<SchedulePage />);
    const lane = within(await chart()).getByRole("group", { name: "Lane CNC-1" });
    const el = within(lane).getByRole("button", { name: "WO-000001 OP10" });
    fireEvent.pointerDown(el, { clientX: 100, pointerId: 1 });
    fireEvent.pointerMove(el, { clientX: 200, pointerId: 1 });
    fireEvent.pointerUp(el, { clientX: 200, pointerId: 1 });
    expect(mes.schedule).not.toHaveBeenCalled();
  });

  it("says why a move was refused, and reloads so the bar is back where it was", async () => {
    mes.schedule.mockRejectedValue(Object.assign(new Error("A resource is already booked in that time; nothing was changed"), { status: 409, method: "POST", details: { conflicts: [{ resource_code: "CNC-1", work_order: "WO-000009", operation: "OP10", start: "2031-03-15T09:00:00Z", end: "2031-03-15T10:00:00Z" }] } }));
    render(<SchedulePage />);
    const lane = within(await chart()).getByRole("group", { name: "Lane CNC-1" });
    const el = within(lane).getByRole("button", { name: "WO-000001 OP10" });
    fireEvent.pointerDown(el, { clientX: 100, pointerId: 1 });
    fireEvent.pointerMove(el, { clientX: 196, pointerId: 1 });
    fireEvent.pointerUp(el, { clientX: 196, pointerId: 1 });
    expect(await screen.findByText(/CNC-1 is already booked by WO-000009 OP10/)).toBeInTheDocument();
    await waitFor(() => expect(mes.dispatch.mock.calls.length).toBeGreaterThan(1));
  });
});

describe("SchedulePage: the queue", () => {
  it("lists what is still to schedule and places one with its default resources", async () => {
    const user = userEvent.setup();
    render(<SchedulePage />);
    const queue = await screen.findByRole("region", { name: "To schedule" });
    expect(await within(queue).findByText("1 operation")).toBeInTheDocument();
    await user.click(within(queue).getByRole("button", { name: "Schedule WO-000002 OP10" }));
    const editor = await screen.findByRole("region", { name: "Schedule WO-000002 OP10" });
    expect(within(editor).getByText(/Needs: CNC-1/)).toBeInTheDocument();
    expect(within(editor).getByRole("checkbox", { name: /CNC-1/ })).toBeChecked();
    await user.click(within(editor).getByRole("button", { name: "Schedule" }));
    expect(mes.schedule).toHaveBeenCalledTimes(1);
    expect(mes.schedule.mock.calls[0][2].resource_ids).toEqual([1]);
    expect(typeof mes.schedule.mock.calls[0][2].start).toBe("string");
  });

  it("asks for a resource when none is chosen, and shows the server's warnings", async () => {
    mes.scheduleQueue.mockResolvedValue({ items: [queueItem({ default_resource_ids: [] })], total: 1 });
    mes.schedule.mockResolvedValue({ warnings: ["start_outside_shift", "overlaps_next_operation"] });
    const user = userEvent.setup();
    render(<SchedulePage />);
    const queue = await screen.findByRole("region", { name: "To schedule" });
    await user.click(await within(queue).findByRole("button", { name: "Schedule WO-000002 OP10" }));
    const editor = await screen.findByRole("region", { name: "Schedule WO-000002 OP10" });
    await user.click(within(editor).getByRole("button", { name: "Schedule" }));
    expect(within(editor).getByRole("alert")).toHaveTextContent(/at least one resource/);
    expect(mes.schedule).not.toHaveBeenCalled();
    await user.click(within(editor).getByRole("checkbox", { name: /CNC-2/ }));
    await user.click(within(editor).getByRole("button", { name: "Schedule" }));
    await waitFor(() => expect(mes.schedule).toHaveBeenCalledTimes(1));
  });

  it("says so when everything is scheduled", async () => {
    mes.scheduleQueue.mockResolvedValue({ items: [], total: 0 });
    render(<SchedulePage />);
    expect(await screen.findByText(/Everything is scheduled/)).toBeInTheDocument();
  });

describe("SchedulePage: automatic scheduling", () => {
  it("draws a run's proposed operations on the chart in their own style, and removes them when the run is applied", async () => {
    const user = userEvent.setup();
    const proposal = { placements: [{ operationId: 77, workOrder: "WO-000005", operation: "OP10", start: todayAt(11), end: todayAt(12), resourceIds: [2], reasons: [], late: false }], unplaced: [], workOrders: [], kpis: { ordersOnTime: 1, ordersLate: 0, totalLatenessMinutes: 0, maxLatenessMinutes: 0, moved: 0, utilisation: [] } };
    mes.planningRun.mockResolvedValue({ id: 8, name: "Run 8", status: "PROPOSED", kpis: proposal.kpis, proposal });
    mes.planningApply.mockResolvedValue({ status: "APPLIED", applied: ["WO-000005"], skipped: [] });
    render(<SchedulePage />);
    const gantt = await chart();
    await user.click(screen.getByRole("button", { name: "Auto schedule" }));
    await user.click(await screen.findByRole("button", { name: "Run" }));
    const lane = within(gantt).getByRole("group", { name: "Lane CNC-2" });
    const proposed = await within(lane).findByRole("button", { name: "WO-000005 OP10" });
    expect(proposed).toHaveClass("proposed");
    expect(proposed).not.toHaveClass("movable");
    const before = mes.dispatch.mock.calls.length;
    await user.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(within(lane).queryByRole("button", { name: "WO-000005 OP10" })).not.toBeInTheDocument());
    await waitFor(() => expect(mes.dispatch.mock.calls.length).toBeGreaterThan(before));
  });

  it("shows what purchasing says about each operation still to schedule", async () => {
    mes.planningMaterial.mockImplementation(async (id) => (id === 21 ? { status: "expected", availableBy: "2027-01-12", purchasingAvailable: true, lines: [{ item: "NUT", status: "expected", shortfall: 0, risks: [], supply: [{ ref: "PO-000123" }] }] } : { status: "not_checked", lines: [] }));
    render(<SchedulePage />);
    const table = await screen.findByRole("table", { name: "To schedule operations" });
    expect(await within(table).findByText("Expected 2027-01-12 (PO-000123)")).toBeInTheDocument();
    expect(mes.planningMaterial).toHaveBeenCalledWith(21);
  });
});
});
