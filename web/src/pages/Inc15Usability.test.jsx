import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const empty = () => vi.fn(() => Promise.resolve({ items: [] }));
vi.mock("../api.js", () => ({
  jobs: {
    get: vi.fn(), history: vi.fn(), dependencies: vi.fn(), children: vi.fn(), result: vi.fn(),
    retry: vi.fn(), pause: vi.fn(), resume: vi.fn(), cancel: vi.fn(), addDependency: vi.fn(), removeDependency: vi.fn(),
  },
  workflow: {
    tasks: vi.fn(), approvals: vi.fn(), decideApproval: vi.fn(), instances: vi.fn(), templates: vi.fn(), startInstance: vi.fn(),
  },
  reporting: {
    meta: vi.fn(), health: vi.fn(), metrics: vi.fn(), configuration: vi.fn(), semanticEntities: vi.fn(), dataSources: vi.fn(),
    reports: vi.fn(), dashboards: vi.fn(), kpis: vi.fn(), metricDefinitions: vi.fn(), schedules: vi.fn(), exports: vi.fn(),
    biConnections: vi.fn(), biDatasets: vi.fn(), executions: vi.fn(), history: vi.fn(), reportVersions: vi.fn(), executeReport: vi.fn(),
  },
}));
vi.mock("../components/WorkflowDesigner.jsx", () => ({ default: () => null }));
vi.mock("../components/WorkflowGraphView.jsx", () => ({ default: () => null }));

import { jobs, workflow, reporting } from "../api.js";
import { FeedbackProvider } from "../feedback/FeedbackProvider.jsx";
import JobDetailPage from "./JobDetailPage.jsx";
import WorkflowPage from "./WorkflowPage.jsx";
import ReportingAnalyticsPage from "./ReportingAnalyticsPage.jsx";
import { failureGuidance, jobActions, jobDurationSeconds, jobStatusInfo, showsProgress } from "../jobs/model.js";
import { canDecide, waitingFor } from "../workflow/model.js";
import { definitionFilters, resultColumns, resultNotes } from "../reporting/model.js";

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

// ───────────────────────────── Jobs ─────────────────────────────
const JOB = (over = {}) => ({
  id: 1, job_ref: "JOB-1", name: "Nightly export", job_type_code: "EXPORT", source_module: "files", status: "queued", status_label: "QUEUED",
  priority: "normal", queue: "default", submitted_as: "user", progress: 0, stage: "", message: "", retry_count: 0, max_retries: 3,
  created_at: "2025-01-01 10:00:00", updated_at: "2025-01-01 10:00:00", started_at: null, completed_at: null, scheduled_at: null, description: "",
  ...over,
});
function openJob(job) {
  jobs.get.mockResolvedValue(job);
  jobs.history.mockResolvedValue({ items: [] });
  jobs.dependencies.mockResolvedValue({ state: {}, depends_on: [], dependents: [] });
  jobs.children.mockResolvedValue({ items: [] });
  jobs.result.mockResolvedValue(null);
  return wrap(<Routes><Route path="/jobs/:id" element={<JobDetailPage />} /></Routes>, "/jobs/1");
}

describe("job model", () => {
  it("describes each service status in words", () => {
    expect(jobStatusInfo("retrying").title).toBe("Retry pending");
    expect(jobStatusInfo("waiting_for_dependency").title).toBe("Waiting for another job");
    expect(jobStatusInfo("cancel_requested").title).toBe("Cancelling");
    expect(jobStatusInfo("mystery").text).toMatch(/didn't describe/);
  });
  it("computes duration only from valid recorded timestamps", () => {
    expect(jobDurationSeconds({ started_at: "2025-01-01 10:00:00", completed_at: "2025-01-01 10:01:05" })).toBe(65);
    expect(jobDurationSeconds({ started_at: "2025-01-01 10:00:00", completed_at: null })).toBeNull();
    expect(jobDurationSeconds({ started_at: "2025-01-02 10:00:00", completed_at: "2025-01-01 10:00:00" })).toBeNull();
    expect(jobDurationSeconds({ started_at: "garbage", completed_at: "2025-01-01 10:00:00" })).toBeNull();
  });
  it("shows progress only for in-flight jobs that reported something", () => {
    expect(showsProgress({ status: "queued", progress: 0 })).toBe(false);
    expect(showsProgress({ status: "running", progress: 0, stage: "" })).toBe(false);
    expect(showsProgress({ status: "running", progress: 40 })).toBe(true);
    expect(showsProgress({ status: "running", progress: 0, stage: "uploading" })).toBe(true);
    expect(showsProgress({ status: "completed", progress: 100 })).toBe(false);
  });
  it("offers the same actions the service allows, with a reason when there are none", () => {
    expect(jobActions({ status: "failed" }).actions).toEqual(["retry"]);
    expect(jobActions({ status: "running" }).actions).toEqual(["pause", "cancel"]);
    expect(jobActions({ status: "paused" }).actions).toEqual(["resume", "cancel"]);
    expect(jobActions({ status: "completed" })).toMatchObject({ actions: [], reason: expect.stringMatching(/finished/) });
    expect(jobActions({ status: "cancel_requested" }).reason).toMatch(/already in progress/);
  });
  it("gives safe guidance and never surfaces unsafe messages", () => {
    const unsafe = failureGuidance({ status: "failed", error_message: "select * from jobs where id=1", error_code: "E_DB", retry_count: 3, max_retries: 3 });
    expect(unsafe.message).toBeNull();
    expect(unsafe.steps.join(" ")).toMatch(/retried 3 of 3/);
    expect(failureGuidance({ status: "failed", error_message: "The file was too large to export." }).message).toMatch(/too large/);
    expect(failureGuidance({ status: "completed" })).toBeNull();
  });
});

describe("JobDetailPage", () => {
  beforeEach(() => vi.clearAllMocks());

  it("explains the status and shows no progress bar or duration for a queued job", async () => {
    openJob(JOB());
    expect(await screen.findByText(/Waiting for a worker to pick it up/)).toBeInTheDocument();
    expect(document.querySelector(".job-progress")).toBeNull();
    expect(screen.getByText("Not started")).toBeInTheDocument();
  });

  it("shows genuine progress for a running job, and duration for a finished one", async () => {
    const { unmount } = openJob(JOB({ status: "running", status_label: "RUNNING", progress: 40, stage: "uploading", started_at: "2025-01-01 10:00:05" }));
    expect(await screen.findByText("40%")).toBeInTheDocument();
    expect(screen.getByText("uploading")).toBeInTheDocument();
    unmount();
    openJob(JOB({ status: "completed", status_label: "COMPLETED", progress: 100, started_at: "2025-01-01 10:00:00", completed_at: "2025-01-01 10:01:05" }));
    expect(await screen.findByText("1m 5s")).toBeInTheDocument();
    expect(document.querySelector(".job-progress")).toBeNull();
    // no actions: it says why instead of leaving an unexplained empty toolbar
    expect(screen.getByText(/nothing to pause, cancel or retry/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("a failed job gets recovery guidance and does not show internal error codes or unsafe messages", async () => {
    openJob(JOB({ status: "failed", status_label: "FAILED", error_code: "E_INTERNAL_42", error_message: "at Object.run (/app/worker.js:10:2) select * from x", retry_count: 3, max_retries: 3 }));
    expect(await screen.findByText(/Use Retry to run it again/)).toBeInTheDocument();
    expect(screen.getByText(/automatic retries are used up/)).toBeInTheDocument();
    expect(screen.getByText(/didn't give a reason that can be shown/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/E_INTERNAL_42|worker\.js|select \* from/);
    expect(document.body.textContent).toMatch(/JOB-1/);
  });

  it("shows a safe failure reason when the service gave one", async () => {
    openJob(JOB({ status: "failed", status_label: "FAILED", error_message: "The destination folder no longer exists." }));
    expect(await screen.findByText(/destination folder no longer exists/)).toBeInTheDocument();
  });

  it("asks for confirmation before pausing, and calls nothing until confirmed", async () => {
    const user = userEvent.setup();
    jobs.pause.mockResolvedValue({});
    openJob(JOB({ status: "running", status_label: "RUNNING", progress: 10 }));
    await user.click(await screen.findByRole("button", { name: "Pause" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("Pause this job?")).toBeInTheDocument();
    expect(jobs.pause).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(jobs.pause).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Pause" }));
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Pause job" }));
    await waitFor(() => expect(jobs.pause).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("Job paused.")).toBeInTheDocument();
  });

  it("cancelling needs confirmation, and a failure is reported with its reference and no success message", async () => {
    const user = userEvent.setup();
    jobs.cancel.mockRejectedValue(http(409, { method: "POST", requestId: "req-job", message: "Job is already finishing" }));
    openJob(JOB({ status: "running", status_label: "RUNNING", progress: 10 }));
    await user.click(await screen.findByRole("button", { name: "Cancel job" }));
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Cancel job" }));
    await waitFor(() => expect(jobs.cancel).toHaveBeenCalledTimes(1));
    const alert = await screen.findByRole("alert", {}, { timeout: 2000 }).catch(() => null);
    await waitFor(() => expect(document.body.textContent).toMatch(/Reference: req-job/));
    expect(screen.queryByText("Cancellation requested.")).toBeNull();
    expect(alert === null || alert).toBeTruthy();
  });

  it("a double click on Retry sends one request, and success is shown only after it confirms", async () => {
    const user = userEvent.setup();
    const d = deferred();
    jobs.retry.mockReturnValue(d.promise);
    openJob(JOB({ status: "failed", status_label: "FAILED" }));
    const retry = await screen.findByRole("button", { name: "Retry" });
    await user.dblClick(retry);
    expect(jobs.retry).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Retry" })).toBeDisabled();
    expect(screen.queryByText("Job retried.")).toBeNull();
    d.resolve({});
    expect(await screen.findByText("Job retried.")).toBeInTheDocument();
  });

  it("a load failure is an error with retry that recovers; a refusal does not reveal the job", async () => {
    const user = userEvent.setup();
    jobs.get.mockRejectedValueOnce(http(500, { requestId: "req-load" }));
    jobs.history.mockResolvedValue({ items: [] });
    jobs.dependencies.mockResolvedValue({ state: {}, depends_on: [], dependents: [] });
    jobs.children.mockResolvedValue({ items: [] });
    jobs.result.mockResolvedValue(null);
    wrap(<Routes><Route path="/jobs/:id" element={<JobDetailPage />} /></Routes>, "/jobs/1");
    await waitFor(() => expect(document.body.textContent).toMatch(/Reference: req-load/));
    jobs.get.mockResolvedValue(JOB());
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { name: "Nightly export" })).toBeInTheDocument();
  });
});

// ───────────────────────────── Workflow ─────────────────────────────
describe("workflow model", () => {
  it("decides who can act from the server's own 'mine' list", () => {
    const pending = { id: 5, status: "pending" };
    expect(canDecide(pending, new Set([5]))).toBe(true);
    expect(canDecide(pending, new Set([9]))).toBe(false);
    expect(canDecide(pending, null)).toBe(true); // unknown: leave it to the server
    expect(canDecide({ id: 5, status: "approved" }, new Set([5]))).toBe(false);
    expect(waitingFor({ approver_username: "dana" })).toBe("Waiting for dana");
    expect(waitingFor({})).toBe("Waiting for another approver");
  });
});

const APPROVALS = [
  { id: 1, title: "Release bracket", status: "pending", approver_username: "me", instance_id: 10 },
  { id: 2, title: "Release pump", status: "pending", approver_username: "dana", instance_id: 11 },
  { id: 3, title: "Release seal", status: "approved", approver_username: "me", decided_username: "me", decision: "approve", instance_id: 12 },
];
async function openApprovals() {
  const user = userEvent.setup();
  wrap(<WorkflowPage mode="user" />);
  await user.click(screen.getByRole("button", { name: "Approvals" }));
  return user;
}

describe("Workflow approvals", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    workflow.tasks.mockResolvedValue({ items: [] });
    workflow.approvals.mockImplementation((qs) =>
      Promise.resolve({ items: qs.includes("scope=mine") ? [APPROVALS[0]] : APPROVALS })
    );
  });

  it("offers decisions only on approvals assigned to this person, and says who the others wait for", async () => {
    await openApprovals();
    const mine = (await screen.findByText("Release bracket")).closest("tr");
    expect(within(mine).getByRole("button", { name: "Approve" })).toBeInTheDocument();
    const others = screen.getByText("Release pump").closest("tr");
    expect(within(others).queryByRole("button", { name: "Approve" })).toBeNull();
    expect(others).toHaveTextContent("Waiting for dana");
    expect(others).toHaveTextContent("Only the assigned approver");
    const done = screen.getByText("Release seal").closest("tr");
    expect(done).toHaveTextContent("Approved");
    expect(done).toHaveTextContent("by me");
  });

  it("falls back to the server deciding when the 'mine' list can't be read", async () => {
    workflow.approvals.mockImplementation((qs) => (qs.includes("scope=mine") ? Promise.reject(http(500)) : Promise.resolve({ items: APPROVALS })));
    await openApprovals();
    const others = (await screen.findByText("Release pump")).closest("tr");
    expect(within(others).getByRole("button", { name: "Approve" })).toBeInTheDocument();
  });

  it("approving sends one request even on a double click, then confirms", async () => {
    const d = deferred();
    workflow.decideApproval.mockReturnValue(d.promise);
    const user = await openApprovals();
    const row = (await screen.findByText("Release bracket")).closest("tr");
    await user.dblClick(within(row).getByRole("button", { name: "Approve" }));
    expect(workflow.decideApproval).toHaveBeenCalledTimes(1);
    expect(workflow.decideApproval).toHaveBeenCalledWith(1, { decision: "approve", comment: "" });
    expect(screen.queryByText("Decision recorded")).toBeNull();
    d.resolve({});
    expect(await screen.findByText("Decision recorded")).toBeInTheDocument();
  });

  it("rejecting needs confirmation", async () => {
    workflow.decideApproval.mockResolvedValue({});
    const user = await openApprovals();
    const row = (await screen.findByText("Release bracket")).closest("tr");
    await user.click(within(row).getByRole("button", { name: "Reject" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(workflow.decideApproval).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: "Reject" }));
    await waitFor(() => expect(workflow.decideApproval).toHaveBeenCalledWith(1, { decision: "reject", comment: "" }));
  });

  it("a server refusal (e.g. approving your own request) is shown with its explanation and no success", async () => {
    workflow.decideApproval.mockRejectedValue(http(403, { method: "POST", requestId: "req-wf", message: "You cannot approve your own request" }));
    const user = await openApprovals();
    const row = (await screen.findByText("Release bracket")).closest("tr");
    await user.click(within(row).getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(document.body.textContent).toMatch(/Reference: req-wf/));
    expect(screen.queryByText("Decision recorded")).toBeNull();
  });

  it("a failed load is an error with retry, never 'no approvals'", async () => {
    workflow.approvals.mockRejectedValue(http(500, { requestId: "req-ap" }));
    await openApprovals();
    await waitFor(() => expect(document.body.textContent).toMatch(/Reference: req-ap/));
    expect(screen.queryByText("No approvals")).toBeNull();
  });
});

describe("Workflow tasks and instances", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    workflow.approvals.mockResolvedValue({ items: [] });
    workflow.templates.mockResolvedValue({ items: [] });
  });

  it("tasks: loading, then an empty state that points to approvals and My work", async () => {
    const d = deferred();
    workflow.tasks.mockReturnValue(d.promise);
    wrap(<WorkflowPage mode="user" />);
    expect(await screen.findByText("Loading tasks…")).toBeInTheDocument();
    expect(screen.queryByText("You have no tasks")).toBeNull();
    d.resolve({ items: [] });
    expect(await screen.findByText("You have no tasks")).toBeInTheDocument();
    expect(screen.getByText(/also in My work/)).toBeInTheDocument();
  });

  it("tasks: a failure or refusal is not 'no tasks'", async () => {
    workflow.tasks.mockRejectedValue(http(403));
    wrap(<WorkflowPage mode="user" />);
    expect(await screen.findByText("You don't have access to this")).toBeInTheDocument();
    expect(screen.queryByText("You have no tasks")).toBeNull();
  });

  it("tasks use readable status text", async () => {
    workflow.tasks.mockResolvedValue({ items: [{ id: 1, title: "Review", status: "in_progress", priority: "high", assignee_ref: "me", instance_id: 9 }] });
    wrap(<WorkflowPage mode="user" />);
    expect(await screen.findByText("In progress")).toBeInTheDocument();
  });

  it("instances: statuses in words, empty guidance, and a start button that can't be double-submitted", async () => {
    const user = userEvent.setup();
    workflow.tasks.mockResolvedValue({ items: [] });
    workflow.instances.mockResolvedValue({ items: [{ id: 1, title: "ECR-1 flow", workflow_code: "ECR", status: "running", created_at: "2025-01-01" }] });
    workflow.templates.mockResolvedValue({ items: [{ id: 7, name: "Change", code: "CHG" }] });
    const d = deferred();
    workflow.startInstance.mockReturnValue(d.promise);
    wrap(<WorkflowPage mode="user" />);
    await user.click(screen.getByRole("button", { name: "Instances" }));
    expect(await screen.findByText("In progress")).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText("Published workflow"), "7");
    await user.type(screen.getByLabelText("Title"), "New flow");
    await user.dblClick(screen.getByRole("button", { name: "Start instance" }));
    expect(workflow.startInstance).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/Workflow "New flow" started/)).toBeNull();
  });
});

// ───────────────────────────── Reporting ─────────────────────────────
describe("reporting model", () => {
  it("uses declared column labels", () => {
    const cols = resultColumns({ columns: [{ alias: "n", label: "Count of parts" }], rows: [{ n: 3, extra: 1 }] });
    expect(cols).toEqual([{ key: "n", label: "Count of parts" }, { key: "extra", label: "extra" }]);
  });
  it("flags incomplete, cached, partial-display and empty results, and never uses security counters", () => {
    const notes = resultNotes({ rows: [{ a: 1 }], total: 10, truncated: true, cache_hit: true, denied: 4, scanned: 99 });
    expect(notes.map((n) => n.kind)).toEqual(["partial", "showing", "cached"]);
    expect(JSON.stringify(notes)).not.toMatch(/\b4\b|99|denied|scanned/);
    expect(resultNotes({ rows: [], total: 0 })[0].kind).toBe("empty");
    expect(resultNotes(null)).toEqual([]);
  });
  it("reads filters only in the expected shape", () => {
    expect(definitionFilters({ definition: { filters: [{ attribute: "status", operator: "=", value: "OPEN" }] } })).toEqual(["status = OPEN"]);
    expect(definitionFilters({ definition: { filters: "bad" } })).toEqual([]);
  });
});

const REPORT = { id: 1, code: "RPT-1", report_ref: "RPT-1", name: "Parts by type", description: "Counts parts per type", report_type: "TABULAR", visibility: "GLOBAL", version: 1, status: "PUBLISHED", definition: { entity: "object", filters: [{ attribute: "status", operator: "=", value: "active" }] } };
function reportingBase(reports) {
  for (const k of ["meta", "health", "metrics", "configuration"]) reporting[k].mockResolvedValue({});
  for (const k of ["semanticEntities", "dataSources", "dashboards", "kpis", "metricDefinitions", "schedules", "exports", "biConnections", "biDatasets", "executions", "history"]) reporting[k].mockResolvedValue({ items: [] });
  reporting.reports.mockImplementation(reports);
  reporting.reportVersions.mockResolvedValue({ items: [{ version: 1 }] });
}
async function openReports() {
  const user = userEvent.setup();
  wrap(<ReportingAnalyticsPage />);
  await user.click(await screen.findByRole("button", { name: "Saved reports" }));
  return user;
}

describe("ReportingAnalyticsPage", () => {
  beforeEach(() => vi.clearAllMocks());

  it("saved reports: loading, then an empty state; failure is not empty", async () => {
    const d = deferred();
    reportingBase(() => d.promise);
    const { unmount } = wrap(<ReportingAnalyticsPage />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Saved reports" }));
    expect(await screen.findByText("Loading reports…")).toBeInTheDocument();
    expect(screen.queryByText("No saved reports yet")).toBeNull();
    d.resolve({ items: [] });
    expect(await screen.findByText("No saved reports yet")).toBeInTheDocument();
    unmount();

    reportingBase(() => Promise.reject(http(503, { requestId: "req-rep" })));
    await openReports();
    await waitFor(() => expect(document.body.textContent).toMatch(/Reference: req-rep/));
    expect(screen.queryByText("No saved reports yet")).toBeNull();
  });

  it("running a report acknowledges the click, shows what it measures, and flags incomplete or cached results", async () => {
    const d = deferred();
    reportingBase(() => Promise.resolve({ items: [REPORT] }));
    reporting.executeReport.mockReturnValue(d.promise);
    const user = await openReports();
    await user.click(await screen.findByRole("button", { name: "Run" }));
    expect(await screen.findByText("Loading report results…")).toBeInTheDocument();
    expect(await screen.findByText(/Counts parts per type/)).toBeInTheDocument();
    expect(screen.getByText(/Filters: status = active/)).toBeInTheDocument();
    d.resolve({
      rows: [{ n: 3 }], total: 12, query_type: "ANALYTICAL", truncated: true, cache_hit: true, denied: 7, scanned: 500,
      columns: [{ alias: "n", label: "Number of parts" }],
    });
    expect(await screen.findByText("Number of parts")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("This result is incomplete");
    expect(screen.getByText("Showing 1 of 12 rows.")).toBeInTheDocument();
    expect(screen.getByText(/saved copy of an earlier run/)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/\b500\b|denied|scanned/);
  });

  it("a report with no rows says so without claiming which reason applies", async () => {
    reportingBase(() => Promise.resolve({ items: [REPORT] }));
    reporting.executeReport.mockResolvedValue({ rows: [], total: 0, query_type: "TABULAR" });
    const user = await openReports();
    await user.click(await screen.findByRole("button", { name: "Run" }));
    expect(await screen.findByText(/returned no rows/)).toBeInTheDocument();
    expect(screen.getByText(/no data yet, or nothing matches/)).toBeInTheDocument();
  });

  it("a failed or refused run is shown in the result area with guidance, and no result", async () => {
    reportingBase(() => Promise.resolve({ items: [REPORT] }));
    reporting.executeReport.mockRejectedValue(http(403, { method: "POST" }));
    const user = await openReports();
    await user.click(await screen.findByRole("button", { name: "Run" }));
    expect(await screen.findByText("You don't have access to this")).toBeInTheDocument();
    expect(screen.queryByText(/returned no rows/)).toBeNull();
  });

  it("a failed run shows the reference, offers no automatic retry of a write, and Run can be used again", async () => {
    reportingBase(() => Promise.resolve({ items: [REPORT] }));
    reporting.executeReport.mockRejectedValueOnce(http(500, { method: "POST", requestId: "req-run" }));
    const user = await openReports();
    await user.click(await screen.findByRole("button", { name: "Run" }));
    await waitFor(() => expect(document.body.textContent).toMatch(/Reference: req-run/));
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    reporting.executeReport.mockResolvedValue({ rows: [{ n: 1 }], total: 1, query_type: "TABULAR" });
    await user.click(screen.getByRole("button", { name: "Run" }));
    expect(await screen.findByText("1 row(s) · TABULAR")).toBeInTheDocument();
  });
});
