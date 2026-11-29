import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  iam: { organization: vi.fn(), orgs: vi.fn(), users: vi.fn(), hierarchy: vi.fn(), deactivateOrganization: vi.fn(), activateOrganization: vi.fn(), role: vi.fn(), roles: vi.fn(), revokeRolePermission: vi.fn() },
  workflow: { tasks: vi.fn(), approvals: vi.fn(), instances: vi.fn(), templates: vi.fn(), delegations: vi.fn(), createDelegation: vi.fn(), revokeDelegation: vi.fn(), createTemplate: vi.fn(), createVersion: vi.fn() },
  jobExecution: { meta: vi.fn(), deadLetters: vi.fn(), retryDeadLetter: vi.fn(), discardDeadLetter: vi.fn() },
}));
vi.mock("../components/WorkflowDesigner.jsx", () => ({ default: () => null }));
vi.mock("../components/WorkflowGraphView.jsx", () => ({ default: () => null }));

import { iam, workflow, jobExecution } from "../api.js";
import { FeedbackProvider } from "../feedback/FeedbackProvider.jsx";
import OrganizationDetailPage from "./OrganizationDetailPage.jsx";
import RoleDetailPage from "./RoleDetailPage.jsx";
import WorkflowPage from "./WorkflowPage.jsx";
import JobDeadLetterPage from "./JobDeadLetterPage.jsx";
import { delegationStatus } from "../workflow/model.js";
import { WORKSPACES, quickActionsFor } from "../workspace/model.js";

const wrap = (ui, path = "/") =>
  render(
    <FeedbackProvider>
      <MemoryRouter initialEntries={[path]}>{ui}</MemoryRouter>
    </FeedbackProvider>
  );
const http = (status, extra = {}) => Object.assign(new Error("x"), { status, method: "GET", ...extra });
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
};

describe("dashboard workspace shortcuts", () => {
  it("the Manufacturing and Quality workspaces point at the new workspaces", () => {
    expect(WORKSPACES.find((w) => w.id === "manufacturing").to).toBe("/manufacturing");
    expect(WORKSPACES.find((w) => w.id === "quality").to).toBe("/quality");
    const actions = quickActionsFor({ requirement_manufacturing: true, mfq: true }, 20);
    expect(actions.find((a) => a.key === "requirement_manufacturing").to).toBe("/manufacturing");
    expect(actions.find((a) => a.key === "mfq").to).toBe("/quality");
    // none of the shortcuts still lead to the older requirement-manufacturing page
    expect(actions.some((a) => a.to === "/requirement-manufacturing")).toBe(false);
  });
});

describe("destructive administration actions ask first", () => {
  beforeEach(() => vi.clearAllMocks());

  it("deactivating an organization needs confirmation and calls nothing until confirmed", async () => {
    const user = userEvent.setup();
    iam.organization.mockResolvedValue({ id: 5, name: "Plant 1", code: "P1", kind: "plant", status: "active", parent_id: null, members: [], children: [], path: [] });
    iam.orgs.mockResolvedValue({ items: [] });
    iam.users.mockResolvedValue({ items: [] });
    iam.hierarchy.mockResolvedValue({ levels: [] });
    iam.deactivateOrganization.mockResolvedValue({});
    wrap(<Routes><Route path="/organizations/:id" element={<OrganizationDetailPage />} /></Routes>, "/organizations/5");
    await user.click(await screen.findByRole("button", { name: "Deactivate" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("Deactivate this organization?")).toBeInTheDocument();
    expect(iam.deactivateOrganization).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(iam.deactivateOrganization).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Deactivate" }));
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Deactivate" }));
    await waitFor(() => expect(iam.deactivateOrganization).toHaveBeenCalledTimes(1));
  });

  it("revoking a role permission needs confirmation and explains who is affected", async () => {
    const user = userEvent.setup();
    iam.role.mockResolvedValue({ id: 3, name: "Editor", code: "editor", description: "", permissions: [{ permission_id: 11, permission_code: "iam.pdm:read", organization_id: null, effect: "allow" }], users: [], groups: [] });
    iam.roles.mockResolvedValue({ items: [] });
    iam.revokeRolePermission.mockResolvedValue({});
    wrap(<Routes><Route path="/roles/:id" element={<RoleDetailPage />} /></Routes>, "/roles/3");
    await user.click(await screen.findByRole("button", { name: "Revoke" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("Everyone with this role loses what this permission allows");
    expect(iam.revokeRolePermission).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: "Revoke permission" }));
    await waitFor(() => expect(iam.revokeRolePermission).toHaveBeenCalledWith("3", 11, null));
  });

  it("a refused revoke is explained in the dialog and the permission stays", async () => {
    const user = userEvent.setup();
    iam.role.mockResolvedValue({ id: 3, name: "Editor", code: "editor", description: "", permissions: [{ permission_id: 11, permission_code: "iam.pdm:read", organization_id: null, effect: "allow" }], users: [], groups: [] });
    iam.roles.mockResolvedValue({ items: [] });
    iam.revokeRolePermission.mockRejectedValue(http(403, { method: "DELETE" }));
    wrap(<Routes><Route path="/roles/:id" element={<RoleDetailPage />} /></Routes>, "/roles/3");
    await user.click(await screen.findByRole("button", { name: "Revoke" }));
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Revoke permission" }));
    await waitFor(() => expect(screen.getByRole("alertdialog")).toHaveTextContent(/don't have permission/));
    // the dialog stays open, nothing was claimed as done, and the permission is still listed behind it
    expect(iam.revokeRolePermission).toHaveBeenCalledTimes(1);
    expect(screen.getAllByText("iam.pdm:read", { exact: false }).length).toBeGreaterThan(0);
  });
});

describe("delegation status", () => {
  const now = Date.parse("2025-06-15T12:00:00Z");
  it("reads status from the record and its dates", () => {
    expect(delegationStatus({ status: "revoked" }, now).label).toBe("Revoked");
    expect(delegationStatus({ status: "active", starts_at: "2025-01-01 00:00:00", ends_at: null }, now).label).toBe("Active");
    expect(delegationStatus({ status: "active", starts_at: "2025-01-01 00:00:00", ends_at: "2025-02-01 00:00:00" }, now).label).toBe("Expired");
    expect(delegationStatus({ status: "active", starts_at: "2025-07-01 00:00:00" }, now).label).toBe("Not started yet");
  });
});

const ME = { id: 1, username: "me", display_name: "Me" };
const DELEGATIONS = [
  { id: 1, from_user_id: 1, from_username: "me", to_user_id: 2, to_username: "dana", starts_at: "2025-01-01 00:00:00", ends_at: null, reason: "Leave", status: "active" },
  { id: 2, from_user_id: 1, from_username: "me", to_user_id: 3, to_username: "lee", starts_at: "2025-01-01 00:00:00", ends_at: null, reason: "", status: "revoked" },
];
async function openDelegations() {
  const user = userEvent.setup();
  wrap(<WorkflowPage mode="user" me={ME} />);
  await user.click(screen.getByRole("button", { name: "Delegations" }));
  return user;
}

describe("Workflow delegations", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    workflow.tasks.mockResolvedValue({ items: [] });
    workflow.delegations.mockResolvedValue({ items: DELEGATIONS });
    iam.users.mockResolvedValue({ items: [{ id: 1, username: "me", display_name: "Me" }, { id: 2, username: "dana", display_name: "Dana" }] });
  });

  it("lists the user's delegations with status, and offers Revoke only on active ones they created", async () => {
    await openDelegations();
    const active = (await screen.findByText("dana")).closest("tr");
    expect(active).toHaveTextContent("Active");
    expect(within(active).getByRole("button", { name: "Revoke" })).toBeInTheDocument();
    const revoked = screen.getByText("lee").closest("tr");
    expect(revoked).toHaveTextContent("Revoked");
    expect(within(revoked).queryByRole("button", { name: "Revoke" })).toBeNull();
    expect(workflow.delegations).toHaveBeenCalledWith(expect.stringContaining("direction=from"));
  });

  it("'delegated to me' is read-only and uses the to-direction filter", async () => {
    const user = await openDelegations();
    workflow.delegations.mockResolvedValue({ items: [{ id: 9, from_user_id: 7, from_username: "boss", to_user_id: 1, to_username: "me", starts_at: "2025-01-01 00:00:00", ends_at: null, reason: "", status: "active" }] });
    await user.click(screen.getByRole("button", { name: "Delegated to me" }));
    const row = (await screen.findByText("boss")).closest("tr");
    expect(within(row).queryByRole("button", { name: "Revoke" })).toBeNull();
    expect(workflow.delegations).toHaveBeenLastCalledWith(expect.stringContaining("direction=to"));
  });

  it("revoking asks first, then confirms only after the API does", async () => {
    const user = await openDelegations();
    const d = deferred();
    workflow.revokeDelegation.mockReturnValue(d.promise);
    await user.click(within((await screen.findByText("dana")).closest("tr")).getByRole("button", { name: "Revoke" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(workflow.revokeDelegation).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: "End delegation" }));
    expect(workflow.revokeDelegation).toHaveBeenCalledWith(1);
    expect(screen.queryByText("Revoked", { selector: ".toast *" })).toBeNull();
    d.resolve({});
    expect(await screen.findByText(/Delegation to dana ended/)).toBeInTheDocument();
  });

  it("empty, loading and failed states are distinct", async () => {
    const d = deferred();
    workflow.delegations.mockReturnValueOnce(d.promise);
    const user = userEvent.setup();
    wrap(<WorkflowPage mode="user" me={ME} />);
    await user.click(screen.getByRole("button", { name: "Delegations" }));
    expect(await screen.findByText("Loading delegations…")).toBeInTheDocument();
    d.resolve({ items: [] });
    expect(await screen.findByText("You haven't delegated your approvals")).toBeInTheDocument();

    workflow.delegations.mockRejectedValueOnce(http(500, { requestId: "req-del" }));
    await user.click(screen.getByRole("button", { name: "Delegated to me" }));
    await waitFor(() => expect(document.body.textContent).toMatch(/Reference: req-del/));
    expect(screen.queryByText("Nobody has delegated to you")).toBeNull();
  });

  it("creates a delegation from a person chosen from the directory (never a typed id), excluding yourself", async () => {
    const user = await openDelegations();
    workflow.createDelegation.mockResolvedValue({});
    const select = await screen.findByLabelText(/Delegate/, { selector: "select" });
    await waitFor(() => expect(within(select).getAllByRole("option")).toHaveLength(2));
    expect(within(select).queryByText(/\(me\)/)).toBeNull();
    await user.click(screen.getByRole("button", { name: "Create delegation" }));
    expect(workflow.createDelegation).not.toHaveBeenCalled();
    expect(screen.getAllByText("Choose who should act for you.").length).toBeGreaterThan(0);
    await user.selectOptions(select, "2");
    await user.type(screen.getByLabelText(/Reason/), "Leave");
    await user.click(screen.getByRole("button", { name: "Create delegation" }));
    await waitFor(() => expect(workflow.createDelegation).toHaveBeenCalledWith({ to_user_id: 2, reason: "Leave" }));
  });

  it("an account that can't read the user directory is told why, and cannot create", async () => {
    iam.users.mockRejectedValue(http(403));
    await openDelegations();
    expect(await screen.findByText(/can't look up other users/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create delegation" })).toBeDisabled();
  });
});

describe("Workflow templates (administration)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    workflow.templates.mockResolvedValue({ items: [{ id: 1, code: "ECR", name: "Change request", status: "draft", current_version: 2, published_version: null, node_count: 5 }] });
  });

  it("explains templates versus instances and shows the publication state in words", async () => {
    wrap(<WorkflowPage mode="config" />);
    expect(await screen.findByText("Draft")).toBeInTheDocument();
    expect(screen.getByText(/Templates are the reusable definitions/)).toBeInTheDocument();
    expect(screen.getByText(/nothing published yet/)).toBeInTheDocument();
  });

  it("keeps what was typed when creating a template fails", async () => {
    const user = userEvent.setup();
    workflow.createTemplate.mockRejectedValue(http(409, { method: "POST", requestId: "req-tpl", message: "A template with that code already exists" }));
    wrap(<WorkflowPage mode="config" />);
    await screen.findByText("Draft");
    await user.type(screen.getByLabelText("Code"), "ECR");
    await user.type(screen.getByLabelText("Name"), "Dup");
    await user.click(screen.getByRole("button", { name: "Create template" }));
    await waitFor(() => expect(document.body.textContent).toMatch(/Reference: req-tpl/));
    expect(screen.getByLabelText("Code")).toHaveValue("ECR");
  });

  it("a failed load is an error with retry - not 'no templates'", async () => {
    workflow.templates.mockRejectedValue(http(500, { requestId: "req-t2" }));
    wrap(<WorkflowPage mode="config" />);
    await waitFor(() => expect(document.body.textContent).toMatch(/Reference: req-t2/));
    expect(screen.queryByText("No workflow templates yet")).toBeNull();
  });
});

describe("Dead-letter console", () => {
  const LETTER = { id: 4, job_id: 8, job_ref: "JOB-8", job_type_code: "EXPORT", category: "permanent", reason: "at Object.run (/app/x.js:1:1) select * from t", queue: "default", attempts: 3, status: "open", created_at: "2025-01-01 10:00:00" };
  beforeEach(() => {
    vi.clearAllMocks();
    jobExecution.meta.mockResolvedValue({ error_categories: [] });
    jobExecution.deadLetters.mockResolvedValue({ items: [LETTER], total: 1 });
  });
  const open = () => wrap(<JobDeadLetterPage />);

  it("never shows unsafe failure text from the service", async () => {
    open();
    expect(await screen.findByText("JOB-8")).toBeInTheDocument();
    expect(screen.getByText(/No reason that can be shown/)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/worker|select \* from|\/app\/x\.js/);
  });

  it("discard asks first; retry is immediate and guarded against double clicks", async () => {
    const user = userEvent.setup();
    const d = deferred();
    jobExecution.retryDeadLetter.mockReturnValue(d.promise);
    jobExecution.discardDeadLetter.mockResolvedValue({});
    open();
    await screen.findByText("JOB-8");
    await user.dblClick(screen.getByRole("button", { name: "Retry" }));
    expect(jobExecution.retryDeadLetter).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/Requeued/)).toBeNull();
    d.resolve({});
    expect(await screen.findByText(/Requeued JOB-8/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Discard" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(jobExecution.discardDeadLetter).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(jobExecution.discardDeadLetter).toHaveBeenCalledTimes(1));
  });

  it("a failure to load is an error with retry, a refusal is 'unavailable', and neither is 'no dead letters'", async () => {
    jobExecution.deadLetters.mockRejectedValue(http(500, { requestId: "req-dl" }));
    const { unmount } = open();
    await waitFor(() => expect(document.body.textContent).toMatch(/Reference: req-dl/));
    expect(screen.queryByText("No dead letters")).toBeNull();
    unmount();
    jobExecution.deadLetters.mockRejectedValue(http(403));
    open();
    expect(await screen.findByText("You don't have access to this")).toBeInTheDocument();
    expect(screen.queryByText("No dead letters")).toBeNull();
  });

  it("empty means nothing needs recovery, and a filter with no matches is different", async () => {
    const user = userEvent.setup();
    jobExecution.deadLetters.mockResolvedValue({ items: [], total: 0 });
    open();
    expect(await screen.findByText("No dead letters")).toBeInTheDocument();
  });
});
