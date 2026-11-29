import React from "react";

// Submit (and optional cancel) controls. While `submitting` the submit button is disabled
// and relabelled, so a second click cannot send the request twice.
export default function FormActions({
  submitLabel = "Save",
  busyLabel = "Saving…",
  submitting = false,
  disabled = false,
  onCancel,
  cancelLabel = "Cancel",
  className = "",
  children,
}) {
  return (
    <div className={`form-actions${className ? ` ${className}` : ""}`}>
      <button type="submit" className="btn" disabled={submitting || disabled} aria-busy={submitting || undefined}>
        {submitting ? busyLabel : submitLabel}
      </button>
      {onCancel ? (
        <button type="button" className="btn ghost" onClick={onCancel} disabled={submitting}>
          {cancelLabel}
        </button>
      ) : null}
      {children}
    </div>
  );
}
