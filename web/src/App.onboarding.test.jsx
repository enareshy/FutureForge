import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Stubs for everything the signed-in shell touches, so only the redirect and
// menu behaviour under test is real.
vi.mock("./api.js", () => {
  const empty = () => Promise.resolve({ items: [], total: 0 });
  return {
    getToken: vi.fn(() => "token"),
    setToken: vi.fn(),
    iam: {
      me: vi.fn(),
      workspace: vi.fn(() => Promise.resolve({ tenant: { name: "Acme" }, capabilities: {} })),
      onboarding: vi.fn(),
      users: empty,
      groups: empty,
      roles: empty,
      audit: empty,
      permissions: empty,
      orgs: empty,
      logout: vi.fn(() => Promise.resolve({})),
    },
    notifications: {
      unreadCount: () => Promise.resolve({ count: 0 }),
      inbox: empty,
      markRead: vi.fn(),
    },
    // Used by the home page; the test user has no capabilities, so none are called.
    bom: { metrics: vi.fn() },
    pdm: { metrics: vi.fn() },
    manufacturingQuality: { metrics: vi.fn() },
    objects: { list: vi.fn() },
    myWork: { get: vi.fn() },
  };
});
vi.mock("./aiApi.js", () => ({
  ai: { capabilities: vi.fn(() => Promise.reject(Object.assign(new Error("Forbidden"), { status: 403 }))), agentApprovals: vi.fn() },
}));
vi.mock("./pages/OnboardingPage.jsx", () => ({ default: () => <h1>Getting started page</h1> }));

import { iam } from "./api.js";
import App from "./App.jsx";

const adminMe = {
  user: { id: 1, username: "admin", display_name: "Avery Chen" },
  access: { roles: [{ code: "iam.admin", name: "Administrator" }] },
  tenant: { id: 7, name: "Acme", code: "acme" },
  tenants: [],
  deployment: { edition: "enterprise", features: {} },
};

const state = (over = {}) => ({
  tenant_id: 7,
  completed: false,
  state: { started_at: null, completed_at: null, dismissed_at: null },
  ...over,
});

function renderApp(path = "/") {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <App />
    </MemoryRouter>
  );
}

// The home page is a lazily loaded chunk; load it once up front so the first test
// that opens it does not spend its wait on a one-off module load.
beforeAll(async () => {
  await import("./pages/DashboardPage.jsx");
});

beforeEach(() => {
  vi.clearAllMocks();
  // jsdom does not implement scrollTo, which the shell calls on route changes.
  Element.prototype.scrollTo = () => {};
});

describe("first sign-in routing", () => {
  it("sends an administrator whose tenant has not finished setup to the guide", async () => {
    iam.me.mockResolvedValue(adminMe);
    iam.onboarding.mockResolvedValue(state());
    renderApp("/");
    expect(await screen.findByRole("heading", { name: "Getting started page" })).toBeInTheDocument();
  });

  it("does not show the guide again once setup is completed", async () => {
    iam.me.mockResolvedValue(adminMe);
    iam.onboarding.mockResolvedValue(state({ completed: true, state: { completed_at: "t" } }));
    renderApp("/");
    expect(await screen.findByRole("heading", { name: "My workspace" })).toBeInTheDocument();
    await waitFor(() => expect(iam.onboarding).toHaveBeenCalled());
    expect(screen.queryByRole("heading", { name: "Getting started page" })).toBeNull();
  });

  it("respects a dismissed guide", async () => {
    iam.me.mockResolvedValue(adminMe);
    iam.onboarding.mockResolvedValue(state({ state: { dismissed_at: "t" } }));
    renderApp("/");
    expect(await screen.findByRole("heading", { name: "My workspace" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Getting started page" })).toBeNull();
  });

  it("never asks about onboarding for users who are not administrators", async () => {
    iam.me.mockResolvedValue({ ...adminMe, access: { roles: [{ code: "user", name: "User" }] } });
    renderApp("/");
    expect(await screen.findByRole("heading", { name: "My workspace" })).toBeInTheDocument();
    expect(iam.onboarding).not.toHaveBeenCalled();
    expect(screen.queryByRole("link", { name: "Getting started" })).toBeNull();
  });

  it("does not interrupt an administrator who opens a specific page", async () => {
    iam.me.mockResolvedValue(adminMe);
    iam.onboarding.mockResolvedValue(state());
    renderApp("/users");
    await screen.findByText("Avery Chen");
    expect(iam.onboarding).not.toHaveBeenCalled();
  });

  it("keeps the guide reachable from the menu for administrators", async () => {
    iam.me.mockResolvedValue(adminMe);
    iam.onboarding.mockResolvedValue(state({ completed: true, state: { completed_at: "t" } }));
    renderApp("/");
    expect(await screen.findByRole("link", { name: "Getting started" })).toHaveAttribute("href", "/onboarding");
  });

  it("falls back to the normal home page if the progress check fails", async () => {
    iam.me.mockResolvedValue(adminMe);
    iam.onboarding.mockRejectedValue(new Error("down"));
    renderApp("/");
    expect(await screen.findByRole("heading", { name: "My workspace" })).toBeInTheDocument();
  });
});
