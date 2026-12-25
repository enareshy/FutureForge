import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Every iam call resolves to an empty list unless a test overrides it.
vi.mock("../api.js", () => {
  const fns = {};
  const empty = () => Promise.resolve({ items: [], total: 0 });
  const iam = new Proxy(fns, {
    get(target, key) {
      if (!(key in target)) target[key] = vi.fn(empty);
      return target[key];
    },
  });
  return { iam, getToken: () => "t", setToken: () => {} };
});

vi.mock("../aiApi.js", async (importActual) => {
  const actual = await importActual();
  return {
    ...actual,
    ai: {
      sources: vi.fn(),
      documents: vi.fn(),
      deleteSource: vi.fn(),
      deleteDocument: vi.fn(),
      documentVersions: vi.fn(),
    },
    downloadDocument: vi.fn(),
  };
});

import { iam } from "../api.js";
import { ai } from "../aiApi.js";
import OrganizationDetailPage from "./OrganizationDetailPage.jsx";
import GroupDetailPage from "./GroupDetailPage.jsx";
import RoleDetailPage from "./RoleDetailPage.jsx";
import UserDetailPage from "./UserDetailPage.jsx";
import AiKnowledgePage from "./AiKnowledgePage.jsx";

function at(path, pattern, element) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path={pattern} element={element} />
        <Route path="*" element={<div>Left the page</div>} />
      </Routes>
    </MemoryRouter>
  );
}

const impact = (over) => ({
  can_delete: true,
  reversible: false,
  recovery: "none",
  blockers: [],
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe("organization deletion", () => {
  const org = { id: 5, code: "plant-1", name: "Plant One", kind: "plant", status: "active", children: [], members: [], path: [] };

  beforeEach(() => {
    iam.organization.mockResolvedValue(org);
    iam.deletionImpact.mockResolvedValue(
      impact({
        kind: "organization",
        target: { id: 5, code: "plant-1", name: "Plant One", type: "plant" },
        counts: { children: 0, users: 0, groups: 0, members: 0 },
      })
    );
  });

  it("does not delete on the first click: it opens a dialog naming the exact target", async () => {
    at("/organizations/5", "/organizations/:id", <OrganizationDetailPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Delete…" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Delete this organization?" });
    expect(within(dialog).getByText("Plant One")).toBeInTheDocument();
    expect(within(dialog).getAllByText(/plant-1/).length).toBeGreaterThanOrEqual(1);
    expect(within(dialog).getByRole("note")).toHaveTextContent("cannot be undone");
    expect(iam.deleteOrganization).not.toHaveBeenCalled();
    expect(iam.deletionImpact).toHaveBeenCalledWith("organization", "5");
  });

  it("cancelling leaves the organization alone", async () => {
    at("/organizations/5", "/organizations/:id", <OrganizationDetailPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Delete…" }));
    await userEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(iam.deleteOrganization).not.toHaveBeenCalled();
  });

  it("requires typing the organization code, then deletes exactly once", async () => {
    iam.deleteOrganization.mockResolvedValue({ deleted: true, id: 5 });
    at("/organizations/5", "/organizations/:id", <OrganizationDetailPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Delete…" }));
    const confirm = await screen.findByRole("button", { name: "Delete permanently" });
    await waitFor(() => expect(confirm).toBeDisabled());
    await userEvent.type(await screen.findByLabelText(/Type plant-1 to confirm/), "plant-1");
    expect(confirm).toBeEnabled();
    await userEvent.dblClick(confirm);
    await waitFor(() => expect(iam.deleteOrganization).toHaveBeenCalledTimes(1));
    expect(iam.deleteOrganization).toHaveBeenCalledWith("5");
    expect(await screen.findByText("Left the page")).toBeInTheDocument();
  });

  it("shows what blocks the delete and offers no way to force it", async () => {
    iam.deletionImpact.mockResolvedValue(
      impact({
        kind: "organization",
        target: { id: 5, code: "plant-1", name: "Plant One", type: "plant" },
        counts: { children: 2, users: 3, groups: 0, members: 0 },
        blockers: ["2 child organizations", "3 users"],
        can_delete: false,
      })
    );
    at("/organizations/5", "/organizations/:id", <OrganizationDetailPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Delete…" }));
    expect(await screen.findByText(/2 child organizations; 3 users/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete permanently" })).toBeDisabled();
    expect(iam.deleteOrganization).not.toHaveBeenCalled();
  });

  it("surfaces a server refusal (another tenant, no permission) without closing", async () => {
    iam.deleteOrganization.mockRejectedValue(Object.assign(new Error("Organization not found"), { status: 404 }));
    at("/organizations/5", "/organizations/:id", <OrganizationDetailPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Delete…" }));
    await userEvent.type(await screen.findByLabelText(/Type plant-1/), "plant-1");
    await userEvent.click(screen.getByRole("button", { name: "Delete permanently" }));
    expect(await screen.findByText(/Organization not found/)).toBeInTheDocument();
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
  });

  it("explains a permission failure when the impact itself is refused", async () => {
    iam.deletionImpact.mockRejectedValue(Object.assign(new Error("Forbidden"), { status: 403 }));
    at("/organizations/5", "/organizations/:id", <OrganizationDetailPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Delete…" }));
    expect(await screen.findByText(/You don.t have permission to do this/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete permanently" })).toBeDisabled();
  });
});

describe("group deletion", () => {
  it("shows who loses access, and deletes only after confirmation", async () => {
    iam.group.mockResolvedValue({ id: 8, code: "eng", name: "Engineering", description: "", members: [], roles: [] });
    iam.deletionImpact.mockResolvedValue(
      impact({
        kind: "group",
        target: { id: 8, code: "eng", name: "Engineering" },
        counts: { members: 4, roles: 1, child_groups: 0 },
      })
    );
    iam.deleteGroup.mockResolvedValue({ deleted: true, id: 8 });
    at("/groups/8", "/groups/:id", <GroupDetailPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Delete…" }));
    expect(await screen.findByText(/4 members will lose access/)).toBeInTheDocument();
    expect(iam.deleteGroup).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Delete permanently" }));
    await waitFor(() => expect(iam.deleteGroup).toHaveBeenCalledWith("8"));
  });
});

describe("role deletion", () => {
  beforeEach(() => {
    iam.role.mockResolvedValue({ id: 3, code: "custom", name: "Custom role", description: "", assignments: { users: [], groups: [] }, permissions: [] });
  });

  it("requires typing the role code and states how many users lose it", async () => {
    iam.deletionImpact.mockResolvedValue(
      impact({
        kind: "role",
        target: { id: 3, code: "custom", name: "Custom role" },
        counts: { user_assignments: 2, group_assignments: 1, permissions: 7, child_roles: 0 },
      })
    );
    iam.deleteRole.mockResolvedValue({ deleted: true, id: 3 });
    at("/roles/3", "/roles/:id", <RoleDetailPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Delete…" }));
    expect(await screen.findByText("2 users will lose this role")).toBeInTheDocument();
    const confirm = screen.getByRole("button", { name: "Delete permanently" });
    expect(confirm).toBeDisabled();
    await userEvent.type(screen.getByLabelText(/Type custom to confirm/), "custom");
    await userEvent.click(confirm);
    await waitFor(() => expect(iam.deleteRole).toHaveBeenCalledWith("3"));
  });

  it("blocks the built-in administrator roles", async () => {
    iam.deletionImpact.mockResolvedValue(
      impact({
        kind: "role",
        target: { id: 3, code: "iam.admin", name: "IAM admin" },
        counts: { user_assignments: 1, group_assignments: 0, permissions: 50, child_roles: 0 },
        blockers: ["Built-in administrator role"],
        can_delete: false,
      })
    );
    at("/roles/3", "/roles/:id", <RoleDetailPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Delete…" }));
    expect(await screen.findByText(/Built-in administrator role/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete permanently" })).toBeDisabled();
  });
});

describe("user lock and deactivate (reversible)", () => {
  beforeEach(() => {
    iam.user.mockResolvedValue({ id: 9, username: "j.patel", display_name: "Jordan Patel", employee_id: "E9", email: "j@x", status: "active", groups: [], roles: [], organizations: [] });
  });

  it("asks first, describes the reversal and then acts", async () => {
    iam.deactivate.mockResolvedValue({});
    at("/users/9", "/users/:id", <UserDetailPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Deactivate…" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Deactivate this account?" });
    expect(within(dialog).getByRole("note")).toHaveTextContent("This can be reversed. Use Activate on this page.");
    expect(iam.deactivate).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole("button", { name: "Deactivate account" }));
    await waitFor(() => expect(iam.deactivate).toHaveBeenCalledWith("9"));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  it("shows the server's refusal when an administrator targets their own account", async () => {
    iam.lock.mockRejectedValue(Object.assign(new Error("You cannot lock your own account"), { status: 409 }));
    at("/users/9", "/users/:id", <UserDetailPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Lock…" }));
    await userEvent.click(await screen.findByRole("button", { name: "Lock account" }));
    expect(await screen.findByText(/You cannot lock your own account/)).toBeInTheDocument();
  });

  it("does not put a confirmation in front of the reversing actions", async () => {
    iam.activate.mockResolvedValue({});
    iam.user.mockResolvedValue({ id: 9, username: "j.patel", display_name: "Jordan Patel", employee_id: "E9", email: "j@x", status: "inactive", groups: [], roles: [], organizations: [] });
    at("/users/9", "/users/:id", <UserDetailPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Activate" }));
    await waitFor(() => expect(iam.activate).toHaveBeenCalledWith("9"));
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });
});

describe("knowledge source and document deletion", () => {
  const source = { id: 3, code: "ops", name: "Operations", kind: "manual", classification: "internal", status: "ready" };
  const doc = { id: 11, source_id: 3, external_id: "pump", title: "Pump Manual", status: "indexed", classification: "internal", size_bytes: 1, version: 1, metadata: {} };

  beforeEach(() => {
    ai.sources.mockResolvedValue({ items: [source], meta: { total: 1 } });
    ai.documents.mockResolvedValue({ items: [doc], meta: { total: 1 } });
    ai.documentVersions.mockResolvedValue({ items: [], meta: { total: 0 } });
  });

  function renderKnowledge() {
    return render(
      <MemoryRouter>
        <AiKnowledgePage />
      </MemoryRouter>
    );
  }

  it("source: names the source, needs its code typed and states it is permanent", async () => {
    ai.deleteSource.mockResolvedValue(undefined);
    renderKnowledge();
    const row = (await screen.findByText("Operations")).closest("tr");
    await userEvent.click(within(row).getByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Delete this knowledge source?" });
    expect(within(dialog).getByRole("note")).toHaveTextContent("cannot be undone");
    expect(within(dialog).getByText(/every document in it/)).toBeInTheDocument();
    expect(ai.deleteSource).not.toHaveBeenCalled();
    const confirm = within(dialog).getByRole("button", { name: "Delete source permanently" });
    expect(confirm).toBeDisabled();
    await userEvent.type(within(dialog).getByLabelText(/Type ops to confirm/), "ops");
    await userEvent.click(confirm);
    await waitFor(() => expect(ai.deleteSource).toHaveBeenCalledWith(3));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  it("source: cancel does not delete", async () => {
    renderKnowledge();
    const row = (await screen.findByText("Operations")).closest("tr");
    await userEvent.click(within(row).getByRole("button", { name: "Delete" }));
    await userEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(ai.deleteSource).not.toHaveBeenCalled();
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("source: a server refusal is shown in the dialog", async () => {
    ai.deleteSource.mockRejectedValue(new Error("knowledge source not found"));
    renderKnowledge();
    const row = (await screen.findByText("Operations")).closest("tr");
    await userEvent.click(within(row).getByRole("button", { name: "Delete" }));
    await userEvent.type(await screen.findByLabelText(/Type ops/), "ops");
    await userEvent.click(screen.getByRole("button", { name: "Delete source permanently" }));
    expect(await screen.findByText(/knowledge source not found/)).toBeInTheDocument();
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
  });

  it("document: says it removes the stored original and deletes once confirmed", async () => {
    ai.deleteDocument.mockResolvedValue(undefined);
    renderKnowledge();
    await userEvent.click(await screen.findByRole("button", { name: "ops" }));
    const docRow = (await screen.findByText("Pump Manual")).closest("tr");
    await userEvent.click(within(docRow).getByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Delete this document?" });
    expect(within(dialog).getByText(/stored original file/)).toBeInTheDocument();
    expect(ai.deleteDocument).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete document permanently" }));
    await waitFor(() => expect(ai.deleteDocument).toHaveBeenCalledWith(11));
  });
});
