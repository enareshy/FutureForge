import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";

vi.mock("../api.js", () => ({ mes: { assignments: vi.fn(), assignOperator: vi.fn(), unassignOperator: vi.fn() } }));

import { mes } from "../api.js";
import AssignJobsPage from "./AssignJobsPage.jsx";

const board = (over = {}) => ({
  operators: [{ id: 11, code: "OP-ANITA", name: "Anita Rao", person: "Machine operator", jobs: 1 }, { id: 12, code: "OP-BEN", name: "Ben Ito", person: null, jobs: 0 }],
  jobs: [
    { operation_id: 1, work_order: "WO-000001", work_order_name: "PX-100 x 6", operation: "OP10", name: "Turn", work_centre: "Machining", machines: "CNC-1", due_date: "2027-01-14", planned_start: "2027-01-05T08:00:00Z", planned_minutes: 90, operator: null },
    { operation_id: 2, work_order: "WO-000002", work_order_name: "PX-200 x 2", operation: "OP20", name: "Paint", work_centre: "Paint", machines: "", due_date: null, planned_start: null, planned_minutes: 30, operator: { id: 11, code: "OP-ANITA", name: "Anita Rao" } },
  ],
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  mes.assignments.mockResolvedValue(board());
  mes.assignOperator.mockResolvedValue({});
  mes.unassignOperator.mockResolvedValue({});
});

const open = () => render(<MemoryRouter><AssignJobsPage /></MemoryRouter>);
const rowOf = async (text) => (await screen.findByText(text)).closest("tr");

describe("assign jobs", () => {
  it("lists the open jobs with their operator and each operator's job count", async () => {
    open();
    const first = await rowOf("WO-000001 · OP10 Turn");
    expect(within(first).getByText("Machining · CNC-1")).toBeInTheDocument();
    expect(within(first).getByLabelText("Operator for WO-000001 OP10")).toHaveValue("");
    expect(within(await rowOf("WO-000002 · OP20 Paint")).getByLabelText("Operator for WO-000002 OP20")).toHaveValue("11");
    const people = screen.getByRole("region", { name: "Operators" });
    expect(within(people).getByText("Anita Rao")).toBeInTheDocument();
    expect(within(people).getByText("1 job")).toBeInTheDocument();
    expect(within(people).getByText("No jobs")).toBeInTheDocument();
  });

  it("assigns a job to the chosen operator and reloads", async () => {
    const user = userEvent.setup();
    open();
    const row = await rowOf("WO-000001 · OP10 Turn");
    await user.selectOptions(within(row).getByLabelText("Operator for WO-000001 OP10"), "12");
    await waitFor(() => expect(mes.assignOperator).toHaveBeenCalledWith("WO-000001", "OP10", 12));
    expect(await screen.findByRole("status")).toHaveTextContent("WO-000001 OP10 is Ben Ito's");
    await waitFor(() => expect(mes.assignments).toHaveBeenCalledTimes(2));
  });

  it("takes the operator off a job", async () => {
    const user = userEvent.setup();
    open();
    const row = await rowOf("WO-000002 · OP20 Paint");
    await user.click(within(row).getByRole("button", { name: "Take off" }));
    await waitFor(() => expect(mes.unassignOperator).toHaveBeenCalledWith("WO-000002", "OP20"));
  });

  it("says why an assignment was refused and keeps the job as it was", async () => {
    mes.assignOperator.mockRejectedValue(new Error("Ben Ito is already booked then (WO-000009 OP10); nothing was changed"));
    const user = userEvent.setup();
    open();
    const row = await rowOf("WO-000001 · OP10 Turn");
    await user.selectOptions(within(row).getByLabelText("Operator for WO-000001 OP10"), "12");
    expect(await screen.findByRole("alert")).toHaveTextContent("already booked then (WO-000009 OP10)");
    expect(within(row).getByLabelText("Operator for WO-000001 OP10")).toHaveValue("");
  });

  it("shows only the jobs without an operator, and finds a work order", async () => {
    const user = userEvent.setup();
    open();
    await screen.findByText("WO-000001 · OP10 Turn");
    await user.click(screen.getByRole("checkbox", { name: "Only jobs without an operator" }));
    expect(screen.queryByText("WO-000002 · OP20 Paint")).toBeNull();
    await user.click(screen.getByRole("checkbox", { name: "Only jobs without an operator" }));
    await user.type(screen.getByLabelText("Find a job"), "000002");
    expect(screen.queryByText("WO-000001 · OP10 Turn")).toBeNull();
    expect(screen.getByText("WO-000002 · OP20 Paint")).toBeInTheDocument();
  });

  it("says what to do when there are no open jobs or no operators", async () => {
    mes.assignments.mockResolvedValue(board({ jobs: [], operators: [] }));
    open();
    expect(await screen.findByText("No open jobs: release a work order to get jobs to assign.")).toBeInTheDocument();
    expect(screen.getByText("No operators yet: add people as operators under Resources.")).toBeInTheDocument();
  });
});
