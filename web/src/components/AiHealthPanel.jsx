import React, { useCallback, useEffect, useState } from "react";
import { ai } from "../aiApi.js";
import AiActionQueue from "./AiActionQueue.jsx";
import ErrorNotice from "./ErrorNotice.jsx";

// Is the AI platform keeping up with the enterprise, and what is waiting on a person?
// Sync backlog and failures on one side; every AI proposal that needs a decision (or failed) on the other.

const STALLED_AFTER_SECONDS = 300;
const OPEN_STATUSES = ["proposed", "approved", "failed"];

export function formatAge(seconds) {
  if (seconds == null) return "nothing waiting";
  if (seconds < 90) return `${Math.round(seconds)} s`;
  if (seconds < 5400) return `${Math.round(seconds / 60)} min`;
  return `${(seconds / 3600).toFixed(1)} h`;
}

export function syncTone(status) {
  if (!status) return undefined;
  if (status.failed > 0) return "danger";
  if (status.pending > 0 && (status.oldest_pending_seconds ?? 0) > STALLED_AFTER_SECONDS) return "danger";
  if (status.pending > 0) return "warn";
  return "ok";
}

export default function AiHealthPanel({ onApplied }) {
  const [status, setStatus] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setStatus(await ai.syncStatus());
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const tone = syncTone(status);
  const stalled = status && status.pending > 0 && (status.oldest_pending_seconds ?? 0) > STALLED_AFTER_SECONDS;
  return (
    <div className="panel" aria-label="AI platform health">
      <h3>AI platform</h3>
      {error ? <ErrorNotice error={error} onRetry={load} compact /> : null}
      {status ? (
        <>
          <p>
            Sync <span className={`badge${tone ? ` ${tone}` : ""}`}>{tone === "ok" ? "up to date" : tone === "warn" ? "catching up" : "needs attention"}</span>{" "}
            <span className="subtle">
              {status.pending} waiting, {status.failed} failed, {status.counts?.projected ?? 0} applied, {status.counts?.skipped ?? 0} skipped
            </span>
          </p>
          <p className="subtle">Oldest waiting event: {formatAge(status.oldest_pending_seconds)}</p>
          {stalled ? (
            <p role="alert">
              Events have been waiting for more than {STALLED_AFTER_SECONDS / 60} minutes. The sync projector may be stopped.
            </p>
          ) : null}
          {(status.failed_reasons || []).length ? (
            <ul>
              {status.failed_reasons.map((reason) => (
                <li key={reason.reason}>{reason.count} failed: <span className="mono">{reason.reason || "(no reason recorded)"}</span></li>
              ))}
            </ul>
          ) : null}
        </>
      ) : null}
      {!status && loading ? <p className="subtle">Checking the AI platform…</p> : null}
      <button className="btn ghost" disabled={loading} onClick={load}>Refresh</button>
      <AiActionQueue variant="table" statuses={OPEN_STATUSES} title="AI proposals awaiting a decision" onApplied={onApplied} />
    </div>
  );
}
