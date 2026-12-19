import React from "react";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import library from "../../../shared/layout/library.json";

vi.mock("../api.js", () => ({
  layouts: { sites: vi.fn(), library: vi.fn(), published: vi.fn() },
  getToken: () => null,
}));
import { layouts } from "../api.js";
import FactoryPage from "./FactoryPage.jsx";
import Plan2D from "./Plan2D.jsx";
import { makeLookup } from "./library.js";

const published = {
  id: 7, version: 3, status: "published", name: "Main plant layout", units: "m", grid: 0.5, floor: { w: 40, d: 30 },
  objects: [
    { key: "saw", type: "machine", item: "saw", name: "Band saw", x: 6, y: 6, r: 0, w: 2.2, d: 2.8, h: 2.4, work_centre_id: 4 },
    { key: "belt", type: "conveyor", item: "conveyor_straight", name: "Belt 1", x: 12, y: 6, r: 90, w: 4, d: 0.9, h: 0.6 },
    { key: "aisle", type: "aisle", item: "aisle", name: "Main aisle", x: 20, y: 20, r: 0, w: 30, d: 3, h: 0 },
  ],
  issues: [],
};
const sites = [{ id: 1, code: "MAIN", name: "Main plant", published: { id: 7, version: 3 }, draft: null }];

beforeEach(() => {
  vi.clearAllMocks();
  layouts.sites.mockResolvedValue({ items: sites });
  layouts.library.mockResolvedValue({ categories: library.categories, items: library.items });
  layouts.published.mockResolvedValue({ layout: published });
});

describe("the factory page without WebGL (2D fallback)", () => {
  it("shows the published layout from above, read-only, with no modes and no editing", async () => {
    render(<MemoryRouter><FactoryPage forceFlat /></MemoryRouter>);
    const plan = await screen.findByTestId("plan-2d");
    expect(within(plan).getByRole("img", { name: /seen from above/ })).toBeInTheDocument();
    expect(within(plan).getByText("Band saw")).toBeInTheDocument();
    expect(within(plan).getByText(/cannot draw 3D/)).toBeInTheDocument();
    expect(screen.queryByRole("tablist", { name: "Mode" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    expect(screen.getByText("Published v3")).toBeInTheDocument();
    expect(layouts.published).toHaveBeenCalledWith(1);
  });

  it("says so when the site has no published layout yet", async () => {
    layouts.published.mockResolvedValue({ layout: null });
    layouts.sites.mockResolvedValue({ items: [{ ...sites[0], published: null }] });
    render(<MemoryRouter><FactoryPage forceFlat /></MemoryRouter>);
    expect(await screen.findByText(/no published layout yet/)).toBeInTheDocument();
    expect(screen.getByText("Not published yet")).toBeInTheDocument();
  });

  it("sends you to the factory structure when there is no site", async () => {
    layouts.sites.mockResolvedValue({ items: [] });
    render(<MemoryRouter><FactoryPage forceFlat /></MemoryRouter>);
    expect(await screen.findByText(/no factory site yet/)).toBeInTheDocument();
  });
});

describe("the 2D plan", () => {
  it("draws every part where it stands, paints aisles, colours machines by state and picks by keyboard", async () => {
    const onPick = vi.fn();
    const user = userEvent.setup();
    const { container } = render(<Plan2D layout={published} lookup={makeLookup(library.items)} stateOf={(o) => (o.key === "saw" ? "down" : null)} onPick={onPick} />);
    const saw = screen.getByRole("button", { name: "Band saw, down" });
    expect(saw.querySelector("polygon").getAttribute("stroke")).toBe("#e5484d");
    // the belt is turned a quarter: 0.9 wide, 4 deep on the floor
    const belt = screen.getByRole("button", { name: "Belt 1" }).querySelector("polygon").getAttribute("points").split(" ").map((p) => p.split(",").map(Number));
    const xs = belt.map((p) => p[0]), ys = belt.map((p) => p[1]);
    expect(Math.max(...xs) - Math.min(...xs)).toBeCloseTo(0.9);
    expect(Math.max(...ys) - Math.min(...ys)).toBeCloseTo(4);
    expect(container.querySelectorAll("polygon").length).toBe(3);
    saw.focus();
    await user.keyboard("{Enter}");
    expect(onPick).toHaveBeenCalledWith("saw");
  });
});
