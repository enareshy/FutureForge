import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("../api.js", async (importActual) => {
  const actual = await importActual();
  return {
    ...actual,
    access: { shares: vi.fn(), createShare: vi.fn(), deleteShare: vi.fn() },
    iam: {
      ...actual.iam,
      users: vi.fn(),
      groups: vi.fn(),
      roles: vi.fn(),
      orgs: vi.fn(),
    },
  };
});

import { access, iam } from "../api.js";
import RecordSharingPanel from "./RecordSharingPanel.jsx";

const SHARE = {
  id: 7, object_type: "pdm_item", object_id: 5, subject_type: "user", subject_id: 3, subject_name: "alice",
  include_descendants: 1, effect: "allow", can_view: 1, can_modify: 0, can_delete: 0, valid_to: null, reason: "",
};

beforeEach(() => {
  vi.clearAllMocks();
  access.shares.mockResolvedValue({ items: [] });
  iam.users.mockResolvedValue({ items: [{ id: 3, username: "alice", display_name: "Alice A" }, { id: 4, username: "bob", display_name: "Bob B" }] });
  iam.groups.mockResolvedValue({ items: [{ id: 1, name: "Reviewers" }] });
  iam.roles.mockResolvedValue({ items: [{ id: 2, name: "Editor", code: "editor" }] });
  iam.orgs.mockResolvedValue({ items: [{ id: 9, name: "Manufacturing", kind: "department" }] });
});

const renderPanel = () => render(<RecordSharingPanel objectType="pdm_item" objectId={5} label="item PUMP-1" />);

describe("RecordSharingPanel", () => {
  it("shows who a record is shared with, in plain words", async () => {
    access.shares.mockResolvedValue({ items: [SHARE, { ...SHARE, id: 8, subject_type: "organization", subject_name: "Manufacturing", effect: "deny", can_view: 1, can_modify: 1 }] });
    renderPanel();
    expect(await screen.findByText("alice")).toBeInTheDocument();
    expect(screen.getByText("Manufacturing")).toBeInTheDocument();
    expect(screen.getByText("blocked")).toBeInTheDocument();
    expect(screen.getByText("view, modify")).toBeInTheDocument();
    expect(access.shares).toHaveBeenCalledWith("pdm_item", 5);
  });

  it("says nothing is shared when that is the case", async () => {
    renderPanel();
    expect(await screen.findByText(/Not shared with anyone beyond its own department/)).toBeInTheDocument();
  });

  it("shares with a chosen user at the chosen level and reloads", async () => {
    access.createShare.mockResolvedValue({ id: 9 });
    renderPanel();
    await screen.findByText(/Not shared with anyone/);
    const share = screen.getByRole("button", { name: "Share" });
    expect(share).toBeDisabled();
    const choose = screen.getByLabelText("Choose");
    await waitFor(() => expect(within(choose).getByText("Alice A (alice)")).toBeTruthy());
    await userEvent.selectOptions(choose, "3");
    await userEvent.click(screen.getByLabelText("Modify"));
    await userEvent.type(screen.getByLabelText(/Reason/), "needs to edit");
    await userEvent.click(share);
    expect(access.createShare).toHaveBeenCalledWith(
      expect.objectContaining({ objectType: "pdm_item", objectId: 5, subjectType: "user", subjectId: 3, effect: "allow", canView: true, canModify: true, canDelete: false, reason: "needs to edit" }),
    );
    await waitFor(() => expect(access.shares).toHaveBeenCalledTimes(2));
  });

  it("can block someone, and offers sub-departments only for a department", async () => {
    access.createShare.mockResolvedValue({ id: 9 });
    renderPanel();
    await screen.findByText(/Not shared with anyone/);
    expect(screen.queryByLabelText("Include sub-departments")).not.toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText("Share with"), "organization");
    expect(screen.getByLabelText("Include sub-departments")).toBeChecked();
    await waitFor(() => expect(within(screen.getByLabelText("Choose")).getByText(/Manufacturing/)).toBeTruthy());
    await userEvent.selectOptions(screen.getByLabelText("Choose"), "9");
    await userEvent.selectOptions(screen.getByLabelText("Effect"), "deny");
    await userEvent.click(screen.getByRole("button", { name: "Block" }));
    expect(access.createShare).toHaveBeenCalledWith(expect.objectContaining({ subjectType: "organization", subjectId: 9, effect: "deny", includeDescendants: true }));
  });

  it("will not submit without at least one access level", async () => {
    renderPanel();
    await screen.findByText(/Not shared with anyone/);
    await waitFor(() => expect(within(screen.getByLabelText("Choose")).getByText("Alice A (alice)")).toBeTruthy());
    await userEvent.selectOptions(screen.getByLabelText("Choose"), "3");
    expect(screen.getByRole("button", { name: "Share" })).toBeEnabled();
    await userEvent.click(screen.getByLabelText("View"));
    expect(screen.getByRole("button", { name: "Share" })).toBeDisabled();
  });

  it("revokes a share", async () => {
    access.shares.mockResolvedValue({ items: [SHARE] });
    access.deleteShare.mockResolvedValue({ deleted: true });
    renderPanel();
    await userEvent.click(await screen.findByRole("button", { name: "Revoke" }));
    expect(access.deleteShare).toHaveBeenCalledWith(7);
  });

  it("says so, without an error banner, when the user may not manage access for the record", async () => {
    access.shares.mockRejectedValue(Object.assign(new Error("Forbidden"), { status: 403 }));
    renderPanel();
    expect(await screen.findByText(/do not have permission to manage who can access item PUMP-1/)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
