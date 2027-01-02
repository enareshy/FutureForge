// D16: the factory as home. Selecting a place (click or keyboard) opens its card with the helper's sentence and the right main button; the flat map shows the
// same places and quest counts; the quest marks stop bobbing under reduced motion; with no layout the places are a list, and an administrator is offered
// "Draw your factory".
import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// the stylesheet itself (the test runner does not load CSS): the quest marks' animation and its reduced-motion rule
const css = readFileSync(resolve(process.cwd(), "web/src/game/game.css"), "utf8");

vi.mock("../live/useLive.ts", () => ({ useLive: () => {} }));
vi.mock("../api.js", () => ({
  places: { list: vi.fn() },
  layouts: { published: vi.fn() },
  myWork: { perform: vi.fn() },
  quests: { list: vi.fn(() => Promise.resolve({ items: [], sources: {}, done_today: 0 })), snooze: vi.fn() },
  personas: { game: vi.fn(() => Promise.resolve({ enabled: true, levels: true, level: { level: 3, name: "Planner level 3", points_total: 300, floor: 250, next: 500, share: 0.2 }, rewards: [], points_week: 30 })) },
}));
vi.mock("../aiApi.js", () => ({ ai: { agentApprovals: vi.fn(() => Promise.resolve({ items: [] })) } }));
import { places as placesApi, layouts } from "../api.js";
import { HomeWorld } from "./HomeWorld.tsx";
import { mainTarget } from "./PlaceCard.tsx";

const place = (key, name, extra = {}) => ({
  key, name, restricted: false, outline: null, outline_from: null, light: "ok", light_word: "All good", why: "Nothing is waiting.", quest_count: 0, top_quest: null,
  helper: { name: "Helper", color: "#4F8CFF" }, route: "/", say: "Nothing is waiting.", ...extra,
});
const buying = place("buying", "Buying gate", {
  outline: { x0: 2, y0: 2, x1: 20, y1: 12 }, outline_from: "area", light: "alert", light_word: "Needs action", quest_count: 2, route: "/procurement/orders",
  helper: { name: "Nova", color: "#22D3EE" }, say: "Work order WO-1 will finish 2 days late. Customer order SO-9.",
  top_quest: { key: "plan_alert:7", kind: "event", title: "Work order WO-1 will finish 2 days late", impact: "Customer order SO-9", actions: [{ id: "see_fix", label: "See the fix", method: "GET", path: "/planning/previews?focus=31" }, { id: "dismiss", label: "Dismiss", method: "POST", path: "/api/advanced-planning/alerts/7/dismiss", body: {}, confirm: true }], source: { module: "advanced-planning", type: "plan_alert", id: 7, link: "/planning/alerts" }, reward: 5, thread_ref: null },
});
const stores = place("stores", "Stores", { outline: { x0: 24, y0: 2, x1: 40, y1: 12 }, outline_from: "derived", helper: { name: "Sage", color: "#A3E635" }, route: "/stock" });
const sales = place("sales", "Sales office", { helper: { name: "Echo", color: "#F472B6" }, route: "/quotes" });
const feed = (over = {}) => ({ site: { id: 1, code: "S1", name: "Plant", published: true }, layout: { id: 3, version: 1, floor: { w: 60, d: 40 } }, places: [buying, stores, sales], team_goal: { on_time: { value: 91, target: 95 } }, points_today: 12, view: "auto", ...over });

const renderHome = (props = {}) => render(<MemoryRouter><HomeWorld me={{ display_name: "Priya Planner" }} persona={{ code: "planner", name: "Planner" }} brand={{ name: "Acme Works", logo_url: "", accent_color: "" }} forceView="flat" {...props} /></MemoryRouter>);

beforeEach(() => {
  vi.clearAllMocks();
  window.innerWidth = 1366;
  placesApi.list.mockResolvedValue(feed());
  layouts.published.mockResolvedValue({ layout: { floor: { w: 60, d: 40 }, objects: [] } });
});

describe("the factory home", () => {
  it("has the brand, the person and the team goal in the top bar", async () => {
    renderHome();
    const hud = await screen.findByText("Acme Works");
    expect(hud.closest("[data-hud]")).toHaveTextContent("Priya Planner");
    expect(document.querySelector("[data-team-goal]")).toHaveTextContent("91% on time");
    expect(await screen.findByText("Planner level 3")).toBeInTheDocument(); // D21: the person's own level, in the top bar
    expect(document.querySelector("[data-points-today]")).toHaveTextContent("+12");
  });

  it("selecting a place opens its card with the helper's sentence and the event as the main action", async () => {
    renderHome();
    // the places are listed until the floor is drawn; choose one on the drawn floor (a list entry goes when its place is drawn)
    await screen.findByRole("group", { name: "Your factory, seen from above" });
    await userEvent.click(await screen.findByRole("button", { name: /Buying gate: Needs action, 2 quests/ }));
    const card = document.querySelector('[data-place-card="buying"]');
    expect(card).toHaveTextContent("Nova says");
    expect(card).toHaveTextContent("“Work order WO-1 will finish 2 days late. Customer order SO-9.”");
    expect(within(card).getByRole("link", { name: "Play this event" })).toHaveAttribute("href", "/events/7");
    expect(within(card).getByRole("link", { name: "Show the details" })).toHaveAttribute("href", "/procurement/orders");
    expect(card).toHaveTextContent("Helpers suggest; nothing changes until you say yes. Every move is saved in the digital thread.");
  });

  it("places can be chosen with the keyboard", async () => {
    renderHome();
    await screen.findByRole("group", { name: "Your factory, seen from above" });
    const stores = await screen.findByRole("button", { name: /Stores: All good/ });
    stores.focus();
    await userEvent.keyboard("{Enter}");
    expect(document.querySelector('[data-place-card="stores"]')).toBeInTheDocument();
    expect(within(document.querySelector('[data-place-card="stores"]')).getByRole("link", { name: "Open Stores" })).toHaveAttribute("href", "/stock");
  });

  it("the flat map shows the same places and quest counts, and lists the places that are off the map", async () => {
    renderHome();
    await screen.findByTestId("place-map");
    expect(document.querySelector('[data-quest-mark="buying"]')).toHaveTextContent("2");
    expect(screen.getByRole("list", { name: "Other places" })).toHaveTextContent("Sales office");
  });

  it("quest marks stop bobbing when the device asks for reduced motion", () => {
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\) \{[^}]*\.game-quest-mark[^}]*animation: none/);
  });

  it("with no layout yet, the places are a list and an administrator may draw the factory", async () => {
    placesApi.list.mockResolvedValue(feed({ site: { id: 1, code: "S1", name: "Plant", published: false }, layout: null, places: [{ ...buying, outline: null }, stores && { ...stores, outline: null }, sales] }));
    renderHome({ isAdmin: true });
    expect(await screen.findByRole("heading", { name: "Your factory is not drawn yet" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Draw your factory" })).toHaveAttribute("href", "/factory?mode=edit");
    expect(screen.getByRole("button", { name: /Sales office/ })).toBeInTheDocument();
  });

  it("the main button of a place without quests opens the place", () => {
    expect(mainTarget(sales)).toEqual({ label: "Open Sales office", to: "/quotes" });
  });
});
