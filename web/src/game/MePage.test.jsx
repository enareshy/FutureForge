// D21 on the web: the Me page shows the person's own level and XP, points this week and the last rewards (each a link to its record); Game features hides
// them on this person's screens; with the game off for the company there are no numbers; the team board lists departments with the on-time bonus.
import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";

vi.mock("../api.js", () => ({ personas: { game: vi.fn(), missions: vi.fn() } }));
vi.mock("../missions/DailyMissions.tsx", () => ({ DailyMissions: () => <p>Missions</p> }));
import { personas } from "../api.js";
import { MePage, TeamPage } from "./MePage.tsx";

const game = { enabled: true, levels: true, role: "Planner", level: { level: 3, name: "Planner level 3", points_total: 300, floor: 250, next: 500, share: 0.2 }, points_week: 42, rewards: [{ kind: "event_cleared", points: 5, source_type: "plan_alert", source_id: "7", team: true, link: "/events/7" }, { kind: "decision", points: 1, source_type: "proc_requisition", source_id: "PR-4", team: false, link: "/procurement/requisitions" }] };

beforeEach(() => { vi.clearAllMocks(); window.localStorage.clear(); });

describe("Me", () => {
  it("shows the person's own level, XP, points this week and the last rewards with their records", async () => {
    personas.game.mockResolvedValue(game);
    render(<MemoryRouter><MePage /></MemoryRouter>);
    expect(await screen.findByText("Planner level 3")).toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: /Planner level 3: 300 XP/ })).toHaveAttribute("aria-valuenow", "20");
    expect(document.querySelector("[data-points-week]")).toHaveTextContent("42");
    expect(screen.getByRole("link", { name: "7" })).toHaveAttribute("href", "/events/7");
    expect(screen.getByText(/An event cleared \(your team\)/)).toBeInTheDocument();
  });

  it("Game features hides points and levels on this person's screens", async () => {
    personas.game.mockResolvedValue(game);
    render(<MemoryRouter><MePage /></MemoryRouter>);
    await userEvent.click(await screen.findByLabelText(/Game features/));
    expect(screen.queryByText("Planner level 3")).toBeNull();
    expect(window.localStorage.getItem("ff.game.hidden")).toBe("1");
  });

  it("with the game off for the company there are no numbers", async () => {
    personas.game.mockResolvedValue({ enabled: false, levels: false, level: null, rewards: [], points_week: null });
    render(<MemoryRouter><MePage /></MemoryRouter>);
    expect(await screen.findByText("Points and levels are switched off for your company.")).toBeInTheDocument();
    expect(document.querySelector("[data-points-week]")).toBeNull();
  });

  it("the team board lists departments with the on-time bonus, and has a wall-screen view", async () => {
    personas.missions.mockResolvedValue({ board: { enabled: true, people: null, departments: [{ key: "planning", label: "Planning workbench", points_today: 6, points_week: 20, missions_cleared: 1, missions_today: 3, on_time_bonus: 10 }] } });
    render(<MemoryRouter initialEntries={["/team?tv=1"]}><TeamPage /></MemoryRouter>);
    expect(await screen.findByText(/on-time bonus 10/)).toBeInTheDocument();
    expect(document.querySelector('[data-team-page="tv"]')).toBeInTheDocument();
  });
});
