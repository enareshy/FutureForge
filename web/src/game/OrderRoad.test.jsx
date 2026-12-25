// D19: the order road on the web. Stops can be chosen with the keyboard; a stuck stop says so in words as well as colour; Show the details lists the
// records; "See it in the factory" opens the home with the stuck place; the Orders list links each order to its road.
import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";

vi.mock("../live/useLive.ts", () => ({ useLive: () => {} }));
vi.mock("../api.js", () => ({ orderRoad: { get: vi.fn(), list: vi.fn() } }));
import { orderRoad } from "../api.js";
import { OrderRoadPage, OrdersPage } from "./OrderRoad.tsx";

const stop = (key, name, state, extra = {}) => ({ key, name, place: { quote: "sales", plan: "planning", buy: "buying", receive: "receiving", make: "shop_floor", test: "quality", ship: "shipping" }[key], state, state_word: { done: "Done", stuck: "Stuck", waiting: "Waiting", coming_up: "Coming up" }[state], helper: { name: "Nova", color: "#22D3EE" }, says: `${name} says something`, date: null, date_kind: null, action: null, records: [], restricted: false, ...extra });
const road = {
  order: { number: "DM-000001", external_ref: "Q-1", customer: "Acme Pumps", item: "PX-300", item_name: "Pump PX-300", quantity: 6, promised: "2026-12-31", state: "at_risk", state_word: "At risk", days_late: 21 },
  stops: [stop("quote", "Quote", "done"), stop("plan", "Plan", "done"), stop("buy", "Buy", "stuck", { says: "CAST-IMP is delivered by Castwell on order PO-000001, now due 2027-01-21.", records: [{ type: "purchase_order", ref: "PO-000001", status: "SENT", link: "/procurement/orders?order=PO-000001" }] }), stop("receive", "Receive", "coming_up"), stop("make", "Make", "waiting"), stop("test", "Test", "coming_up"), stop("ship", "Ship", "coming_up")],
  here: "buy",
  parts: [{ part: "CAST-IMP", needed: 6, covered_by: "a purchase order", ref: "PO-000001", ready_by: "2027-01-21", share: 0, status: "late" }],
  story: [{ at: "2026-12-24T08:00:00.000Z", text: "Supplier storm: CAST-IMP will arrive too late", tone: "alert", link: "/events/1" }, { at: "2026-12-24T07:00:00.000Z", text: "The plan was committed (Demo plan).", tone: "ok", link: "/planning/previews" }],
  fix: { alert_id: 1, label: "Play Supplier storm", to: "/events/1", place: "buying" },
  factory: { places: ["buying"], work_orders: ["WO-000001"] },
};
const renderRoad = () => render(<MemoryRouter initialEntries={["/orders/DM-000001"]}><Routes><Route path="/orders/:ref" element={<OrderRoadPage />} /></Routes></MemoryRouter>);

beforeEach(() => { vi.clearAllMocks(); window.innerWidth = 1366; orderRoad.get.mockResolvedValue(road); });

describe("the order road", () => {
  it("shows seven stops with the stuck one in words, and the order is at the stuck stop", async () => {
    renderRoad();
    const buy = await screen.findByRole("button", { name: "Buy: Stuck" });
    expect(buy).toHaveAttribute("data-state", "stuck");
    expect(buy).toHaveTextContent("!");
    expect(screen.getAllByRole("button", { name: /: (Done|Stuck|Waiting|Coming up)$/ })).toHaveLength(7);
    expect(screen.getByText("DM-000001 is here")).toBeInTheDocument();
    expect(document.querySelector('[data-stop-card="buy"]')).toHaveTextContent("Buy: Stuck");
    expect(document.querySelector("[data-order-state]")).toHaveTextContent("At risk, 21 days");
  });

  it("stops can be chosen with the keyboard", async () => {
    renderRoad();
    const make = await screen.findByRole("button", { name: "Make: Waiting" });
    make.focus();
    await userEvent.keyboard("{Enter}");
    expect(document.querySelector('[data-stop-card="make"]')).toHaveTextContent("Make: Waiting");
  });

  it("Show the details lists the records, and the full thread is one link away", async () => {
    renderRoad();
    await userEvent.click(await screen.findByText("Show the details"));
    const table = document.querySelector("[data-road-details]");
    expect(within(table).getAllByRole("link", { name: "PO-000001" })[0]).toHaveAttribute("href", "/procurement/orders?order=PO-000001");
    expect(screen.getByRole("link", { name: "The full digital thread of DM-000001" })).toBeInTheDocument();
  });

  it("the main fix opens the event, and See it in the factory opens the home at the stuck place", async () => {
    renderRoad();
    expect(await screen.findByRole("link", { name: "Play Supplier storm" })).toHaveAttribute("href", "/events/1");
    expect(screen.getByRole("link", { name: "See it in the factory" })).toHaveAttribute("href", "/?place=buying&order=DM-000001");
    expect(screen.getByText("Every line is a link in the digital thread of this order.")).toBeInTheDocument();
  });

  it("the Orders list links each order to its road with its state in words", async () => {
    orderRoad.list.mockResolvedValue({ items: [{ number: "DM-000001", customer: "Acme Pumps", item: "PX-300", quantity: 6, due: "2026-12-31", state: "at_risk", state_word: "At risk" }] });
    render(<MemoryRouter initialEntries={["/orders"]}><OrdersPage /></MemoryRouter>);
    const row = await screen.findByRole("link", { name: /DM-000001/ });
    expect(row).toHaveAttribute("href", "/orders/DM-000001");
    expect(row).toHaveTextContent("At risk");
  });
});
