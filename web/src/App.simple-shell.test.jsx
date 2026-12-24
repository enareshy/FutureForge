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
    personas: { shell: vi.fn(), missions: vi.fn().mockResolvedValue({ enabled: false, items: [] }) },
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
    expect(screen.queryByRole("button", { name: "All apps" })).toBeNull(); // and a buyer is not offered it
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

  it("shows the customer's brand in the full menu, never the old product name (D14)", async () => {
    iam.me.mockResolvedValue(me([{ code: "iam.admin" }]));
    personas.shell.mockResolvedValue({ ...shell, persona: null, brand: { name: "Acme Works", logo_url: "", accent_color: "" } });
    renderAt("/");
    expect(await screen.findByText("Acme Works")).toBeInTheDocument();
    expect(screen.queryByText("Helix IAM")).toBeNull();
  });

  it("offers the sample company panel only in the sample company (D14)", async () => {
    iam.me.mockResolvedValue(me([{ code: "iam.admin" }]));
    personas.shell.mockResolvedValue({ ...shell, persona: null, sample: false });
    const { unmount } = renderAt("/");
    await screen.findByText("Organization administration");
    await userEvent.click(screen.getByRole("button", { name: /Organization administration/ }));
    expect(screen.queryByRole("link", { name: "Sample company panel" })).toBeNull();
    unmount();
    personas.shell.mockResolvedValue({ ...shell, persona: null, sample: true });
    renderAt("/");
    await screen.findByText("Organization administration");
    await userEvent.click(screen.getByRole("button", { name: /Organization administration/ }));
    await userEvent.click(await screen.findByRole("button", { name: /Sample company/ }));
    expect(await screen.findByRole("link", { name: "Sample company panel" })).toBeInTheDocument();
  });

  it("keeps the full menu for a person with no persona", async () => {
    iam.me.mockResolvedValue(me([{ code: "iam.admin" }]));
    personas.shell.mockResolvedValue({ ...shell, persona: null });
    renderAt("/");
    expect((await screen.findAllByText("My workspace")).length).toBeGreaterThan(0);
    expect(screen.queryByText("Open purchase orders")).toBeNull();
  });

  it("opens the old pages from All apps, and comes back to the simple menu", async () => {
    iam.me.mockResolvedValue(me([{ code: "iam.admin" }]));
    personas.shell.mockResolvedValue(shell);
    renderAt("/");
    await userEvent.click(await screen.findByRole("button", { name: "All apps" }));
    // the old full menu, with its sections and pages
    expect((await screen.findAllByText("My workspace")).length).toBeGreaterThan(0);
    expect(screen.getByRole("link", { name: "Product data (PDM)" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("link", { name: "Product data (PDM)" }));
    expect(await screen.findByText("Product data page")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Simple menu" }));
    expect(await screen.findByText("Open purchase orders", {}, { timeout: 5000 })).toBeInTheDocument(); // the factory home loads lazily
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
});
