import React, { useEffect, useId, useRef, useState } from "react";
import { formatError } from "../errors.js";

// Confirmation for destructive actions. The dialog is a UX safeguard only: every
// destructive API enforces authentication, permission, tenant scope and audit on
// the server regardless of what this component does.
//
// Severity picks the wording and the friction:
//   routine    reversible and low risk - one explicit confirm
//   high       significant or hard to reverse - consequences listed, explicit confirm
//   permanent  cannot be undone - says so plainly, and `typedConfirm` can require
//              typing the target's name/code before the button enables
//
// `reversible` must only be true when the product really can undo the action.
// `undoHint` says how (for example "Use Activate on the user page").
export default function ConfirmDialog({
  title,
  target,
  severity = "high",
  reversible = false,
  undoHint = "",
  consequences = [],
  impact = null,
  typedConfirm = "",
  confirmLabel = "Confirm",
  busyLabel = "Working…",
  onConfirm,
  onCancel,
}) {
  const uid = useId();
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submitting = useRef(false);
  const dialogRef = useRef(null);
  const firstRef = useRef(null);

  const impactLoading = Boolean(impact?.loading);
  const blocked = Boolean(impact?.blocked);
  const needsTyping = Boolean(typedConfirm);
  const typedOk = !needsTyping || typed === typedConfirm;
  const canConfirm = typedOk && !busy && !impactLoading && !blocked && !impact?.error;

  useEffect(() => {
    firstRef.current?.focus();
  }, [impactLoading]);

  function onKeyDown(e) {
    if (e.key === "Escape" && !busy) {
      e.stopPropagation();
      onCancel();
      return;
    }
    if (e.key !== "Tab") return;
    const nodes = dialogRef.current?.querySelectorAll("button:not([disabled]), input:not([disabled])");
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

  async function confirm(e) {
    e.preventDefault();
    // The ref closes the gap between a click and React re-rendering the disabled button.
    if (submitting.current || !canConfirm) return;
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      await onConfirm();
    } catch (err) {
      setError(formatError(err, { method: "DELETE" }));
      submitting.current = false;
      setBusy(false);
    }
  }

  const tone = severity === "permanent" ? "permanent" : severity === "routine" ? "routine" : "high";

  return (
    <div className="cd-backdrop">
      <div
        ref={dialogRef}
        className={`cd-dialog cd-${tone}`}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={`${uid}-title`}
        aria-describedby={`${uid}-desc`}
        onKeyDown={onKeyDown}
      >
        <form onSubmit={confirm} noValidate>
          <h2 id={`${uid}-title`}>{title}</h2>
          <div id={`${uid}-desc`}>
            {target ? (
              <p className="cd-target">
                <strong>{target.name || target.code}</strong>
                {target.name && target.code ? <span className="mono"> · {target.code}</span> : null}
                {target.type ? <span className="muted"> ({target.type})</span> : null}
              </p>
            ) : null}

            <p className={reversible ? "cd-reversible" : "cd-irreversible"} role="note">
              {reversible
                ? `This can be reversed.${undoHint ? ` ${undoHint}` : ""}`
                : "This cannot be undone. There is no way to restore it afterwards."}
            </p>

            {consequences.length ? (
              <ul className="cd-list">
                {consequences.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            ) : null}

            {impactLoading ? <p className="muted" role="status">Checking what this affects…</p> : null}
            {impact?.error ? (
              <p className="error" role="alert">{impact.error}</p>
            ) : null}
            {impact?.lines?.length ? (
              <ul className="cd-list" aria-label="Affected items">
                {impact.lines.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            ) : null}
            {blocked ? (
              <p className="error" role="alert">
                This cannot be deleted right now: {impact.blockers.join("; ")}.
              </p>
            ) : null}
          </div>

          {needsTyping ? (
            <label className="field">
              <span>
                Type <strong className="mono">{typedConfirm}</strong> to confirm
              </span>
              <input
                ref={firstRef}
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                autoComplete="off"
                spellCheck={false}
                aria-invalid={typed.length > 0 && !typedOk ? "true" : undefined}
              />
            </label>
          ) : null}

          {error ? <div className="error" role="alert">{error}</div> : null}

          <div className="cd-actions">
            <button
              type="button"
              className="btn ghost"
              ref={needsTyping ? undefined : firstRef}
              onClick={onCancel}
              disabled={busy}
            >
              Cancel
            </button>
            <button type="submit" className={`btn ${reversible ? "secondary" : "danger"}`} disabled={!canConfirm}>
              {busy ? busyLabel : confirmLabel}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

// Plain-language lines for the impact numbers the server reports.
export function describeImpact(impact) {
  if (!impact) return [];
  const c = impact.counts || {};
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  if (impact.kind === "organization") {
    return [
      plural(c.children, "child organization", "child organizations"),
      plural(c.users, "user", "users"),
      plural(c.groups, "group", "groups"),
      plural(c.members, "member", "members"),
    ];
  }
  if (impact.kind === "group") {
    return [
      `${plural(c.members, "member", "members")} will lose access granted through this group`,
      plural(c.roles, "role assigned to the group", "roles assigned to the group"),
    ];
  }
  if (impact.kind === "role") {
    return [
      `${plural(c.user_assignments, "user", "users")} will lose this role`,
      `${plural(c.group_assignments, "group", "groups")} will lose this role`,
      plural(c.permissions, "permission in the role", "permissions in the role"),
    ];
  }
  return [];
}
