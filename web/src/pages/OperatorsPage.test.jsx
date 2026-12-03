import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({ mes: { operatorUtilization: vi.fn() } }));

import { mes } from "../api.js";
import OperatorsPage, { periodQuery } from "./OperatorsPage.jsx";

const operator = (over = {}) => ({
  operator: { resource: "OP-ASHA", name: "Asha" }, availability: "WORKING", utilization_percent: 62.5, qualified_machines: ["CNC-1", "LASER-1"], current: { work_order: "WO-000007", operation: "OP20" },
  setup: "0h 40m", run: "3h 10m", idle: "1h 50m", ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  mes.operatorUtilization.mockResolvedValue({ operators: [operator(), operator({ operator: { resource: "OP-BOB", name: "Bob" }, availability: "AVAILABLE", utilization_percent: 0, qualified_machines: [], current: null, idle: null })], note: "Run time excludes pauses." });
});

describe("OperatorsPage", () => {
  it("builds the period query up to now", () => {
    const q = new URLSearchParams(periodQuery(7, new Date("2031-03-15T12:00:00Z")));
    expect([q.get("from"), q.get("to")]).toEqual(["2031-03-08T12:00:00.000Z", "2031-03-15T12:00:00.000Z"]);
  });

  it("shows availability, utilization, qualified machines, what each is doing and their times", async () => {
    render(<OperatorsPage />);
    const table = await screen.findByRole("table", { name: "Operators" });
    const asha = within(table).getByText("Asha").closest("tr");
    expect(within(asha).getByText("Working")).toBeInTheDocument();
    expect(within(asha).getByText("62.5%")).toBeInTheDocument();
    expect(within(asha).getByText("CNC-1, LASER-1")).toBeInTheDocument();
    expect(within(asha).getByText("WO-000007 OP20")).toBeInTheDocument();
    expect(within(asha).getByText("3h 10m")).toBeInTheDocument();
    const bob = within(table).getByText("Bob").closest("tr");
    expect(within(bob).getByText("0%")).toBeInTheDocument(); // no activity is 0%, not an error
    expect(within(bob).getByText("none listed")).toBeInTheDocument();
    expect(within(bob).getByText("idle")).toBeInTheDocument();
    expect(screen.getByText("Run time excludes pauses.")).toBeInTheDocument();
  });

  it("asks again when the period changes", async () => {
    const user = userEvent.setup();
    render(<OperatorsPage />);
    await screen.findByRole("table", { name: "Operators" });
    await user.selectOptions(screen.getByLabelText("Period"), "30");
    await waitFor(() => expect(mes.operatorUtilization).toHaveBeenCalledTimes(2));
    const [from, to] = [...new URLSearchParams(mes.operatorUtilization.mock.calls[1][0]).values()];
    expect((Date.parse(to) - Date.parse(from)) / 86_400_000).toBe(30);
  });

  it("says so when there are no operators", async () => {
    mes.operatorUtilization.mockResolvedValue({ operators: [] });
    render(<OperatorsPage />);
    expect(await screen.findByText("No operators")).toBeInTheDocument();
  });
});
