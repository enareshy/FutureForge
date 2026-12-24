import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  jobs: {
    get: vi.fn(), history: vi.fn(), dependencies: vi.fn(), children: vi.fn(), result: vi.fn(),
    retry: vi.fn(), pause: vi.fn(), resume: vi.fn(), cancel: vi.fn(), addDependency: vi.fn(),
  },
  notifications: {
    meta: vi.fn(), inbox: vi.fn(), unreadCount: vi.fn(), markRead: vi.fn(), markUnread: vi.fn(),
    archive: vi.fn(), remove: vi.fn(), markAllRead: vi.fn(), archiveAllRead: vi.fn(),
  },
  iam: { groups: vi.fn(), orgs: vi.fn(), createGroup: vi.fn() },
}));
vi.mock("../components/NotificationPreferencesPanel.jsx", () => ({ default: () => null }));

import { jobs, notifications, iam } from "../api.js";
import { FeedbackProvider } from "../feedback/FeedbackProvider.jsx";
import JobDetailPage from "./JobDetailPage.jsx";
import NotificationsPage from "./NotificationsPage.jsx";
import GroupsPage from "./GroupsPage.jsx";
import NotificationBell from "../components/NotificationBell.jsx";
import { internalPath, externalUrl } from "../components/notificationLinks.js";

const wrap = (ui, path = "/") =>
  render(
    <FeedbackProvider>
      <MemoryRouter initialEntries={[path]}>{ui}</MemoryRouter>
    </FeedbackProvider>
  );
const fail = (status, extra = {}) => Object.assign(new Error("Request failed"), { status, requestId: "req-7", ...extra });

describe("JobDetailPage actions", () => {
  beforeEach(() => {
    jobs.get.mockResolvedValue({ id: 1, name: "Nightly", status: "failed", job_ref: "J1", job_type_code: "T", source_module: "m", retry_count: 0, max_retries: 3 });
    jobs.history.mockResolvedValue({ items: [] });
    jobs.dependencies.mockResolvedValue({ upstream: [], downstream: [] });
    jobs.children.mockResolvedValue({ items: [] });
    jobs.result.mockResolvedValue(null);
  });
  const open = () => wrap(<Routes><Route path="/jobs/:id" element={<JobDetailPage />} /></Routes>, "/jobs/1");

  it("shows a success toast only after the retry succeeds, and reloads the job", async () => {
    const user = userEvent.setup();
    jobs.retry.mockResolvedValue({});
    open();
    await user.click(await screen.findByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Job retried.")).toBeInTheDocument();
    expect(jobs.get).toHaveBeenCalledTimes(2);
  });

  it("shows an error toast with guidance and reference, and no success toast, when retry fails", async () => {
    const user = userEvent.setup();
    jobs.retry.mockRejectedValue(fail(409, { method: "POST", message: "Job is already running" }));
    open();
    await user.click(await screen.findByRole("button", { name: "Retry" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Job is already running");
    expect(alert).toHaveTextContent("Reference: req-7");
    expect(screen.queryByText("Job retried.")).toBeNull();
  });
});

const item = (over = {}) => ({
  id: 1, subject: "Approve ECR-9", event_type: "workflow", channel: "in_app", priority: "high", read: false,
  created_at: new Date(Date.now() - 5 * 60000).toISOString(), deep_link: "/change/9", ...over,
});

describe("NotificationsPage", () => {
  beforeEach(() => {
    notifications.meta.mockResolvedValue({ channels: [], priorities: [] });
    notifications.unreadCount.mockResolvedValue({ unread: 1 });
    notifications.inbox.mockResolvedValue({ items: [item()], total: 1, page: 1, pageSize: 25 });
  });

  it("marks an unread notification read when it is opened and updates the indicator", async () => {
    const user = userEvent.setup();
    notifications.markRead.mockResolvedValue(item({ read: true }));
    wrap(<NotificationsPage />);
    expect(await screen.findByText("new")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Approve ECR-9" }));
    await waitFor(() => expect(notifications.markRead).toHaveBeenCalledWith(1));
    await waitFor(() => expect(screen.queryByText("new")).toBeNull());
    expect(screen.getByRole("dialog", { name: "Approve ECR-9" })).toBeInTheDocument();
  });

  it("links to the related record inside the app, and shows relative time", async () => {
    const user = userEvent.setup();
    notifications.markRead.mockResolvedValue(item({ read: true }));
    wrap(<NotificationsPage />);
    expect(await screen.findByText("5m ago")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Approve ECR-9" }));
    expect(await screen.findByRole("link", { name: /Open related item/ })).toHaveAttribute("href", "/change/9");
  });

  it("does not render an unsafe deep link", async () => {
    const user = userEvent.setup();
    notifications.inbox.mockResolvedValue({ items: [item({ read: true, deep_link: "javascript:alert(1)" })], total: 1, page: 1, pageSize: 25 });
    wrap(<NotificationsPage />);
    await user.click(await screen.findByRole("button", { name: "Approve ECR-9" }));
    expect(screen.queryByRole("link", { name: /Open related item/ })).toBeNull();
  });

  it("toasts after archive succeeds and on a failed mark-all-read, with the reference", async () => {
    const user = userEvent.setup();
    notifications.archive.mockResolvedValue({});
    notifications.markAllRead.mockRejectedValue(fail(500, { method: "POST" }));
    wrap(<NotificationsPage />);
    await screen.findByText("Approve ECR-9");
    await user.click(screen.getByRole("button", { name: "Archive" }));
    expect(await screen.findByText("Notification archived.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Mark all read" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Reference: req-7");
  });

  it("shows loading, empty and error-with-retry states", async () => {
    const user = userEvent.setup();
    let resolve;
    notifications.inbox.mockReturnValueOnce(new Promise((r) => (resolve = r)));
    wrap(<NotificationsPage />);
    expect(await screen.findByText("Loading notifications…")).toBeInTheDocument();
    resolve({ items: [], total: 0, page: 1, pageSize: 25 });
    expect(await screen.findByText("No notifications yet")).toBeInTheDocument();

    notifications.inbox.mockRejectedValueOnce(fail(503, { method: "GET" }));
    await user.click(screen.getByRole("button", { name: "Unread" }));
    const notice = (await screen.findByText("Temporarily unavailable")).closest(".error-notice");
    expect(notice).toHaveTextContent("Reference: req-7");
    expect(screen.queryByText("No notifications yet")).toBeNull();
    notifications.inbox.mockResolvedValueOnce({ items: [item()], total: 1, page: 1, pageSize: 25 });
    await user.click(within(notice).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Approve ECR-9")).toBeInTheDocument();
  });
});

describe("NotificationBell", () => {
  function Where() {
    return <div data-testid="where">{useLocation().pathname}</div>;
  }
  beforeEach(() => {
    notifications.unreadCount.mockResolvedValue({ unread: 3 });
    notifications.markRead.mockResolvedValue({});
  });
  async function openFirst(deep_link) {
    const user = userEvent.setup();
    notifications.inbox.mockResolvedValue({ items: [item({ deep_link })] });
    wrap(<><NotificationBell /><Where /></>);
    await user.click(await screen.findByRole("button", { name: "Notifications, 3 unread" }));
    await user.click(screen.getByText("Approve ECR-9"));
  }

  it("announces the unread count, marks read and navigates to an in-app record", async () => {
    await openFirst("/change/9");
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/change/9"));
    expect(notifications.markRead).toHaveBeenCalledWith(1);
  });

  it("falls back to the inbox for an unsafe link", async () => {
    await openFirst("//evil.example/x");
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/notifications"));
  });
});

describe("link helpers", () => {
  it("accepts only in-app paths for the router", () => {
    expect(internalPath("/a/b?x=1")).toBe("/a/b?x=1");
    for (const bad of ["//x.com", "javascript:alert(1)", "https://x.com", "/\\x", "", null]) expect(internalPath(bad)).toBeNull();
    expect(externalUrl("https://x.com/a")).toBe("https://x.com/a");
    expect(externalUrl("javascript:alert(1)")).toBeNull();
  });
});

describe("GroupsPage create feedback", () => {
  beforeEach(() => {
    iam.groups.mockResolvedValue({ items: [], total: 0 });
    iam.orgs.mockResolvedValue({ items: [] });
  });
  it("toasts success only after create succeeds; a failure stays beside the form", async () => {
    const user = userEvent.setup();
    iam.createGroup.mockRejectedValueOnce(fail(500, { method: "POST" })).mockResolvedValueOnce({});
    wrap(<GroupsPage />);
    await user.click((await screen.findAllByRole("button", { name: "New group" }))[0]);
    await user.type(await screen.findByLabelText(/^Name/), "QA");
    await user.type(screen.getByLabelText(/^Code/), "qa");
    await user.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(iam.createGroup).toHaveBeenCalledTimes(1));
    expect(screen.queryByText("Group QA created.")).toBeNull();
    await user.click(await screen.findByRole("button", { name: "Create" }));
    expect(await screen.findByText("Group QA created.")).toBeInTheDocument();
  });
});
