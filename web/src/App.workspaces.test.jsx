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
      workspace: vi.fn(),
      users: empty, groups: empty, roles: empty, audit: empty, permissions: empty, orgs: empty,
      logout: vi.fn(() => Promise.resolve({})),
    },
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
vi.mock("./pages/QualityWorkspacePage.jsx", () => ({ default: () => <h1>Quality workspace page</h1> }));
vi.mock("./pages/ManufacturingWorkspacePage.jsx", () => ({ default: () => <h1>Manufacturing workspace page</h1> }));

import { iam } from "./api.js";
import App from "./App.jsx";

const me = {
  user: { id: 1, username: "u", display_name: "Una User" },
  access: { roles: [{ code: "iam.admin" }] },
  tenant: { id: 7, name: "Acme", code: "acme" },
  tenants: [],
  deployment: { edition: "enterprise", mode: "saas", features: {} },
};
const renderAt = (path) => render(<MemoryRouter initialEntries={[path]}><App /></MemoryRouter>);

beforeAll(async () => {
  await import("./pages/DashboardPage.jsx");
});
beforeEach(() => {
  vi.clearAllMocks();
  Element.prototype.scrollTo = () => {};
  iam.me.mockResolvedValue(me);
});

describe("Manufacturing and Quality navigation", () => {
  it("offers only the workspaces the server says this user can open", async () => {
    iam.workspace.mockResolvedValue({ tenant: { name: "Acme" }, capabilities: { mfq_issues: true } });
    renderAt("/quality");
    expect(await screen.findByRole("link", { name: "Quality workspace" })).toBeInTheDocument();
    // capabilities arrive after the first render; until then the menu is not narrowed
    await waitFor(() => expect(screen.queryByRole("link", { name: "Manufacturing workspace" })).toBeNull());
    // the existing workbench entry is unchanged
    expect(screen.getByRole("link", { name: "Manufacturing & quality" })).toHaveAttribute("href", "/manufacturing-quality");
  });

  it("offers both to a user with both responsibilities", async () => {
    iam.workspace.mockResolvedValue({ capabilities: { mfq: true, requirement_manufacturing: true } });
    renderAt("/manufacturing");
    expect(await screen.findByRole("link", { name: "Manufacturing workspace" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Quality workspace" })).toBeInTheDocument();
    expect(await screen.findByText("Manufacturing workspace page")).toBeInTheDocument();
  });

  it("offers neither when the server grants neither (menu only - the pages and APIs still enforce)", async () => {
    iam.workspace.mockResolvedValue({ capabilities: { notifications: true } });
    renderAt("/my-work");
    await waitFor(() => expect(screen.queryByRole("link", { name: "Quality workspace" })).toBeNull());
    await waitFor(() => expect(screen.queryByRole("link", { name: "Manufacturing workspace" })).toBeNull());
  });

  it("does not hide the entries when capabilities can't be loaded", async () => {
    iam.workspace.mockRejectedValue(Object.assign(new Error("x"), { status: 500 }));
    renderAt("/my-work");
    // Only the section of the open page starts open; the others open on a click.
    await userEvent.click(await screen.findByRole("button", { name: "Engineering" }));
    expect(await screen.findByRole("link", { name: "Quality workspace" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Manufacturing workspace" })).toBeInTheDocument();
  });

  it("keeps the existing deep links working", async () => {
    iam.workspace.mockResolvedValue({ capabilities: { mfq: true } });
    renderAt("/quality");
    expect(await screen.findByText("Quality workspace page")).toBeInTheDocument();
  });
});
