import React, { useCallback, useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { jobs } from "../api.js";
import { JobStatusBadge, JobProgress } from "../components/JobStatusBadge.jsx";
import JobResultPanel from "../components/JobResultPanel.jsx";
import { useFeedback } from "../feedback/FeedbackProvider.jsx";
import ErrorNotice from "../components/ErrorNotice.jsx";
import ConfirmDialog from "../components/ConfirmDialog.jsx";
import { LoadingState } from "../components/states/States.jsx";
import { failureGuidance, jobActions, jobDurationSeconds, jobStatusInfo, showsProgress } from "../jobs/model.js";
import { formatDuration } from "../components/JobStatusBadge.jsx";

export default function JobDetailPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const feedback = useFeedback();
  const [job, setJob] = useState(null);
  const [history, setHistory] = useState([]);
  const [deps, setDeps] = useState(null);
  const [children, setChildren] = useState([]);
  const [result, setResult] = useState(null);
  const [depInput, setDepInput] = useState("");
  const [depBusy, setDepBusy] = useState(false);
  const [error, setError] = useState("");
  // A failure to load the job (shown with retry), kept apart from the result of an action (shown as a toast).
  const [loadError, setLoadError] = useState(null);
  // One action at a time: set from the first click until the API answers, so a double click sends one request.
  const [acting, setActing] = useState(false);
  const [confirmKind, setConfirmKind] = useState(null);

  const load = useCallback(async () => {
    setError("");
    setLoadError(null);
    try {
      const [detail, hist, dependency, kids, res] = await Promise.all([
        jobs.get(id),
        jobs.history(id, "?pageSize=200&order=asc"),
        jobs.dependencies(id),
        jobs.children(id),
        jobs.result(id).catch(() => null),
      ]);
      setJob(detail);
      setHistory(hist.items || []);
      setDeps(dependency);
      setChildren(kids.items || []);
      setResult(res);
    } catch (err) {
      setLoadError(err);
    }
  }, [id]);

  useEffect(() => { load(); }, [load]);

  // A job action is a one-off operation: success and failure are transient toasts (the failure
  // carries the request reference); the job itself is reloaded either way. Load errors stay inline.
  async function act(fn, success) {
    if (acting) return;
    setActing(true);
    try {
      try {
        await fn();
      } catch (err) {
        feedback.failure(err, { method: "POST" });
        return;
      }
      // Reported only after the API has confirmed the change.
      feedback.success(success);
      await load();
    } finally {
      setActing(false);
    }
  }

  async function addDependency() {
    if (!depInput.trim()) return;
    setDepBusy(true);
    try {
      await jobs.addDependency(job.id, { dependencies: [depInput.trim()] });
      setDepInput("");
      feedback.success("Dependency added.");
      await load();
    } catch (err) {
      feedback.failure(err, { method: "POST" });
    } finally {
      setDepBusy(false);
    }
  }

  if (loadError && !job) return <ErrorNotice error={loadError} ctx={{ method: "GET" }} onRetry={load} />;
  if (!job) return <LoadingState what="job" variant="page" />;

  const info = jobStatusInfo(job.status);
  const { actions, reason: noActionReason } = jobActions(job);
  const duration = jobDurationSeconds(job);
  const guidance = failureGuidance(job);
  const target = { name: job.name, code: job.job_ref, type: "job" };

  return (
    <>
      <div className="topbar">
        <div>
          <div className="brand">Job</div>
          <h1>{job.name}</h1>
          <div className="sub mono">{job.job_ref} · {job.job_type_code} · {job.source_module}</div>
        </div>
        <div className="job-detail-actions">
          <button className="btn ghost" type="button" onClick={() => navigate("/jobs/list")}>Back to list</button>
          {actions.includes("pause") ? (
            <button className="btn ghost" type="button" disabled={acting} onClick={() => setConfirmKind("pause")}>Pause</button>
          ) : null}
          {actions.includes("resume") ? (
            <button className="btn ghost" type="button" disabled={acting} onClick={() => act(() => jobs.resume(job.id), "Job resumed.")}>Resume</button>
          ) : null}
          {actions.includes("retry") ? (
            <button className="btn secondary" type="button" disabled={acting} onClick={() => act(() => jobs.retry(job.id), "Job retried.")}>Retry</button>
          ) : null}
          {actions.includes("cancel") ? (
            <button className="btn danger" type="button" disabled={acting} onClick={() => setConfirmKind("cancel")}>Cancel job</button>
          ) : null}
        </div>
      </div>

      {error ? <div className="error">{error}</div> : null}

      <div className="panel">
        <div className="chips" style={{ marginBottom: 12 }}>
          <span className="chip"><JobStatusBadge status={job.status} label={job.status_label} /></span>
          <span className="chip">priority: {job.priority}</span>
          <span className="chip">queue: {job.queue}</span>
          <span className="chip">submitted as: {job.submitted_as}</span>
          {job.worker_id ? <span className="chip">worker: {job.worker_id}</span> : null}
          {job.related_object_type ? <span className="chip">object: {job.related_object_type} {job.related_object_id}</span> : null}
          {job.correlation_id ? <span className="chip">correlation: {job.correlation_id}</span> : null}
          {job.idempotency_key ? <span className="chip">idempotency: {job.idempotency_key}</span> : null}
        </div>

        <p className="job-status-text" role="status">
          <b>{info.title}.</b> {info.text}
          {!actions.length && noActionReason ? ` ${noActionReason}` : ""}
        </p>
        {showsProgress(job) ? (
          <div className="job-progress-cell" style={{ marginBottom: 10 }}>
            <JobProgress value={job.progress} status={job.status} />
            <span className="mono">{job.progress}%</span>
            {job.stage ? <span className="muted">{job.stage}</span> : null}
          </div>
        ) : null}
        {job.message ? <div className="muted">{job.message}</div> : null}

        <table style={{ marginTop: 10 }}>
          <tbody>
            <tr><th style={{ width: 180 }}>Created</th><td className="mono">{job.created_at}</td><th style={{ width: 180 }}>Updated</th><td className="mono">{job.updated_at}</td></tr>
            <tr><th>Started</th><td className="mono">{job.started_at || "Not started"}</td><th>Completed</th><td className="mono">{job.completed_at || "—"}</td></tr>
            <tr><th>Duration</th><td className="mono">{duration === null ? "—" : formatDuration(duration)}</td><th /><td /></tr>
            <tr><th>Scheduled</th><td className="mono">{job.scheduled_at || "—"}</td><th>Retries</th><td>{job.retry_count} / {job.max_retries}</td></tr>
            <tr><th>Description</th><td colSpan={3}>{job.description || "—"}</td></tr>
          </tbody>
        </table>

        {guidance ? (
          <div className="notice job-guidance" style={{ marginTop: 12 }}>
            <p><b>{info.title}.</b>{guidance.message ? ` ${guidance.message}` : " The service didn't give a reason that can be shown here."}</p>
            <ul>{guidance.steps.map((t) => <li key={t}>{t}</li>)}</ul>
            <p className="muted">Reference: <span className="mono">{job.job_ref}</span></p>
          </div>
        ) : null}
      </div>

      <div className="split" style={{ marginTop: 14 }}>
        <div className="panel">
          <div className="panel-head"><h3>Status timeline</h3></div>
          <ul className="job-timeline">
            {history.map((entry) => (
              <li key={entry.id}>
                <div className="job-timeline-head">
                  <span className="badge">{entry.event_type}</span>
                  {entry.from_status_label || entry.to_status_label ? (
                    <span className="mono">{entry.from_status_label || "—"} → {entry.to_status_label || "—"}</span>
                  ) : null}
                  {entry.progress !== null ? <span className="mono">{entry.progress}%</span> : null}
                  <span className="muted mono">{entry.created_at}</span>
                </div>
                {entry.message ? <div className="job-timeline-body">{entry.message}</div> : null}
                {entry.stage ? <div className="job-timeline-body">stage: {entry.stage}</div> : null}
              </li>
            ))}
            {!history.length ? <li className="muted">No history recorded.</li> : null}
          </ul>
        </div>

        <div className="panel">
          <div className="panel-head"><h3>Dependencies</h3></div>
          <div className="chips" style={{ marginBottom: 10 }}>
            <span className="chip">total: {deps?.state?.total ?? 0}</span>
            <span className="chip">completed: {deps?.state?.completed ?? 0}</span>
            <span className="chip">pending: {deps?.state?.pending ?? 0}</span>
            <span className="chip">failed: {deps?.state?.failed ?? 0}</span>
          </div>

          <div className="mono" style={{ marginBottom: 4 }}>Depends on</div>
          <table>
            <thead><tr><th>Job</th><th>Status</th><th>Required</th><th /></tr></thead>
            <tbody>
              {(deps?.depends_on || []).map((entry) => (
                <tr key={entry.id}>
                  <td style={{ cursor: "pointer" }} onClick={() => navigate(`/jobs/${entry.id}`)}>
                    <div>{entry.name}</div>
                    <div className="mono">{entry.job_ref}</div>
                  </td>
                  <td><JobStatusBadge status={entry.status} label={entry.status_label} /></td>
                  <td>{entry.required ? "yes" : "no"}</td>
                  <td>
                    <button className="btn ghost" type="button" onClick={() => act(() => jobs.removeDependency(job.id, entry.id), "Dependency removed.")}>Remove</button>
                  </td>
                </tr>
              ))}
              {!deps?.depends_on?.length ? <tr><td colSpan={4} className="muted">No dependencies.</td></tr> : null}
            </tbody>
          </table>

          <div className="row" style={{ marginTop: 10 }}>
            <label className="field grow"><span>Add dependency (job ID or ref)</span>
              <input value={depInput} onChange={(e) => setDepInput(e.target.value)} />
            </label>
            <button className="btn secondary" type="button" disabled={depBusy || !depInput.trim()} onClick={addDependency}>Add</button>
          </div>

          <div className="mono" style={{ margin: "14px 0 4px" }}>Dependents</div>
          <table>
            <thead><tr><th>Job</th><th>Status</th></tr></thead>
            <tbody>
              {(deps?.dependents || []).map((entry) => (
                <tr key={entry.id} style={{ cursor: "pointer" }} onClick={() => navigate(`/jobs/${entry.id}`)}>
                  <td>
                    <div>{entry.name}</div>
                    <div className="mono">{entry.job_ref}</div>
                  </td>
                  <td><JobStatusBadge status={entry.status} label={entry.status_label} /></td>
                </tr>
              ))}
              {!deps?.dependents?.length ? <tr><td colSpan={2} className="muted">No dependent jobs.</td></tr> : null}
            </tbody>
          </table>

          {children.length ? (
            <>
              <div className="mono" style={{ margin: "14px 0 4px" }}>Child jobs</div>
              <table>
                <thead><tr><th>Job</th><th>Status</th><th>Progress</th></tr></thead>
                <tbody>
                  {children.map((child) => (
                    <tr key={child.id} style={{ cursor: "pointer" }} onClick={() => navigate(`/jobs/${child.id}`)}>
                      <td>
                        <div>{child.name}</div>
                        <div className="mono">{child.job_ref}</div>
                      </td>
                      <td><JobStatusBadge status={child.status} label={child.status_label} /></td>
                      <td>{child.progress}%</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          ) : null}
        </div>
      </div>

      <div style={{ marginTop: 14 }}>
        <JobResultPanel result={result} />
      </div>
      {confirmKind === "pause" ? (
        <ConfirmDialog
          title="Pause this job?"
          target={target}
          severity="routine"
          reversible
          undoHint="Use Resume on this page."
          consequences={["It will not run again until someone resumes it.", "Jobs that depend on it keep waiting."]}
          confirmLabel="Pause job"
          busyLabel="Pausing…"
          onConfirm={async () => {
            await act(() => jobs.pause(job.id, "Paused from detail"), "Job paused.");
            setConfirmKind(null);
          }}
          onCancel={() => setConfirmKind(null)}
        />
      ) : null}
      {confirmKind === "cancel" ? (
        <ConfirmDialog
          title="Cancel this job?"
          target={target}
          severity="high"
          reversible
          undoHint="A cancelled job can be retried from this page."
          consequences={["Work in progress is stopped and the job will not finish.", "Jobs that depend on it may not be able to run."]}
          confirmLabel="Cancel job"
          busyLabel="Cancelling…"
          onConfirm={async () => {
            await act(() => jobs.cancel(job.id, "Cancelled from detail"), "Cancellation requested.");
            setConfirmKind(null);
          }}
          onCancel={() => setConfirmKind(null)}
        />
      ) : null}
    </>
  );
}
