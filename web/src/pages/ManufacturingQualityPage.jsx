import React, { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { manufacturingQuality as mq, objects } from "../api.js";
import RecordSharingPanel from "../components/RecordSharingPanel.jsx";
import { DataState } from "../components/states/States.jsx";
import QualityTransitionDialog from "../components/QualityTransitionDialog.jsx";
import InspectionsPanel from "./InspectionsPanel.jsx";

const TABS = [
  { key: "overview", label: "Overview" },
  { key: "issues", label: "Quality issues" },
  { key: "inspections", label: "Inspections" },
  { key: "actions", label: "Corrective actions" },
  { key: "readiness", label: "Release readiness" },
  { key: "summaries", label: "Summaries & metrics" },
  { key: "configuration", label: "Configuration" },
];

const ISSUE_SEVERITIES = ["LOW", "MEDIUM", "HIGH", "CRITICAL"];
// What each governed action is called on screen. The server decides which are available (allowed_transitions).
const TRANSITION_LABEL = {
  start_investigation: "Start investigation",
  contain: "Mark contained",
  resume_investigation: "Resume investigation",
  resolve: "Resolve",
  close: "Close",
  reopen: "Reopen",
  cancel: "Cancel this record",
  start: "Start work",
  implement: "Mark implemented",
  return_to_work: "Return to work",
  verify: "Verify",
};
const ISSUE_STATUSES = ["OPEN", "INVESTIGATING", "CONTAINED", "RESOLVED", "CLOSED", "CANCELLED"];
const ISSUE_DISPOSITIONS = ["USE_AS_IS", "REWORK", "REPAIR", "SCRAP", "RETURN_TO_SUPPLIER", "SORT"];
const ACTION_STATUSES = ["OPEN", "IN_PROGRESS", "IMPLEMENTED", "VERIFIED", "CLOSED", "CANCELLED"];

function Badge({ children, tone }) {
  return <span className={`badge${tone ? ` ${tone}` : ""}`}>{children}</span>;
}

function statusTone(status) {
  if (["PASS", "PASSED", "RESOLVED", "CLOSED", "VERIFIED", "EFFECTIVE", "WAIVED", "NOT_EVALUATED"].includes(status)) {
    return status === "NOT_EVALUATED" ? "warn" : "ok";
  }
  if (["FAIL", "FAILED", "CRITICAL", "HIGH", "NOT_EFFECTIVE"].includes(status)) return "danger";
  if (["OPEN", "INVESTIGATING", "CONTAINED", "PLANNED", "IN_PROGRESS", "WARNING", "IMPLEMENTED"].includes(status)) return "warn";
  return undefined;
}

function resultTone(result) {
  if (result === "PASS") return "ok";
  if (result === "FAIL") return "danger";
  if (result === "NOT_EVALUATED") return "warn";
  return undefined;
}

function fmt(value) {
  return value === null || value === undefined || value === "" ? "–" : value;
}

export default function ManufacturingQualityPage() {
  // ?tab=issues (etc.) opens that tab, so workspaces can deep-link; anything unknown falls back to the overview.
  const [searchParams] = useSearchParams();
  const requestedTab = searchParams.get("tab");
  const [tab, setTab] = useState(TABS.some((t) => t.key === requestedTab) ? requestedTab : "overview");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  // Per-list load status: { loading, error, loaded }. A list is "empty" only after it loaded without error.
  const [listState, setListState] = useState({});
  const [busy, setBusy] = useState(false);

  const [meta, setMeta] = useState(null);
  const [health, setHealth] = useState(null);
  const [configuration, setConfiguration] = useState({});
  const [productOptions, setProductOptions] = useState([]);
  const [operationOptions, setOperationOptions] = useState([]);

  const [issues, setIssues] = useState([]);
  const [issueForm, setIssueForm] = useState({ code: "", title: "", severity: "HIGH", product_object_id: "", operation_object_id: "" });
  const [issueFilter, setIssueFilter] = useState({ status: "", severity: "" });
  const [selectedIssue, setSelectedIssue] = useState(null);
  const [issueUpdate, setIssueUpdate] = useState({ status: "", disposition: "" });

  const [actions, setActions] = useState([]);
  const [actionForm, setActionForm] = useState({ code: "", title: "", quality_issue_id: "", action_type: "CORRECTIVE" });
  const [actionUpdate, setActionUpdate] = useState({});
  const [selectedAction, setSelectedAction] = useState(null);
  const [pendingTransition, setPendingTransition] = useState(null);

  const [readinessList, setReadinessList] = useState([]);
  const [readinessForm, setReadinessForm] = useState({ subject_type: "PRODUCT_REVISION", subject_ref: "" });
  const [readinessResult, setReadinessResult] = useState(null);

  const [productSummary, setProductSummary] = useState(null);
  const [summaryRef, setSummaryRef] = useState("");
  const [metrics, setMetrics] = useState(null);
  const [gaps, setGaps] = useState(null);
  const [recurrence, setRecurrence] = useState(null);

  const set = (setter, state) => (event) => setter({ ...state, [event.target.name]: event.target.value });

  async function run(action, message) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await action();
      if (message) setNotice(message);
      return result;
    } catch (err) {
      setError(err?.message || String(err));
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function loadBase() {
    try {
      const [met, h, cfg, prods, ops] = await Promise.all([
        mq.meta(),
        mq.health(),
        mq.config(),
        objects.list("?type=part&pageSize=200"),
        objects.list("?type=operation&pageSize=200"),
      ]);
      setMeta(met);
      setHealth(h);
      setConfiguration(cfg || {});
      setProductOptions(prods.items || []);
      setOperationOptions(ops.items || []);
    } catch (err) {
      setError(err?.message || String(err));
    }
  }

  // Runs a list loader and records whether it is loading, failed or done, keeping earlier rows meanwhile.
  function track(key, loader) {
    setListState((prev) => ({ ...prev, [key]: { loading: true, error: null, loaded: prev[key]?.loaded } }));
    return loader()
      .then(() => setListState((prev) => ({ ...prev, [key]: { loading: false, error: null, loaded: true } })))
      .catch((error) => setListState((prev) => ({ ...prev, [key]: { loading: false, error, loaded: prev[key]?.loaded } })));
  }
  const stateOf = (key) => listState[key] || { loading: true, error: null, loaded: false };

  async function loadIssues(filter = issueFilter) {
    const params = new URLSearchParams({ pageSize: "200" });
    if (filter.status) params.set("status", filter.status);
    if (filter.severity) params.set("severity", filter.severity);
    const res = await mq.issues(`?${params.toString()}`);
    setIssues(res.items || []);
  }

  async function loadActions() {
    const res = await mq.correctiveActions("?pageSize=200");
    setActions(res.items || []);
  }

  async function loadReadiness() {
    const res = await mq.readiness("?pageSize=200");
    setReadinessList(res.items || []);
  }

  async function loadSummaries() {
    const [m, g, r] = await Promise.all([mq.metrics(), mq.gaps(), mq.recurrence("?limit=50")]);
    setMetrics(m);
    setGaps(g);
    setRecurrence(r);
  }

  useEffect(() => {
    loadBase();
  }, []);

  useEffect(() => {
    if (tab === "issues") track("issues", loadIssues);
    if (tab === "actions") track("actions", loadActions);
    if (tab === "readiness") track("readiness", loadReadiness);
    if (tab === "summaries") loadSummaries().catch((err) => setError(err.message));
  }, [tab]);

  async function createIssue() {
    const body = {
      code: issueForm.code.trim(),
      title: issueForm.title.trim(),
      severity: issueForm.severity,
    };
    if (issueForm.product_object_id) body.product_object_id = Number(issueForm.product_object_id);
    if (issueForm.operation_object_id) body.operation_object_id = Number(issueForm.operation_object_id);
    const created = await run(() => mq.createIssue(body), "Quality issue created.");
    if (created) {
      setIssueForm({ code: "", title: "", severity: "HIGH", product_object_id: "", operation_object_id: "" });
      await Promise.all([loadIssues(), loadBase()]);
    }
  }

  function openIssue(entry) {
    setSelectedIssue(entry);
    setIssueUpdate({ status: entry.status, disposition: entry.disposition || "" });
  }

  async function saveIssue() {
    if (!selectedIssue) return;
    const body = { version: selectedIssue.version };
    if (issueUpdate.disposition) body.disposition = issueUpdate.disposition;
    const updated = await run(() => mq.updateIssue(selectedIssue.issue_ref, body), "Quality issue updated.");
    if (updated) {
      setSelectedIssue(updated);
      setIssueUpdate({ status: updated.status, disposition: updated.disposition || "" });
      await loadIssues();
    }
  }

  async function createAction() {
    const body = {
      code: actionForm.code.trim(),
      title: actionForm.title.trim(),
      action_type: actionForm.action_type,
      quality_issue_id: actionForm.quality_issue_id,
    };
    const created = await run(() => mq.createCorrectiveAction(body), "Corrective action created.");
    if (created) {
      setActionForm({ code: "", title: "", quality_issue_id: "", action_type: "CORRECTIVE" });
      await Promise.all([loadActions(), loadBase()]);
    }
  }

  // Sends a governed status change. A refusal or a version conflict is shown in the dialog, which stays open.
  async function performTransition(values) {
    const { kind, transition } = pendingTransition;
    const record = kind === "issue" ? selectedIssue : selectedAction;
    const ref = kind === "issue" ? record.issue_ref : record.code;
    const body = { action: transition.action, version: record.version, ...values };
    const updated = kind === "issue" ? await mq.transitionIssue(ref, body) : await mq.transitionCorrectiveAction(ref, body);
    setPendingTransition(null);
    if (kind === "issue") {
      setSelectedIssue(updated);
      setIssueUpdate({ status: updated.status, disposition: updated.disposition || "" });
      setNotice(`Issue ${updated.code} is now ${updated.status}.`);
      await loadIssues();
    } else {
      setSelectedAction(updated);
      setActionUpdate({});
      setNotice(`Action ${updated.code} is now ${updated.status}.`);
      await loadActions();
    }
    await loadBase();
  }

  async function saveAction() {
    if (!selectedAction) return;
    const body = { version: selectedAction.version };
    if (actionUpdate.owner_user_id !== undefined && actionUpdate.owner_user_id !== "") body.owner_user_id = Number(actionUpdate.owner_user_id);
    const updated = await run(() => mq.updateCorrectiveAction(selectedAction.code, body), "Corrective action updated.");
    if (updated) {
      setSelectedAction(updated);
      setActionUpdate({});
      await loadActions();
    }
  }

  async function evaluateReadiness() {
    const body = { subject_type: readinessForm.subject_type, subject_ref: readinessForm.subject_ref };
    const result = await run(() => mq.evaluateReadiness(body), "Readiness evaluated.");
    if (result) {
      setReadinessResult(result);
      await loadReadiness();
    }
  }

  async function refreshReadiness(ref) {
    const result = await run(() => mq.readinessEvaluation(ref));
    if (result) setReadinessResult({ evaluation: result });
  }

  async function loadProductSummary() {
    if (!summaryRef) return;
    const res = await run(() => mq.productSummary(summaryRef));
    if (res) setProductSummary(res);
  }

  async function setConfigValue(key, value) {
    await run(() => mq.setConfig(key, value), `Updated ${key}.`);
    await loadBase();
  }

  const counts = health?.counts || {};

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <h1>Manufacturing &amp; Quality Intelligence</h1>
          <p className="subtle">
            Record non-conformances, inspections and corrective actions, then evaluate deterministic release readiness
            against the authoritative BOM, Object, Content and Approval records. Every evaluation is a projection and
            never mutates the product it assesses.
          </p>
        </div>
      </div>

      <div className="tabs">
        {TABS.map((entry) => (
          <button key={entry.key} className={`tab${tab === entry.key ? " active" : ""}`} onClick={() => setTab(entry.key)}>
            {entry.label}
          </button>
        ))}
      </div>

      {error ? <div className="error">{error}</div> : null}
      {notice ? <div className="notice">{notice}</div> : null}

      {tab === "overview" ? (
        <>
          <div className="stack-row" style={{ flexWrap: "wrap" }}>
            <div className="panel grow"><h3>Quality issues</h3><div className="mono">{counts.issues ?? issues.length}</div></div>
            <div className="panel grow"><h3>Inspections</h3><div className="mono">{counts.inspections ?? 0}</div></div>
            <div className="panel grow"><h3>Corrective actions</h3><div className="mono">{counts.corrective_actions ?? actions.length}</div></div>
            <div className="panel grow"><h3>Readiness evaluations</h3><div className="mono">{counts.readiness_evaluations ?? readinessList.length}</div></div>
          </div>

          <div className="panel">
            <h3>Vocabulary</h3>
            <div className="stack-row" style={{ flexWrap: "wrap" }}>
              {(meta?.issue_severities || ISSUE_SEVERITIES).map((entry) => <Badge key={entry} tone={statusTone(entry)}>{entry}</Badge>)}
            </div>
            <div className="stack-row" style={{ flexWrap: "wrap", marginTop: 8 }}>
              {(meta?.readiness?.results || ["PASS", "WARNING", "FAIL", "NOT_EVALUATED"]).map((entry) => (
                <Badge key={entry} tone={resultTone(entry)}>{entry}</Badge>
              ))}
            </div>
          </div>

          <div className="panel">
            <h3>Readiness checks</h3>
            <table className="table">
              <thead><tr><th>Code</th><th>Dimension</th><th>Severity</th><th>Description</th></tr></thead>
              <tbody>
                {(meta?.readiness?.checks || []).map((check) => (
                  <tr key={check.code}>
                    <td className="mono">{check.code}</td>
                    <td className="mono">{check.dimension}</td>
                    <td><Badge tone={statusTone(check.severity)}>{check.severity}</Badge></td>
                    <td className="subtle">{check.description}</td>
                  </tr>
                ))}
                {!(meta?.readiness?.checks || []).length ? <tr><td colSpan={4} className="subtle">No check catalogue available.</td></tr> : null}
              </tbody>
            </table>
          </div>
        </>
      ) : null}

      {tab === "issues" ? (
        <>
          <div className="panel">
            <h3>Create a quality issue</h3>
            <div className="grid">
              <label className="field"><span>Code</span>
                <input name="code" value={issueForm.code} onChange={set(setIssueForm, issueForm)} placeholder="QI-0001" />
              </label>
              <label className="field"><span>Severity</span>
                <select name="severity" value={issueForm.severity} onChange={set(setIssueForm, issueForm)}>
                  {(meta?.issue_severities || ISSUE_SEVERITIES).map((entry) => <option key={entry} value={entry}>{entry}</option>)}
                </select>
              </label>
              <label className="field grow"><span>Title</span>
                <input name="title" value={issueForm.title} onChange={set(setIssueForm, issueForm)} placeholder="Porosity on housing" />
              </label>
              <label className="field grow"><span>Product</span>
                <select name="product_object_id" value={issueForm.product_object_id} onChange={set(setIssueForm, issueForm)}>
                  <option value="">Select a product…</option>
                  {productOptions.map((entry) => <option key={entry.id} value={entry.id}>{entry.code} — {entry.name}</option>)}
                </select>
              </label>
              <label className="field grow"><span>Operation</span>
                <select name="operation_object_id" value={issueForm.operation_object_id} onChange={set(setIssueForm, issueForm)}>
                  <option value="">None</option>
                  {operationOptions.map((entry) => <option key={entry.id} value={entry.id}>{entry.code} — {entry.name}</option>)}
                </select>
              </label>
            </div>
            <button className="btn" disabled={busy || !issueForm.code || !issueForm.title} onClick={createIssue}>Create issue</button>
          </div>

          <div className="panel">
            <h3>Issues ({issues.length})</h3>
            <div className="stack-row">
              <label className="field"><span>Status</span>
                <select value={issueFilter.status} onChange={(event) => setIssueFilter({ ...issueFilter, status: event.target.value })}>
                  <option value="">All</option>
                  {(meta?.issue_statuses || ISSUE_STATUSES).map((entry) => <option key={entry} value={entry}>{entry}</option>)}
                </select>
              </label>
              <label className="field"><span>Severity</span>
                <select value={issueFilter.severity} onChange={(event) => setIssueFilter({ ...issueFilter, severity: event.target.value })}>
                  <option value="">All</option>
                  {(meta?.issue_severities || ISSUE_SEVERITIES).map((entry) => <option key={entry} value={entry}>{entry}</option>)}
                </select>
              </label>
              <button className="btn ghost" disabled={busy} onClick={() => track("issues", () => loadIssues())}>Apply</button>
            </div>
            <DataState loading={stateOf("issues").loading} error={stateOf("issues").error} onRetry={() => track("issues", () => loadIssues())} hasData={issues.length > 0} isFiltered={Boolean(issueFilter.status || issueFilter.severity)} onClearFilters={() => { const cleared = { status: "", severity: "" }; setIssueFilter(cleared); track("issues", () => loadIssues(cleared)); }} noun="quality issues" emptyTitle="No quality issues recorded" emptyMessage="Issues you create with the form above will be listed here.">
              <table className="table">
                <thead><tr><th>Code</th><th>Title</th><th>Severity</th><th>Status</th><th>Disposition</th><th></th></tr></thead>
                <tbody>
                  {issues.map((entry) => (
                    <tr key={entry.issue_ref} className={selectedIssue?.issue_ref === entry.issue_ref ? "selected" : ""}>
                      <td className="mono">{entry.code}</td>
                      <td>{entry.title}</td>
                      <td><Badge tone={statusTone(entry.severity)}>{entry.severity}</Badge></td>
                      <td><Badge tone={statusTone(entry.status)}>{entry.status}</Badge></td>
                      <td className="mono">{fmt(entry.disposition)}</td>
                      <td><button className="btn ghost" onClick={() => openIssue(entry)}>Edit</button></td>
                    </tr>
                  ))}
                  </tbody>
              </table>
            </DataState>
          </div>

          {selectedIssue ? (
            <div className="panel">
              <h3>Update — {selectedIssue.code}</h3>
              <RecordSharingPanel objectType="quality_issue" objectId={selectedIssue.id} label={`issue ${selectedIssue.code}`} />
              <p>Status: <Badge tone={statusTone(selectedIssue.status)}>{selectedIssue.status}</Badge></p>
              <div className="inline" role="group" aria-label="Status actions">
                {(selectedIssue.allowed_transitions || []).map((t) => (
                  <button key={t.action} className={`btn ${t.permission === "execute" ? "danger" : "ghost"}`} disabled={busy || Boolean(t.blocked_reason)} title={t.blocked_reason || ""} onClick={() => setPendingTransition({ kind: "issue", transition: t })}>
                    {TRANSITION_LABEL[t.action] || t.action}
                  </button>
                ))}
                {(selectedIssue.allowed_transitions || []).length === 0 ? <span className="subtle">No status changes are available to you for this issue.</span> : null}
              </div>
              <div className="grid">
                <label className="field"><span>Disposition</span>
                  <select value={issueUpdate.disposition} onChange={(event) => setIssueUpdate({ ...issueUpdate, disposition: event.target.value })}>
                    <option value="">None</option>
                    {(meta?.issue_dispositions || ISSUE_DISPOSITIONS).map((entry) => <option key={entry} value={entry}>{entry}</option>)}
                  </select>
                </label>
              </div>
              <p className="subtle">A disposition is required to resolve an issue. Status changes are made with the buttons above and are recorded in the history.</p>
              <button className="btn" disabled={busy || ["CLOSED", "CANCELLED"].includes(selectedIssue.status)} onClick={saveIssue}>Save disposition</button>
            </div>
          ) : null}
        </>
      ) : null}

      {tab === "inspections" ? <InspectionsPanel meta={meta} productOptions={productOptions} onChanged={loadBase} /> : null}

      {tab === "actions" ? (
        <>
          <div className="panel">
            <h3>Create a corrective action</h3>
            <div className="grid">
              <label className="field"><span>Code</span>
                <input name="code" value={actionForm.code} onChange={set(setActionForm, actionForm)} placeholder="CA-0001" />
              </label>
              <label className="field"><span>Type</span>
                <select name="action_type" value={actionForm.action_type} onChange={set(setActionForm, actionForm)}>
                  {(meta?.action_types || ["CORRECTIVE", "PREVENTIVE", "CONTAINMENT"]).map((entry) => <option key={entry} value={entry}>{entry}</option>)}
                </select>
              </label>
              <label className="field grow"><span>Issue</span>
                <select name="quality_issue_id" value={actionForm.quality_issue_id} onChange={set(setActionForm, actionForm)}>
                  <option value="">Select an issue…</option>
                  {issues.map((entry) => <option key={entry.id} value={entry.id}>{entry.code} — {entry.title}</option>)}
                </select>
              </label>
              <label className="field grow"><span>Title</span>
                <input name="title" value={actionForm.title} onChange={set(setActionForm, actionForm)} placeholder="Adjust mould temperature" />
              </label>
            </div>
            {!issues.length ? <p className="subtle">Load the Issues tab first so an issue can be selected.</p> : null}
            <button className="btn" disabled={busy || !actionForm.code || !actionForm.title || !actionForm.quality_issue_id} onClick={createAction}>Create action</button>
          </div>

          <div className="panel">
            <h3>Corrective actions ({actions.length})</h3>
            <DataState loading={stateOf("actions").loading} error={stateOf("actions").error} onRetry={() => track("actions", loadActions)} hasData={actions.length > 0} noun="corrective actions" emptyTitle="No corrective actions recorded" emptyMessage="Corrective actions you create with the form above will be listed here.">
              <table className="table">
                <thead><tr><th>Code</th><th>Title</th><th>Type</th><th>Status</th><th>Effectiveness</th><th></th></tr></thead>
                <tbody>
                  {actions.map((entry) => (
                    <tr key={entry.action_ref} className={selectedAction?.action_ref === entry.action_ref ? "selected" : ""}>
                      <td className="mono">{entry.code}</td>
                      <td>{entry.title}</td>
                      <td className="mono">{entry.action_type}</td>
                      <td><Badge tone={statusTone(entry.status)}>{entry.status}</Badge></td>
                      <td className="mono">{fmt(entry.effectiveness)}</td>
                      <td><button className="btn ghost" onClick={() => { setSelectedAction(entry); setActionUpdate({}); }}>Edit</button></td>
                    </tr>
                  ))}
                  </tbody>
              </table>
            </DataState>
          </div>

          {selectedAction ? (
            <div className="panel">
              <h3>Update — {selectedAction.code}</h3>
              <p>Status: <Badge tone={statusTone(selectedAction.status)}>{selectedAction.status}</Badge> · Effectiveness: <span className="mono">{fmt(selectedAction.effectiveness)}</span></p>
              <div className="inline" role="group" aria-label="Status actions">
                {(selectedAction.allowed_transitions || []).map((t) => (
                  <button key={t.action} className={`btn ${t.permission === "execute" ? "danger" : "ghost"}`} disabled={busy || Boolean(t.blocked_reason)} title={t.blocked_reason || ""} onClick={() => setPendingTransition({ kind: "action", transition: t })}>
                    {TRANSITION_LABEL[t.action] || t.action}
                  </button>
                ))}
                {(selectedAction.allowed_transitions || []).length === 0 ? <span className="subtle">No status changes are available to you for this action.</span> : null}
              </div>
              <div className="grid">
                <label className="field"><span>Owner (user id)</span>
                  <input type="number" min="1" value={actionUpdate.owner_user_id ?? selectedAction.owner_user_id ?? ""} onChange={(event) => setActionUpdate({ ...actionUpdate, owner_user_id: event.target.value })} />
                </label>
              </div>
              <p className="subtle">An owner is needed before the work can start. Status changes are made with the buttons above and are recorded in the history.</p>
              <button className="btn" disabled={busy || ["CLOSED", "CANCELLED"].includes(selectedAction.status) || actionUpdate.owner_user_id === undefined} onClick={saveAction}>Save owner</button>
            </div>
          ) : null}
        </>
      ) : null}

      {tab === "readiness" ? (
        <>
          <div className="panel">
            <h3>Evaluate release readiness</h3>
            <div className="grid">
              <label className="field"><span>Subject type</span>
                <select name="subject_type" value={readinessForm.subject_type} onChange={set(setReadinessForm, readinessForm)}>
                  {Object.keys(meta?.subject_types || { PRODUCT_REVISION: 1, OPERATION: 1 }).map((entry) => (
                    <option key={entry} value={entry}>{entry}</option>
                  ))}
                </select>
              </label>
              <label className="field grow"><span>Subject</span>
                {readinessForm.subject_type === "OPERATION" ? (
                  <select name="subject_ref" value={readinessForm.subject_ref} onChange={set(setReadinessForm, readinessForm)}>
                    <option value="">Select an operation…</option>
                    {operationOptions.map((entry) => <option key={entry.id} value={entry.id}>{entry.code} — {entry.name}</option>)}
                  </select>
                ) : (
                  <select name="subject_ref" value={readinessForm.subject_ref} onChange={set(setReadinessForm, readinessForm)}>
                    <option value="">Select a product…</option>
                    {productOptions.map((entry) => <option key={entry.id} value={entry.id}>{entry.code} — {entry.name}</option>)}
                  </select>
                )}
              </label>
            </div>
            <button className="btn" disabled={busy || !readinessForm.subject_ref} onClick={evaluateReadiness}>Evaluate</button>
          </div>

          {readinessResult?.evaluation ? (
            <div className="panel">
              <h3>Evaluation — {readinessResult.evaluation.evaluation_ref}</h3>
              <div className="stack-row" style={{ flexWrap: "wrap" }}>
                <Badge tone={resultTone(readinessResult.evaluation.overall_result)}>{readinessResult.evaluation.overall_result}</Badge>
                <span className="mono">score {fmt(readinessResult.evaluation.score)} / threshold {fmt(readinessResult.evaluation.threshold)}</span>
                {readinessResult.evaluation.stale ? <Badge tone="warn">STALE</Badge> : null}
              </div>
              <table className="table">
                <thead><tr><th>Check</th><th>Severity</th><th>Result</th><th>Message</th></tr></thead>
                <tbody>
                  {(readinessResult.evaluation.checks || []).map((check) => (
                    <tr key={check.code}>
                      <td className="mono">{check.code}</td>
                      <td><Badge tone={statusTone(check.severity)}>{check.severity}</Badge></td>
                      <td><Badge tone={resultTone(check.result)}>{check.result}</Badge></td>
                      <td className="subtle">{check.message}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}

          <div className="panel">
            <h3>Recent evaluations ({readinessList.length})</h3>
            <DataState loading={stateOf("readiness").loading} error={stateOf("readiness").error} onRetry={() => track("readiness", loadReadiness)} hasData={readinessList.length > 0} noun="readiness evaluations" emptyTitle="No evaluations yet" emptyMessage="Run an evaluation above. Results will be listed here.">
              <table className="table">
                <thead><tr><th>Ref</th><th>Subject</th><th>Result</th><th>Score</th><th>Stale</th><th></th></tr></thead>
                <tbody>
                  {readinessList.map((entry) => (
                    <tr key={entry.evaluation_ref}>
                      <td className="mono">{entry.evaluation_ref}</td>
                      <td className="mono">{entry.subject_type}:{entry.subject_ref}</td>
                      <td><Badge tone={resultTone(entry.overall_result)}>{entry.overall_result}</Badge></td>
                      <td className="mono">{fmt(entry.score)}</td>
                      <td className="mono">{entry.stale ? "yes" : "no"}</td>
                      <td><button className="btn ghost" onClick={() => refreshReadiness(entry.evaluation_ref)}>View</button></td>
                    </tr>
                  ))}
                  </tbody>
              </table>
            </DataState>
          </div>
        </>
      ) : null}

      {tab === "summaries" ? (
        <>
          <div className="panel">
            <h3>Product quality summary</h3>
            <div className="grid">
              <label className="field grow"><span>Product</span>
                <select value={summaryRef} onChange={(event) => setSummaryRef(event.target.value)}>
                  <option value="">Select a product…</option>
                  {productOptions.map((entry) => <option key={entry.id} value={entry.id}>{entry.code} — {entry.name}</option>)}
                </select>
              </label>
            </div>
            <button className="btn" disabled={busy || !summaryRef} onClick={loadProductSummary}>Load summary</button>
            {productSummary ? (
              <div className="stack-row" style={{ flexWrap: "wrap", marginTop: 12 }}>
                <div className="panel grow"><h4>Issues</h4><div className="mono">{productSummary.issue_summary?.total ?? 0}</div></div>
                <div className="panel grow"><h4>Inspections</h4><div className="mono">{productSummary.inspection_summary?.total ?? 0}</div></div>
                <div className="panel grow"><h4>Passed</h4><div className="mono">{productSummary.inspection_summary?.passed ?? 0}</div></div>
                <div className="panel grow"><h4>Failed</h4><div className="mono">{productSummary.inspection_summary?.failed ?? 0}</div></div>
              </div>
            ) : null}
          </div>

          <div className="panel">
            <h3>Issue metrics</h3>
            <table className="table">
              <thead><tr><th>Severity</th><th>Count</th></tr></thead>
              <tbody>
                {Object.entries(metrics?.issues_by_severity || {}).map(([severity, count]) => (
                  <tr key={severity}><td className="mono">{severity}</td><td className="mono">{count}</td></tr>
                ))}
                {!Object.keys(metrics?.issues_by_severity || {}).length ? <tr><td colSpan={2} className="subtle">No severity data.</td></tr> : null}
              </tbody>
            </table>
          </div>

          <div className="panel">
            <h3>Quality gaps</h3>
            <div className="stack-row" style={{ flexWrap: "wrap" }}>
              <Badge tone="warn">Issues without inspection: {gaps?.counts?.issues_without_inspection ?? 0}</Badge>
              <Badge tone="warn">Issues without corrective action: {gaps?.counts?.issues_without_corrective_action ?? 0}</Badge>
            </div>
          </div>

          <div className="panel">
            <h3>Recurrence patterns</h3>
            <table className="table">
              <thead><tr><th>Subject</th><th>Occurrences</th></tr></thead>
              <tbody>
                {(recurrence?.patterns || []).map((pattern, index) => (
                  <tr key={index}><td className="mono">{pattern.product_object_id || pattern.operation_object_id || "-"}</td><td className="mono">{pattern.count ?? pattern.occurrences ?? "-"}</td></tr>
                ))}
                {!(recurrence?.patterns || []).length ? <tr><td colSpan={2} className="subtle">No recurring patterns observed.</td></tr> : null}
              </tbody>
            </table>
            {(recurrence?.limitations || []).length ? <p className="subtle">{recurrence.limitations.join(" ")}</p> : null}
          </div>
        </>
      ) : null}

      {tab === "configuration" ? (
        <div className="panel">
          <h3>Configuration</h3>
          <table className="table">
            <thead><tr><th>Key</th><th>Value</th><th></th></tr></thead>
            <tbody>
              {Object.entries(configuration || {}).map(([key, value]) => (
                <tr key={key}>
                  <td className="mono">{key}</td>
                  <td className="mono">{typeof value === "object" ? JSON.stringify(value) : String(value)}</td>
                  <td>
                    <button
                      className="btn ghost"
                      disabled={busy}
                      onClick={() => setConfigValue(key, typeof value === "boolean" ? !value : value)}
                    >
                      {typeof value === "boolean" ? "Toggle" : "Reset"}
                    </button>
                  </td>
                </tr>
              ))}
              {!Object.keys(configuration || {}).length ? <tr><td colSpan={3} className="subtle">No configuration available.</td></tr> : null}
            </tbody>
          </table>
        </div>
      ) : null}
      {pendingTransition ? (
        <QualityTransitionDialog
          title={`${TRANSITION_LABEL[pendingTransition.transition.action] || pendingTransition.transition.action}${pendingTransition.kind === "issue" ? " this issue?" : " this action?"}`}
          subject={pendingTransition.kind === "issue" ? `${selectedIssue.code} - ${selectedIssue.title}` : `${selectedAction.code} - ${selectedAction.title}`}
          transition={pendingTransition.transition}
          dispositions={meta?.issue_dispositions || ISSUE_DISPOSITIONS}
          defaultDisposition={pendingTransition.kind === "issue" ? selectedIssue.disposition : ""}
          help={pendingTransition.transition.requires_reason ? "The reason is kept in the status history." : "You can add a comment; it is kept in the status history."}
          confirmLabel={TRANSITION_LABEL[pendingTransition.transition.action] || "Confirm"}
          onSubmit={performTransition}
          onCancel={() => setPendingTransition(null)}
        />
      ) : null}
    </div>
  );
}
