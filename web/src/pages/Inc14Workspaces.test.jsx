import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  iam: { workspace: vi.fn() },
  manufacturingQuality: {
    metrics: vi.fn(), issues: vi.fn(), correctiveActions: vi.fn(), inspections: vi.fn(), readiness: vi.fn(),
    meta: vi.fn(), health: vi.fn(), config: vi.fn(), gaps: vi.fn(), recurrence: vi.fn(),
  },
  requirementManufacturing: { coverage: vi.fn(), gaps: vi.fn() },
  objects: { list: vi.fn() },
}));

import { iam, manufacturingQuality as mq, requirementManufacturing as rm, objects } from "../api.js";
import QualityWorkspacePage from "./QualityWorkspacePage.jsx";
import ManufacturingWorkspacePage from "./ManufacturingWorkspacePage.jsx";
import ManufacturingQualityPage from "./ManufacturingQualityPage.jsx";

const wrap = (ui, path = "/") => render(<MemoryRouter initialEntries={[path]}>{ui}</MemoryRouter>);
const http = (status, extra = {}) => Object.assign(new Error("x"), { status, method: "GET", ...extra });
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
};

const QUALITY_CAPS = { mfq: true, mfq_metrics: true, mfq_issues: true, mfq_inspections: true, mfq_actions: true };
const caps = (over) => Promise.resolve({ tenant: { name: "Acme" }, capabilities: over });

const ISSUES = [
  { id: 1, code: "NC-1", title: "Crack in housing", severity: "CRITICAL", status: "OPEN", product_object_id: 40, operation_object_id: 55 },
  { id: 2, code: "NC-2", title: "Burr on edge", severity: "LOW", status: "INVESTIGATING", product_object_id: null, operation_object_id: null },
  { id: 3, code: "NC-3", title: "Old resolved", severity: "HIGH", status: "CLOSED", operation_object_id: 56 },
];
const ACTIONS = [
  { id: 10, code: "CA-1", title: "Fix tooling", status: "OPEN", quality_issue_id: 1, due_at: "2000-01-01 00:00:00" },
  { id: 11, code: "CA-2", title: "Retrain", status: "IN_PROGRESS", quality_issue_id: 999, due_at: "2999-01-01 00:00:00" },
];
const INSPECTIONS = [
  { id: 20, code: "IN-1", title: "Final check", status: "FAILED", quality_issue_id: 2 },
];

function qualityOk() {
  mq.metrics.mockResolvedValue({ issues_by_status: { OPEN: 2, INVESTIGATING: 1, CLOSED: 5 }, issues_by_severity: { CRITICAL: 1, LOW: 7 }, open_corrective_actions: 2, failed_inspections: 1 });
  mq.issues.mockResolvedValue({ items: ISSUES, total: 3 });
  mq.correctiveActions.mockResolvedValue({ items: ACTIONS });
  mq.inspections.mockResolvedValue({ items: INSPECTIONS });
  mq.readiness.mockResolvedValue({ items: [{ evaluation_ref: "RE-1", subject_type: "product", subject_ref: "PUMP-1", overall_result: "READY", stale: true }] });
}

describe("Quality workspace", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    iam.workspace.mockImplementation(() => caps(QUALITY_CAPS));
    qualityOk();
  });

  it("shows figures straight from the metrics API, never derived ones", async () => {
    wrap(<QualityWorkspacePage />);
    await screen.findByText("active issues");
    const glance = screen.getByRole("heading", { name: "At a glance" }).closest("section");
    // active = OPEN 2 + INVESTIGATING 1 (+ CONTAINED 0); CLOSED is not active
    expect(within(glance).getByText("active issues").previousSibling).toHaveTextContent("3");
    expect(within(glance).getByText("open corrective actions").previousSibling).toHaveTextContent("2");
    expect(within(glance).getByText("failed inspections").previousSibling).toHaveTextContent("1");
    expect(glance).toHaveTextContent("Critical 1 · Low 7");
  });

  it("surfaces severe active issues and overdue actions, with the originating issue", async () => {
    wrap(<QualityWorkspacePage />);
    const attention = (await screen.findByRole("heading", { name: "Needs attention" })).closest("section");
    expect(await within(attention).findByText("NC-1")).toBeInTheDocument();
    expect(within(attention).queryByText("NC-3")).toBeNull(); // closed issues are not "attention"
    expect(within(attention).getByText("CA-1")).toBeInTheDocument();
    expect(within(attention).getByText(/for issue NC-1/)).toBeInTheDocument();
    expect(within(attention).queryByText("CA-2")).toBeNull(); // not overdue
    expect(within(attention).getByRole("link", { name: "1 failed inspection" })).toHaveAttribute("href", "/manufacturing-quality?tab=inspections");
  });

  it("links an issue to its product and manufacturing operation only when the record carries them", async () => {
    wrap(<QualityWorkspacePage />);
    await screen.findAllByText("Burr on edge");
    const issues = screen.getByRole("heading", { name: "Active quality issues" }).closest("section");
    expect(within(issues).getByRole("link", { name: "#40" })).toHaveAttribute("href", "/objects/40");
    expect(within(issues).getByRole("link", { name: "#55" })).toHaveAttribute("href", "/objects/55");
    // NC-2 has neither: no links are invented for it
    const nc2 = within(issues).getByText("NC-2").closest("li");
    expect(within(nc2).queryByRole("link")).toBeNull();
  });

  it("names the issue behind an action or inspection, and says when an action has no known issue", async () => {
    wrap(<QualityWorkspacePage />);
    await screen.findByText(/from issue #999/);
    const actions = screen.getByRole("heading", { name: "Corrective actions" }).closest("section");
    expect(within(actions).getByText(/from issue NC-1/)).toBeInTheDocument();
    expect(within(actions).getByText(/from issue #999/)).toBeInTheDocument();
    await screen.findByText(/related to issue NC-2/);
    const insp = screen.getByRole("heading", { name: "Inspections" }).closest("section");
    expect(within(insp).getByText(/related to issue NC-2/)).toBeInTheDocument();
  });

  it("lists readiness evaluations as recorded, flagging out-of-date ones", async () => {
    wrap(<QualityWorkspacePage />);
    await screen.findByText(/product:PUMP-1/);
    const r = screen.getByRole("heading", { name: "Release readiness" }).closest("section");
    expect(r).toHaveTextContent("product:PUMP-1");
    expect(r).toHaveTextContent("out of date");
  });

  it("a user without metrics permission still gets the lists, and no figure is invented", async () => {
    mq.metrics.mockRejectedValue(http(403));
    wrap(<QualityWorkspacePage />);
    await screen.findAllByText("Crack in housing");
    await waitFor(() => expect(screen.queryByRole("heading", { name: "At a glance" })).toBeNull());
    expect(document.body.textContent).not.toMatch(/0 active issues/);
  });

  it("only requests what the capabilities allow (an actions-only user never calls the issue API)", async () => {
    iam.workspace.mockImplementation(() => caps({ mfq: false, mfq_actions: true }));
    wrap(<QualityWorkspacePage />);
    await screen.findByText("CA-1");
    expect(mq.issues).not.toHaveBeenCalled();
    expect(mq.metrics).not.toHaveBeenCalled();
    expect(screen.queryByRole("heading", { name: "Active quality issues" })).toBeNull();
    // origin falls back to the id because issues could not be read
    expect(screen.getByText(/from issue #1\b/)).toBeInTheDocument();
  });

  it("loading, then empty states are explicit", async () => {
    const d = deferred();
    mq.issues.mockReturnValue(d.promise);
    mq.correctiveActions.mockResolvedValue({ items: [] });
    wrap(<QualityWorkspacePage />);
    expect(await screen.findByText("Loading quality issues…")).toBeInTheDocument();
    expect(screen.queryByText("Nothing needs attention")).toBeNull();
    d.resolve({ items: [], total: 0 });
    expect(await screen.findByText("No active quality issues")).toBeInTheDocument();
    expect(await screen.findByText("Nothing needs attention")).toBeInTheDocument();
    expect(await screen.findByText("No open corrective actions")).toBeInTheDocument();
  });

  it("a failed issue list is an error with retry - never 'nothing needs attention'", async () => {
    const user = userEvent.setup();
    mq.issues.mockRejectedValueOnce(http(500, { requestId: "req-q" }));
    wrap(<QualityWorkspacePage />);
    await waitFor(() => expect(document.body.textContent).toMatch(/Reference: req-q/));
    expect(screen.queryByText("Nothing needs attention")).toBeNull();
    expect(screen.queryByText("No active quality issues")).toBeNull();
    await user.click(screen.getAllByRole("button", { name: "Try again" })[0]);
    expect((await screen.findAllByText(/Crack in housing/)).length).toBeGreaterThan(0);
  });

  it("is unavailable - not empty - for an account with no quality capability", async () => {
    iam.workspace.mockImplementation(() => caps({ requirement_manufacturing: true }));
    wrap(<QualityWorkspacePage />);
    expect(await screen.findByText("You don't have access to this")).toBeInTheDocument();
    expect(mq.issues).not.toHaveBeenCalled();
    expect(screen.queryByText("No active quality issues")).toBeNull();
  });

  it("a failed capability check is an error with retry, and nothing is requested", async () => {
    iam.workspace.mockRejectedValue(http(500));
    wrap(<QualityWorkspacePage />);
    expect(await screen.findByRole("button", { name: "Try again" })).toBeInTheDocument();
    expect(mq.issues).not.toHaveBeenCalled();
  });

  it("offers the Manufacturing workspace to someone with both responsibilities, marking the current one", async () => {
    iam.workspace.mockImplementation(() => caps({ ...QUALITY_CAPS, requirement_manufacturing: true }));
    wrap(<QualityWorkspacePage />);
    const nav = await screen.findByRole("navigation", { name: "Workspaces" });
    expect(within(nav).getByRole("link", { name: "Quality" })).toHaveAttribute("aria-current", "page");
    expect(within(nav).getByRole("link", { name: "Manufacturing" })).toHaveAttribute("href", "/manufacturing");
  });

  it("a quality-only user is not offered a Manufacturing workspace", async () => {
    wrap(<QualityWorkspacePage />);
    await screen.findByRole("heading", { name: "At a glance" });
    expect(screen.queryByRole("navigation", { name: "Workspaces" })).toBeNull();
    expect(screen.queryByRole("link", { name: /Manufacturing workspace/ })).toBeNull();
  });
});

const COVERAGE = {
  requirements: { COVERED: 4, PARTIAL: 2, GAP: 1, UNALLOCATED: 3, requirements: 10, coverage_pct: 50 },
  ctq: { total: 6, with_requirement: 5, without_requirement: 1, with_operation: 4, without_operation: 2 },
  overall_coverage: 50,
};
const GAPS = { items: [], summary: { total: 3, by_rule: { CTQ_COVERAGE: 2, MBOM_BOP_ASSIGNMENT: 1 }, by_severity: {} } };

describe("Manufacturing workspace", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    iam.workspace.mockImplementation(() => caps({ requirement_manufacturing: true, mfq_issues: true }));
    rm.coverage.mockResolvedValue(COVERAGE);
    rm.gaps.mockResolvedValue(GAPS);
    mq.issues.mockResolvedValue({ items: ISSUES });
  });

  it("reports requirement coverage and CTQ facts from the API, with an honest description", async () => {
    wrap(<ManufacturingWorkspacePage />);
    await screen.findByText("partially covered");
    const cov = screen.getByRole("heading", { name: "Requirement coverage" }).closest("section");
    expect(within(cov).getByText("covered").previousSibling).toHaveTextContent("4");
    expect(within(cov).getByText("not allocated").previousSibling).toHaveTextContent("3");
    expect(cov).toHaveTextContent("Coverage score 50%");
    expect(cov).toHaveTextContent("says nothing about production results");
    expect(cov).toHaveTextContent("2 without a manufacturing operation");
    expect(document.body.textContent).not.toMatch(/OEE|throughput|downtime|work.order/i);
  });

  it("summarises gaps by check and links to the matrix", async () => {
    wrap(<ManufacturingWorkspacePage />);
    await screen.findByText(/gaps found/);
    const gaps = screen.getByRole("heading", { name: "Gaps to close" }).closest("section");
    expect(gaps).toHaveTextContent("3 gaps found");
    expect(gaps).toHaveTextContent("Ctq coverage: 2");
    expect(within(gaps).getByRole("link", { name: "Review gaps" })).toHaveAttribute("href", "/requirement-manufacturing?tab=matrix");
  });

  it("shows only active quality issues that name an operation, linking to the operation", async () => {
    wrap(<ManufacturingWorkspacePage />);
    await screen.findByText("NC-1");
    const sec = screen.getByRole("heading", { name: "Quality issues on manufacturing operations" }).closest("section");
    expect(within(sec).getByText("NC-1")).toBeInTheDocument();
    expect(within(sec).queryByText("NC-2")).toBeNull(); // no operation
    expect(within(sec).queryByText("NC-3")).toBeNull(); // closed
    expect(within(sec).getByRole("link", { name: "#55" })).toHaveAttribute("href", "/objects/55");
  });

  it("without quality-issue permission that section is absent and the API is not called", async () => {
    iam.workspace.mockImplementation(() => caps({ requirement_manufacturing: true }));
    wrap(<ManufacturingWorkspacePage />);
    await screen.findByRole("heading", { name: "Requirement coverage" });
    expect(mq.issues).not.toHaveBeenCalled();
    expect(screen.queryByRole("heading", { name: /Quality issues on manufacturing/ })).toBeNull();
    expect(screen.queryByRole("link", { name: "Quality workspace" })).toBeNull();
  });

  it("a permission refusal on gaps affects only that section", async () => {
    rm.gaps.mockRejectedValue(http(403));
    wrap(<ManufacturingWorkspacePage />);
    const gaps = (await screen.findByRole("heading", { name: "Gaps to close" })).closest("section");
    expect(await within(gaps).findByText("You don't have access to this")).toBeInTheDocument();
    expect(gaps).not.toHaveTextContent("No gaps");
    expect(screen.getByRole("heading", { name: "Requirement coverage" })).toBeInTheDocument();
  });

  it("failure of coverage is an error with retry, not zeroes", async () => {
    const user = userEvent.setup();
    rm.coverage.mockRejectedValueOnce(http(503, { requestId: "req-m" }));
    wrap(<ManufacturingWorkspacePage />);
    await waitFor(() => expect(document.body.textContent).toMatch(/Reference: req-m/));
    expect(screen.queryByText("requirements")).toBeNull();
    await user.click(screen.getAllByRole("button", { name: "Try again" })[0]);
    expect(await screen.findByText("covered")).toBeInTheDocument();
  });

  it("empty coverage is explained, and unknown coverage score is not invented", async () => {
    rm.coverage.mockResolvedValue({ requirements: { requirements: 0, coverage_pct: 100 }, ctq: { total: 0 } });
    rm.gaps.mockResolvedValue({ summary: { total: 0, by_rule: {} } });
    wrap(<ManufacturingWorkspacePage />);
    expect(await screen.findByText("There are no requirements to measure yet.")).toBeInTheDocument();
    expect(screen.getByText("No gaps were found by the enabled checks.")).toBeInTheDocument();
  });

  it("is unavailable for an account without the manufacturing capability, and requests nothing", async () => {
    iam.workspace.mockImplementation(() => caps(QUALITY_CAPS));
    wrap(<ManufacturingWorkspacePage />);
    expect(await screen.findByText("You don't have access to this")).toBeInTheDocument();
    expect(rm.coverage).not.toHaveBeenCalled();
  });

  it("deep-links to the existing pages' tabs and to My Work", async () => {
    iam.workspace.mockImplementation(() => caps({ requirement_manufacturing: true, ...QUALITY_CAPS }));
    wrap(<ManufacturingWorkspacePage />);
    const go = (await screen.findByRole("heading", { name: "Go to" })).closest("section");
    expect(within(go).getByRole("link", { name: /Process and operations/ })).toHaveAttribute("href", "/requirement-manufacturing?tab=bop");
    expect(within(go).getByRole("link", { name: "My work" })).toHaveAttribute("href", "/my-work");
    expect(within(go).getByRole("link", { name: "Quality workspace" })).toHaveAttribute("href", "/quality");
  });
});

describe("workbench deep links", () => {
  it("?tab= opens that tab; an unknown tab falls back to the overview", async () => {
    mq.meta.mockResolvedValue({});
    mq.health.mockResolvedValue({});
    mq.config.mockResolvedValue({});
    objects.list.mockResolvedValue({ items: [] });
    mq.inspections.mockResolvedValue({ items: [] });
    const { unmount } = wrap(<ManufacturingQualityPage />, "/manufacturing-quality?tab=inspections");
    expect(await screen.findByRole("heading", { name: "Create an inspection" })).toBeInTheDocument();
    unmount();
    wrap(<ManufacturingQualityPage />, "/manufacturing-quality?tab=bogus");
    expect(await screen.findByRole("heading", { name: "Vocabulary" })).toBeInTheDocument();
  });
});
