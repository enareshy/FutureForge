import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  iam: {
    roles: vi.fn(),
    createRole: vi.fn(),
    users: vi.fn(),
    orgs: vi.fn(),
    createUser: vi.fn(),
    mySessions: vi.fn(),
    adminSessions: vi.fn(),
    revokeSession: vi.fn(),
    adminRevokeSession: vi.fn(),
    revokeAllSessions: vi.fn(),
  },
  jobs: {
    meta: vi.fn(),
    types: vi.fn(),
    list: vi.fn(),
    submit: vi.fn(),
    retry: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
    cancel: vi.fn(),
  },
}));

import { iam, jobs } from "../api.js";
import RolesPage from "./RolesPage.jsx";
import UsersPage from "./UsersPage.jsx";
import SessionsPage from "./SessionsPage.jsx";
import JobsPage from "./JobsPage.jsx";

const renderPage = (ui) => render(<MemoryRouter>{ui}</MemoryRouter>);
const lastQuery = (fn) => new URLSearchParams(fn.mock.calls.at(-1)[0].replace(/^\?/, ""));

beforeEach(() => {
  vi.clearAllMocks();
});

describe("RolesPage on DataTable", () => {
  const items = [
    { id: 1, name: "Viewer", code: "viewer", user_assignment_count: 1, group_assignment_count: 0 },
    { id: 2, name: "Admin", code: "admin", user_assignment_count: 2, group_assignment_count: 3 },
  ];

  it("keeps the query contract, links roles, sums assignments and sorts by name", async () => {
    iam.roles.mockResolvedValue({ items });
    renderPage(<RolesPage />);
    expect(await screen.findByRole("link", { name: "Admin" })).toHaveAttribute("href", "/roles/2");
    expect(iam.roles).toHaveBeenCalledWith("?pageSize=100");
    expect(screen.getByText("5")).toBeInTheDocument();
    const first = screen.getAllByRole("row")[1];
    expect(within(first).getByRole("link")).toHaveTextContent("Admin"); // default sort: name ascending
    await userEvent.click(screen.getByRole("button", { name: /Sort by Assignments/ }));
    expect(within(screen.getAllByRole("row")[1]).getByRole("link")).toHaveTextContent("Viewer");
  });

  it("sends the search term exactly as before and shows the filtered empty state", async () => {
    iam.roles.mockResolvedValueOnce({ items }).mockResolvedValueOnce({ items: [] });
    renderPage(<RolesPage />);
    await screen.findByRole("link", { name: "Admin" });
    await userEvent.type(screen.getAllByLabelText("Search")[0], "zz y");
    await userEvent.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => expect(iam.roles).toHaveBeenLastCalledWith("?q=zz%20y&pageSize=100"));
    expect(await screen.findByText("No roles match the current filters.")).toBeInTheDocument();
  });

  it("shows a retryable error when loading fails", async () => {
    iam.roles.mockRejectedValueOnce(Object.assign(new Error("down"), { status: 503 })).mockResolvedValueOnce({ items });
    renderPage(<RolesPage />);
    await screen.findByText("Temporarily unavailable");
    await userEvent.click(screen.getByRole("button", { name: /try again/i }));
    expect(await screen.findByRole("link", { name: "Admin" })).toBeInTheDocument();
  });
});

describe("UsersPage on DataTable", () => {
  const page = (n, total = 45) => ({
    total,
    page: n,
    pageSize: 20,
    items: [{ id: n, username: `user${n}`, display_name: `User ${n}`, employee_id: `E${n}`, email: `u${n}@x.io`, status: "active" }],
  });

  it("pages on the server with the same params and filters by status", async () => {
    iam.orgs.mockResolvedValue({ items: [] });
    iam.users.mockImplementation((qs) => Promise.resolve(page(Number(new URLSearchParams(qs.slice(1)).get("page")))));
    renderPage(<UsersPage />);
    expect(await screen.findByRole("link", { name: "user1" })).toHaveAttribute("href", "/users/1");
    expect(lastQuery(iam.users).get("page")).toBe("1");
    expect(lastQuery(iam.users).get("pageSize")).toBe("20");
    expect(screen.getByText("Page 1 of 3")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByRole("link", { name: "user2" })).toBeInTheDocument();
    expect(lastQuery(iam.users).get("page")).toBe("2");
    await userEvent.selectOptions(screen.getByLabelText("Status"), "locked");
    await waitFor(() => expect(lastQuery(iam.users).get("status")).toBe("locked"));
    expect(lastQuery(iam.users).get("page")).toBe("1");
  });

  it("passes the search term and shows the filtered empty state", async () => {
    iam.orgs.mockResolvedValue({ items: [] });
    iam.users.mockResolvedValueOnce(page(1)).mockResolvedValue({ total: 0, page: 1, pageSize: 20, items: [] });
    renderPage(<UsersPage />);
    await screen.findByRole("link", { name: "user1" });
    await userEvent.type(screen.getByPlaceholderText(/username, email/), "nobody");
    await userEvent.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => expect(lastQuery(iam.users).get("q")).toBe("nobody"));
    expect(await screen.findByText("No users match the current filters.")).toBeInTheDocument();
  });
});

describe("SessionsPage on DataTable", () => {
  const mine = { items: [{ public_id: "s-1", provider_code: "local", mfa_verified: true, ip: null, expires_at: "2030-01-01" }] };

  it("revokes a session through the same call and reloads", async () => {
    iam.mySessions.mockResolvedValue(mine);
    iam.adminSessions.mockResolvedValue({ items: [{ public_id: "s-9", user_id: 7, provider_code: "oidc", ip: "1.1.1.1", expires_at: "2030-02-01" }] });
    iam.revokeSession.mockResolvedValue({});
    iam.adminRevokeSession.mockResolvedValue({});
    renderPage(<SessionsPage />);
    expect(await screen.findByText("s-1")).toBeInTheDocument();
    expect(iam.adminSessions).toHaveBeenCalledWith("?pageSize=50&active=1");
    await userEvent.click(screen.getByRole("button", { name: "Revoke session s-1" }));
    expect(iam.revokeSession).toHaveBeenCalledWith("s-1");
    await waitFor(() => expect(iam.mySessions).toHaveBeenCalledTimes(2));
    await userEvent.click(screen.getByRole("button", { name: "Revoke session s-9" }));
    expect(iam.adminRevokeSession).toHaveBeenCalledWith("s-9");
  });

  it("does not render the all-sessions table when the server refuses it", async () => {
    iam.mySessions.mockResolvedValue(mine);
    iam.adminSessions.mockRejectedValue(Object.assign(new Error("forbidden"), { status: 403 }));
    renderPage(<SessionsPage />);
    await screen.findByText("s-1");
    expect(screen.queryByRole("table", { name: "All sessions" })).toBeNull();
  });

  it("shows the empty state and a retryable error", async () => {
    iam.mySessions.mockRejectedValueOnce(Object.assign(new Error("x"), { status: 503 })).mockResolvedValueOnce({ items: [] });
    iam.adminSessions.mockResolvedValue(null);
    renderPage(<SessionsPage />);
    await screen.findByText("Temporarily unavailable");
    await userEvent.click(screen.getByRole("button", { name: /try again/i }));
    expect(await screen.findByText("No active sessions.")).toBeInTheDocument();
  });
});

describe("JobsPage on DataTable", () => {
  const job = (id, status, over = {}) => ({
    id,
    job_ref: `JOB-${id}`,
    name: `Job ${id}`,
    job_type_code: "t",
    status,
    status_label: status,
    progress: 10,
    priority: "normal",
    queue: "default",
    retry_count: 0,
    max_retries: 3,
    created_at: "2026-01-01",
    source_module: "m",
    ...over,
  });
  const setup = (items, total = items.length) => {
    jobs.meta.mockResolvedValue({ statuses: ["failed", "running"], priorities: ["normal"] });
    jobs.types.mockResolvedValue({ items: [] });
    jobs.list.mockResolvedValue({ items, total, page: 1, pageSize: 25 });
  };

  it("offers only the actions valid for each status and calls the same endpoints", async () => {
    setup([job(1, "failed"), job(2, "running"), job(3, "paused")]);
    jobs.retry.mockResolvedValue({});
    renderPage(<JobsPage />);
    await screen.findByText("JOB-1");
    const row = (ref) => screen.getByText(ref).closest("tr");
    expect(within(row("JOB-1")).getByRole("button", { name: "Retry JOB-1" })).toBeInTheDocument();
    expect(within(row("JOB-1")).queryByRole("button", { name: /Pause|Cancel/ })).toBeNull();
    expect(within(row("JOB-2")).getByRole("button", { name: "Pause JOB-2" })).toBeInTheDocument();
    expect(within(row("JOB-2")).getByRole("button", { name: "Cancel JOB-2" })).toBeInTheDocument();
    expect(within(row("JOB-3")).getByRole("button", { name: "Resume JOB-3" })).toBeInTheDocument();
    await userEvent.click(within(row("JOB-1")).getByRole("button", { name: "Retry JOB-1" }));
    expect(jobs.retry).toHaveBeenCalledWith(1);
    expect(await screen.findByText("Retried JOB-1.")).toBeInTheDocument();
  });

  it("keeps the list query contract and sorts on the server from the header", async () => {
    setup([job(1, "failed")], 60);
    renderPage(<JobsPage />);
    await screen.findByText("JOB-1");
    let q = lastQuery(jobs.list);
    expect([q.get("page"), q.get("pageSize"), q.get("sort"), q.get("order")]).toEqual(["1", "25", "created_at", "desc"]);
    expect(screen.getByRole("columnheader", { name: /Created/ })).toHaveAttribute("aria-sort", "descending");
    await userEvent.click(screen.getByRole("button", { name: /Sort by Priority/ }));
    await waitFor(() => expect(lastQuery(jobs.list).get("sort")).toBe("priority"));
    expect(lastQuery(jobs.list).get("order")).toBe("asc");
    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    await waitFor(() => expect(lastQuery(jobs.list).get("page")).toBe("2"));
  });

  it("shows the filtered empty message and a retryable load error", async () => {
    jobs.meta.mockResolvedValue({ statuses: [], priorities: [] });
    jobs.types.mockResolvedValue({ items: [] });
    jobs.list.mockRejectedValueOnce(Object.assign(new Error("x"), { status: 503 })).mockResolvedValueOnce({ items: [], total: 0 });
    renderPage(<JobsPage />);
    await screen.findByText("Temporarily unavailable");
    await userEvent.click(screen.getByRole("button", { name: /try again/i }));
    expect(await screen.findByText("No jobs have been submitted yet.")).toBeInTheDocument();
  });
});
