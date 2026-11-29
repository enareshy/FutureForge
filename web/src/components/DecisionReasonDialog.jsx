import React, { useEffect, useId, useRef, useState } from "react";
import { formatError } from "../errors.js";

// Asks for the reason a Change Board decision needs (rejecting a change, or returning an order for rework).
// The server validates and decides; this only collects the text and shows the server's answer. A failure keeps
// the dialog open with what was typed, so the reason is not lost.
export default function DecisionReasonDialog({ title, subject, confirmLabel, busyLabel = "Saving…", help, onSubmit, onCancel }) {
  const uid = useId();
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submitting = useRef(false);
  const fieldRef = useRef(null);

  useEffect(() => {
    fieldRef.current?.focus();
  }, []);

  async function submit(e) {
    e.preventDefault();
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      await onSubmit(reason.trim());
    } catch (err) {
      setError(formatError(err, { method: "POST" }));
      submitting.current = false;
      setBusy(false);
    }
  }

  return (
    <div className="cd-backdrop">
      <div
        className="cd-dialog cd-high"
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${uid}-title`}
        onKeyDown={(e) => {
          if (e.key === "Escape" && !busy) onCancel();
        }}
      >
        <form onSubmit={submit} noValidate>
          <h2 id={`${uid}-title`}>{title}</h2>
          {subject ? <p className="cd-target"><strong>{subject}</strong></p> : null}
          {help ? <p className="muted">{help}</p> : null}
          <label className="field" htmlFor={`${uid}-reason`}>
            <span>Reason (required)</span>
            <textarea id={`${uid}-reason`} ref={fieldRef} rows={4} maxLength={2000} value={reason} onChange={(e) => setReason(e.target.value)} />
          </label>
          {error ? <div className="error" role="alert">{error}</div> : null}
          <div className="cd-actions">
            <button type="button" className="btn ghost" disabled={busy} onClick={onCancel}>Cancel</button>
            <button type="submit" className="btn danger" disabled={busy || reason.trim().length < 3}>
              {busy ? busyLabel : confirmLabel}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
