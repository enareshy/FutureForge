import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({ mes: { analytics: vi.fn() } }));

import { mes } from "../api.js";
import AnalyticsPage from "./AnalyticsPage.jsx";

const figures = (over = {}) => ({ executions: 2, accepted: 12, rejected: 2, yield: 0.8571, elapsed_minutes: 130, run_minutes: 100, pause_minutes: 30, downtime_minutes: 20, ideal_minutes: 70, availability: 0.8333, performance: 0.7, quality: 0.8571, oee: 0.5, ...over });
const answer = (over = {}) => ({
  group_by: "day",
  truncated: false,
  totals: figures(),
  groups: [{ key: "2031-03-13", ...figures({ executions: 1, oee: 0.6667 }) }, { key: "2031-03-14", ...figures({ executions: 1, oee: 0.4444 }) }],
  downtime: [{ kind: "WAITING_MATERIAL", minutes: 20, count: 1 }],
  scrap: [{ reason: "burr", quantity: 2, count: 1 }],
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  mes.analytics.mockResolvedValue(answer());
});

describe("AnalyticsPage", () => {
  it("shows the totals in words, the weakest part, the groups, downtime and scrap", async () => {
    render(<AnalyticsPage />);
    const tiles = await screen.findByLabelText("Totals");
    expect(within(tiles).getByText("50%")).toBeInTheDocument();
    expect(within(tiles).getByText("low")).toBeInTheDocument();
    expect(screen.getByText(/Biggest loss/)).toHaveTextContent("performance");
    const table = screen.getByRole("table", { name: "By group" });
    expect(within(table).getByText("2031-03-13")).toBeInTheDocument();
    expect(within(table).getByText(/66\.7%/)).toBeInTheDocument();
    const downtime = screen.getByRole("region", { name: "Downtime by reason" });
    expect(within(downtime).getByText("Waiting for material")).toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "Scrap by reason" })).getByText("burr")).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "OEE by day" })).toBeInTheDocument();
  });

  it("asks the server again when the grouping or a filter changes", async () => {
    const user = userEvent.setup();
    render(<AnalyticsPage />);
    await screen.findByLabelText("Totals");
    expect(new URLSearchParams(mes.analytics.mock.calls[0][0]).get("group_by")).toBe("day");
    await user.selectOptions(screen.getByLabelText("Group by"), "machine");
    await waitFor(() => expect(new URLSearchParams(mes.analytics.mock.calls.at(-1)[0]).get("group_by")).toBe("machine"));
    await user.type(screen.getByLabelText("Work order"), "WO-1");
    await waitFor(() => expect(new URLSearchParams(mes.analytics.mock.calls.at(-1)[0]).get("work_order")).toBe("WO-1"));
  });

  it("says so when nothing ended in the period, and when the answer was cut", async () => {
    mes.analytics.mockResolvedValue(answer({ totals: figures({ executions: 0, oee: null }), groups: [], downtime: [], scrap: [] }));
    const { unmount } = render(<AnalyticsPage />);
    expect(await screen.findByText("Nothing ended in this period")).toBeInTheDocument();
    unmount();
    mes.analytics.mockResolvedValue(answer({ truncated: true }));
    render(<AnalyticsPage />);
    expect(await screen.findByText(/only the first 20,000/)).toBeInTheDocument();
  });

  it("shows a dash for a figure that could not be worked out", async () => {
    mes.analytics.mockResolvedValue(answer({ totals: figures({ oee: null, performance: null }) }));
    render(<AnalyticsPage />);
    const tiles = await screen.findByLabelText("Totals");
    expect(within(tiles).getByText("no data")).toBeInTheDocument();
    expect(within(tiles).getAllByText("–").length).toBeGreaterThanOrEqual(2);
  });
});
