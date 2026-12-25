// D22: one menu definition. Every route of the app belongs to exactly one place, the Control room or the top bar; a plain user never sees a Control room
// entry; All apps finds a page by its name, grouped by place.
import React from "react";
import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ownerOf, ownersOf } from "./places.ts";
import { AllApps, ControlRoom } from "./ControlRoom.tsx";

const app = readFileSync(resolve(process.cwd(), "web/src/App.jsx"), "utf8");
const routes = [...app.matchAll(/<Route path="([^"]+)"/g)].map((m) => m[1]).filter((p) => p !== "*");

describe("one menu definition", () => {
  it("every route of the app belongs to exactly one place, the Control room or the top bar", () => {
    expect(routes.length).toBeGreaterThan(100);
    const orphans = routes.filter((r) => ownersOf(r).length !== 1).map((r) => `${r}: ${ownersOf(r).join(", ") || "nobody"}`);
    expect(orphans).toEqual([]);
  });

  it("puts set-up pages in the Control room and work in the places", () => {
    expect(ownerOf("/procurement/settings")).toBe("control_room");
    expect(ownerOf("/procurement/orders")).toBe("buying");
    expect(ownerOf("/procurement/dock")).toBe("receiving");
    expect(ownerOf("/planning/demand")).toBe("sales");
    expect(ownerOf("/planning/alerts")).toBe("planning");
    expect(ownerOf("/digital-thread")).toBe("control_room");
    expect(ownerOf("/users/7")).toBe("control_room");
    expect(ownerOf("/orders/DM-1")).toBe("top_bar");
  });
});

const entries = [
  { to: "/users", label: "Users", section: "Organization administration: Identity" },
  { to: "/procurement/orders", label: "Purchase orders", section: "Procurement" },
  { to: "/stock", label: "Stock", section: "Production" },
];

describe("the Control room and All apps", () => {
  it("a plain user never sees a Control room entry", () => {
    render(<MemoryRouter><ControlRoom entries={entries} allowed={false} /></MemoryRouter>);
    expect(screen.getByText("The Control room is for your administrators.")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Users" })).toBeNull();
  });

  it("an administrator finds the set-up pages there, and only those", () => {
    render(<MemoryRouter><ControlRoom entries={entries} allowed /></MemoryRouter>);
    expect(screen.getByRole("link", { name: "Users" })).toHaveAttribute("href", "/users");
    expect(screen.queryByRole("link", { name: "Purchase orders" })).toBeNull();
  });

  it("All apps finds a page by its name, grouped by place", async () => {
    render(<MemoryRouter><AllApps entries={entries} /></MemoryRouter>);
    expect(document.querySelector('[data-place-apps="buying"]')).toHaveTextContent("Purchase orders");
    expect(document.querySelector('[data-place-apps="stores"]')).toHaveTextContent("Stock");
    await userEvent.type(screen.getByLabelText("Find a page by its name"), "purchase");
    expect(screen.queryByRole("link", { name: "Stock" })).toBeNull();
    expect(screen.getByRole("link", { name: "Purchase orders" })).toBeInTheDocument();
  });
});
