import React, { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { manufacturingQuality as mq, objects } from "../api.js";
import RecordSharingPanel from "../components/RecordSharingPanel.jsx";
import { DataState } from "../components/states/States.jsx";
import QualityTransitionDialog from "../components/QualityTransitionDialog.jsx";
import InspectionsPanel from "./InspectionsPanel.jsx";
import DataTable from "../components/DataTable.jsx";
import { Badge as UiBadge, Banner, Breadcrumbs, Button, Drawer, Field, Input, RecordHeader, SavedViews, Section, Select } from "../ui/index.ts";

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

// Shared-kit tones and words for statuses, severities and results.
const KIT_TONE = {
  OPEN: "attention", INVESTIGATING: "info", CONTAINED: "info", RESOLVED: "good", CLOSED: "neutral", CANCELLED: "neutral",
  IN_PROGRESS: "info", IMPLEMENTED: "info", VERIFIED: "good", EFFECTIVE: "good", NOT_EFFECTIVE: "alert",
  LOW: "neutral", MEDIUM: "attention", HIGH: "alert", CRITICAL: "alert",
};
const kitTone = (s) => KIT_TONE[s] || "neutral";
const words = (s) => (s ? String(s).charAt(0) + String(s).slice(1).toLowerCase().replace(/_/g, " ") : "");

function ListHead({ title, sub, action, onAction }) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-3">
      <div>
        <h2 className="m-0 text-xl font-semibold">{title}</h2>
        <p className="m-0 mt-1 text-sm text-muted">{sub}</p>
      </div>
      <Button onClick={onAction}>{action}</Button>
    </div>
  );
}

function OpenLink({ code, title, onOpen }) {
  return (
    <button type="button" aria-label={`Open ${code}`} onClick={onOpen} className="flex cursor-pointer flex-col items-start border-0 bg-transparent p-0 text-left">
      <span className="font-semibold text-accent hover:underline">{title}</span>
      <span className="text-xs text-muted">{code}</span>
    </button>
  );
}

// The status changes the server offers for this record and this user. Governed ones (needing a reason) are shown as danger buttons.
function TransitionButtons({ record, kind, busy, onPick, noun }) {
  const list = record.allowed_transitions || [];
  return (
    <div role="group" aria-label="Status actions" className="flex flex-wrap items-center gap-2">
      {list.map((t, i) => (
        <Button key={t.action} size="small" variant={t.permission === "execute" ? "danger" : i === 0 ? "primary" : "secondary"} disabled={busy || Boolean(t.blocked_reason)} title={t.blocked_reason || ""} onClick={() => onPick({ kind, transition: t })}>
          {TRANSITION_LABEL[t.action] || t.action}
        </Button>
      ))}
      {list.length === 0 ? <span className="text-sm text-muted">No status changes are available to you for this {noun}.</span> : null}
    </div>
  );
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
  const [creating, setCreating] = useState(null); // "issue" | "action" while its side panel is open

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
    if (tab === "actions") { track("actions", loadActions); if (!issues.length) loadIssues().catch(() => {}); }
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
    return Boolean(created);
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
    return Boolean(created);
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
    return Boolean(result);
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
          <h1>Manufacturing &amp; quality</h1>
          <p className="subtle">Issues, inspections and corrective actions, and whether a product is ready to release.</p>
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
        selectedIssue ? (
          <section aria-label={`Quality issue ${selectedIssue.code}`} className="flex flex-col gap-4">
            <Breadcrumbs items={[{ label: "Quality" }, { label: "Quality issues", onClick: () => setSelectedIssue(null) }, { label: selectedIssue.code }]} />
            <RecordHeader
              title={selectedIssue.title}
              status={<span className="flex gap-2"><UiBadge tone={kitTone(selectedIssue.status)}>{words(selectedIssue.status)}</UiBadge><UiBadge tone={kitTone(selectedIssue.severity)}>{words(selectedIssue.severity)}</UiBadge></span>}
              meta={<>{selectedIssue.code}{selectedIssue.disposition ? ` · disposition ${words(selectedIssue.disposition)}` : ""}</>}
              actions={<TransitionButtons record={selectedIssue} kind="issue" busy={busy} onPick={setPendingTransition} noun="issue" />}
            />
            <div className="flex flex-wrap items-start gap-4">
              <Section title="Disposition" className="min-w-0 flex-[999_1_480px]">
                <p className="m-0 text-sm text-muted">What happens to the affected parts. A disposition is needed before the issue can be resolved.</p>
                <div className="max-w-sm">
                  <Field label="Disposition">
                    <Select value={issueUpdate.disposition} onChange={(event) => setIssueUpdate({ ...issueUpdate, disposition: event.target.value })}>
                      <option value="">None</option>
                      {(meta?.issue_dispositions || ISSUE_DISPOSITIONS).map((entry) => <option key={entry} value={entry}>{words(entry)}</option>)}
                    </Select>
                  </Field>
                </div>
                <Button className="self-start" size="small" disabled={busy || ["CLOSED", "CANCELLED"].includes(selectedIssue.status)} onClick={saveIssue}>Save disposition</Button>
              </Section>
              <div className="min-w-0 flex-[1_1_300px] xl:max-w-sm">
                <RecordSharingPanel objectType="quality_issue" objectId={selectedIssue.id} label={`issue ${selectedIssue.code}`} />
              </div>
            </div>
          </section>
        ) : (
          <div className="flex flex-col gap-4">
            <ListHead title="Quality issues" sub="Non-conformances found on parts or in operations, from report to close." action="New quality issue" onAction={() => setCreating("issue")} />
            <SavedViews label="Issue views" views={[{ key: "all", label: "All" }, ...(meta?.issue_statuses || ISSUE_STATUSES).map((s) => ({ key: s, label: words(s) }))]} value={issueFilter.status || "all"}
              onChange={(v) => { const next = { ...issueFilter, status: v === "all" ? "" : v }; setIssueFilter(next); track("issues", () => loadIssues(next)); }} />
            <DataTable
              label="Quality issues" noun="quality issues" rows={issues} rowKey={(r) => r.issue_ref}
              loading={stateOf("issues").loading && !issues.length} error={stateOf("issues").error} onRetry={() => track("issues", () => loadIssues())}
              isFiltered={Boolean(issueFilter.status || issueFilter.severity)}
              emptyMessage="No quality issues recorded." emptyFilteredMessage="No issues match these filters."
              emptyAction={issueFilter.status || issueFilter.severity
                ? <Button size="small" variant="secondary" onClick={() => { const cleared = { status: "", severity: "" }; setIssueFilter(cleared); track("issues", () => loadIssues(cleared)); }}>Show all issues</Button>
                : <Button size="small" onClick={() => setCreating("issue")}>New quality issue</Button>}
              toolbar={
                <div className="flex w-full flex-wrap items-center gap-2 pb-3">
                  <Select aria-label="Severity" value={issueFilter.severity} className="h-10 max-w-56 text-sm" onChange={(event) => { const next = { ...issueFilter, severity: event.target.value }; setIssueFilter(next); track("issues", () => loadIssues(next)); }}>
                    <option value="">Every severity</option>
                    {(meta?.issue_severities || ISSUE_SEVERITIES).map((entry) => <option key={entry} value={entry}>{words(entry)}</option>)}
                  </Select>
                </div>
              }
              columns={[
                { key: "title", header: "Issue", render: (r) => <OpenLink code={r.code} title={r.title} onOpen={() => openIssue(r)} /> },
                { key: "severity", header: "Severity", render: (r) => <UiBadge size="small" tone={kitTone(r.severity)}>{words(r.severity)}</UiBadge> },
                { key: "status", header: "Status", render: (r) => <UiBadge size="small" tone={kitTone(r.status)}>{words(r.status)}</UiBadge> },
                { key: "disposition", header: "Disposition", render: (r) => (r.disposition ? words(r.disposition) : <span className="text-muted">Not decided</span>) },
              ]}
            />
          </div>
        )
      ) : null}

      {tab === "inspections" ? <InspectionsPanel meta={meta} productOptions={productOptions} onChanged={loadBase} /> : null}

      {tab === "actions" ? (
        selectedAction ? (
          <section aria-label={`Corrective action ${selectedAction.code}`} className="flex flex-col gap-4">
            <Breadcrumbs items={[{ label: "Quality" }, { label: "Corrective actions", onClick: () => setSelectedAction(null) }, { label: selectedAction.code }]} />
            <RecordHeader
              title={selectedAction.title}
              status={<UiBadge tone={kitTone(selectedAction.status)}>{words(selectedAction.status)}</UiBadge>}
              meta={<>{selectedAction.code} · {words(selectedAction.action_type)}{selectedAction.effectiveness ? ` · ${words(selectedAction.effectiveness)}` : ""}</>}
              actions={<TransitionButtons record={selectedAction} kind="action" busy={busy} onPick={setPendingTransition} noun="action" />}
            />
            <Section title="Owner">
              <p className="m-0 text-sm text-muted">The person who does the work. An owner is needed before it can start.</p>
              <div className="max-w-xs">
                <Field label="Owner (user id)">
                  <Input type="number" min="1" value={actionUpdate.owner_user_id ?? selectedAction.owner_user_id ?? ""} onChange={(event) => setActionUpdate({ ...actionUpdate, owner_user_id: event.target.value })} />
                </Field>
              </div>
              <Button className="self-start" size="small" disabled={busy || ["CLOSED", "CANCELLED"].includes(selectedAction.status) || actionUpdate.owner_user_id === undefined} onClick={saveAction}>Save owner</Button>
            </Section>
          </section>
        ) : (
          <section className="flex flex-col gap-4">
            <ListHead title="Corrective actions" sub="What is done about an issue, who does it, and whether it worked." action="New corrective action" onAction={() => setCreating("action")} />
            <DataTable
              label="Corrective actions" noun="corrective actions" rows={actions} rowKey={(r) => r.action_ref || r.code}
              loading={stateOf("actions").loading && !actions.length} error={stateOf("actions").error} onRetry={() => track("actions", loadActions)}
              emptyMessage="No corrective actions recorded." emptyAction={<Button size="small" onClick={() => setCreating("action")}>New corrective action</Button>}
              columns={[
                { key: "title", header: "Action", render: (r) => <OpenLink code={r.code} title={r.title} onOpen={() => { setSelectedAction(r); setActionUpdate({}); }} /> },
                { key: "action_type", header: "Type", render: (r) => words(r.action_type) },
                { key: "status", header: "Status", render: (r) => <UiBadge size="small" tone={kitTone(r.status)}>{words(r.status)}</UiBadge> },
                { key: "effectiveness", header: "Effectiveness", render: (r) => (r.effectiveness ? <UiBadge size="small" tone={kitTone(r.effectiveness)}>{words(r.effectiveness)}</UiBadge> : <span className="text-muted">Not checked</span>) },
              ]}
            />
          </section>
        )
      ) : null}

      <Drawer open={creating === "issue"} onClose={() => setCreating(null)} title="New quality issue">
        <form className="flex flex-col gap-4" onSubmit={async (e) => { e.preventDefault(); if (await createIssue()) setCreating(null); }}>
          <Field label="Title"><Input name="title" value={issueForm.title} onChange={set(setIssueForm, issueForm)} placeholder="Porosity on housing" autoFocus /></Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Code"><Input name="code" value={issueForm.code} onChange={set(setIssueForm, issueForm)} placeholder="QI-0001" /></Field>
            <Field label="Severity">
              <Select name="severity" value={issueForm.severity} onChange={set(setIssueForm, issueForm)}>
                {(meta?.issue_severities || ISSUE_SEVERITIES).map((entry) => <option key={entry} value={entry}>{words(entry)}</option>)}
              </Select>
            </Field>
          </div>
          <Field label="Product">
            <Select name="product_object_id" value={issueForm.product_object_id} onChange={set(setIssueForm, issueForm)}>
              <option value="">Select a product…</option>
              {productOptions.map((entry) => <option key={entry.id} value={entry.id}>{entry.code} — {entry.name}</option>)}
            </Select>
          </Field>
          <Field label="Operation">
            <Select name="operation_object_id" value={issueForm.operation_object_id} onChange={set(setIssueForm, issueForm)}>
              <option value="">None</option>
              {operationOptions.map((entry) => <option key={entry.id} value={entry.id}>{entry.code} — {entry.name}</option>)}
            </Select>
          </Field>
          {error ? <Banner tone="alert">{error}</Banner> : null}
          <div className="flex gap-2">
            <Button type="submit" disabled={busy || !issueForm.code || !issueForm.title}>Create issue</Button>
            <Button type="button" variant="secondary" onClick={() => setCreating(null)}>Cancel</Button>
          </div>
        </form>
      </Drawer>

      <Drawer open={creating === "action"} onClose={() => setCreating(null)} title="New corrective action">
        <form className="flex flex-col gap-4" onSubmit={async (e) => { e.preventDefault(); if (await createAction()) setCreating(null); }}>
          <Field label="Issue">
            <Select name="quality_issue_id" value={actionForm.quality_issue_id} onChange={set(setActionForm, actionForm)}>
              <option value="">Select an issue…</option>
              {issues.map((entry) => <option key={entry.id} value={entry.id}>{entry.code} — {entry.title}</option>)}
            </Select>
          </Field>
          <Field label="Title"><Input name="title" value={actionForm.title} onChange={set(setActionForm, actionForm)} placeholder="Adjust mould temperature" /></Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Code"><Input name="code" value={actionForm.code} onChange={set(setActionForm, actionForm)} placeholder="CA-0001" /></Field>
            <Field label="Type">
              <Select name="action_type" value={actionForm.action_type} onChange={set(setActionForm, actionForm)}>
                {(meta?.action_types || ["CORRECTIVE", "PREVENTIVE", "CONTAINMENT"]).map((entry) => <option key={entry} value={entry}>{words(entry)}</option>)}
              </Select>
            </Field>
          </div>
          {error ? <Banner tone="alert">{error}</Banner> : null}
          <div className="flex gap-2">
            <Button type="submit" disabled={busy || !actionForm.code || !actionForm.title || !actionForm.quality_issue_id}>Create action</Button>
            <Button type="button" variant="secondary" onClick={() => setCreating(null)}>Cancel</Button>
          </div>
        </form>
      </Drawer>

      {tab === "readiness" ? (
        <div className="flex flex-col gap-4">
          <ListHead title="Release readiness" sub="Whether a product or an operation is ready to release: open issues, inspections and actions, scored against the threshold." action="Evaluate" onAction={() => setCreating("readiness")} />
          {readinessResult?.evaluation ? (
            <Section
              aria-label="Evaluation result"
              title={<span className="flex flex-wrap items-center gap-2">{readinessResult.evaluation.evaluation_ref} <UiBadge tone={kitTone(readinessResult.evaluation.overall_result === "PASS" ? "VERIFIED" : readinessResult.evaluation.overall_result === "FAIL" ? "CRITICAL" : "OPEN")}>{words(readinessResult.evaluation.overall_result)}</UiBadge>{readinessResult.evaluation.stale ? <UiBadge tone="attention">Out of date</UiBadge> : null}</span>}
              actions={<Button size="small" variant="secondary" onClick={() => setReadinessResult(null)}>Close</Button>}
            >
              <p className="m-0 text-sm text-muted">Score {fmt(readinessResult.evaluation.score)}, threshold {fmt(readinessResult.evaluation.threshold)}.</p>
              <div className="overflow-x-auto">
                <table aria-label="Readiness checks">
                  <thead><tr><th>Check</th><th>Severity</th><th>Result</th><th>What it found</th></tr></thead>
                  <tbody>
                    {(readinessResult.evaluation.checks || []).map((check) => (
                      <tr key={check.code}>
                        <td className="font-semibold">{words(check.code)}</td>
                        <td><UiBadge tone={kitTone(check.severity)} size="small">{words(check.severity)}</UiBadge></td>
                        <td><UiBadge tone={check.result === "PASS" ? "good" : check.result === "FAIL" ? "alert" : "attention"} size="small">{words(check.result)}</UiBadge></td>
                        <td className="text-muted">{check.message}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Section>
          ) : null}
          <DataTable
            label="Readiness evaluations"
            noun="readiness evaluations"
            columns={[
              { key: "evaluation_ref", header: "Evaluation", render: (e) => <button type="button" aria-label={`Open ${e.evaluation_ref}`} onClick={() => refreshReadiness(e.evaluation_ref)} className="cursor-pointer border-0 bg-transparent p-0 text-left font-semibold text-accent hover:underline">{e.evaluation_ref}</button> },
              { key: "subject", header: "Subject", render: (e) => <span>{words(e.subject_type)} <span className="text-muted">{e.subject_ref}</span></span> },
              { key: "overall_result", header: "Result", render: (e) => <UiBadge tone={e.overall_result === "PASS" ? "good" : e.overall_result === "FAIL" ? "alert" : "attention"} size="small">{words(e.overall_result)}</UiBadge> },
              { key: "score", header: "Score", align: "right", render: (e) => <span className="tabular-nums">{fmt(e.score)}</span> },
              { key: "stale", header: "Up to date", render: (e) => (e.stale ? <UiBadge tone="attention" size="small">Out of date</UiBadge> : "Yes") },
            ]}
            rows={readinessList}
            rowKey={(e) => e.evaluation_ref}
            loading={stateOf("readiness").loading}
            error={stateOf("readiness").error}
            onRetry={() => track("readiness", loadReadiness)}
            emptyMessage="No evaluations yet. Choose “Evaluate” to check a product or an operation."
          />
          <Drawer open={creating === "readiness"} onClose={() => setCreating(null)} title="Evaluate release readiness">
            <form aria-label="Evaluate release readiness" className="flex flex-col gap-4" onSubmit={async (e) => { e.preventDefault(); if (await evaluateReadiness()) setCreating(null); }}>
              <Field label="What to check">
                <Select value={readinessForm.subject_type} onChange={(e) => setReadinessForm({ subject_type: e.target.value, subject_ref: "" })}>
                  {Object.keys(meta?.subject_types || { PRODUCT_REVISION: 1, OPERATION: 1 }).map((entry) => <option key={entry} value={entry}>{words(entry)}</option>)}
                </Select>
              </Field>
              <Field label={readinessForm.subject_type === "OPERATION" ? "Operation" : "Product"}>
                <Select value={readinessForm.subject_ref} onChange={(e) => setReadinessForm({ ...readinessForm, subject_ref: e.target.value })}>
                  <option value="">Choose…</option>
                  {(readinessForm.subject_type === "OPERATION" ? operationOptions : productOptions).map((entry) => <option key={entry.id} value={entry.id}>{entry.code} {entry.name}</option>)}
                </Select>
              </Field>
              <div className="flex gap-2">
                <Button type="submit" disabled={busy || !readinessForm.subject_ref}>Evaluate</Button>
                <Button type="button" variant="secondary" onClick={() => setCreating(null)}>Cancel</Button>
              </div>
            </form>
          </Drawer>
        </div>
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
