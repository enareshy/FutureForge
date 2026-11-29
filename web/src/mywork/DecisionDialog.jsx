import React, { useEffect, useId, useRef, useState } from "react";
import { formatError } from "../errors.js";
import { commentRule } from "./model.js";

// Confirms one action on one work item and collects the comment the owning API may
// require. It does not decide anything itself: `onSubmit(comment)` calls the original
// API, which re-checks permission, assignment, sequencing and comment rules. A
// failure from that API is shown here, with the dialog left open.
export default function DecisionDialog({ item, action, onSubmit, onCancel }) {
  const uid = useId();
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submitting = useRef(false);
  const dialogRef = useRef(null);
  const firstRef = useRef(null);

  const rule = commentRule(action);
  const missing = rule === "required" && !comment.trim();
  const negative = ["reject", "request_changes"].includes(action.id);

  useEffect(() => {
    firstRef.current?.focus();
  }, []);

  function onKeyDown(e) {
    if (e.key === "Escape" && !busy) {
      e.stopPropagation();
      onCancel();
      return;
    }
    if (e.key !== "Tab") return;
    const nodes = dialogRef.current?.querySelectorAll("button:not([disabled]), textarea:not([disabled])");
    if (!nodes?.length) return;
    const first = nodes[0];
    const last = nodes[nodes.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }

  async function submit(e) {
    e.preventDefault();
    if (submitting.current || busy) return;
    if (missing) {
      setError(`A comment is required to ${action.label.toLowerCase()}.`);
      return;
    }
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      await onSubmit(comment);
    } catch (err) {
      setError(formatError(err, { method: action.method }));
      submitting.current = false;
      setBusy(false);
    }
  }

  return (
    <div className="cd-backdrop">
      <div
        ref={dialogRef}
        className={`cd-dialog ${negative ? "cd-high" : "cd-routine"}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${uid}-title`}
        aria-describedby={`${uid}-desc`}
        onKeyDown={onKeyDown}
      >
        <form onSubmit={submit} noValidate>
          <h2 id={`${uid}-title`}>{action.label}?</h2>
          <div id={`${uid}-desc`}>
            <p className="cd-target">
              <strong>{item.title}</strong>
              <span className="muted"> · {item.source_label}</span>
            </p>
            {item.reference?.label ? <p className="muted">Record: {item.reference.label}</p> : null}
            <p className="muted">This is recorded against your name and cannot be edited afterwards.</p>
          </div>
          <label className="field">
            <span>
              Comment{" "}
              <em className={rule === "required" ? "onb-req" : "onb-opt"}>{rule === "required" ? "required" : "optional"}</em>
            </span>
            <textarea
              ref={firstRef}
              rows={3}
              value={comment}
              onChange={(e) => setComment(e.target.value)}
              aria-required={rule === "required" ? "true" : undefined}
              aria-invalid={error && missing ? "true" : undefined}
            />
          </label>
          {error ? (
            <div className="error" role="alert">
              {error}
            </div>
          ) : null}
          <div className="cd-actions">
            <button type="button" className="btn ghost" onClick={onCancel} disabled={busy}>
              Cancel
            </button>
            <button type="submit" className={`btn ${negative ? "danger" : ""}`} disabled={busy}>
              {busy ? "Working…" : action.label}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
