import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  iam: { workspace: vi.fn(), orgs: vi.fn(), users: vi.fn(), groups: vi.fn(), roles: vi.fn() },
  myWork: { get: vi.fn() },
  notifications: { unreadCount: vi.fn(), inbox: vi.fn() },
  pdm: { metrics: vi.fn() },
  bom: { metrics: vi.fn() },
  manufacturingQuality: { metrics: vi.fn() },
  objects: { list: vi.fn() },
}));
vi.mock("../aiApi.js", () => ({ ai: { capabilities: vi.fn(), agentApprovals: vi.fn() } }));

import { bom, iam, manufacturingQuality, myWork, notifications, objects, pdm } from "../api.js";
import { ai } from "../aiApi.js";
import DashboardPage from "./DashboardPage.jsx";

const me = { display_name: "Avery Chen", username: "avery" };
const http = (status, message = "x", extra = {}) => Object.assign(new Error(message), { status, method: "GET", ...extra });

function workspace(capabilities, tenant = { id: 1, code: "acme", name: "Acme Industries" }) {
  iam.workspace.mockResolvedValue({ user: { id: 1 }, tenant, capabilities });
}

function renderHome() {
  return render(
    <MemoryRouter>
      <DashboardPage me={me} />
    </MemoryRouter>
  );
}

const summaryBody = (over = {}) => ({
  due_soon_days: 3,
  sources: { workflow_task: { status: "ok" } },
  counts: { open: 0, tasks: 0, approvals: 0, queues: 0, overdue: 0, due_soon: 0, duplicates_suppressed: 0 },
  items: [],
  ...over,
});

const card = (name) => screen.getByRole("region", { name });
const queryCard = (name) => screen.queryByRole("region", { name });

beforeEach(() => {
  vi.clearAllMocks();
  myWork.get.mockResolvedValue(summaryBody());
  notifications.unreadCount.mockResolvedValue({ unread: 0 });
  notifications.inbox.mockResolvedValue({ items: [] });
  pdm.metrics.mockResolvedValue({ totals: { items: 12, revisions: 30, released_revisions: 20 } });
  bom.metrics.mockResolvedValue({ totals: { boms: 5, revisions: 9 }, boms_by_status: { DRAFT: 2 } });
  manufacturingQuality.metrics.mockResolvedValue({
    issues_by_status: { OPEN: 3, INVESTIGATING: 1, CLOSED: 9 },
    open_corrective_actions: 5,
    failed_inspections: 2,
  });
  objects.list.mockResolvedValue({ items: [] });
  iam.orgs.mockResolvedValue({ items: [], total: 3 });
  iam.users.mockResolvedValue({ items: [], total: 42 });
  iam.groups.mockResolvedValue({ items: [], total: 7 });
  iam.roles.mockResolvedValue({ items: [], total: 9 });
  ai.capabilities.mockRejectedValue(http(403, "Forbidden"));
  ai.agentApprovals.mockResolvedValue({ items: [], meta: { total: 0 } });
});

describe("welcome and context", () => {
  it("greets the user and names the organization from the server's answer", async () => {
    workspace({ tasks: true });
    renderHome();
    expect(await screen.findByRole("heading", { name: "My workspace" })).toBeInTheDocument();
    expect(screen.getByText("Acme Industries")).toBeInTheDocument();
    expect(screen.getByText(/(Hello|Good (morning|afternoon|evening)), Avery/)).toBeInTheDocument();
    expect(screen.getByRole("list", { name: "Your workspaces" })).toHaveTextContent("My workspace");
  });

  it("shows a loading state while it works out what the user can access", () => {
    iam.workspace.mockReturnValue(new Promise(() => {}));
    renderHome();
    expect(screen.getByRole("status")).toHaveTextContent("Loading your workspace");
  });

  it("shows nothing but an explanation and a retry when access cannot be determined", async () => {
    iam.workspace.mockRejectedValueOnce(http(503));
    renderHome();
    expect(await screen.findByText(/couldn't work out what you have access to/)).toBeInTheDocument();
    expect(myWork.get).not.toHaveBeenCalled();
    expect(pdm.metrics).not.toHaveBeenCalled();
    workspace({ tasks: true });
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Acme Industries")).toBeInTheDocument();
  });
});

describe("workspaces by capability", () => {
  it("platform administrator: platform and organization administration, tenants shortcut, organization counts", async () => {
    workspace({ platform_admin: true, users: true, groups: true, roles: true, organizations: true, config_update: true, tasks: true });
    renderHome();
    const chips = await screen.findByRole("list", { name: "Your workspaces" });
    expect(chips).toHaveTextContent("Platform administration");
    expect(chips).toHaveTextContent("Organization administration");
    const overview = await screen.findByRole("region", { name: "Organization overview" });
    await waitFor(() => expect(overview).toHaveTextContent("42"));
    expect(overview).toHaveTextContent("3");
    expect(within(card("Quick actions")).getByRole("link", { name: "Tenants" })).toHaveAttribute("href", "/tenants");
  });

  it("organization administrator: administration without platform entries", async () => {
    workspace({ users: true, groups: true, roles: true, organizations: true, config_update: true });
    renderHome();
    const chips = await screen.findByRole("list", { name: "Your workspaces" });
    expect(chips).toHaveTextContent("Organization administration");
    expect(chips).not.toHaveTextContent("Platform administration");
    expect(screen.queryByRole("link", { name: "Tenants" })).toBeNull();
    expect(await screen.findByRole("region", { name: "Organization overview" })).toBeInTheDocument();
    expect(within(card("Quick actions")).getByRole("link", { name: "Getting started" })).toHaveAttribute("href", "/onboarding");
  });

  it("engineering user: product and BOM figures, nothing from quality or administration", async () => {
    workspace({ pdm: true, pdm_metrics: true, bom: true, bom_metrics: true, tasks: true });
    renderHome();
    const product = await screen.findByRole("region", { name: "Product data" });
    await waitFor(() => expect(product).toHaveTextContent("12"));
    expect(product).toHaveTextContent("Released revisions");
    expect(await screen.findByRole("region", { name: "Bills of material" })).toHaveTextContent("In draft");
    expect(queryCard("Manufacturing & quality")).toBeNull();
    expect(queryCard("Organization overview")).toBeNull();
    expect(manufacturingQuality.metrics).not.toHaveBeenCalled();
    expect(iam.users).not.toHaveBeenCalled();
    expect(screen.getByRole("list", { name: "Your workspaces" })).toHaveTextContent("Engineering / PLM");
  });

  it("quality user: the quality card with figures derived from the server's counts", async () => {
    workspace({ mfq: true, mfq_metrics: true, mfq_issues: true });
    renderHome();
    const quality = await screen.findByRole("region", { name: "Manufacturing & quality" });
    await waitFor(() => expect(quality).toHaveTextContent("Active quality issues"));
    expect(within(quality).getByText("4")).toBeInTheDocument(); // 3 open + 1 investigating, closed excluded
    expect(quality).toHaveTextContent("Open corrective actions");
    expect(queryCard("Product data")).toBeNull();
    expect(pdm.metrics).not.toHaveBeenCalled();
    expect(screen.getByRole("list", { name: "Your workspaces" })).toHaveTextContent("Quality");
  });

  it("several responsibilities: the combination of sections", async () => {
    workspace({ pdm: true, pdm_metrics: true, mfq: true, mfq_metrics: true, mfq_issues: true, tasks: true, users: true });
    renderHome();
    const chips = await screen.findByRole("list", { name: "Your workspaces" });
    expect(chips).toHaveTextContent("Engineering / PLM");
    expect(chips).toHaveTextContent("Quality");
    expect(chips).toHaveTextContent("Organization administration");
    expect(await screen.findByRole("region", { name: "Product data" })).toBeInTheDocument();
    expect(await screen.findByRole("region", { name: "Manufacturing & quality" })).toBeInTheDocument();
    expect(screen.getByText(/A combined view of the areas you work in\./)).toBeInTheDocument();
  });

  it("restricted user: only their work, and no other module is even requested", async () => {
    workspace({ tasks: true, notifications: true });
    renderHome();
    expect(await screen.findByRole("region", { name: "My work" })).toBeInTheDocument();
    expect(queryCard("Product data")).toBeNull();
    expect(queryCard("Bills of material")).toBeNull();
    expect(queryCard("Manufacturing & quality")).toBeNull();
    expect(queryCard("Organization overview")).toBeNull();
    for (const fn of [pdm.metrics, bom.metrics, manufacturingQuality.metrics, objects.list, iam.users, iam.orgs]) {
      expect(fn).not.toHaveBeenCalled();
    }
  });

  it("a user with no capabilities sees an empty but valid workspace", async () => {
    workspace({});
    renderHome();
    expect(await screen.findByRole("heading", { name: "My workspace" })).toBeInTheDocument();
    expect(myWork.get).not.toHaveBeenCalled();
    expect(queryCard("My work")).toBeNull();
    expect(queryCard("Quick actions")).toBeNull();
  });
});

describe("my work", () => {
  it("summarizes the server's counts and top items and links into the My work page", async () => {
    workspace({ tasks: true, notifications: true });
    myWork.get.mockResolvedValue(
      summaryBody({
        counts: { open: 6, tasks: 4, approvals: 2, queues: 0, overdue: 1, due_soon: 2 },
        items: [
          { key: "workflow_task:2", title: "Sign off ECO", source_label: "Workflow tasks", overdue: true, due_soon: false },
          { key: "workflow_approval:9", title: "Approve release", source_label: "Workflow approvals", overdue: false, due_soon: true },
        ],
      })
    );
    notifications.unreadCount.mockResolvedValue({ unread: 5 });
    renderHome();
    const work = await screen.findByRole("region", { name: "My work" });
    await waitFor(() => expect(within(work).getByText("Sign off ECO")).toBeInTheDocument());
    expect(within(work).getByText("awaiting your approval").parentElement).toHaveTextContent("2");
    expect(within(work).getByText("open items").parentElement).toHaveTextContent("6");
    expect(within(work).getByText("overdue").parentElement).toHaveTextContent("1");
    expect(within(work).getByText("due soon").parentElement).toHaveTextContent("2");
    expect(within(work).getByText("unread notifications").parentElement).toHaveTextContent("5");
    expect(within(work).getByRole("link", { name: "Open My work" })).toHaveAttribute("href", "/my-work");
    expect(within(work).getByRole("link", { name: "Sign off ECO" })).toHaveAttribute("href", "/my-work");
    expect(within(work).getByText(/overdue/, { selector: "span.muted" })).toBeInTheDocument();
    expect(myWork.get).toHaveBeenCalledWith("?pageSize=5");
  });

  it("says plainly that nothing is waiting, which is not the same as a failure", async () => {
    workspace({ tasks: true });
    renderHome();
    expect(await screen.findByText("Nothing is waiting for you right now.")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows dashes, not zeros, and a retry when the figures could not be loaded", async () => {
    workspace({ tasks: true });
    myWork.get.mockRejectedValueOnce(http(500, "x", { requestId: "req-mw" }));
    renderHome();
    const work = await screen.findByRole("region", { name: "My work" });
    await waitFor(() => expect(within(work).getByText("open items").parentElement).toHaveTextContent("—"));
    expect(within(work).getByRole("alert")).toHaveTextContent("Reference: req-mw");
    expect(within(work).queryByText("Nothing is waiting for you right now.")).toBeNull();
    await userEvent.click(within(work).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(within(work).getByText("open items").parentElement).toHaveTextContent("0"));
  });

  it("does not claim the list is complete when one source failed", async () => {
    workspace({ tasks: true });
    myWork.get.mockResolvedValue(summaryBody({ sources: { workflow_task: { status: "ok" }, quality_action: { status: "error", request_id: "r" } } }));
    renderHome();
    expect(await screen.findByText(/figures may be incomplete/)).toBeInTheDocument();
    expect(screen.queryByText("Nothing is waiting for you right now.")).toBeNull();
  });

  it("adds AI agent approvals to the totals exactly as the My work page does", async () => {
    workspace({ tasks: true });
    myWork.get.mockResolvedValue(summaryBody({ counts: { open: 3, tasks: 2, approvals: 1, queues: 0, overdue: 0, due_soon: 0 } }));
    ai.capabilities.mockResolvedValue({ features: { chat: "available" } });
    ai.agentApprovals.mockResolvedValue({ items: [], meta: { total: 4 } });
    renderHome();
    const work = await screen.findByRole("region", { name: "My work" });
    await waitFor(() => expect(within(work).getByText("awaiting your approval").parentElement).toHaveTextContent("5"));
    expect(within(work).getByText("open items").parentElement).toHaveTextContent("7");
  });

  it("is hidden for a user with no work capability at all, and asks nothing", async () => {
    workspace({ pdm_metrics: true });
    renderHome();
    await screen.findByRole("region", { name: "Product data" });
    expect(queryCard("My work")).toBeNull();
    expect(myWork.get).not.toHaveBeenCalled();
  });
});

describe("business overview data correctness", () => {
  it("shows a real zero as 0", async () => {
    workspace({ pdm_metrics: true });
    pdm.metrics.mockResolvedValue({ totals: { items: 0, revisions: 0, released_revisions: 0 } });
    renderHome();
    const product = await screen.findByRole("region", { name: "Product data" });
    await waitFor(() => expect(within(product).getAllByText("0")).toHaveLength(3));
  });

  it("does not turn missing data into zeros", async () => {
    workspace({ pdm_metrics: true });
    pdm.metrics.mockResolvedValue({});
    renderHome();
    const product = await screen.findByRole("region", { name: "Product data" });
    await waitFor(() => expect(product).toHaveTextContent("not available right now"));
    expect(within(product).queryByText("0")).toBeNull();
  });

  it("a failing card explains itself and can be retried without disturbing the others", async () => {
    workspace({ pdm_metrics: true, bom_metrics: true });
    pdm.metrics.mockRejectedValueOnce(http(503, "x", { requestId: "req-pdm" }));
    renderHome();
    const product = await screen.findByRole("region", { name: "Product data" });
    await waitFor(() => expect(within(product).getByRole("status")).toHaveTextContent("Temporarily unavailable"));
    expect(product).toHaveTextContent("Reference: req-pdm");
    expect(await screen.findByRole("region", { name: "Bills of material" })).toHaveTextContent("5");
    await userEvent.click(within(product).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(product).toHaveTextContent("Released revisions"));
    expect(pdm.metrics).toHaveBeenCalledTimes(2);
  });

  it("hides a section the server refuses even though the capability said yes (no error, no number)", async () => {
    workspace({ mfq_metrics: true, pdm_metrics: true });
    manufacturingQuality.metrics.mockRejectedValue(http(403, "Forbidden"));
    renderHome();
    expect(await screen.findByRole("region", { name: "Product data" })).toBeInTheDocument();
    await waitFor(() => expect(manufacturingQuality.metrics).toHaveBeenCalled());
    expect(queryCard("Manufacturing & quality")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows loading before the figures arrive", async () => {
    workspace({ pdm_metrics: true });
    pdm.metrics.mockReturnValue(new Promise(() => {}));
    renderHome();
    const product = await screen.findByRole("region", { name: "Product data" });
    expect(within(product).getByRole("status")).toHaveTextContent("Loading product data");
  });
});

describe("recent activity and navigation", () => {
  it("links recent records and notifications to their pages", async () => {
    workspace({ objects: true, notifications: true });
    objects.list.mockResolvedValue({
      items: [{ id: 17, name: "Pump housing", code: "P-17", type: { name: "Part" }, updated_at: "2026-03-04 10:00:00" }],
    });
    notifications.inbox.mockResolvedValue({ items: [{ id: 3, subject: "ECO released", created_at: "2026-03-05 08:00:00" }] });
    renderHome();
    const recent = await screen.findByRole("region", { name: "Recent activity" });
    expect(await within(recent).findByRole("link", { name: "Pump housing" })).toHaveAttribute("href", "/objects/17");
    expect(within(recent).getByRole("link", { name: "ECO released" })).toHaveAttribute("href", "/notifications");
    expect(objects.list.mock.calls[0][0]).toContain("sort=updated_at");
  });

  it("shows an empty state for no records", async () => {
    workspace({ objects: true });
    renderHome();
    expect(await screen.findByText("No records yet.")).toBeInTheDocument();
  });

  it("quick actions link only to authorized capabilities", async () => {
    workspace({ tasks: true, pdm: true, bom: false, mfq: false });
    renderHome();
    const actions = await screen.findByRole("region", { name: "Quick actions" });
    expect(within(actions).getByRole("link", { name: "Product data" })).toHaveAttribute("href", "/pdm");
    expect(within(actions).getByRole("link", { name: "My tasks & approvals" })).toHaveAttribute("href", "/workflows");
    expect(within(actions).queryByRole("link", { name: "Bills of material" })).toBeNull();
    expect(within(actions).queryByRole("link", { name: "Manufacturing & quality" })).toBeNull();
  });
});

describe("AI capabilities", () => {
  it("lists only the AI features the service reports as available", async () => {
    workspace({ tasks: true });
    ai.capabilities.mockResolvedValue({ features: { chat: "available", search: "not_enabled", knowledge_index: "available", agents_execute: "external" } });
    renderHome();
    const aiCard = await screen.findByRole("region", { name: "AI capabilities" });
    expect(within(aiCard).getByRole("link", { name: "Copilot" })).toHaveAttribute("href", "/ai/chat");
    expect(within(aiCard).getByRole("link", { name: "Knowledge sources" })).toHaveAttribute("href", "/ai/knowledge");
    expect(within(aiCard).queryByRole("link", { name: "AI search" })).toBeNull();
    expect(within(aiCard).queryByRole("link", { name: "Agents" })).toBeNull();
  });

  it("hides the AI section from a user the AI service refuses", async () => {
    workspace({ tasks: true });
    renderHome();
    await screen.findByRole("region", { name: "My work" });
    await waitFor(() => expect(ai.capabilities).toHaveBeenCalled());
    expect(queryCard("AI capabilities")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("explains an AI outage in the AI section only", async () => {
    workspace({ tasks: true });
    ai.capabilities.mockRejectedValue(Object.assign(http(503, "x", { requestId: "ai-9" }), { name: "AiApiError", code: "service_unavailable" }));
    renderHome();
    const aiCard = await screen.findByRole("region", { name: "AI capabilities" });
    await waitFor(() => expect(aiCard).toHaveTextContent("The AI service isn't available"));
    expect(aiCard).toHaveTextContent("Reference: ai-9");
    expect(await screen.findByRole("region", { name: "My work" })).toBeInTheDocument();
  });
});

describe("tenant isolation", () => {
  it("shows the organization the server reports and requests only module data through tenant-scoped APIs", async () => {
    workspace({ pdm_metrics: true }, { id: 2, code: "globex", name: "Globex Corp" });
    renderHome();
    expect(await screen.findByText("Globex Corp")).toBeInTheDocument();
    expect(screen.queryByText("Acme Industries")).toBeNull();
    // The page never names a tenant itself: the calls carry no tenant parameter.
    expect(pdm.metrics).toHaveBeenCalledWith();
    expect(iam.workspace).toHaveBeenCalledWith();
  });
});
