// The Sales menu counts the quotes sent back to the signed-in person, as the quote list's "Sent back to me" tab does.
import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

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
    },
    notifications: { unreadCount: () => Promise.resolve({ unread: 0 }), inbox: empty, markRead: vi.fn() },
    deployment: { capabilities: vi.fn(), meta: vi.fn(), features: vi.fn() },
    sales: { list: vi.fn() },
    objects: { list: vi.fn() },
    myWork: { get: vi.fn() },
  };
});
vi.mock("./aiApi.js", () => ({
  ai: { capabilities: vi.fn(() => Promise.reject(Object.assign(new Error("Forbidden"), { status: 403 }))), agentApprovals: vi.fn() },
}));
vi.mock("./projects/ProjectList.tsx", () => ({ ProjectList: () => <h1>Projects page</h1> }));

import { iam, sales } from "./api.js";
import App from "./App.jsx";

const me = (features = {}) => ({
  user: { id: 1, username: "sample.sales", display_name: "Sam Sales" },
  access: { roles: [{ code: "iam.admin" }] },
  tenant: { id: 7, name: "Acme", code: "acme" },
  tenants: [],
  deployment: { edition: "enterprise", mode: "saas", features },
});
const renderAt = (path) => render(<MemoryRouter initialEntries={[path]}><App /></MemoryRouter>);

beforeEach(() => {
  vi.clearAllMocks();
  Element.prototype.scrollTo = () => {};
});

describe("the Sales menu", () => {
  it("counts the quotes sent back to me on Quotes and on the Sales heading", async () => {
    iam.me.mockResolvedValue(me());
    sales.list.mockImplementation(async (p) => (p?.sent_back_to === "me" ? { items: [], total: 3 } : { items: [], total: 0 }));
    renderAt("/projects");
    const quotes = await screen.findByRole("link", { name: /^Quotes/ });
    await waitFor(() => expect(quotes).toHaveAccessibleName("Quotes, 3 quotes sent back to you"));
    expect(within(quotes).getByText("3")).toBeInTheDocument();
    const heading = screen.getByRole("button", { name: /^Sales/ });
    expect(heading).toHaveAccessibleName("Sales, 3 quotes sent back to you");
    expect(sales.list).toHaveBeenCalledWith({ sent_back_to: "me", page_size: 1 });
  });

  it("shows no number when nothing is sent back", async () => {
    iam.me.mockResolvedValue(me());
    sales.list.mockResolvedValue({ items: [], total: 0 });
    renderAt("/projects");
    const quotes = await screen.findByRole("link", { name: "Quotes" });
    await waitFor(() => expect(sales.list).toHaveBeenCalledWith({ sent_back_to: "me", page_size: 1 }));
    expect(quotes).toHaveTextContent(/^Quotes$/);
  });

  it("does not ask when quotes are switched off", async () => {
    iam.me.mockResolvedValue(me({ sales: false }));
    sales.list.mockResolvedValue({ items: [], total: 2 });
    renderAt("/projects");
    expect(await screen.findByRole("heading", { name: "Projects page" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /^Quotes/ })).toBeNull();
    expect(sales.list).not.toHaveBeenCalled();
  });
});
