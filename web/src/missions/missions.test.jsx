import React from "react";
import { MemoryRouter } from "react-router-dom";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({ personas: { missions: vi.fn() }, samplePanel: { status: vi.fn(), event: vi.fn(), reset: vi.fn() }, getToken: () => null }));
import { personas, samplePanel } from "../api.js";
import { DailyMissions } from "./DailyMissions.tsx";
import { SamplePanel } from "./SamplePanel.tsx";

const item = (key, title, over = {}) => ({ key, title, text: `${title} text`, to: `/${key}`, remaining: 3, cleared: 0, state: "open", progress: 0, points: 0, shared: true, ...over });
const data = (over = {}) => ({
  enabled: true, persona: { code: "buyer", name: "Buyer" }, points_today: 6,
  items: [item("requisitions_open", "Approve today's purchase requests", { remaining: 2, cleared: 2, progress: 0.5, points: 2 }), item("late_deliveries", "Chase late deliveries", { remaining: 0, cleared: 1, state: "cleared", progress: 1, points: 6 }), item("tasks_waiting", "Clear your tasks", { remaining: 0, state: "clear", progress: 1 })],
  board: { enabled: true, people: null, departments: [{ key: "buying", label: "Buying", points_today: 6, points_week: 20, missions_cleared: 1, missions_today: 3 }, { key: "receiving", label: "Receiving", points_today: 0, points_week: 4, missions_cleared: 0, missions_today: 3 }] },
  ...over,
});
const page = (ui) => render(<MemoryRouter>{ui}</MemoryRouter>);
beforeEach(() => { vi.clearAllMocks(); personas.missions.mockResolvedValue(data()); });

describe("today's missions", () => {
  it("shows three missions with what is left, what is done and the points; each opens its screen", async () => {
    page(<DailyMissions />);
    const first = await screen.findByText("Approve today's purchase requests");
    expect(screen.getByText("6 points today")).toBeInTheDocument();
    const card = first.closest("[data-mission]");
    expect(card).toHaveAttribute("href", "/requisitions_open");
    expect(within(card).getByText(/2 left/)).toBeInTheDocument();
    expect(within(card).getByRole("progressbar")).toHaveAttribute("aria-valuenow", "50");
    const done = screen.getByText("Chase late deliveries").closest("[data-mission]");
    expect(within(done).getByText("Done")).toBeInTheDocument();
    expect(within(done).getByText(/\+6 points/)).toBeInTheDocument();
    expect(within(screen.getByText("Clear your tasks").closest("[data-mission]")).getByText("All clear")).toBeInTheDocument();
  });

  it("shows the board by department and no people unless the customer chose to", async () => {
    page(<DailyMissions />);
    await screen.findByText("Team board");
    expect(screen.getByText("Buying").closest("[data-team]")).toHaveTextContent("6 today · 20 this week · 1 of 3 missions cleared");
    expect(document.querySelector("[data-people]")).toBeNull();
  });

  it("lists people only when the server sends them", async () => {
    personas.missions.mockResolvedValue(data({ board: { ...data().board, people: [{ name: "Asha Rao", department: "Buying", points: 7 }] } }));
    page(<DailyMissions />);
    expect(await screen.findByText(/Asha Rao · Buying · 7/)).toBeInTheDocument();
  });

  it("shows nothing when missions are switched off", async () => {
    personas.missions.mockResolvedValue(data({ enabled: false, items: [], board: null }));
    const { container } = page(<DailyMissions />);
    await waitFor(() => expect(personas.missions).toHaveBeenCalled());
    expect(container.querySelector("[data-missions]")).toBeNull();
  });
});

const status = (over = {}) => ({ allowed: true, code: "sample", counts: {}, start: {}, differences: [], at_start: true, reset: { state: "idle", lines: [], ok: true, missing: [] }, ...over });
describe("the sample panel", () => {
  beforeEach(() => { samplePanel.status.mockResolvedValue(status()); samplePanel.event.mockResolvedValue({ quote: "Q-000009", customer: "Riverbend" }); });

  it("says it is at the start, and fires an event with a plain answer", async () => {
    page(<SamplePanel />);
    expect(await screen.findByText(/Ready to present/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "New customer enquiry" }));
    await waitFor(() => expect(samplePanel.event).toHaveBeenCalledWith("new-enquiry"));
    expect(await screen.findByText(/quote: Q-000009/)).toBeInTheDocument();
  });

  it("lists what changed since the start and tells the presenter to reset", async () => {
    samplePanel.status.mockResolvedValue(status({ at_start: false, differences: [{ key: "quotes", label: "Quotes", start: 0, now: 2 }] }));
    page(<SamplePanel />);
    expect(await screen.findByText("Quotes: 0 at the start, 2 now")).toBeInTheDocument();
    expect(screen.getByText(/Reset before the next showing/)).toBeInTheDocument();
  });

  it("is not offered outside the sample company, and the reset says what is missing", async () => {
    samplePanel.status.mockResolvedValue({ allowed: false });
    const first = page(<SamplePanel />);
    expect(await screen.findByText(/only for the sample company/)).toBeInTheDocument();
    first.unmount();
    samplePanel.status.mockResolvedValue(status({ reset: { state: "idle", lines: [], ok: false, missing: ["SAMPLE_PASSWORD"] } }));
    page(<SamplePanel />);
    expect(await screen.findByText(/SAMPLE_PASSWORD/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reset to the start" })).toBeDisabled();
  });
});
