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
  home_key: "buying",
  home_path: "/procurement",
  menu: [{ to: "/", label: "Home" }, { to: "/procurement", label: "Buying" }, { to: "/pdm", label: "Products" }],
  cards: [{ key: "purchase_orders_open", title: "Open purchase orders", feature: "procurement", unit: "orders", value: 6, hint: null, action: { label: "Open buying", to: "/procurement" } }],
  missions: { count: 2, to: "/workflows" },
  alerts: { count: 0, to: "/notifications" },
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
    expect(await screen.findByText("Open purchase orders")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /My missions/ })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Buying" })).toBeInTheDocument();
    expect(screen.queryByText("Platform administration")).toBeNull(); // the full menu is not there
    expect(screen.queryByRole("button", { name: "All apps" })).toBeNull(); // and a buyer is not offered it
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
    await userEvent.click(screen.getByRole("button", { name: "Engineering" }));
    expect(screen.getByRole("link", { name: "Product data (PDM)" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("link", { name: "Product data (PDM)" }));
    expect(await screen.findByText("Product data page")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Simple menu" }));
    expect(await screen.findByText("Open purchase orders")).toBeInTheDocument();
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
