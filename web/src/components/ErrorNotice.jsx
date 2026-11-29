import React, { useState } from "react";
import { INSUFFICIENT_EVIDENCE, normalizeError } from "../errors.js";

// A persistent, in-page description of a failure.
//
//   <ErrorNotice error={err} onRetry={reload} />
//
// It says what happened, whether anything was saved, what to do next and (when
// the server gave one) the reference to quote to support. "Try again" is only
// offered when the caller supplies `onRetry` AND the failure is a transient
// failure of a read-only request - the notice never invites repeating a write
// that may already have gone through.
export default function ErrorNotice({ error, ctx, onRetry, onDismiss, compact = false }) {
  const [copied, setCopied] = useState(false);
  if (!error) return null;
  const n = normalizeError(error, ctx);
  if (n.kind === "cancelled") return null;

  const role = n.severity === "error" ? "alert" : "status";
  const saved =
    n.outcome === "not_saved"
      ? "Nothing was saved."
      : n.outcome === "unknown"
        ? "We can't confirm whether your change was saved."
        : "";

  async function copy() {
    try {
      await navigator.clipboard.writeText(n.requestId);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  return (
    <div className={`error-notice error-notice-${n.severity}`} role={role}>
      <div className="error-notice-main">
        <strong>{n.title}</strong>
        <p>{n.message}</p>
        {n.action && !compact ? <p>{n.action}</p> : null}
        {saved ? <p className="error-notice-saved">{saved}</p> : null}
        {n.contactAdmin && !compact ? <p className="muted">An administrator may need to fix this.</p> : null}
        {n.requestId ? (
          <p className="error-notice-ref">
            Reference: <span className="mono">{n.requestId}</span>{" "}
            <button type="button" className="btn ghost" onClick={copy}>
              {copied ? "Copied" : "Copy reference"}
            </button>
          </p>
        ) : null}
        {n.technical && !compact ? (
          <details>
            <summary>Technical details</summary>
            <pre className="mono">{n.technical}</pre>
          </details>
        ) : null}
      </div>
      <div className="error-notice-actions">
        {onRetry && n.retryable ? (
          <button type="button" className="btn secondary" onClick={onRetry}>
            Try again
          </button>
        ) : null}
        {onDismiss ? (
          <button type="button" className="btn ghost" onClick={onDismiss}>
            Dismiss
          </button>
        ) : null}
      </div>
    </div>
  );
}

// An AI answer with nothing to ground it on. Deliberately not styled or announced as
// an error: the system worked, the evidence just isn't there.
export function InsufficientEvidenceNotice({ confidence }) {
  return (
    <div className="evidence-notice" role="note">
      <strong>{INSUFFICIENT_EVIDENCE.title}</strong>
      <p>{INSUFFICIENT_EVIDENCE.message}</p>
      <p>{INSUFFICIENT_EVIDENCE.action}</p>
      {typeof confidence === "number" && Number.isFinite(confidence) ? (
        <p className="muted">
          Closest match found: {confidence.toFixed(2)}. This shows how near the best passage was to your question; it is not a probability.
        </p>
      ) : null}
    </div>
  );
}

// Inline message tied to one form control. Pair with aria-describedby on the input.
export function FieldError({ id, message }) {
  if (!message) return null;
  return (
    <span id={id} className="field-error" role="alert">
      {message}
    </span>
  );
}
