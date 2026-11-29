import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./api.js", () => {
  const empty = () => Promise.resolve({ items: [], total: 0 });
  return {
    getToken: vi.fn(() => "token"),
    setToken: vi.fn(),
    iam: {
      me: vi.fn(),
      workspace: vi.fn(() => Promise.resolve({ tenant: { name: "Acme" }, capabilities: {} })),
      users: empty, groups: empty, roles: empty, audit: empty, permissions: empty, orgs: empty,
      logout: vi.fn(() => Promise.resolve({})),
    },
    notifications: { unreadCount: () => Promise.resolve({ unread: 0 }), inbox: empty, markRead: vi.fn() },
    deployment: { capabilities: vi.fn(), meta: vi.fn(), features: vi.fn() },
    bom: { metrics: vi.fn(), list: vi.fn(() => Promise.reject(new Error("module api reached"))) },
    pdm: { metrics: vi.fn() },
    manufacturingQuality: { metrics: vi.fn() },
    objects: { list: vi.fn() },
    myWork: { get: vi.fn() },
  };
});
vi.mock("./aiApi.js", () => ({
  ai: { capabilities: vi.fn(() => Promise.reject(Object.assign(new Error("Forbidden"), { status: 403 }))), agentApprovals: vi.fn() },
}));
vi.mock("./pages/BomPage.jsx", () => ({ default: () => <h1>BOM module page</h1> }));

import { deployment, iam } from "./api.js";
import App from "./App.jsx";

const me = (features, roles = [{ code: "iam.admin" }]) => ({
  user: { id: 1, username: "u", display_name: "Una User" },
  access: { roles },
  tenant: { id: 7, name: "Acme", code: "acme" },
  tenants: [],
  deployment: { edition: "community", mode: "saas", features },
});
const renderAt = (path) => render(<MemoryRouter initialEntries={[path]}><App /></MemoryRouter>);

beforeAll(async () => {
  await import("./pages/DashboardPage.jsx");
});
beforeEach(() => {
  vi.clearAllMocks();
  Element.prototype.scrollTo = () => {};
  deployment.meta.mockResolvedValue({ vocabulary: { editions: [{ code: "community", name: "Community" }], modes: [{ code: "saas", name: "Cloud SaaS" }] } });
  deployment.capabilities.mockResolvedValue({
    edition: "community", mode: "saas", summary: { total: 1, effective: 0 },
    catalog: [{ feature_code: "bom", name: "BOM engine", category: "engineering", effective: false, reasons: ["edition_too_low"], required_edition: "Standard" }],
  });
});

describe("module navigation and direct access", () => {
  it("explains an edition restriction on direct navigation and never mounts the module", async () => {
    iam.me.mockResolvedValue(me({ bom: false }));
    renderAt("/bom");
    expect(await screen.findByRole("heading", { name: "BOM engine isn't available" })).toBeInTheDocument();
    expect(screen.queryByText("BOM module page")).toBeNull();
  });

  it("hides the unavailable module from the menu but keeps the Edition & features entry for everyone", async () => {
    iam.me.mockResolvedValue(me({ bom: false }));
    renderAt("/edition");
    expect(await screen.findByRole("link", { name: "Edition & features" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Bill of materials" })).toBeNull();
  });

  it("shows the module itself when the deployment includes it (permission checks stay with the module)", async () => {
    iam.me.mockResolvedValue(me({ bom: true }));
    renderAt("/bom");
    expect(await screen.findByText("BOM module page")).toBeInTheDocument();
    expect(screen.queryByText(/isn't available/)).toBeNull();
  });

  it("does not block a module when entitlement data is missing - the API stays authoritative", async () => {
    iam.me.mockResolvedValue({ ...me({}), deployment: null });
    renderAt("/bom");
    expect(await screen.findByText("BOM module page")).toBeInTheDocument();
    await waitFor(() => expect(deployment.capabilities).not.toHaveBeenCalled());
  });

  it("does not gate pages that belong to no feature, even if the feature map has false entries", async () => {
    iam.me.mockResolvedValue(me({ bom: false }));
    renderAt("/edition");
    expect(await screen.findByRole("heading", { name: "Edition & features" })).toBeInTheDocument();
  });
});
