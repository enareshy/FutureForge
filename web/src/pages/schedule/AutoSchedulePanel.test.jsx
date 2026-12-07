import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../api.js", () => ({ mes: { planningProfiles: vi.fn(), planningRun: vi.fn(), planningRuns: vi.fn(), planningRunGet: vi.fn(), planningApply: vi.fn(), planningDiscard: vi.fn(), planningCompare: vi.fn(), planningSettings: vi.fn(), changeovers: vi.fn(async () => ({ items: [] })), saveChangeover: vi.fn(), deleteChangeover: vi.fn(), savePlanningProfile: vi.fn(), deletePlanningProfile: vi.fn(), savePlanningSettings: vi.fn() } }));
import { mes } from "../../api.js";
import AutoSchedulePanel from "./AutoSchedulePanel.jsx";

const kpis = { ordersOnTime: 1, ordersLate: 1, totalLatenessMinutes: 90, maxLatenessMinutes: 90, moved: 2, utilisation: [{ resource: "CNC-1", percent: 64.5 }] };
const proposal = {
  placements: [{ operationId: 11, workOrder: "WO-000001", operation: "OP10", start: "2027-03-15T08:00:00Z", end: "2027-03-15T09:00:00Z", resourceIds: [1], reasons: ["waited for MACHINE CNC-1 until 08:00"], late: false },
    { operationId: 12, workOrder: "WO-000002", operation: "OP10", start: "2027-03-15T09:00:00Z", end: "2027-03-15T11:00:00Z", resourceIds: [1], reasons: ["material NUT: expected 2027-03-16 on PO-000123"], late: true }],
  unplaced: [{ operationId: 13, workOrder: "WO-000003", operation: "OP10", reason: "no eligible machine resource" }],
  workOrders: [{ number: "WO-000002", plannedEnd: "2027-03-15T11:00:00Z", dueDate: "2027-03-15T09:30:00Z", latenessMinutes: 90 }], kpis,
};
const run = { id: 5, name: "Due date, forward 2027", status: "PROPOSED", kpis, proposal };
const profiles = [{ id: 1, name: "Due date, forward", rule: "EDD", direction: "FORWARD", mode: "KEEP", material: "WARN", horizonDays: 60 }];

beforeEach(() => {
  vi.clearAllMocks();
  mes.planningProfiles.mockResolvedValue({ items: profiles });
  mes.planningRuns.mockResolvedValue({ items: [{ id: 5, name: run.name, status: "PROPOSED", kpis }, { id: 4, name: "Earlier", status: "APPLIED", kpis: { ordersLate: 0, totalLatenessMinutes: 0 } }] });
  mes.planningRun.mockResolvedValue(run);
  mes.planningApply.mockResolvedValue({ status: "APPLIED", applied: ["WO-000001", "WO-000002"], skipped: [{ workOrder: "WO-000009", reason: "The work order's operations changed since the run was made" }] });
  mes.planningDiscard.mockResolvedValue({ ...run, status: "DISCARDED" });
  mes.planningCompare.mockResolvedValue({ runs: [{ id: 5, name: run.name, kpis }, { id: 4, name: "Earlier", kpis: { ordersOnTime: 2, ordersLate: 0, totalLatenessMinutes: 0, maxLatenessMinutes: 0 } }] });
  mes.planningSettings.mockResolvedValue({ no_date_buffer_days: 3, count_requisitions: false });
});

describe("AutoSchedulePanel", () => {
  it("runs a profile and shows the KPIs, what could not be placed, what is late and why each operation is where it is, changing nothing", async () => {
    const onProposal = vi.fn();
    render(<AutoSchedulePanel onProposal={onProposal} onApplied={vi.fn()} />);
    await userEvent.click(await screen.findByRole("button", { name: "Run" }));
    await waitFor(() => expect(mes.planningRun).toHaveBeenCalledWith({ profileId: 1, scope: {} }));
    expect(await screen.findByText(/On time: 1\. Late: 1\. Total lateness: 90 min\. Longest: 90 min\. Operations moved: 2\./)).toBeInTheDocument();
    expect(screen.getByText("WO-000003 OP10: no eligible machine resource")).toBeInTheDocument();
    expect(screen.getByText(/WO-000002: 90 min late/)).toBeInTheDocument();
    expect(screen.getByText(/Utilisation: CNC-1 64.5%/)).toBeInTheDocument();
    expect(within(screen.getByRole("table", { name: "Proposed schedule" })).getByText("waited for MACHINE CNC-1 until 08:00")).toBeInTheDocument();
    expect(onProposal).toHaveBeenLastCalledWith(proposal);
    expect(mes.planningApply).not.toHaveBeenCalled();
  });

  it("applies the run, says what was skipped, and tells the page to refresh", async () => {
    const onApplied = vi.fn();
    const onProposal = vi.fn();
    render(<AutoSchedulePanel onProposal={onProposal} onApplied={onApplied} />);
    await userEvent.click(await screen.findByRole("button", { name: "Run" }));
    await userEvent.click(await screen.findByRole("button", { name: "Apply" }));
    await waitFor(() => expect(mes.planningApply).toHaveBeenCalledWith(5));
    expect(await screen.findByText(/Applied to 2 work orders; skipped WO-000009 \(The work order's operations changed since the run was made\)/)).toBeInTheDocument();
    expect(onApplied).toHaveBeenCalled();
    expect(onProposal).toHaveBeenLastCalledWith(null);
  });

  it("says to run again when the run is stale", async () => {
    mes.planningApply.mockRejectedValue(new Error("The bookings changed since this run was made; run it again"));
    render(<AutoSchedulePanel onProposal={vi.fn()} onApplied={vi.fn()} />);
    await userEvent.click(await screen.findByRole("button", { name: "Run" }));
    await userEvent.click(await screen.findByRole("button", { name: "Apply" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/run it again/);
  });

  it("discards a run, and a chosen rule replaces the profile's", async () => {
    render(<AutoSchedulePanel onProposal={vi.fn()} onApplied={vi.fn()} />);
    await userEvent.selectOptions(await screen.findByLabelText("Rule"), "LPT");
    await userEvent.type(screen.getByLabelText("Work orders (optional, comma separated)"), "WO-000001, WO-000002");
    await userEvent.click(screen.getByRole("button", { name: "Run" }));
    await waitFor(() => expect(mes.planningRun).toHaveBeenCalledWith({ profile: { name: "Due date, forward", rule: "LPT", direction: "FORWARD", mode: "KEEP", material: "WARN", horizon_days: 60 }, scope: { workOrders: ["WO-000001", "WO-000002"] } }));
    await userEvent.click(await screen.findByRole("button", { name: "Discard" }));
    await waitFor(() => expect(mes.planningDiscard).toHaveBeenCalledWith(5));
    expect(await screen.findByText("Run discarded.")).toBeInTheDocument();
  });

  it("compares two selected runs side by side", async () => {
    render(<AutoSchedulePanel onProposal={vi.fn()} onApplied={vi.fn()} />);
    const compare = await screen.findByRole("button", { name: "Compare selected runs" });
    expect(compare).toBeDisabled();
    await userEvent.click(await screen.findByLabelText(`Select ${run.name}`));
    await userEvent.click(screen.getByLabelText("Select Earlier"));
    await userEvent.click(compare);
    await waitFor(() => expect(mes.planningCompare).toHaveBeenCalledWith([5, 4]));
    const table = await screen.findByRole("table", { name: "Comparison" });
    expect(within(table).getByText("Earlier")).toBeInTheDocument();
    expect(within(table).getAllByText("0 min").length).toBeGreaterThan(0);
  });

  it("shows the profiles and settings editor on request", async () => {
    render(<AutoSchedulePanel onProposal={vi.fn()} onApplied={vi.fn()} />);
    await userEvent.click(await screen.findByRole("button", { name: "Profiles and settings" }));
    expect(await screen.findByRole("region", { name: "Planning settings" })).toBeInTheDocument();
  });
});
