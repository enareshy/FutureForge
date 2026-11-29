import React, { useEffect, useId, useRef, useState } from "react";
import { formatError } from "../errors.js";
import { MIN_REASON, isMeaningfulText, resultBody, validateResult } from "../mfq/inspectionModel.js";

// Collects what an inspection lifecycle action needs and asks for confirmation:
//   a result (sample size, passed, failed and, for a fail, a finding note) for Pass / Fail,
//   a reason for the governed actions Cancel / Waive / Reopen.
// The hints here repeat the published rules so a mistake shows before submitting; the server decides. A refusal keeps
// the dialog open with what was typed, and a version conflict offers to reload the latest inspection. The submit
// button is locked while a request is running, so a double click sends one request.
export default function InspectionTransitionDialog({ info, inspection, onSubmit, onCancel, onReload }) {
  const uid = useId();
  const [values, setValues] = useState({
    sample_size: inspection.sample_size ?? "",
    passed_count: inspection.passed_count ?? "",
    failed_count: inspection.failed_count ?? "",
    finding_note: "",
  });
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState(false);
  const submitting = useRef(false);
  const first = useRef(null);
  useEffect(() => {
    first.current?.focus();
  }, []);

  const kind = info.results; // "pass" | "fail" | null
  const problems = kind ? validateResult(kind, values) : [];
  const reasonOk = !info.governed || isMeaningfulText(reason);
  const ready = problems.length === 0 && reasonOk;
  const set = (name) => (e) => setValues((v) => ({ ...v, [name]: e.target.value }));

  async function submit(e) {
    e.preventDefault();
    if (submitting.current || !ready) return;
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      const body = kind ? resultBody(values) : {};
      if (info.governed) body.reason = reason.trim();
      await onSubmit(body);
    } catch (err) {
      setError(formatError(err, { method: "POST" }));
      setConflict(err?.status === 409);
      submitting.current = false;
      setBusy(false);
    }
  }

  const count = (name, label, ref) => (
    <label className="field" htmlFor={`${uid}-${name}`}>
      <span>{label}</span>
      <input id={`${uid}-${name}`} ref={ref} inputMode="numeric" value={values[name]} onChange={set(name)} disabled={busy} />
    </label>
  );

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
          <h2 id={`${uid}-title`}>{info.label}</h2>
          <p className="cd-target"><strong>{inspection.code}</strong> — {inspection.title}</p>
          {kind ? (
            <>
              <p className="muted">
                {kind === "pass"
                  ? "Record the final counts. To pass, nothing may have failed and passed plus failed must equal the sample size."
                  : "Record the final counts. A failed inspection needs at least one failed item or a finding note."}
              </p>
              <div className="grid">
                {count("sample_size", "Sample size", first)}
                {count("passed_count", "Passed")}
                {count("failed_count", "Failed")}
              </div>
              {kind === "fail" ? (
                <label className="field" htmlFor={`${uid}-note`}>
                  <span>Finding note{Number(values.failed_count) >= 1 ? " (optional)" : " (required when nothing is counted as failed)"}</span>
                  <textarea id={`${uid}-note`} rows={3} maxLength={2000} value={values.finding_note} onChange={set("finding_note")} disabled={busy} />
                </label>
              ) : null}
              {problems.length ? <ul className="muted" role="status">{problems.map((p) => <li key={p}>{p}</li>)}</ul> : null}
            </>
          ) : null}
          {info.governed ? (
            <>
              <p className="muted">
                {info.action === "reopen"
                  ? "Reopening returns the inspection to In progress so the result can be corrected. The previous result is kept in the history."
                  : info.action === "waive"
                    ? "A waiver is an exception granted on the record. It cannot be undone, and a failed inspection cannot be waived."
                    : "A cancelled inspection cannot be changed again."}
              </p>
              <label className="field" htmlFor={`${uid}-reason`}>
                <span>Reason (required)</span>
                <textarea id={`${uid}-reason`} ref={kind ? undefined : first} rows={4} maxLength={2000} value={reason} onChange={(e) => setReason(e.target.value)} disabled={busy} />
              </label>
              {!reasonOk ? <p className="muted">Say what happened, in at least {MIN_REASON} characters. It is kept in the history.</p> : null}
            </>
          ) : null}
          {error ? <div className="error" role="alert">{error}</div> : null}
          {conflict && onReload ? (
            <button type="button" className="btn ghost" onClick={onReload}>Reload the latest inspection</button>
          ) : null}
          <div className="cd-actions">
            <button type="button" className="btn ghost" disabled={busy} onClick={onCancel}>Back</button>
            <button type="submit" className={`btn ${info.governed ? "danger" : ""}`} disabled={busy || !ready}>{busy ? "Saving…" : info.label}</button>
          </div>
        </form>
      </div>
    </div>
  );
}
