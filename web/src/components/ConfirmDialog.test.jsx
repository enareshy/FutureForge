import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import ConfirmDialog, { describeImpact } from "./ConfirmDialog.jsx";

function setup(props = {}) {
  const onConfirm = props.onConfirm || vi.fn().mockResolvedValue(undefined);
  const onCancel = props.onCancel || vi.fn();
  render(
    <ConfirmDialog
      title="Delete this thing?"
      target={{ name: "Pump plant", code: "pump-plant", type: "plant" }}
      confirmLabel="Delete"
      onConfirm={onConfirm}
      onCancel={onCancel}
      {...props}
    />
  );
  return { onConfirm, onCancel };
}

describe("target and consequences", () => {
  it("names exactly what will be affected", () => {
    setup({ consequences: ["Removes 3 passages."] });
    expect(screen.getByRole("alertdialog", { name: "Delete this thing?" })).toBeInTheDocument();
    expect(screen.getByText("Pump plant")).toBeInTheDocument();
    expect(screen.getByText(/pump-plant/)).toBeInTheDocument();
    expect(screen.getByText("Removes 3 passages.")).toBeInTheDocument();
  });

  it("says plainly that a permanent action cannot be undone", () => {
    setup({ severity: "permanent", reversible: false });
    expect(screen.getByRole("note")).toHaveTextContent("This cannot be undone. There is no way to restore it afterwards.");
  });

  it("only promises reversal when told the action is reversible, and says how", () => {
    setup({ severity: "routine", reversible: true, undoHint: "Use Activate on this page." });
    const note = screen.getByRole("note");
    expect(note).toHaveTextContent("This can be reversed. Use Activate on this page.");
    expect(note).not.toHaveTextContent("cannot be undone");
  });
});

describe("confirmation and cancellation", () => {
  it("runs the action once when confirmed", async () => {
    const { onConfirm } = setup();
    await userEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1));
  });

  it("does nothing when cancelled with the button", async () => {
    const { onConfirm, onCancel } = setup();
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("does nothing when cancelled with Escape", async () => {
    const { onConfirm, onCancel } = setup();
    await userEvent.keyboard("{Escape}");
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("starts with focus on the safe choice (Cancel)", () => {
    setup();
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
  });

  it("keeps keyboard focus inside the dialog", async () => {
    setup();
    await userEvent.tab();
    expect(screen.getByRole("button", { name: "Delete" })).toHaveFocus();
    await userEvent.tab();
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
  });
});

describe("duplicate submission", () => {
  it("runs the action only once however many times it is activated while working", async () => {
    let finish;
    const onConfirm = vi.fn(() => new Promise((resolve) => (finish = resolve)));
    setup({ onConfirm, busyLabel: "Deleting…" });
    const button = screen.getByRole("button", { name: "Delete" });
    await userEvent.dblClick(button);
    await userEvent.click(button);
    await userEvent.keyboard("{Enter}");
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole("button", { name: "Deleting…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    finish();
  });

  it("cannot be cancelled with Escape while the action is running", async () => {
    const onConfirm = vi.fn(() => new Promise(() => {}));
    const { onCancel } = setup({ onConfirm });
    await userEvent.click(screen.getByRole("button", { name: "Delete" }));
    await userEvent.keyboard("{Escape}");
    expect(onCancel).not.toHaveBeenCalled();
  });
});

describe("failure feedback", () => {
  it("shows the error, stays open and lets the user try again", async () => {
    const onConfirm = vi
      .fn()
      .mockRejectedValueOnce(new Error("Cannot delete Pump plant: 2 users"))
      .mockResolvedValueOnce(undefined);
    setup({ onConfirm });
    await userEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Cannot delete Pump plant: 2 users");
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(2));
  });
});

describe("typed confirmation", () => {
  it("keeps the button disabled until the exact text is typed", async () => {
    const { onConfirm } = setup({ typedConfirm: "pump-plant", severity: "permanent" });
    const button = screen.getByRole("button", { name: "Delete" });
    expect(button).toBeDisabled();
    const input = screen.getByLabelText(/Type pump-plant to confirm/);
    expect(input).toHaveFocus();
    await userEvent.type(input, "pump-plan");
    expect(button).toBeDisabled();
    await userEvent.type(input, "x");
    expect(button).toBeDisabled();
    await userEvent.clear(input);
    await userEvent.type(input, "pump-plant");
    expect(button).toBeEnabled();
    await userEvent.click(button);
    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1));
  });

  it("does not submit with Enter before the text matches", async () => {
    const { onConfirm } = setup({ typedConfirm: "pump-plant" });
    await userEvent.type(screen.getByLabelText(/Type pump-plant/), "wrong{Enter}");
    expect(onConfirm).not.toHaveBeenCalled();
  });
});

describe("impact from the server", () => {
  it("waits for the impact before allowing the action", () => {
    setup({ impact: { loading: true } });
    expect(screen.getByRole("status")).toHaveTextContent("Checking what this affects");
    expect(screen.getByRole("button", { name: "Delete" })).toBeDisabled();
  });

  it("lists what is affected", () => {
    setup({ impact: { lines: ["2 users", "1 group"] } });
    expect(screen.getByRole("list", { name: "Affected items" })).toHaveTextContent("2 users");
  });

  it("blocks the action and explains why when the server says it cannot proceed", () => {
    setup({ impact: { blocked: true, blockers: ["2 users", "1 group"] } });
    expect(screen.getByRole("alert")).toHaveTextContent("This cannot be deleted right now: 2 users; 1 group.");
    expect(screen.getByRole("button", { name: "Delete" })).toBeDisabled();
  });

  it("will not offer the action when the impact could not be read", () => {
    setup({ impact: { error: "Not found" } });
    expect(screen.getByRole("alert")).toHaveTextContent("Not found");
    expect(screen.getByRole("button", { name: "Delete" })).toBeDisabled();
  });
});

describe("describeImpact", () => {
  it("words each kind from the server counts", () => {
    expect(
      describeImpact({ kind: "organization", counts: { children: 1, users: 2, groups: 0, members: 3 } })
    ).toEqual(["1 child organization", "2 users", "0 groups", "3 members"]);
    expect(describeImpact({ kind: "group", counts: { members: 4, roles: 1 } })[0]).toMatch(/4 members will lose access/);
    expect(
      describeImpact({ kind: "role", counts: { user_assignments: 1, group_assignments: 2, permissions: 9 } })
    ).toEqual(["1 user will lose this role", "2 groups will lose this role", "9 permissions in the role"]);
    expect(describeImpact(null)).toEqual([]);
  });
});
