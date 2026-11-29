import React, { useCallback, useEffect, useState } from "react";
import ConfirmDialog from "../components/ConfirmDialog.jsx";
import { DataState } from "../components/states/States.jsx";
import { useFeedback } from "../feedback/FeedbackProvider.jsx";
import { safeServerMessage } from "../errors.js";
import { useNavigate } from "react-router-dom";
import { jobExecution } from "../api.js";
import { DeadLetterStatusBadge, formatDateTime } from "../components/JobEngineBadges.jsx";
import { useDebouncedValue } from "../hooks.js";

export default function JobDeadLetterPage() {
  const navigate = useNavigate();
  const [list, setList] = useState({ items: [], total: 0, page: 1, pageSize: 25 });
  const [meta, setMeta] = useState(null);
  const [filters, setFilters] = useState({ status: "open", category: "", queue: "" });
  const [page, setPage] = useState(1);
  const [pageSize] = useState(25);
  const [allTenants, setAllTenants] = useState(false);
  const [note, setNote] = useState("");
  const feedback = useFeedback();
  // Loading and failure are tracked apart from the rows: "no dead letters" is said only after a good load.
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  const [acting, setActing] = useState(false);
  const [discarding, setDiscarding] = useState(null);

  const scope = allTenants ? "all=true&" : "";
  const appliedFilters = useDebouncedValue(filters, 300);

  useEffect(() => { jobExecution.meta().then(setMeta).catch(() => {}); }, []);

  const load = useCallback(async () => {
    setLoadError(null);
    setLoading(true);
    try {
      const params = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
      for (const [key, value] of Object.entries(appliedFilters)) if (value) params.set(key, value);
      setList(await jobExecution.deadLetters(`?${scope}${params.toString()}`));
    } catch (err) {
      setLoadError(err);
    } finally {
      setLoading(false);
    }
  }, [appliedFilters, page, pageSize, scope]);

  useEffect(() => { load(); }, [load]);

  // One recovery action at a time; success is reported only after the API confirms it.
  async function act(fn, message) {
    if (acting) return false;
    setActing(true);
    try {
      await fn();
    } catch (err) {
      feedback.failure(err, { method: "POST" });
      return false;
    } finally {
      setActing(false);
    }
    feedback.success(message);
    await load();
    return true;
  }

  const totalPages = Math.max(1, Math.ceil((list.total || 0) / pageSize));

  return (
    <>
      <div className="topbar">
        <div>
          <div className="brand">Jobs</div>
          <h1>Dead-letter management</h1>
          <div className="sub">Jobs that exhausted retries or failed permanently. Requeue them (Retry) or record that they will not be run (Discard).</div>
        </div>
        <label className="notif-check">
          <input type="checkbox" checked={allTenants} onChange={(e) => { setAllTenants(e.target.checked); setPage(1); }} />
          <span>All tenants (platform administrators)</span>
        </label>
      </div>


      <div className="row" style={{ marginBottom: 12 }}>
        <label className="field"><span>Status</span>
          <select value={filters.status} onChange={(e) => { setFilters({ ...filters, status: e.target.value }); setPage(1); }}>
            <option value="">Any</option>
            {(meta?.dead_letter_statuses || ["open", "requeued", "discarded"]).map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
        </label>
        <label className="field"><span>Category</span>
          <select value={filters.category} onChange={(e) => { setFilters({ ...filters, category: e.target.value }); setPage(1); }}>
            <option value="">Any</option>
            {(meta?.error_categories || []).map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
        </label>
        <label className="field"><span>Queue</span>
          <input value={filters.queue} onChange={(e) => { setFilters({ ...filters, queue: e.target.value }); setPage(1); }} />
        </label>
        <label className="field grow"><span>Resolution note</span>
          <input value={note} placeholder="optional note recorded with the action" onChange={(e) => setNote(e.target.value)} />
        </label>
        <button className="btn" type="button" onClick={load}>Apply</button>
      </div>

      <DataState loading={loading} error={loadError} onRetry={load} hasData={(list.items || []).length > 0} isFiltered={Boolean(filters.category || filters.queue || filters.status !== "open")} onClearFilters={() => { setFilters({ status: "open", category: "", queue: "" }); setPage(1); }} noun="dead letters" emptyTitle="No dead letters" emptyMessage="Jobs that exhaust their retries or fail permanently will be listed here. Nothing needs recovery right now.">
      <table>
          <thead>
            <tr><th>Job</th><th>Category</th><th>Reason</th><th>Queue</th><th>Attempts</th><th>Status</th><th>Recorded</th><th /></tr>
          </thead>
          <tbody>
            {(list.items || []).map((letter) => (
              <tr key={letter.id}>
                <td>
                  <div>{letter.job_type_code || "job"}</div>
                  <div className="mono">{letter.job_ref || `#${letter.job_id}`}</div>
                </td>
                <td className="mono">{letter.category}</td>
                <td className="muted">{safeServerMessage(letter.reason) || safeServerMessage(letter.error_message) || "No reason that can be shown. Open the job for details."}</td>
                <td className="mono">{letter.queue}</td>
                <td>{letter.attempts}</td>
                <td><DeadLetterStatusBadge status={letter.status} /></td>
                <td className="mono">{formatDateTime(letter.created_at)}</td>
                <td className="inline">
                  <button className="btn ghost" type="button" onClick={() => navigate(`/jobs/${letter.job_id}`)}>View job</button>
                  {letter.status === "open" ? (
                    <>
                      <button
                        className="btn ghost"
                        type="button"
                        disabled={acting}
                        onClick={() => act(() => jobExecution.retryDeadLetter(letter.id, { note }), `Requeued ${letter.job_ref || letter.id}.`)}
                      >
                        Retry
                      </button>
                      <button className="btn ghost" type="button" disabled={acting} onClick={() => setDiscarding(letter)}>
                        Discard
                      </button>
                    </>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </DataState>

      <div className="pager">
        <span>{list.total || 0} entries · page {list.page || page} of {totalPages}</span>
        <button className="btn ghost" type="button" disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>Previous</button>
        <button className="btn ghost" type="button" disabled={page >= totalPages} onClick={() => setPage((p) => p + 1)}>Next</button>
      </div>
      {discarding ? (
        <ConfirmDialog
          title="Discard this dead letter?"
          target={{ name: discarding.job_type_code || "job", code: discarding.job_ref || `#${discarding.job_id}`, type: "dead letter" }}
          severity="high"
          reversible={false}
          consequences={["The job will not be run again from this entry.", "The decision is recorded in the audit trail."]}
          confirmLabel="Discard"
          busyLabel="Discarding…"
          onConfirm={async () => {
            // Closes either way: a failure is reported as a toast with its reference, and the entry stays listed.
            await act(() => jobExecution.discardDeadLetter(discarding.id, { note }), `Discarded dead letter ${discarding.id}.`);
            setDiscarding(null);
          }}
          onCancel={() => setDiscarding(null)}
        />
      ) : null}
    </>
  );
}
