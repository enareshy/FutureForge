import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  myWork: { get: vi.fn(), perform: vi.fn() },
  notifications: {
    meta: vi.fn(), inbox: vi.fn(), unreadCount: vi.fn(), markRead: vi.fn(), markUnread: vi.fn(),
    archive: vi.fn(), remove: vi.fn(), markAllRead: vi.fn(), archiveAllRead: vi.fn(),
  },
  files: { meta: vi.fn(), folderTree: vi.fn(), list: vi.fn() },
  apiDownload: vi.fn(),
}));
vi.mock("../aiApi.js", () => ({
  ai: { agentApprovals: vi.fn(), approveAgentApproval: vi.fn(), rejectAgentApproval: vi.fn() },
}));
vi.mock("../components/NotificationPreferencesPanel.jsx", () => ({ default: () => null }));

import { files, myWork, notifications } from "../api.js";
import { ai } from "../aiApi.js";
import { FeedbackProvider } from "../feedback/FeedbackProvider.jsx";
import MyWorkPage from "./MyWorkPage.jsx";
import NotificationsPage from "./NotificationsPage.jsx";
import FilesPage from "./FilesPage.jsx";

const wrap = (ui) => render(<FeedbackProvider><MemoryRouter>{ui}</MemoryRouter></FeedbackProvider>);
const http = (status, extra = {}) => Object.assign(new Error("x"), { status, method: "GET", ...extra });
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
};

const COUNTS = { open: 0, tasks: 0, approvals: 0, queues: 0, overdue: 0, due_soon: 0, duplicates_suppressed: 0 };
const workBody = (over = {}) => ({ due_soon_days: 3, sources: {}, counts: COUNTS, total: 0, page: 1, pageSize: 25, items: [], completed: [], ...over });
const item = (over = {}) => ({
  key: "workflow_task:3", source: "workflow_task", source_label: "Workflow tasks", source_id: 3, kind: "task",
  title: "Review drawing", description: "", status: "assigned", priority: "high", due_at: null, overdue: false,
  due_soon: false, initiated_by: "a", reference: null, link: "/workflows", actions: [], ...over,
});

describe("My Work states", () => {
  beforeEach(() => {
    ai.agentApprovals.mockResolvedValue({ items: [], total: 0 });
  });

  it("says 'all caught up' only when nothing is waiting and no filters are applied", async () => {
    myWork.get.mockResolvedValue(workBody());
    wrap(<MyWorkPage me={{ display_name: "A" }} />);
    expect(await screen.findByText("You're all caught up")).toBeInTheDocument();
  });

  it("does NOT claim there is no work when filters hide it - it says nothing matches and offers Clear filters", async () => {
    const user = userEvent.setup();
    myWork.get.mockImplementation((qs) => Promise.resolve(qs.includes("q=zzz") ? workBody() : workBody({ items: [item()], total: 1 })));
    wrap(<MyWorkPage me={{ display_name: "A" }} />);
    await screen.findByText("Review drawing");
    await user.type(screen.getByRole("textbox", { name: /search/i }), "zzz");
    const empty = await screen.findByText("No work items match the current filters.");
    expect(empty).toBeInTheDocument();
    expect(screen.queryByText("You're all caught up")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(await screen.findByText("Review drawing")).toBeInTheDocument();
  });

  it("shows loading first, then keeps the list on screen (marked busy) during a refresh", async () => {
    const user = userEvent.setup();
    const first = deferred();
    myWork.get.mockReturnValueOnce(first.promise);
    myWork.get.mockResolvedValue(workBody({ items: [item()], total: 1 }));
    wrap(<MyWorkPage me={{ display_name: "A" }} />);
    expect(await screen.findByText("Loading your work…")).toBeInTheDocument();
    first.resolve(workBody({ items: [item()], total: 1 }));
    await screen.findByText("Review drawing");

    const next = deferred();
    myWork.get.mockReturnValue(next.promise);
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findAllByText("Refreshing…")).not.toHaveLength(0);
    expect(screen.getByText("Review drawing")).toBeInTheDocument();
    expect(screen.queryByText("Loading your work…")).toBeNull();
    next.resolve(workBody({ items: [item()], total: 1 }));
    await waitFor(() => expect(screen.queryByText("Refreshing…")).toBeNull());
  });

  it("treats a permission refusal as unavailable, not as no work", async () => {
    myWork.get.mockRejectedValue(http(403));
    wrap(<MyWorkPage me={{ display_name: "A" }} />);
    expect(await screen.findByText("You don't have access to this")).toBeInTheDocument();
    expect(screen.queryByText("You're all caught up")).toBeNull();
  });

  it("shows a service failure as an error with retry, not as no work", async () => {
    const user = userEvent.setup();
    myWork.get.mockRejectedValueOnce(http(500, { requestId: "req-w" }));
    myWork.get.mockResolvedValue(workBody({ items: [item()], total: 1 }));
    wrap(<MyWorkPage me={{ display_name: "A" }} />);
    await waitFor(() => expect(document.body.textContent).toMatch(/Reference: req-w/));
    expect(screen.queryByText("You're all caught up")).toBeNull();
    const retry = screen.getAllByRole("button", { name: "Try again" })[0];
    await user.click(retry);
    expect(await screen.findByText("Review drawing")).toBeInTheDocument();
  });
});

const note = (over = {}) => ({ id: 1, subject: "Hello", event_type: "x", channel: "in_app", priority: "normal", read: false, created_at: new Date().toISOString(), ...over });

describe("Notifications empty states", () => {
  beforeEach(() => {
    notifications.meta.mockResolvedValue({ channels: [], priorities: [] });
    notifications.unreadCount.mockResolvedValue({ unread: 0 });
  });

  it("distinguishes never-had-any from nothing-unread", async () => {
    const user = userEvent.setup();
    notifications.inbox.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 25 });
    wrap(<NotificationsPage />);
    expect(await screen.findByText("No notifications yet")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Unread" }));
    expect(await screen.findByText("No unread notifications")).toBeInTheDocument();
  });

  it("a search with no matches says so and Clear filters restores the list", async () => {
    const user = userEvent.setup();
    notifications.inbox.mockImplementation((qs) =>
      Promise.resolve(qs.includes("q=nope") ? { items: [], total: 0, page: 1, pageSize: 25 } : { items: [note()], total: 1, page: 1, pageSize: 25 })
    );
    wrap(<NotificationsPage />);
    await screen.findByText("Hello");
    await user.type(screen.getByRole("textbox", { name: "Search" }), "nope");
    await user.click(screen.getByRole("button", { name: "Apply" }));
    expect(await screen.findByText("No notifications match the current filters.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(await screen.findByText("Hello")).toBeInTheDocument();
  });

  it("a permission refusal is not shown as an empty inbox", async () => {
    notifications.inbox.mockRejectedValue(http(403));
    wrap(<NotificationsPage />);
    expect(await screen.findByText(/do not have permission to view notifications/)).toBeInTheDocument();
    expect(screen.queryByText("No notifications yet")).toBeNull();
  });

  it("a service failure is not shown as an empty inbox", async () => {
    notifications.inbox.mockRejectedValue(http(500));
    wrap(<NotificationsPage />);
    expect(await screen.findByRole("button", { name: "Try again" })).toBeInTheDocument();
    expect(screen.queryByText("No notifications yet")).toBeNull();
  });
});

describe("Files list states", () => {
  beforeEach(() => {
    files.meta.mockResolvedValue({ file_statuses: [], file_categories: [] });
    files.folderTree.mockResolvedValue({ items: [] });
  });

  it("shows loading - not 'no files' - before the first answer", async () => {
    const d = deferred();
    files.list.mockReturnValue(d.promise);
    wrap(<FilesPage />);
    expect(await screen.findByText("Loading files…")).toBeInTheDocument();
    expect(screen.queryByText("No files in this folder")).toBeNull();
    d.resolve({ items: [], total: 0, page: 1, pageSize: 25 });
    expect(await screen.findByText("No files in this folder")).toBeInTheDocument();
  });

  it("offers Upload files from the empty state", async () => {
    const user = userEvent.setup();
    files.list.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 25 });
    wrap(<FilesPage />);
    await screen.findByText("No files in this folder");
    const buttons = screen.getAllByRole("button", { name: /Upload files/ });
    await user.click(buttons[buttons.length - 1]);
    expect(screen.getByRole("button", { name: "Close upload" })).toBeInTheDocument();
  });

  it("never claims the folder is empty when the list failed to load", async () => {
    files.list.mockRejectedValue(http(500));
    wrap(<FilesPage />);
    await waitFor(() => expect(screen.queryByText("Loading files…")).toBeNull());
    expect(screen.queryByText("No files in this folder")).toBeNull();
  });

  it("filtered-empty is 'no files match', with Clear filters", async () => {
    const user = userEvent.setup();
    files.list.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 25 });
    wrap(<FilesPage />);
    await screen.findByText("No files in this folder");
    await user.type(screen.getByRole("textbox", { name: "Search" }), "zzz");
    expect(await screen.findByText("No files match the current filters.", {}, { timeout: 2000 })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(await screen.findByText("No files in this folder")).toBeInTheDocument();
  });
});
