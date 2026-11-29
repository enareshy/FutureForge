import React from "react";
import { Link } from "react-router-dom";
import { iam, manufacturingQuality as mq } from "../api.js";
import { useSection } from "../workspace/useSection.js";
import { EmptyState } from "../components/states/States.jsx";
import { Panel, SectionBody, Stat, WorkspaceGate, WorkspaceSwitcher } from "../mfq/WorkspaceParts.jsx";
import {
  ACTIVE_ISSUE_STATUSES,
  OPEN_ACTION_STATUSES,
  activeIssueCount,
  canManufacturing,
  canQuality,
  isOverdue,
  issueIndex,
  objectPath,
  qualityAttention,
  titleCase,
  truncated,
} from "../mfq/model.js";

// Quality workspace: what is happening with quality, what needs attention, and where to go next.
//
// Every list and number comes from the existing manufacturing-quality API for the signed-in user; each
// section has its own permission, so a user who may read issues but not metrics still sees the issues.
// A section the user can't read is explained as unavailable (never shown as zero or empty). Records are
// opened in the existing pages, which authorize again.
const WORKBENCH = "/manufacturing-quality";
const LIST = "?pageSize=100";

function Context({ issue }) {
  const product = objectPath(issue.product_object_id);
  const operation = objectPath(issue.operation_object_id);
  if (!product && !operation) return null;
  return (
    <span className="muted">
      {product ? <>Product <Link to={product}>#{issue.product_object_id}</Link></> : null}
      {product && operation ? " · " : ""}
      {operation ? <>Operation <Link to={operation}>#{issue.operation_object_id}</Link></> : null}
    </span>
  );
}

export default function QualityWorkspacePage() {
  const ctx = useSection(() => iam.workspace(), true);
  const caps = ctx.data?.capabilities || {};
  const ready = ctx.status === "ready";
  const allowed = canQuality(caps);
  const on = (key) => ready && Boolean(caps[key]);

  const metrics = useSection(() => mq.metrics(), on("mfq_metrics"));
  const issues = useSection(() => mq.issues(LIST), on("mfq_issues"));
  const actions = useSection(() => mq.correctiveActions(LIST), on("mfq_actions"));
  const inspections = useSection(() => mq.inspections(LIST), on("mfq_inspections"));
  const readiness = useSection(() => mq.readiness("?pageSize=5"), on("mfq"));

  const issueRows = issues.data?.items || [];
  const actionRows = actions.data?.items || [];
  const byId = issueIndex(issueRows);
  const attention = qualityAttention({ issues: issueRows, actions: actionRows });
  const activeIssues = issueRows.filter((i) => ACTIVE_ISSUE_STATUSES.includes(i.status));
  const openActions = actionRows.filter((a) => OPEN_ACTION_STATUSES.includes(a.status));
  const inspectionRows = inspections.data?.items || [];
  const failedInspections = inspectionRows.filter((i) => i.status === "FAILED");
  const attentionCount = attention.severeIssues.length + attention.overdueActions.length;
  const activeNow = activeIssueCount(metrics.data);

  return (
    <>
      <div className="topbar">
        <div>
          <div className="brand">Workspace</div>
          <h1>Quality</h1>
          <p className="sub">Issues, inspections, corrective actions and release readiness, and what needs attention.</p>
        </div>
        <WorkspaceSwitcher caps={caps} current="quality" />
      </div>

      <WorkspaceGate caps={ctx} allowed={allowed} what="Quality">
        {metrics.status !== "idle" && metrics.status !== "forbidden" ? (
          <Panel title="At a glance" id="q-glance" to={WORKBENCH} linkLabel="Open quality workbench">
            <SectionBody section={metrics} noun="quality figures" hasData={Boolean(metrics.data)}>
              <dl className="ws-stats">
                <Stat label="active issues" value={activeNow} to={`${WORKBENCH}?tab=issues`} />
                <Stat label="open corrective actions" value={metrics.data?.open_corrective_actions} to={`${WORKBENCH}?tab=actions`} />
                <Stat label="failed inspections" value={metrics.data?.failed_inspections} to={`${WORKBENCH}?tab=inspections`} />
              </dl>
              {Object.keys(metrics.data?.issues_by_severity || {}).length ? (
                <p className="muted">
                  All recorded issues by severity:{" "}
                  {Object.entries(metrics.data.issues_by_severity).map(([k, v]) => `${titleCase(k)} ${v}`).join(" · ")}
                </p>
              ) : null}
            </SectionBody>
          </Panel>
        ) : null}

        {issues.status !== "idle" && actions.status !== "idle" ? (
          <Panel title="Needs attention" id="q-attention">
            {issues.status === "ready" && actions.status === "ready" ? (
              attentionCount ? (
                <ul className="mfq-list">
                  {attention.severeIssues.map((i) => (
                    <li key={`i-${i.id}`}>
                      <b>{i.code}</b> {i.title} <span className="badge">{titleCase(i.severity)}</span> <span className="badge">{titleCase(i.status)}</span>{" "}
                      <Context issue={i} />
                    </li>
                  ))}
                  {attention.overdueActions.map((a) => (
                    <li key={`a-${a.id}`}>
                      <b>{a.code}</b> {a.title} <span className="badge">Overdue</span>
                      {byId.get(a.quality_issue_id) ? <span className="muted"> · for issue {byId.get(a.quality_issue_id).code}</span> : null}
                    </li>
                  ))}
                </ul>
              ) : (
                <EmptyState kind="empty" title="Nothing needs attention" message="No high-severity issues are active and no corrective actions are overdue." />
              )
            ) : (
              <SectionBody section={issues.status === "ready" ? actions : issues} noun="items needing attention" hasData={false} />
            )}
            {failedInspections.length ? (
              <p>
                <Link to={`${WORKBENCH}?tab=inspections`}>
                  {failedInspections.length} failed inspection{failedInspections.length === 1 ? "" : "s"}
                </Link>
              </p>
            ) : null}
          </Panel>
        ) : null}

        {issues.status !== "idle" ? (
          <Panel title="Active quality issues" id="q-issues" to={`${WORKBENCH}?tab=issues`} linkLabel="All issues">
            <SectionBody section={issues} noun="quality issues" hasData={activeIssues.length > 0} emptyTitle="No active quality issues" emptyMessage="Issues that are open, under investigation or contained will be listed here.">
              <ul className="mfq-list">
                {activeIssues.slice(0, 8).map((i) => (
                  <li key={i.id}>
                    <b>{i.code}</b> {i.title} <span className="badge">{titleCase(i.severity)}</span> <span className="badge">{titleCase(i.status)}</span>{" "}
                    <Context issue={i} />
                  </li>
                ))}
              </ul>
              {truncated(issueRows, issues.data?.total) ? <p className="muted">Showing the first {issueRows.length} issues.</p> : null}
            </SectionBody>
          </Panel>
        ) : null}

        {actions.status !== "idle" ? (
          <Panel title="Corrective actions" id="q-actions" to={`${WORKBENCH}?tab=actions`} linkLabel="All actions">
            <SectionBody section={actions} noun="corrective actions" hasData={openActions.length > 0} emptyTitle="No open corrective actions" emptyMessage="Actions that are open or in progress will be listed here.">
              <ul className="mfq-list">
                {openActions.slice(0, 8).map((a) => {
                  const origin = byId.get(a.quality_issue_id);
                  return (
                    <li key={a.id}>
                      <b>{a.code}</b> {a.title} <span className="badge">{titleCase(a.status)}</span>
                      {isOverdue(a) ? <span className="badge"> Overdue</span> : null}
                      <span className="muted">
                        {" "}
                        · {origin ? `from issue ${origin.code}` : a.quality_issue_id != null ? `from issue #${a.quality_issue_id}` : "no originating issue recorded"}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </SectionBody>
          </Panel>
        ) : null}

        {inspections.status !== "idle" ? (
          <Panel title="Inspections" id="q-inspections" to={`${WORKBENCH}?tab=inspections`} linkLabel="All inspections">
            <SectionBody section={inspections} noun="inspections" hasData={inspectionRows.length > 0} emptyTitle="No inspections recorded" emptyMessage="Inspections you record will be listed here.">
              <ul className="mfq-list">
                {inspectionRows.slice(0, 6).map((n) => (
                  <li key={n.id}>
                    <b>{n.code}</b> {n.title} <span className="badge">{titleCase(n.status)}</span>
                    {n.quality_issue_id != null ? (
                      <span className="muted"> · related to issue {byId.get(n.quality_issue_id)?.code || `#${n.quality_issue_id}`}</span>
                    ) : null}
                  </li>
                ))}
              </ul>
            </SectionBody>
          </Panel>
        ) : null}

        {readiness.status !== "idle" ? (
          <Panel title="Release readiness" id="q-readiness" to={`${WORKBENCH}?tab=readiness`} linkLabel="Evaluations">
            <SectionBody section={readiness} noun="readiness evaluations" hasData={(readiness.data?.items || []).length > 0} emptyTitle="No readiness evaluations yet" emptyMessage="Evaluate a product's release readiness in the quality workbench; results will be listed here.">
              <ul className="mfq-list">
                {(readiness.data?.items || []).map((r) => (
                  <li key={r.evaluation_ref}>
                    <b>{r.subject_type}:{r.subject_ref}</b> <span className="badge">{titleCase(r.overall_result)}</span>
                    {r.stale ? <span className="muted"> · out of date</span> : null}
                  </li>
                ))}
              </ul>
            </SectionBody>
          </Panel>
        ) : null}

        <Panel title="Go to" id="q-nav">
          <ul className="mfq-links">
            <li><Link to="/my-work">My work (includes your corrective actions)</Link></li>
            <li><Link to={WORKBENCH}>Quality workbench</Link></li>
            {canManufacturing(caps) ? <li><Link to="/manufacturing">Manufacturing workspace</Link></li> : null}
            {caps.predictive ? <li><Link to="/predictive-intelligence">Predictive intelligence</Link></li> : null}
          </ul>
        </Panel>
      </WorkspaceGate>
    </>
  );
}
