import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./api.js", () => {
  const empty = () => Promise.resolve({ items: [], total: 0 });
  return {
    getToken: vi.fn(() => "token"),
    setToken: vi.fn(),
    iam: {
      me: vi.fn(),
      workspace: vi.fn(() => Promise.resolve({ capabilities: {} })),
      users: empty, groups: empty, roles: empty, audit: empty, permissions: empty, orgs: empty,
      logout: vi.fn(() => Promise.resolve({})),
      onboarding: vi.fn(() => Promise.resolve({ completed: true, state: {} })),
    },
    personas: { shell: vi.fn(), setViewMode: vi.fn().mockResolvedValue({ view_mode: "factory" }), missions: vi.fn().mockResolvedValue({ enabled: false, items: [] }) },
    notifications: { unreadCount: () => Promise.resolve({ unread: 0 }), inbox: empty, markRead: vi.fn() },
    deployment: { capabilities: vi.fn(), meta: vi.fn(), features: vi.fn() },
    bom: { metrics: vi.fn() },
    pdm: { metrics: vi.fn() },
    manufacturingQuality: { metrics: vi.fn(), issues: vi.fn(() => Promise.resolve({ items: [] })) },
    objects: { list: vi.fn() },
    myWork: { get: vi.fn() },
  };
});
vi.mock("./aiApi.js", () => ({
  ai: { capabilities: vi.fn(() => Promise.reject(Object.assign(new Error("Forbidden"), { status: 403 }))), agentApprovals: vi.fn() },
}));
vi.mock("./pages/PdmPage.jsx", () => ({ default: () => <h1>Product data page</h1> }));

import { iam, personas } from "./api.js";
import App from "./App.jsx";

const me = (roles) => ({
  user: { id: 1, username: "u", display_name: "Una User" },
  access: { roles },
  tenant: { id: 7, name: "Acme", code: "acme" },
  tenants: [],
  deployment: { edition: "enterprise", mode: "saas", features: { pdm: true } },
});
const shell = {
  persona: { code: "buyer", name: "Buyer" },
  // the workspace home: the person stays on the front page after sign-in (a persona with another home lands there, see below)
  home_key: "home",
  home_path: "/",
  menu: [{ to: "/", label: "Home" }, { to: "/procurement", label: "Buying" }, { to: "/pdm", label: "Products" }],
  cards: [{ key: "purchase_orders_open", title: "Open purchase orders", feature: "procurement", unit: "orders", value: 6, hint: null, action: { label: "Open buying", to: "/procurement" } }],
  missions: { count: 2, to: "/my-work" },
  alerts: { count: 0, to: "/planning/alerts" },
  sample: false,
  brand: { name: "Acme", logo_url: "", accent_color: "" },
};
const renderAt = (path) => render(<MemoryRouter initialEntries={[path]}><App /></MemoryRouter>);

beforeAll(async () => {
  await import("./pages/DashboardPage.jsx");
});
beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  Element.prototype.scrollTo = () => {};
  window.innerWidth = 1366;
});

describe("the simple shell in the app", () => {
  it("gives a person with a persona the short menu and the front page of cards", async () => {
    iam.me.mockResolvedValue(me([{ code: "buyer" }]));
    personas.shell.mockResolvedValue(shell);
    renderAt("/");
    expect(await screen.findByText("Open purchase orders", {}, { timeout: 5000 })).toBeInTheDocument(); // the factory home loads lazily
    expect(screen.getByRole("link", { name: /My missions/ })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Buying" })).toBeInTheDocument();
    expect(screen.queryByText("Platform administration")).toBeNull(); // the full menu is not there
    // D22: All apps is for everyone now: the searchable list of the pages the person may open, never the old full menu
    expect(screen.getByRole("button", { name: "All apps" })).toBeInTheDocument();
  });

  it("lands a persona whose home is not the workspace on its own home after sign-in (D14)", async () => {
    iam.me.mockResolvedValue(me([{ code: "buyer" }]));
    personas.shell.mockResolvedValue({ ...shell, home_key: "engineering", home_path: "/pdm" });
    renderAt("/");
    expect(await screen.findByRole("heading", { name: "Product data page" })).toBeInTheDocument();
  });

  it("keeps every persona on the factory home when the factory is the home (D16)", async () => {
    iam.me.mockResolvedValue(me([{ code: "buyer" }]));
    personas.shell.mockResolvedValue({ ...shell, home_key: "engineering", home_path: "/pdm", factory_home: true });
    renderAt("/");
    expect(await screen.findByText("Open purchase orders", {}, { timeout: 5000 })).toBeInTheDocument(); // the factory home loads lazily
    expect(screen.queryByRole("heading", { name: "Product data page" })).toBeNull();
  });

  it("shows the customer's brand, never the old product name (D14)", async () => {
    iam.me.mockResolvedValue(me([{ code: "iam.admin" }]));
    personas.shell.mockResolvedValue({ ...shell, persona: null, brand: { name: "Acme Works", logo_url: "", accent_color: "" } });
    renderAt("/");
    expect((await screen.findAllByText("Acme Works")).length).toBeGreaterThan(0);
    expect(screen.queryByText("Helix IAM")).toBeNull();
  });

  it("offers the sample company panel, in the Control room, only in the sample company (D14, D22)", async () => {
    iam.me.mockResolvedValue(me([{ code: "iam.admin" }]));
    personas.shell.mockResolvedValue({ ...shell, persona: null, sample: false });
    const { unmount } = renderAt("/control-room");
    expect(await screen.findByRole("heading", { name: "Control room" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Users" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Sample company panel" })).toBeNull();
    unmount();
    personas.shell.mockResolvedValue({ ...shell, persona: null, sample: true });
    renderAt("/control-room");
    expect(await screen.findByRole("link", { name: "Sample company panel" })).toBeInTheDocument();
  });

  it("gives a person with no persona the same simple shell, with the places their permissions allow (D22)", async () => {
    iam.me.mockResolvedValue(me([{ code: "iam.admin" }]));
    personas.shell.mockResolvedValue({ ...shell, persona: null, menu: [{ to: "/", label: "Home" }, { to: "/quests", label: "Quests" }, { to: "/pdm", label: "Engineering lab" }] });
    renderAt("/");
    expect(await screen.findByRole("link", { name: "Engineering lab" })).toBeInTheDocument();
    expect(screen.queryByText("Platform administration")).toBeNull();
  });

  it("All apps lists every page the person may open by place, and opens one (D22)", async () => {
    iam.me.mockResolvedValue(me([{ code: "iam.admin" }]));
    personas.shell.mockResolvedValue(shell);
    renderAt("/");
    await userEvent.click(await screen.findByRole("button", { name: "All apps" }));
    expect(await screen.findByRole("heading", { name: "All apps" })).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Find a page by its name"), "Product data");
    await userEvent.click(screen.getByRole("link", { name: "Product data (PDM)" }));
    expect(await screen.findByText("Product data page")).toBeInTheDocument();
  });

  it("a plain user is not let into the Control room (D22)", async () => {
    iam.me.mockResolvedValue(me([{ code: "buyer" }]));
    personas.shell.mockResolvedValue(shell);
    renderAt("/control-room");
    expect(await screen.findByText("The Control room is for your administrators.")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Users" })).toBeNull();
  });

  it("still opens an old page inside the simple shell when it is reached by its address", async () => {
    iam.me.mockResolvedValue(me([{ code: "buyer" }]));
    personas.shell.mockResolvedValue(shell);
    renderAt("/pdm");
    expect(await screen.findByText("Product data page")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("link", { name: "Buying" })).toBeInTheDocument());
  });

  it("falls back to the full menu when the server has no personas interface", async () => {
    iam.me.mockResolvedValue(me([{ code: "iam.admin" }]));
    personas.shell.mockRejectedValue(new Error("not found"));
    renderAt("/");
    expect((await screen.findAllByText("My workspace")).length).toBeGreaterThan(0);
  });
  it("lets each person switch between the factory view (the default) and the classic view, and remembers the choice", async () => {
    iam.me.mockResolvedValue(me([{ code: "buyer" }]));
    personas.shell.mockResolvedValue(shell);
    const first = renderAt("/");
    await userEvent.click(await screen.findByRole("button", { name: "Classic view" }));
    // the classic view: the full sidebar menu, and the person's home cards without the factory
    expect((await screen.findAllByText("My workspace")).length).toBeGreaterThan(0);
    expect(await screen.findByText("Open purchase orders", {}, { timeout: 5000 })).toBeInTheDocument();
    expect(window.localStorage.getItem("ff.viewMode.1")).toBe("classic");
    first.unmount();
    renderAt("/");
    await userEvent.click(await screen.findByRole("button", { name: "Factory view" }));
    expect(await screen.findByRole("button", { name: "Classic view" })).toBeInTheDocument();
    expect(screen.queryByText("My workspace")).toBeNull();
    expect(window.localStorage.getItem("ff.viewMode.1")).toBe("factory");
    // the choice is saved on the server too, so it follows the person to another device
    expect(personas.setViewMode.mock.calls.map(([m]) => m)).toEqual(["classic", "factory"]);
  });

  it("opens in the view the server says the person chose, on a device that has never seen them", async () => {
    iam.me.mockResolvedValue(me([{ code: "buyer" }]));
    personas.shell.mockResolvedValue({ ...shell, view_mode: "classic" });
    renderAt("/");
    expect(await screen.findByRole("button", { name: "Factory view" })).toBeInTheDocument();
    expect((await screen.findAllByText("My workspace")).length).toBeGreaterThan(0);
  });
});
