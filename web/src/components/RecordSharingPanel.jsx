import React, { useCallback, useEffect, useState } from "react";
import { access } from "../api.js";
import ErrorNotice from "./ErrorNotice.jsx";
import useSubjectOptions, { SUBJECT_TYPES } from "./useSubjectOptions.js";

// Who can see and change ONE record, beyond what its department and roles already give them.
//
// Sharing adds access for a user, group, role or department (optionally with everything below it); a "block" entry
// removes access and always wins. Both can be time-limited. Everyone with the record's department scope keeps their
// access regardless of shares, so this panel only ever adds or removes exceptions.

const EMPTY = {
  subjectType: "user",
  subjectId: "",
  effect: "allow",
  canView: true,
  canModify: false,
  canDelete: false,
  includeDescendants: true,
  validTo: "",
  reason: "",
};

function levelsOf(share) {
  const levels = [];
  if (share.can_view) levels.push("view");
  if (share.can_modify) levels.push("modify");
  if (share.can_delete) levels.push("delete");
  return levels.join(", ") || "-";
}

export default function RecordSharingPanel({ objectType, objectId, label = "this record" }) {
  const [shares, setShares] = useState([]);
  const [form, setForm] = useState(EMPTY);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const { options, loading: optionsLoading } = useSubjectOptions(form.subjectType);

  const load = useCallback(async () => {
    setError(null);
    setBlocked(false);
    try {
      const result = await access.shares(objectType, objectId);
      setShares(result.items || []);
    } catch (err) {
      setShares([]);
      // Not allowed to manage access for this record: say so quietly instead of showing an error banner.
      if (err?.status === 403 || err?.status === 404) setBlocked(true);
      else setError(err);
    }
  }, [objectType, objectId]);

  useEffect(() => {
    setForm(EMPTY);
    load();
  }, [load]);

  const set = (name) => (event) => {
    const value = event.target.type === "checkbox" ? event.target.checked : event.target.value;
    setForm((current) => ({ ...current, [name]: value, ...(name === "subjectType" ? { subjectId: "" } : {}) }));
  };

  async function add() {
    setBusy(true);
    setError(null);
    try {
      await access.createShare({
        objectType,
        objectId,
        subjectType: form.subjectType,
        subjectId: Number(form.subjectId),
        effect: form.effect,
        canView: form.canView,
        canModify: form.canModify,
        canDelete: form.canDelete,
        includeDescendants: form.includeDescendants,
        validTo: form.validTo ? new Date(form.validTo).toISOString() : undefined,
        reason: form.reason,
      });
      setForm(EMPTY);
      await load();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  async function revoke(share) {
    setBusy(true);
    setError(null);
    try {
      await access.deleteShare(share.id);
      await load();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  if (blocked) {
    return (
      <section className="panel" aria-label="Sharing">
        <h4>Sharing</h4>
        <p className="subtle">You do not have permission to manage who can access {label}.</p>
      </section>
    );
  }

  const none = !form.canView && !form.canModify && !form.canDelete;
  return (
    <section className="panel" aria-label="Sharing">
      <h4>Sharing</h4>
      <p className="subtle">
        Give someone access to {label} beyond their own department, or block someone who would otherwise see it. A block always wins.
      </p>
      {error ? <ErrorNotice error={error} onRetry={load} compact /> : null}

      <table className="table">
        <thead><tr><th>Who</th><th>Access</th><th>Effect</th><th>Until</th><th></th></tr></thead>
        <tbody>
          {shares.length === 0 ? (
            <tr><td colSpan={5} className="subtle">Not shared with anyone beyond its own department.</td></tr>
          ) : (
            shares.map((share) => (
              <tr key={share.id}>
                <td>
                  {share.subject_name || `#${share.subject_id}`} <span className="subtle">({share.subject_type}
                  {share.subject_type === "organization" ? (Number(share.include_descendants) ? ", with sub-departments" : ", this level only") : ""})</span>
                </td>
                <td>{levelsOf(share)}</td>
                <td><span className={`badge ${share.effect === "deny" ? "danger" : "ok"}`}>{share.effect === "deny" ? "blocked" : "allowed"}</span></td>
                <td className="subtle">{share.valid_to || "no end"}</td>
                <td><button className="btn ghost" disabled={busy} onClick={() => revoke(share)}>Revoke</button></td>
              </tr>
            ))
          )}
        </tbody>
      </table>

      <div className="grid">
        <label className="field"><span>Share with</span>
          <select value={form.subjectType} onChange={set("subjectType")}>
            {SUBJECT_TYPES.map((type) => <option key={type.value} value={type.value}>{type.label}</option>)}
          </select>
        </label>
        <label className="field grow"><span>Choose</span>
          <select value={form.subjectId} onChange={set("subjectId")} disabled={optionsLoading}>
            <option value="">{optionsLoading ? "Loading…" : "Select…"}</option>
            {options.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
          </select>
        </label>
        <label className="field"><span>Effect</span>
          <select value={form.effect} onChange={set("effect")}>
            <option value="allow">Give access</option>
            <option value="deny">Block access</option>
          </select>
        </label>
        <label className="field"><span>Until (optional)</span><input type="datetime-local" value={form.validTo} onChange={set("validTo")} /></label>
      </div>
      <div className="stack-row" role="group" aria-label="Access level">
        <label><input type="checkbox" checked={form.canView} onChange={set("canView")} /> View</label>
        <label><input type="checkbox" checked={form.canModify} onChange={set("canModify")} /> Modify</label>
        <label><input type="checkbox" checked={form.canDelete} onChange={set("canDelete")} /> Delete</label>
        {form.subjectType === "organization" ? (
          <label><input type="checkbox" checked={form.includeDescendants} onChange={set("includeDescendants")} /> Include sub-departments</label>
        ) : null}
      </div>
      <label className="field"><span>Reason (kept in the audit trail)</span><input value={form.reason} onChange={set("reason")} /></label>
      <button className="btn secondary" disabled={busy || !form.subjectId || none} onClick={add}>
        {form.effect === "deny" ? "Block" : "Share"}
      </button>
    </section>
  );
}
