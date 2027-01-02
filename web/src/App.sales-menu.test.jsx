// The Sales menu counts the quotes sent back to the signed-in person, as the quote list's "Sent back to me" tab does.
import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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
    sales: { list: vi.fn(), sentBackCounts: vi.fn() },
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
import { forgetSentBackCount } from "./quotes/sentBack.ts";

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
  forgetSentBackCount();
  sales.sentBackCounts.mockResolvedValue({ to_me: 0, waiting: null });
  Element.prototype.scrollTo = () => {};
});

describe("the Sales menu", () => {
  it("counts the quotes sent back to me on Quotes and on the Sales heading", async () => {
    iam.me.mockResolvedValue(me());
    sales.sentBackCounts.mockResolvedValue({ to_me: 3, waiting: null });
    renderAt("/projects");
    const quotes = await screen.findByRole("link", { name: /^Quotes/ });
    await waitFor(() => expect(quotes).toHaveAccessibleName("Quotes, 3 quotes sent back to you"));
    expect(within(quotes).getByText("3")).toBeInTheDocument();
    const heading = screen.getByRole("button", { name: /^Sales/ });
    expect(heading).toHaveAccessibleName("Sales, 3 quotes sent back to you");
    expect(sales.sentBackCounts).toHaveBeenCalled();
  });

  it("shows no number when nothing is sent back", async () => {
    iam.me.mockResolvedValue(me());
    renderAt("/projects");
    const quotes = await screen.findByRole("link", { name: "Quotes" });
    await waitFor(() => expect(sales.sentBackCounts).toHaveBeenCalled());
    expect(quotes).toHaveTextContent(/^Quotes$/);
  });

  it("asks once per page, even when React runs its effects twice, and shares the answer with the quote list's tab", async () => {
    iam.me.mockResolvedValue(me());
    sales.list.mockResolvedValue({ items: [], total: 0 });
    sales.sentBackCounts.mockResolvedValue({ to_me: 1, waiting: null });
    const asked = () => sales.sentBackCounts.mock.calls.length;
    render(<React.StrictMode><MemoryRouter initialEntries={["/projects"]}><App /></MemoryRouter></React.StrictMode>);
    await waitFor(() => expect(screen.getByRole("link", { name: "Quotes, 1 quote sent back to you" })).toBeInTheDocument());
    await new Promise((r) => setTimeout(r, 300));
    expect(asked()).toBe(1);
    // the Quotes page: the menu and the "Sent back to me" tab show the same number from one request
    await userEvent.click(screen.getByRole("link", { name: "Quotes, 1 quote sent back to you" }));
    await screen.findByRole("tab", { name: "Sent back to me, 1 quote" }, { timeout: 4000 });
    await new Promise((r) => setTimeout(r, 300));
    expect(asked()).toBe(2);
  });

  it("does not ask when quotes are switched off", async () => {
    iam.me.mockResolvedValue(me({ sales: false }));
    sales.sentBackCounts.mockResolvedValue({ to_me: 2, waiting: null });
    renderAt("/projects");
    expect(await screen.findByRole("heading", { name: "Projects page" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /^Quotes/ })).toBeNull();
    expect(sales.sentBackCounts).not.toHaveBeenCalled();
  });

  it("shows the Sales head how many quotes are sent back and still waiting for changes", async () => {
    iam.me.mockResolvedValue(me());
    sales.sentBackCounts.mockResolvedValue({ to_me: 0, waiting: 3 });
    renderAt("/projects");
    const quotes = await screen.findByRole("link", { name: /^Quotes/ });
    await waitFor(() => expect(quotes).toHaveAccessibleName("Quotes, 3 quotes sent back, waiting for changes"));
    expect(within(quotes).getByText("3")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Sales/ })).toHaveAccessibleName("Sales, 3 quotes sent back, waiting for changes");
  });
});
