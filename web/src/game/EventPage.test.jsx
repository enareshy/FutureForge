// D18: the event page. The stepper moves and keeps the chosen move; Play 30 days forward asks the server and the rings fill from the runs; Show the numbers
// shows the table; the ring's animation stops under reduced motion; a person who may not commit is offered to send the move to the planning head.
import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("../api.js", () => ({ gameEvents: { get: vi.fn(), play: vi.fn(), go: vi.fn() } }));
import { gameEvents } from "../api.js";
import { EventPage } from "./EventPage.tsx";

const css = readFileSync(resolve(process.cwd(), "web/src/game/game.css"), "utf8");
const move = (id, name, chance, extra = {}) => ({ preview_id: id, name, line: name, status: "Preview", ready: true, chance, chance_from: "scorecard", orders_late: 1, extra_cost: 300, currency: "EUR", must_agree: ["Hari commits the plan"], tags: [], simulated: null, ...extra });
const event = (over = {}) => ({
  id: 7, status: "open", name: "Supplier storm", title: "Event: Supplier storm", goal: "Keep 2 customer orders on time", due_at: null, reward: 5, place: "buying",
  helper: { name: "Nova", color: "#22D3EE", place_name: "Buying gate" },
  story: { says: "A supplier changed a delivery date.", title: "CAST-IMP will arrive too late", facts: [{ key: "late", label: "What is late", value: "CAST-IMP: 21 days late (PO-000001)", link: "/procurement/orders?order=PO-000001" }] },
  hits: [{ kind: "customer_order", ref: "DM-1", customer: "Acme", quantity: 6, due: "2026-12-31", days_late: 21, link: "/orders/DM-1" }],
  moves: [move(31, "The ready fix", 0.9, { tags: ["Suggested"] }), move(32, "Overtime", 0.8)],
  pick: { preview_id: 31, reason: "The ready fix keeps 90% of the orders on time." },
  simulation: { configured: true, seed: 1, runs: 100, state: null, message: "", run_id: null },
  may_commit: true, plan_owners: [{ id: 5, name: "Hari" }],
  ...over,
});
const renderEvent = () => render(<MemoryRouter initialEntries={["/events/7"]}><Routes><Route path="/events/:alertId" element={<EventPage />} /></Routes></MemoryRouter>);

beforeEach(() => { vi.clearAllMocks(); window.innerWidth = 1366; gameEvents.get.mockResolvedValue(event()); });

describe("the event page", () => {
  it("tells the story first, then what it hits, then the moves, keeping the helper's pick chosen", async () => {
    renderEvent();
    expect(await screen.findByRole("heading", { name: "Event: Supplier storm" })).toBeInTheDocument();
    expect(screen.getByText("“A supplier changed a delivery date.”")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "CAST-IMP: 21 days late (PO-000001)" })).toHaveAttribute("href", "/procurement/orders?order=PO-000001");
    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByRole("link", { name: "DM-1" })).toHaveAttribute("href", "/orders/DM-1");
    expect(screen.getByText("21 days late without a fix")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByRole("button", { name: "Chosen" })).toHaveAttribute("data-choose", "31");
    await userEvent.click(screen.getByRole("button", { name: "Choose this move" }));
    expect(screen.getByRole("button", { name: "Chosen" })).toHaveAttribute("data-choose", "32");
    await userEvent.click(screen.getByRole("button", { name: /^Step 1:/ }));
    await userEvent.click(screen.getByRole("button", { name: /^Step 3:/ }));
    expect(screen.getByRole("button", { name: "Chosen" })).toHaveAttribute("data-choose", "32"); // kept while moving between steps
  });

  it("Play 30 days forward asks the server, and the rings fill from the runs", async () => {
    gameEvents.play.mockResolvedValue({ run_id: 1, state: "running" });
    renderEvent();
    await screen.findByRole("heading", { name: "Event: Supplier storm" });
    await userEvent.click(screen.getByRole("button", { name: /^Step 3:/ }));
    expect(document.querySelector('[data-move="31"] [data-chance]')).toHaveAttribute("data-chance", "90");
    gameEvents.get.mockResolvedValue(event({ moves: [move(31, "The ready fix", 0.93, { chance_from: "simulation", simulated: { runs: 100, on_time_runs: 93 } }), move(32, "Overtime", 0.6, { chance_from: "simulation", simulated: { runs: 100, on_time_runs: 60 } })], simulation: { configured: true, seed: 1, runs: 100, state: "done", message: "", run_id: 1 } }));
    await userEvent.click(screen.getByRole("button", { name: "Play 30 days forward" }));
    expect(gameEvents.play).toHaveBeenCalledWith(7);
    await waitFor(() => expect(document.querySelector('[data-move="31"] [data-chance]')).toHaveAttribute("data-chance", "93"));
    expect(screen.getByText("93 of 100 simulated runs had every order on time.")).toBeInTheDocument();
  });

  it("Show the numbers shows the comparison table", async () => {
    renderEvent();
    await screen.findByRole("heading", { name: "Event: Supplier storm" });
    await userEvent.click(screen.getByRole("button", { name: /^Step 3:/ }));
    await userEvent.click(screen.getByRole("button", { name: "Show the numbers" }));
    const table = document.querySelector("[data-numbers] table");
    expect(table).toHaveTextContent("On time in runs");
    expect(table).toHaveTextContent("Who must agree");
    expect(screen.getByRole("link", { name: "Compare them in Plan previews" })).toHaveAttribute("href", "/planning/previews?compare=31,32");
  });

  it("Go runs the chosen move; a person who may not commit sends it to the planning head", async () => {
    gameEvents.get.mockResolvedValue(event({ may_commit: false }));
    gameEvents.go.mockResolvedValue({ committed: false, sent_to: 5, message: "Only the planning head can commit. The move was sent to them for approval." });
    renderEvent();
    await screen.findByRole("heading", { name: "Event: Supplier storm" });
    await userEvent.click(screen.getByRole("button", { name: /^Step 4:/ }));
    expect(document.querySelector("[data-not-owner]")).toHaveTextContent("Only the planning head can commit");
    await userEvent.click(screen.getByRole("button", { name: "Send to Hari" }));
    await waitFor(() => expect(gameEvents.go).toHaveBeenCalledWith(7, { preview_id: 31, tell_sales: true }));
    expect(await screen.findByRole("heading", { name: "Sent for approval" })).toBeInTheDocument();
  });

  it("the rings' animation stops under reduced motion", () => {
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\) \{[^}]*\.game-ring[^}]*transition: none/);
  });

  it("on a phone the event is one card with the suggested move and Yes", async () => {
    window.innerWidth = 375;
    renderEvent();
    expect(await screen.findByRole("button", { name: "Yes, make it happen" })).toBeInTheDocument();
    expect(screen.getByText("Other moves")).toBeInTheDocument();
  });
});
