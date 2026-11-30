import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("../api.js", async (importActual) => {
  const actual = await importActual();
  return {
    ...actual,
    access: { userGrants: vi.fn(), createUserGrant: vi.fn(), deleteUserGrant: vi.fn(), explain: vi.fn() },
    iam: { ...actual.iam, users: vi.fn(), orgs: vi.fn(), resources: vi.fn() },
  };
});

import { access, iam } from "../api.js";
import AccessManagementPage from "./AccessManagementPage.jsx";

const GRANT = { id: 4, user_id: 3, resource: "iam.pdm.items", action: "read", organization_id: 9, effect: "allow", valid_to: null, reason: "cover" };

beforeEach(() => {
  vi.clearAllMocks();
  iam.users.mockResolvedValue({ items: [{ id: 3, username: "alice", display_name: "Alice A" }] });
  iam.orgs.mockResolvedValue({ items: [{ id: 9, name: "Manufacturing", kind: "department" }, { id: 2, name: "Engineering", kind: "department" }] });
  iam.resources.mockResolvedValue({ items: [{ code: "iam.pdm.items" }, { code: "iam.pdm.revisions" }] });
  access.userGrants.mockResolvedValue({ items: [] });
});

async function pickUser() {
  const select = await screen.findByLabelText("User");
  await waitFor(() => expect(within(select).getByText("Alice A (alice)")).toBeTruthy());
  await userEvent.selectOptions(select, "3");
}

describe("AccessManagementPage - direct grants", () => {
  it("lists a user's direct grants with department names", async () => {
    access.userGrants.mockResolvedValue({ items: [GRANT, { ...GRANT, id: 5, effect: "deny", organization_id: 0, reason: "" }] });
    render(<AccessManagementPage />);
    await pickUser();
    expect(await screen.findByText("Manufacturing and below")).toBeInTheDocument();
    const rows = within(screen.getAllByRole("table")[0]);
    expect(rows.getByText("The whole tenant")).toBeInTheDocument();
    expect(rows.getByText("blocked")).toBeInTheDocument();
    expect(access.userGrants).toHaveBeenCalledWith("3");
  });

  it("explains that a user without direct grants only has what roles and groups give", async () => {
    render(<AccessManagementPage />);
    await pickUser();
    expect(await screen.findByText(/only has what their roles and groups give/)).toBeInTheDocument();
  });

  it("grants a permission for one department and reloads", async () => {
    access.createUserGrant.mockResolvedValue({ id: 8 });
    render(<AccessManagementPage />);
    await pickUser();
    await screen.findByText(/No direct grants/);
    const grant = screen.getByRole("button", { name: "Grant" });
    expect(grant).toBeDisabled();
    await userEvent.type(screen.getByLabelText("Permission area"), "iam.pdm.items");
    await userEvent.selectOptions(screen.getByLabelText("Action"), "update");
    await userEvent.selectOptions(screen.getByLabelText("Applies to"), "9");
    await userEvent.click(grant);
    expect(access.createUserGrant).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 3, resource: "iam.pdm.items", action: "update", organizationId: 9, effect: "allow" }),
    );
    await waitFor(() => expect(access.userGrants).toHaveBeenCalledTimes(2));
  });

  it("can block instead of grant", async () => {
    access.createUserGrant.mockResolvedValue({ id: 8 });
    render(<AccessManagementPage />);
    await pickUser();
    await screen.findByText(/No direct grants/);
    await userEvent.type(screen.getByLabelText("Permission area"), "iam.pdm.items");
    await userEvent.selectOptions(screen.getByLabelText("Effect"), "deny");
    await userEvent.click(screen.getByRole("button", { name: "Block" }));
    expect(access.createUserGrant).toHaveBeenCalledWith(expect.objectContaining({ effect: "deny", organizationId: 0 }));
  });

  it("revokes a grant", async () => {
    access.userGrants.mockResolvedValue({ items: [GRANT] });
    access.deleteUserGrant.mockResolvedValue({ deleted: true });
    render(<AccessManagementPage />);
    await pickUser();
    await userEvent.click(await screen.findByRole("button", { name: "Revoke" }));
    expect(access.deleteUserGrant).toHaveBeenCalledWith(4);
  });

  it("shows the refusal from the server, for example granting what you do not hold", async () => {
    access.createUserGrant.mockRejectedValue(Object.assign(new Error("You cannot grant a permission you do not hold in that scope"), { status: 403 }));
    render(<AccessManagementPage />);
    await pickUser();
    await screen.findByText(/No direct grants/);
    await userEvent.type(screen.getByLabelText("Permission area"), "iam.pdm.items");
    await userEvent.click(screen.getByRole("button", { name: "Grant" }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
  });
});

describe("AccessManagementPage - explain", () => {
  const RESULT = {
    user: { id: 3, username: "alice" },
    decision: { allowed: true, via: "scope" },
    record: { type: "pdm_item", id: 5, owner_organization_id: 9, share_decision: null },
    scope: { allow_everywhere: false, deny_everywhere: false, allow_organizations: [9], deny_organizations: [] },
    matches: [{ effect: "allow", source: "role", role: "acl.pdm.editor", permission: "iam.pdm.items:read", grant_organization_id: 0, assignment_organization_id: 9 }],
    shares: [],
  };

  it("explains why access is allowed, naming the roles and departments involved", async () => {
    access.explain.mockResolvedValue(RESULT);
    render(<AccessManagementPage />);
    await userEvent.click(await screen.findByRole("tab", { name: "Explain access" }));
    await pickUser();
    await userEvent.type(screen.getByLabelText("Record id (optional)"), "5");
    await userEvent.click(screen.getByRole("button", { name: "Explain" }));
    const region = await screen.findByRole("region", { name: "Explanation" });
    expect(within(region).getByText("Allowed")).toBeInTheDocument();
    expect(within(region).getByText(/by their department scope/)).toBeInTheDocument();
    expect(within(region).getByText("Role acl.pdm.editor")).toBeInTheDocument();
    expect(within(region).getByText(/The record belongs to: Manufacturing/)).toBeInTheDocument();
    expect(access.explain).toHaveBeenCalledWith(expect.objectContaining({ userId: "3", resource: "iam.pdm.items", action: "read", objectType: "pdm_item", objectId: "5" }));
  });

  it("explains a refusal", async () => {
    access.explain.mockResolvedValue({ ...RESULT, decision: { allowed: false, via: "none" }, scope: { ...RESULT.scope, allow_organizations: [] }, matches: [] });
    render(<AccessManagementPage />);
    await userEvent.click(await screen.findByRole("tab", { name: "Explain access" }));
    await pickUser();
    await userEvent.click(screen.getByRole("button", { name: "Explain" }));
    const region = await screen.findByRole("region", { name: "Explanation" });
    expect(within(region).getByText("Not allowed")).toBeInTheDocument();
    expect(within(region).getByText(/nothing gives them access/)).toBeInTheDocument();
    expect(within(region).getByText(/No role, group or direct grant gives this permission/)).toBeInTheDocument();
  });
});
