import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  manufacturingQuality: {
    inspections: vi.fn(), inspection: vi.fn(), createInspection: vi.fn(), updateInspection: vi.fn(),
    transitionInspection: vi.fn(), inspectionHistory: vi.fn(), issue: vi.fn(),
  },
}));

import { manufacturingQuality as mq } from "../api.js";
import InspectionsPanel from "./InspectionsPanel.jsx";

const http = (status, extra = {}) => Object.assign(new Error("x"), { status, method: "POST", ...extra });
const INSPECTION = (over = {}) => ({
  id: 1, inspection_ref: "IN-1", code: "IN-1", title: "Final dimensional check", inspection_type: "FINAL", status: "PLANNED", organization_id: 5,
  product_object_id: 10, product_revision: "", requirement_text: "Within 0.1 mm", characteristic_ref: "CH-1", quality_issue_id: null,
  performed_by: null, performed_at: null, sample_size: 10, passed_count: null, failed_count: null, version: 3, ...over,
});
const HISTORY = [
  { id: 1, action: "start", from_status: "PLANNED", to_status: "IN_PROGRESS", reason: "", actor_username: "alice", created_at: "2026-01-02 10:00:00", detail: {} },
  { id: 2, action: "pass", from_status: "IN_PROGRESS", to_status: "PASSED", reason: "", actor_username: "alice", created_at: "2026-01-03 11:00:00", detail: { sample_size: 10, passed_count: 10, failed_count: 0 } },
  { id: 3, action: "reopen", from_status: "PASSED", to_status: "IN_PROGRESS", reason: "Measured with the wrong gauge", actor_username: "bob", created_at: "2026-01-04 12:00:00", detail: { previous: { status: "PASSED", passed_count: 10, failed_count: 0 } } },
];
const PRODUCTS = [{ id: 10, code: "P-10", name: "Housing" }];
const t = (action) => ({ action, to: "X", permission: "update", requires_reason: false, requires_results: false });

beforeEach(() => {
  vi.clearAllMocks();
  mq.inspections.mockResolvedValue({ items: [INSPECTION()], total: 1, page: 1, page_size: 20 });
  mq.inspection.mockResolvedValue(INSPECTION());
  mq.inspectionHistory.mockResolvedValue({ items: [] });
  mq.issue.mockResolvedValue({ code: "NC-7", title: "Crack", status: "OPEN" });
});

const panel = (props = {}) => render(<MemoryRouter><InspectionsPanel meta={{}} productOptions={PRODUCTS} onChanged={vi.fn()} {...props} /></MemoryRouter>);
async function openDetail(record = INSPECTION(), history = []) {
  mq.inspections.mockResolvedValue({ items: [record], total: 1, page: 1, page_size: 20 });
  mq.inspection.mockResolvedValue(record);
  mq.inspectionHistory.mockResolvedValue({ items: history });
  const user = userEvent.setup();
  panel();
  await user.click(await screen.findByRole("button", { name: `Open ${record.code}` }));
  await screen.findByRole("group", { name: "Inspection actions" });
  return user;
}
async function openCreate(user) {
  await user.click(await screen.findByRole("button", { name: "New inspection" }));
  return screen.findByRole("form", { name: "Create an inspection" });
}
const versionShown = (n) => expect(screen.getByText(`version ${n}`)).toBeInTheDocument();
const actionButtons = () => within(screen.getByRole("group", { name: "Inspection actions" })).queryAllByRole("button").map((b) => b.textContent);

describe("list", () => {
  it("shows the inspections with status, product, organization and completion, and pages through the results", async () => {
    mq.inspections.mockResolvedValue({
      items: [INSPECTION({ status: "PASSED", performed_at: "2026-01-03 11:00:00" }), INSPECTION({ id: 2, inspection_ref: "IN-2", code: "IN-2", organization_id: null, product_object_id: null })],
      total: 45, page: 1, page_size: 20,
    });
    const user = userEvent.setup();
    panel();
    expect(await screen.findAllByRole("button", { name: /^Open IN-/ })).toHaveLength(2);
    const table = screen.getByRole("table");
    expect(within(table).getByText("P-10 — Housing")).toBeInTheDocument();
    expect(within(table).getByText("Passed")).toBeInTheDocument();
    expect(within(table).getByText("2026-01-03 11:00")).toBeInTheDocument();
    expect(screen.getByText("45 inspections")).toBeInTheDocument();
    expect(screen.getByText("Page 1 of 3")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Previous" })).toBeDisabled();
    mq.inspections.mockResolvedValue({ items: [INSPECTION({ id: 3, inspection_ref: "IN-3", code: "IN-3" })], total: 45, page: 2, page_size: 20 });
    await user.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByText("Page 2 of 3")).toBeInTheDocument();
    expect(mq.inspections).toHaveBeenLastCalledWith(expect.stringContaining("page=2"));
  });

  it("filters by status and type through the server, and distinguishes no results from none recorded", async () => {
    const user = userEvent.setup();
    panel();
    await screen.findByRole("button", { name: "Open IN-1" });
    mq.inspections.mockResolvedValue({ items: [], total: 0, page: 1, page_size: 20 });
    await user.click(screen.getByRole("tab", { name: "Failed" }));
    await user.selectOptions(screen.getByRole("combobox", { name: "Type" }), "AUDIT");
    await waitFor(() => expect(mq.inspections.mock.calls.at(-1)[0]).toContain("inspection_type=AUDIT"));
    const query = mq.inspections.mock.calls.at(-1)[0];
    expect(query).toContain("status=FAILED");
    expect(await screen.findByText("No inspections match these filters.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Show all inspections" }));
    expect(await screen.findByText("No inspections yet.")).toBeInTheDocument();
    expect(mq.inspections.mock.calls.at(-1)[0]).not.toContain("status=");
  });

  it("a failed load is an error with retry, and a 403 says the account has no access", async () => {
    mq.inspections.mockRejectedValueOnce(http(500, { method: "GET" }));
    const user = userEvent.setup();
    panel();
    await user.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: "Open IN-1" })).toBeInTheDocument();
  });

  it("a 403 on the first load says the account has no access, not that nothing is recorded", async () => {
    mq.inspections.mockRejectedValue(http(403, { method: "GET" }));
    panel();
    expect(await screen.findByText(/You don't have permission/)).toBeInTheDocument();
    expect(screen.queryByText("No inspections yet.")).toBeNull();
  });
});

describe("creating an inspection", () => {
  it("has no status, inspector, completion time or version field; always creates a planned inspection", async () => {
    const user = userEvent.setup();
    panel();
    const form = await openCreate(user);
    for (const label of [/^Status/, /Inspector/i, /Performed/i, /Completed/i, /Version/i, /Created by/i]) expect(within(form).queryByLabelText(label)).toBeNull();
    expect(within(form).getByText(/starts as planned/i)).toBeInTheDocument();
    expect(within(form).getByRole("button", { name: "Create inspection" })).toBeDisabled();
    mq.createInspection.mockResolvedValue(INSPECTION({ id: 9, inspection_ref: "IN-9", code: "IN-9", title: "New check" }));
    mq.inspection.mockResolvedValue(INSPECTION({ id: 9, inspection_ref: "IN-9", code: "IN-9", title: "New check", allowed_transitions: [t("start")] }));
    await user.type(within(form).getByLabelText("Title"), "New check");
    await user.type(within(form).getByLabelText("Sample size"), "5");
    await user.selectOptions(within(form).getByLabelText("Product"), "10");
    await user.click(within(form).getByRole("button", { name: "Create inspection" }));
    expect(mq.createInspection).toHaveBeenCalledTimes(1);
    const body = mq.createInspection.mock.calls[0][0];
    expect(body).toEqual({ title: "New check", inspection_type: "FINAL", product_object_id: 10, sample_size: 5 });
    for (const key of ["status", "performed_by", "performed_at", "created_by", "version", "tenant_id"]) expect(body).not.toHaveProperty(key);
    expect(await screen.findByText("Inspection IN-9 planned.")).toBeInTheDocument();
    expect(await screen.findByRole("group", { name: "Inspection actions" })).toBeInTheDocument();
    expect(mq.inspection).toHaveBeenCalledWith("IN-9");
    expect(actionButtons()).toEqual(["Start inspection"]);
    expect(screen.queryByText(/checked when you submit/)).toBeNull();
  });

  it("checks the required title and the counts before sending", async () => {
    const user = userEvent.setup();
    panel();
    const form = await openCreate(user);
    await user.type(within(form).getByLabelText("Title"), "x");
    await user.type(within(form).getByLabelText("Sample size"), "3");
    await user.type(within(form).getByLabelText("Passed"), "2");
    await user.type(within(form).getByLabelText("Failed"), "2");
    expect(within(form).getByText("Passed plus failed cannot exceed the sample size.")).toBeInTheDocument();
    expect(within(form).getByRole("button", { name: "Create inspection" })).toBeDisabled();
    await user.clear(within(form).getByLabelText("Failed"));
    await user.type(within(form).getByLabelText("Failed"), "abc");
    expect(within(form).getByText("Failed count must be a whole number of zero or more.")).toBeInTheDocument();
    await user.clear(within(form).getByLabelText("Failed"));
    await user.click(within(form).getByRole("button", { name: /More options/ }));
    await user.type(within(form).getByLabelText("Organization id (optional)"), "x1");
    expect(within(form).getByText(/Organization must be an id/)).toBeInTheDocument();
    expect(mq.createInspection).not.toHaveBeenCalled();
  });

  it("shows the server's validation or permission message and keeps what was typed", async () => {
    const user = userEvent.setup();
    panel();
    const form = await openCreate(user);
    await user.type(within(form).getByLabelText("Title"), "Keep me");
    mq.createInspection.mockRejectedValueOnce(http(400, { message: "organization_id is not an organization of this tenant" }));
    await user.click(within(form).getByRole("button", { name: "Create inspection" }));
    expect(await within(form).findByRole("alert")).toHaveTextContent(/organization/i);
    expect(within(form).getByLabelText("Title")).toHaveValue("Keep me");
    mq.createInspection.mockRejectedValueOnce(http(403));
    await user.click(within(form).getByRole("button", { name: "Create inspection" }));
    await waitFor(() => expect(within(form).getByRole("alert").textContent).toMatch(/permission|allowed|access|administrator/i));
  });

  it("sends one request for a double click", async () => {
    const user = userEvent.setup();
    panel();
    const form = await openCreate(user);
    await user.type(within(form).getByLabelText("Title"), "Once");
    let release;
    mq.createInspection.mockReturnValue(new Promise((resolve) => { release = () => resolve(INSPECTION({ id: 9, code: "IN-9", inspection_ref: "IN-9" })); }));
    const button = within(form).getByRole("button", { name: "Create inspection" });
    await user.dblClick(button);
    expect(mq.createInspection).toHaveBeenCalledTimes(1);
    release();
    await screen.findByText("Inspection IN-9 planned.");
  });
});

describe("detail and history", () => {
  it("shows the inspection, its linked issue and the history from the history API", async () => {
    await openDetail(INSPECTION({ status: "IN_PROGRESS", performed_by: 7, quality_issue_id: 4, passed_count: 6, failed_count: 1 }), HISTORY);
    const detail = screen.getByRole("region", { name: "Inspection IN-1" });
    expect(within(detail).getByText("version 3")).toBeInTheDocument();
    expect(within(detail).getByText("User #7")).toBeInTheDocument();
    expect(within(detail).getByLabelText("Requirement")).toHaveValue("Within 0.1 mm");
    expect(await within(detail).findByText("NC-7 — Crack (OPEN)")).toBeInTheDocument();
    await userEvent.click(within(detail).getByRole("tab", { name: /History/ }));
    const rows = within(await within(detail).findByRole("list", { name: "History" })).getAllByRole("listitem");
    expect(rows).toHaveLength(3);
    expect(within(rows[2]).getByText(/Measured with the wrong gauge/)).toBeInTheDocument();
    expect(within(rows[2]).getByText("bob")).toBeInTheDocument();
    expect(rows[2]).toHaveTextContent("Passed → In progress");
    expect(within(rows[1]).getByText(/sample 10, passed 10, failed 0/)).toBeInTheDocument();
    expect(mq.inspectionHistory).toHaveBeenCalledWith("IN-1");
  });

  it("says so when there is no history yet, and shows a retry when the history cannot be read", async () => {
    const user = await openDetail(INSPECTION(), []);
    await user.click(screen.getByRole("tab", { name: /History/ }));
    expect(await screen.findByText(/is recorded here/)).toBeInTheDocument();
  });

  it("a history that cannot be read shows a retry that works", async () => {
    mq.inspectionHistory.mockRejectedValueOnce(http(500, { method: "GET" }));
    const user = userEvent.setup();
    panel();
    await user.click(await screen.findByRole("button", { name: "Open IN-1" }));
    await user.click(await screen.findByRole("tab", { name: /History/ }));
    const retry = await screen.findByRole("button", { name: "Try again" });
    mq.inspectionHistory.mockResolvedValue({ items: HISTORY });
    await user.click(retry);
    expect(await screen.findByText(/Measured with the wrong gauge/)).toBeInTheDocument();
  });

  it("a record that cannot be opened is reported", async () => {
    mq.inspection.mockRejectedValueOnce(http(404, { method: "GET" }));
    const user = userEvent.setup();
    panel();
    await user.click(await screen.findByRole("button", { name: "Open IN-1" }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
  });
});

describe("routine editing", () => {
  const editForm = () => screen.getByRole("form", { name: "Edit inspection" });

  it("a planned inspection can change its descriptive fields, its type and its subject", async () => {
    await openDetail(INSPECTION());
    const form = editForm();
    for (const label of ["Title", "Requirement", "Characteristic", "Linked issue id", "Sample size", "Passed", "Failed"]) expect(within(form).getByLabelText(label)).toBeEnabled();
    expect(within(form).getByLabelText("Type")).toBeEnabled();
    expect(within(form).getByLabelText("Product")).toBeEnabled();
  });

  it("an inspection in progress keeps its type, characteristic and product fixed", async () => {
    await openDetail(INSPECTION({ status: "IN_PROGRESS" }));
    const form = editForm();
    for (const label of ["Type", "Product", "Characteristic"]) expect(within(form).getByLabelText(label)).toBeDisabled();
    for (const label of ["Title", "Requirement", "Sample size", "Passed", "Failed"]) expect(within(form).getByLabelText(label)).toBeEnabled();
  });

  it("there is no way to edit the lifecycle status, inspector or completion time", async () => {
    await openDetail(INSPECTION());
    const form = editForm();
    for (const label of [/^Status/, /Inspector/i, /Performed/i, /Completed/i, /Version/i]) expect(within(form).queryByLabelText(label)).toBeNull();
    expect(within(form).queryByRole("combobox", { name: /status/i })).toBeNull();
  });

  it("completed, waived and cancelled inspections have no edit form", async () => {
    await openDetail(INSPECTION({ status: "PASSED" }));
    expect(screen.queryByRole("form", { name: "Edit inspection" })).toBeNull();
    expect(screen.getByText(/passed and cannot be edited.*Reopen/)).toBeInTheDocument();
  });

  it("final statuses explain that they are final", async () => {
    await openDetail(INSPECTION({ status: "CANCELLED" }));
    expect(screen.queryByRole("form", { name: "Edit inspection" })).toBeNull();
    expect(screen.getByText(/cancelled and final/)).toBeInTheDocument();
  });

  it("saves only the changed fields together with the current version", async () => {
    const user = await openDetail(INSPECTION());
    mq.updateInspection.mockResolvedValue(INSPECTION({ title: "Renamed", version: 4 }));
    const form = editForm();
    await user.clear(within(form).getByLabelText("Title"));
    await user.type(within(form).getByLabelText("Title"), "Renamed");
    await user.click(within(form).getByRole("button", { name: "Save changes" }));
    expect(mq.updateInspection).toHaveBeenCalledWith("IN-1", { version: 3, title: "Renamed" });
    expect(await screen.findByText("Inspection IN-1 saved.")).toBeInTheDocument();
    versionShown(4);
  });

  it("does not send anything when nothing changed, and checks the title and counts first", async () => {
    const user = await openDetail(INSPECTION());
    const form = editForm();
    expect(within(form).getByRole("button", { name: "Save changes" }), "nothing changed, nothing to save").toBeDisabled();
    expect(within(form).getByText("No unsaved changes")).toBeInTheDocument();
    expect(mq.updateInspection).not.toHaveBeenCalled();
    await user.clear(within(form).getByLabelText("Title"));
    expect(within(form).getByText("A title is required.")).toBeInTheDocument();
    expect(within(form).getByRole("button", { name: "Save changes" })).toBeDisabled();
    await user.type(within(form).getByLabelText("Title"), "ok");
    await user.type(within(form).getByLabelText("Passed"), "20");
    expect(within(form).getByText("Passed plus failed cannot exceed the sample size.")).toBeInTheDocument();
  });

  it("a version conflict is explained, keeps the typed text and offers to reload the latest", async () => {
    const user = await openDetail(INSPECTION());
    mq.updateInspection.mockRejectedValue(http(409, { method: "PUT", code: "MANUFACTURING_QUALITY_INSPECTION_CONFLICT" }));
    const form = editForm();
    await user.clear(within(form).getByLabelText("Title"));
    await user.type(within(form).getByLabelText("Title"), "My edit");
    await user.click(within(form).getByRole("button", { name: "Save changes" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toBeInTheDocument();
    expect(within(editForm()).getByLabelText("Title")).toHaveValue("My edit");
    mq.inspection.mockResolvedValue(INSPECTION({ title: "Changed by someone else", version: 5 }));
    await user.click(within(alert).getByRole("button", { name: "Reload the latest inspection" }));
    expect(await screen.findByText("version 5")).toBeInTheDocument();
    await waitFor(() => expect(within(editForm()).getByLabelText("Title")).toHaveValue("Changed by someone else"));
  });
});

describe("lifecycle actions", () => {
  it("offers the approved actions for each status when the server list is not available", async () => {
    for (const [status, expected] of [
      ["PLANNED", ["Start inspection", "Cancel inspection", "Waive inspection"]],
      ["IN_PROGRESS", ["Record pass", "Record fail", "Cancel inspection", "Waive inspection"]],
      ["PASSED", ["Reopen for correction"]],
      ["FAILED", ["Reopen for correction"]],
      ["WAIVED", []],
      ["CANCELLED", []],
    ]) {
      mq.inspections.mockResolvedValue({ items: [INSPECTION({ status })], total: 1, page: 1, page_size: 20 });
      mq.inspection.mockResolvedValue(INSPECTION({ status }));
      const user = userEvent.setup();
      const view = panel();
      await user.click(await screen.findByRole("button", { name: "Open IN-1" }));
      await screen.findByRole("group", { name: "Inspection actions" });
      expect(actionButtons(), status).toEqual(expected);
      view.unmount();
    }
  });

  it("uses the server's own list when the record carries one: an engineer is not offered governed actions, a manager is", async () => {
    await openDetail(INSPECTION({ status: "IN_PROGRESS", allowed_transitions: [t("pass"), t("fail")] }));
    expect(actionButtons()).toEqual(["Record pass", "Record fail"]);
    expect(screen.queryByText(/checked when you submit/)).toBeNull();
  });

  it("the manager's server list includes the governed actions", async () => {
    await openDetail(INSPECTION({ status: "IN_PROGRESS", allowed_transitions: [t("pass"), t("fail"), t("cancel"), t("waive")] }));
    expect(actionButtons()).toEqual(["Record pass", "Record fail", "Cancel inspection", "Waive inspection"]);
  });

  it("Start sends the action and the current version once, then shows the new state and refreshes the history", async () => {
    const user = await openDetail(INSPECTION());
    let release;
    mq.transitionInspection.mockReturnValue(new Promise((resolve) => { release = () => resolve(INSPECTION({ status: "IN_PROGRESS", version: 4, performed_by: 7, allowed_transitions: [t("pass"), t("fail")] })); }));
    const start = screen.getByRole("button", { name: "Start inspection" });
    await user.dblClick(start);
    expect(mq.transitionInspection).toHaveBeenCalledTimes(1);
    expect(mq.transitionInspection).toHaveBeenCalledWith("IN-1", { action: "start", version: 3 });
    const historyCalls = mq.inspectionHistory.mock.calls.length;
    release();
    expect(await screen.findByText("Inspection IN-1 is now in progress.")).toBeInTheDocument();
    versionShown(4);
    expect(actionButtons()).toEqual(["Record pass", "Record fail"]);
    await waitFor(() => expect(mq.inspectionHistory.mock.calls.length).toBeGreaterThan(historyCalls));
  });

  it("Pass collects the counts, checks them as the server does, and sends them with the version", async () => {
    const user = await openDetail(INSPECTION({ status: "IN_PROGRESS" }));
    await user.click(screen.getByRole("button", { name: "Record pass" }));
    const dialog = screen.getByRole("dialog");
    const submit = within(dialog).getByRole("button", { name: "Record pass" });
    expect(submit).toBeDisabled();
    await user.type(within(dialog).getByLabelText("Passed"), "9");
    await user.type(within(dialog).getByLabelText("Failed"), "0");
    expect(within(dialog).getByText("Passed plus failed must equal the sample size for an inspection to pass.")).toBeInTheDocument();
    expect(submit).toBeDisabled();
    await user.clear(within(dialog).getByLabelText("Passed"));
    await user.type(within(dialog).getByLabelText("Passed"), "10");
    expect(submit).toBeEnabled();
    mq.transitionInspection.mockResolvedValue(INSPECTION({ status: "PASSED", version: 4, sample_size: 10, passed_count: 10, failed_count: 0, performed_at: "2026-02-01 09:00:00", allowed_transitions: [] }));
    await user.click(submit);
    expect(mq.transitionInspection).toHaveBeenCalledWith("IN-1", { action: "pass", version: 3, sample_size: 10, passed_count: 10, failed_count: 0 });
    expect(await screen.findByText("Inspection IN-1 is now passed.")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("form", { name: "Edit inspection" })).toBeNull();
  });

  it("Pass cannot be submitted with failed items, and Fail needs a failed item or a finding note", async () => {
    const user = await openDetail(INSPECTION({ status: "IN_PROGRESS" }));
    await user.click(screen.getByRole("button", { name: "Record pass" }));
    let dialog = screen.getByRole("dialog");
    await user.type(within(dialog).getByLabelText("Passed"), "8");
    await user.type(within(dialog).getByLabelText("Failed"), "2");
    expect(within(dialog).getByText("An inspection with failed items cannot pass.")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Record pass" })).toBeDisabled();
    await user.click(within(dialog).getByRole("button", { name: "Back" }));

    await user.click(screen.getByRole("button", { name: "Record fail" }));
    dialog = screen.getByRole("dialog");
    await user.type(within(dialog).getByLabelText("Passed"), "10");
    await user.type(within(dialog).getByLabelText("Failed"), "0");
    expect(within(dialog).getByRole("button", { name: "Record fail" })).toBeDisabled();
    await user.type(within(dialog).getByLabelText(/Finding note/), "Scratch on one unit");
    expect(within(dialog).getByRole("button", { name: "Record fail" })).toBeEnabled();
    mq.transitionInspection.mockResolvedValue(INSPECTION({ status: "FAILED", version: 4 }));
    await user.click(within(dialog).getByRole("button", { name: "Record fail" }));
    expect(mq.transitionInspection).toHaveBeenCalledWith("IN-1", { action: "fail", version: 3, sample_size: 10, passed_count: 10, failed_count: 0, finding_note: "Scratch on one unit" });
  });

  it("Cancel, Waive and Reopen ask for confirmation with a meaningful reason", async () => {
    for (const [status, label, action] of [["PLANNED", "Cancel inspection", "cancel"], ["IN_PROGRESS", "Waive inspection", "waive"], ["PASSED", "Reopen for correction", "reopen"]]) {
      mq.transitionInspection.mockReset();
      const record = INSPECTION({ status });
      mq.inspections.mockResolvedValue({ items: [record], total: 1, page: 1, page_size: 20 });
      mq.inspection.mockResolvedValue(record);
      const user = userEvent.setup();
      const view = panel();
      await user.click(await screen.findByRole("button", { name: "Open IN-1" }));
      await user.click(await screen.findByRole("button", { name: label }));
      const dialog = screen.getByRole("dialog");
      const submit = within(dialog).getByRole("button", { name: label });
      expect(mq.transitionInspection).not.toHaveBeenCalled();
      expect(submit).toBeDisabled();
      await user.type(within(dialog).getByLabelText("Reason (required)"), "too short");
      expect(submit).toBeDisabled();
      await user.clear(within(dialog).getByLabelText("Reason (required)"));
      await user.type(within(dialog).getByLabelText("Reason (required)"), "!!!!!!!!!!!!!!");
      expect(submit).toBeDisabled();
      await user.clear(within(dialog).getByLabelText("Reason (required)"));
      await user.type(within(dialog).getByLabelText("Reason (required)"), "Customer concession on file");
      expect(submit).toBeEnabled();
      mq.transitionInspection.mockResolvedValue(INSPECTION({ status: "CANCELLED", version: 4, allowed_transitions: [] }));
      await user.click(submit);
      expect(mq.transitionInspection).toHaveBeenCalledTimes(1);
      expect(mq.transitionInspection).toHaveBeenCalledWith("IN-1", { action, version: 3, reason: "Customer concession on file" });
      await screen.findByText(/Inspection IN-1 is now/);
      view.unmount();
    }
  }, 15000); // three dialogs in one test: slow when the machine is busy

  it("a double click on a confirmation sends one request", async () => {
    const user = await openDetail(INSPECTION({ status: "PASSED" }));
    await user.click(screen.getByRole("button", { name: "Reopen for correction" }));
    const dialog = screen.getByRole("dialog");
    await user.type(within(dialog).getByLabelText("Reason (required)"), "Measured with the wrong gauge");
    mq.transitionInspection.mockReturnValue(new Promise(() => {}));
    await user.dblClick(within(dialog).getByRole("button", { name: "Reopen for correction" }));
    expect(mq.transitionInspection).toHaveBeenCalledTimes(1);
    expect(within(dialog).getByRole("button", { name: "Saving…" })).toBeDisabled();
  });

  it("a permission refusal (403) is explained and leaves the inspection and the dialog as they were", async () => {
    const user = await openDetail(INSPECTION({ status: "PLANNED" }));
    await user.click(screen.getByRole("button", { name: "Cancel inspection" }));
    const dialog = screen.getByRole("dialog");
    await user.type(within(dialog).getByLabelText("Reason (required)"), "Raised against the wrong product");
    mq.transitionInspection.mockRejectedValue(http(403));
    await user.click(within(dialog).getByRole("button", { name: "Cancel inspection" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(/permission|allowed|access|administrator/i);
    expect(within(dialog).getByLabelText("Reason (required)")).toHaveValue("Raised against the wrong product");
    expect(within(dialog).getByRole("button", { name: "Cancel inspection" })).toBeEnabled();
    expect(within(screen.getByRole("region", { name: "Inspection IN-1" })).getAllByText("Planned").length).toBeGreaterThan(0);
  });

  it("Start refused with 403 shows a message and keeps the actions", async () => {
    const user = await openDetail(INSPECTION());
    mq.transitionInspection.mockRejectedValue(http(403));
    await user.click(screen.getByRole("button", { name: "Start inspection" }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(actionButtons()).toContain("Start inspection");
    versionShown(3);
  });

  it("a version conflict during a transition offers to reload and then shows the latest state", async () => {
    const user = await openDetail(INSPECTION({ status: "IN_PROGRESS" }));
    await user.click(screen.getByRole("button", { name: "Waive inspection" }));
    const dialog = screen.getByRole("dialog");
    await user.type(within(dialog).getByLabelText("Reason (required)"), "Customer concession on file");
    mq.transitionInspection.mockRejectedValue(http(409, { code: "MANUFACTURING_QUALITY_INSPECTION_CONFLICT" }));
    await user.click(within(dialog).getByRole("button", { name: "Waive inspection" }));
    await within(dialog).findByRole("alert");
    mq.inspection.mockResolvedValue(INSPECTION({ status: "PASSED", version: 6 }));
    await user.click(within(dialog).getByRole("button", { name: "Reload the latest inspection" }));
    expect(await screen.findByText("version 6")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(actionButtons()).toEqual(["Reopen for correction"]);
  });

  it("an invalid transition (409 from the server) is shown and nothing is changed locally", async () => {
    const user = await openDetail(INSPECTION());
    mq.transitionInspection.mockRejectedValue(http(409, { message: "This inspection is IN_PROGRESS; start is not possible from there" }));
    await user.click(screen.getByRole("button", { name: "Start inspection" }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "Inspection IN-1" })).getAllByText("Planned").length).toBeGreaterThan(0);
  });
});
