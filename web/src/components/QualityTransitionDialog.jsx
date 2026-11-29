import React, { useEffect, useId, useRef, useState } from "react";
import { formatError } from "../errors.js";

// Collects what a governed quality status change needs: a reason where the server requires one, a disposition when
// resolving an issue, an effectiveness when verifying an action. The server validates and decides; this only gathers
// the text and shows the server's answer. A failure keeps the dialog open with what was typed.
const MIN_REASON = 10;

export default function QualityTransitionDialog({ title, subject, transition, dispositions = [], defaultDisposition = "", help, confirmLabel, onSubmit, onCancel }) {
  const uid = useId();
  const [reason, setReason] = useState("");
  const [disposition, setDisposition] = useState(defaultDisposition || "");
  const [effectiveness, setEffectiveness] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submitting = useRef(false);
  const first = useRef(null);

  useEffect(() => {
    first.current?.focus();
  }, []);

  const needsReason = transition.requires_reason || effectiveness === "NOT_EFFECTIVE";
  const reasonOk = !needsReason || reason.trim().length >= MIN_REASON;
  const ready =
    reasonOk &&
    (!transition.requires_disposition || Boolean(disposition)) &&
    (!transition.requires_effectiveness || Boolean(effectiveness));

  async function submit(e) {
    e.preventDefault();
    if (submitting.current || !ready) return;
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      const body = {};
      if (reason.trim()) body.reason = reason.trim();
      if (transition.requires_disposition) body.disposition = disposition;
      if (transition.requires_effectiveness) body.effectiveness = effectiveness;
      await onSubmit(body);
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
          {transition.requires_disposition ? (
            <label className="field" htmlFor={`${uid}-disposition`}>
              <span>Disposition (required)</span>
              <select id={`${uid}-disposition`} ref={first} value={disposition} onChange={(e) => setDisposition(e.target.value)}>
                <option value="">Choose…</option>
                {dispositions.filter(Boolean).map((d) => <option key={d} value={d}>{d}</option>)}
              </select>
            </label>
          ) : null}
          {transition.requires_effectiveness ? (
            <label className="field" htmlFor={`${uid}-effectiveness`}>
              <span>Result of the verification (required)</span>
              <select id={`${uid}-effectiveness`} value={effectiveness} onChange={(e) => setEffectiveness(e.target.value)}>
                <option value="">Choose…</option>
                <option value="EFFECTIVE">Effective</option>
                <option value="NOT_EFFECTIVE">Not effective: send it back to work</option>
              </select>
            </label>
          ) : null}
          <label className="field" htmlFor={`${uid}-reason`}>
            <span>{needsReason ? "Reason (required)" : "Comment (optional)"}</span>
            <textarea id={`${uid}-reason`} ref={transition.requires_disposition || transition.requires_effectiveness ? undefined : first} rows={4} maxLength={2000} value={reason} onChange={(e) => setReason(e.target.value)} />
          </label>
          {needsReason && !reasonOk ? <p className="muted">Say what happened, in at least {MIN_REASON} characters. It is kept in the history.</p> : null}
          {error ? <div className="error" role="alert">{error}</div> : null}
          <div className="cd-actions">
            <button type="button" className="btn ghost" disabled={busy} onClick={onCancel}>Back</button>
            <button type="submit" className="btn danger" disabled={busy || !ready}>{busy ? "Saving…" : confirmLabel}</button>
          </div>
        </form>
      </div>
    </div>
  );
}
