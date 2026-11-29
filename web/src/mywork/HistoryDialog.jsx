import React, { useEffect, useId, useState } from "react";
import { myWork } from "../api.js";
import ErrorNotice from "../components/ErrorNotice.jsx";
import { requestFor } from "./model.js";

// Read-only history for an item, fetched from the owning module's own endpoint.
export default function HistoryDialog({ item, action, onClose }) {
  const uid = useId();
  const [state, setState] = useState({ loading: true, error: null, entries: [] });

  useEffect(() => {
    let live = true;
    myWork
      .perform(requestFor(action))
      .then((data) => {
        const list = Array.isArray(data) ? data : data?.items || [];
        if (live) setState({ loading: false, error: null, entries: list });
      })
      .catch((error) => live && setState({ loading: false, error, entries: [] }));
    return () => {
      live = false;
    };
  }, [action]);

  return (
    <div className="cd-backdrop">
      <div
        className="cd-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${uid}-title`}
        onKeyDown={(e) => e.key === "Escape" && onClose()}
      >
        <h2 id={`${uid}-title`}>History</h2>
        <p className="cd-target">
          <strong>{item.title}</strong>
        </p>
        {state.loading ? <p className="muted" role="status">Loading history…</p> : null}
        {state.error ? <ErrorNotice error={state.error} compact /> : null}
        {!state.loading && !state.error && !state.entries.length ? <p className="muted">No history recorded yet.</p> : null}
        {state.entries.length ? (
          <ul className="ws-list" aria-label="History entries">
            {state.entries.map((entry, index) => (
              <li key={entry.id ?? index}>
                <span>{entry.message || entry.event_type || entry.status || entry.comments || "Update"}</span>
                <span className="muted">{String(entry.created_at || entry.resolved_at || "").slice(0, 16)}</span>
              </li>
            ))}
          </ul>
        ) : null}
        <div className="cd-actions">
          <button type="button" className="btn ghost" onClick={onClose} autoFocus>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
