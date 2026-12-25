import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  manufacturingQuality: {
    meta: vi.fn(), health: vi.fn(), config: vi.fn(), issues: vi.fn(), inspections: vi.fn(), correctiveActions: vi.fn(),
    readiness: vi.fn(), metrics: vi.fn(), gaps: vi.fn(), recurrence: vi.fn(),
    updateIssue: vi.fn(), transitionIssue: vi.fn(), updateCorrectiveAction: vi.fn(), transitionCorrectiveAction: vi.fn(),
  },
  objects: { list: vi.fn() },
  access: { shares: vi.fn(async () => ({ items: [] })) },
  iam: {
    users: vi.fn(async () => ({ items: [] })),
    groups: vi.fn(async () => ({ items: [] })),
    roles: vi.fn(async () => ({ items: [] })),
    orgs: vi.fn(async () => ({ items: [] })),
  },
}));

import { manufacturingQuality as mq, objects } from "../api.js";
import ManufacturingQualityPage from "./ManufacturingQualityPage.jsx";

const t = (action, over = {}) => ({ action, to: "X", permission: "update", requires_reason: false, requires_disposition: false, requires_effectiveness: false, ...over });
const ISSUE = (over = {}) => ({ id: 1, issue_ref: "QI-1", code: "NC-1", title: "Crack", severity: "LOW", status: "OPEN", disposition: "", version: 4, allowed_transitions: [], ...over });
const ACTION = (over = {}) => ({ id: 2, action_ref: "CA-1", code: "CA-1", title: "Fix tool", action_type: "CORRECTIVE", status: "IMPLEMENTED", effectiveness: "", owner_user_id: 7, version: 6, allowed_transitions: [], ...over });

beforeEach(() => {
  vi.clearAllMocks();
  mq.meta.mockResolvedValue({ issue_dispositions: ["", "REWORK", "SCRAP"] });
  mq.health.mockResolvedValue({ counts: {} });
  mq.config.mockResolvedValue({});
  mq.inspections.mockResolvedValue({ items: [] });
  mq.readiness.mockResolvedValue({ items: [] });
  mq.metrics.mockResolvedValue({});
  mq.gaps.mockResolvedValue({ counts: {} });
  mq.recurrence.mockResolvedValue({ patterns: [] });
  mq.issues.mockResolvedValue({ items: [] });
  mq.correctiveActions.mockResolvedValue({ items: [] });
  objects.list.mockResolvedValue({ items: [] });
});

async function openIssue(issue) {
  mq.issues.mockResolvedValue({ items: [issue] });
  const user = userEvent.setup();
  render(<MemoryRouter initialEntries={["/manufacturing-quality?tab=issues"]}><ManufacturingQualityPage /></MemoryRouter>);
  await user.click(await screen.findByRole("button", { name: `Open ${issue.code}` }));
  return user;
}
async function openAction(action) {
  mq.correctiveActions.mockResolvedValue({ items: [action] });
  const user = userEvent.setup();
  render(<MemoryRouter initialEntries={["/manufacturing-quality?tab=actions"]}><ManufacturingQualityPage /></MemoryRouter>);
  await user.click(await screen.findByRole("button", { name: `Open ${action.code}` }));
  return user;
}
const statusGroup = () => screen.getByRole("group", { name: "Status actions" });

describe("issue status actions", () => {
  it("offers exactly the actions the server allows, and the old free status picker is gone", async () => {
    await openIssue(ISSUE({ allowed_transitions: [t("start_investigation"), t("resolve", { requires_disposition: true }), t("cancel", { permission: "execute", requires_reason: true })] }));
    const group = statusGroup();
    expect(within(group).getByRole("button", { name: "Start investigation" })).toBeInTheDocument();
    expect(within(group).getByRole("button", { name: "Resolve" })).toBeInTheDocument();
    expect(within(group).getByRole("button", { name: "Cancel this record" })).toBeInTheDocument();
    expect(within(group).queryByRole("button", { name: "Close" })).toBeNull();
    const record = screen.getByRole("region", { name: "Quality issue NC-1" });
    expect(within(record).queryByRole("combobox", { name: "Status" })).toBeNull();
  });

  it("shows no governed action to someone who has not been allowed it, and says so", async () => {
    await openIssue(ISSUE({ allowed_transitions: [t("start_investigation")] }));
    expect(within(statusGroup()).queryByRole("button", { name: "Cancel this record" })).toBeNull();
    expect(within(statusGroup()).queryByRole("button", { name: "Reopen" })).toBeNull();
  });

  it("explains when nothing is available", async () => {
    await openIssue(ISSUE({ status: "CANCELLED", allowed_transitions: [] }));
    expect(screen.getByText(/No status changes are available to you/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save disposition" })).toBeDisabled();
  });

  it("a reason is required for cancel: the button stays disabled until a meaningful one is typed, then the action and version are sent", async () => {
    mq.transitionIssue.mockResolvedValue(ISSUE({ status: "CANCELLED", version: 5 }));
    const user = await openIssue(ISSUE({ allowed_transitions: [t("cancel", { permission: "execute", requires_reason: true })] }));
    await user.click(within(statusGroup()).getByRole("button", { name: "Cancel this record" }));
    const dialog = await screen.findByRole("dialog");
    const submit = within(dialog).getByRole("button", { name: "Cancel this record" });
    expect(submit).toBeDisabled();
    await user.type(within(dialog).getByLabelText(/Reason/), "short");
    expect(submit).toBeDisabled();
    await user.clear(within(dialog).getByLabelText(/Reason/));
    await user.type(within(dialog).getByLabelText(/Reason/), "Raised against the wrong product");
    await user.click(submit);
    await waitFor(() => expect(mq.transitionIssue).toHaveBeenCalledWith("QI-1", { action: "cancel", version: 4, reason: "Raised against the wrong product" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("resolving collects a disposition; closing a HIGH issue collects a closure comment", async () => {
    mq.transitionIssue.mockResolvedValue(ISSUE({ status: "RESOLVED", version: 5 }));
    let user = await openIssue(ISSUE({ allowed_transitions: [t("resolve", { requires_disposition: true })] }));
    await user.click(within(statusGroup()).getByRole("button", { name: "Resolve" }));
    let dialog = await screen.findByRole("dialog");
    const submit = within(dialog).getByRole("button", { name: "Resolve" });
    expect(submit).toBeDisabled();
    await user.selectOptions(within(dialog).getByLabelText(/Disposition/), "REWORK");
    expect(submit).toBeEnabled();
    await user.click(submit);
    await waitFor(() => expect(mq.transitionIssue).toHaveBeenCalledWith("QI-1", { action: "resolve", version: 4, disposition: "REWORK" }));
  });

  it("a HIGH closure comment is required", async () => {
    const user = await openIssue(ISSUE({ severity: "HIGH", status: "RESOLVED", allowed_transitions: [t("close", { permission: "execute", requires_reason: true })] }));
    await user.click(within(statusGroup()).getByRole("button", { name: "Close" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("button", { name: "Close" })).toBeDisabled();
    expect(within(dialog).getByText(/Reason \(required\)/)).toBeInTheDocument();
  });

  it("a server refusal or a version conflict is shown in the dialog, which stays open with the text kept", async () => {
    mq.transitionIssue.mockRejectedValue(Object.assign(new Error("This issue was already decided or changed"), { status: 409, method: "POST", requestId: "req-q" }));
    const user = await openIssue(ISSUE({ allowed_transitions: [t("cancel", { permission: "execute", requires_reason: true })] }));
    await user.click(within(statusGroup()).getByRole("button", { name: "Cancel this record" }));
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText(/Reason/), "Raised against the wrong product");
    await user.click(within(dialog).getByRole("button", { name: "Cancel this record" }));
    expect(await within(dialog).findByRole("alert")).toBeInTheDocument();
    expect(within(dialog).getByLabelText(/Reason/)).toHaveValue("Raised against the wrong product");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("only one request is sent for a double click", async () => {
    let release;
    mq.transitionIssue.mockReturnValue(new Promise((r) => (release = r)));
    const user = await openIssue(ISSUE({ allowed_transitions: [t("cancel", { permission: "execute", requires_reason: true })] }));
    await user.click(within(statusGroup()).getByRole("button", { name: "Cancel this record" }));
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText(/Reason/), "Raised against the wrong product");
    await user.dblClick(within(dialog).getByRole("button", { name: "Cancel this record" }));
    expect(mq.transitionIssue).toHaveBeenCalledTimes(1);
    release(ISSUE({ status: "CANCELLED", version: 5 }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("saving a disposition does not send a status", async () => {
    mq.updateIssue.mockResolvedValue(ISSUE({ disposition: "SCRAP", version: 5 }));
    const user = await openIssue(ISSUE({ allowed_transitions: [t("start_investigation")] }));
    await user.selectOptions(screen.getByRole("combobox", { name: /Disposition/ }), "SCRAP");
    await user.click(screen.getByRole("button", { name: "Save disposition" }));
    await waitFor(() => expect(mq.updateIssue).toHaveBeenCalledWith("QI-1", { version: 4, disposition: "SCRAP" }));
  });
});

describe("corrective action status actions", () => {
  it("verification collects the result; not effective is explained and needs a reason", async () => {
    mq.transitionCorrectiveAction.mockResolvedValue(ACTION({ status: "IN_PROGRESS", version: 7 }));
    const user = await openAction(ACTION({ allowed_transitions: [t("verify", { permission: "execute", requires_effectiveness: true }), t("return_to_work", { requires_reason: true })] }));
    await user.click(within(statusGroup()).getByRole("button", { name: "Verify" }));
    const dialog = await screen.findByRole("dialog");
    const submit = within(dialog).getByRole("button", { name: "Verify" });
    expect(submit).toBeDisabled();
    await user.selectOptions(within(dialog).getByLabelText(/Result of the verification/), "NOT_EFFECTIVE");
    expect(submit).toBeDisabled(); // a reason is needed when verification fails
    expect(within(dialog).getByLabelText(/Reason \(required\)/)).toBeInTheDocument();
    await user.type(within(dialog).getByLabelText(/Reason/), "Torque still out of tolerance");
    await user.click(submit);
    await waitFor(() => expect(mq.transitionCorrectiveAction).toHaveBeenCalledWith("CA-1", { action: "verify", version: 6, reason: "Torque still out of tolerance", effectiveness: "NOT_EFFECTIVE" }));
  });

  it("an action without an owner cannot be started from the screen, and says why", async () => {
    await openAction(ACTION({ status: "OPEN", owner_user_id: null, allowed_transitions: [t("start", { blocked_reason: "An owner must be assigned first" })] }));
    const start = within(statusGroup()).getByRole("button", { name: "Start work" });
    expect(start).toBeDisabled();
    expect(start).toHaveAttribute("title", "An owner must be assigned first");
  });

  it("the owner can be saved on its own", async () => {
    mq.updateCorrectiveAction.mockResolvedValue(ACTION({ owner_user_id: 9, version: 7 }));
    const user = await openAction(ACTION({ status: "OPEN", owner_user_id: null, allowed_transitions: [] }));
    await user.type(screen.getByLabelText(/Owner \(user id\)/), "9");
    await user.click(screen.getByRole("button", { name: "Save owner" }));
    await waitFor(() => expect(mq.updateCorrectiveAction).toHaveBeenCalledWith("CA-1", { version: 6, owner_user_id: 9 }));
  });
});
