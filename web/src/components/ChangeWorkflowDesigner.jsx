import React, { useCallback, useEffect, useState } from "react";
import { change } from "../api.js";

// Where a customer's administrator defines its own change workflows: the statuses (each with a kind, which is what the product's rules
// attach to) and the steps between them, including skips and who must approve them. Saving keeps a draft and lists every problem;
// publishing makes it the workflow new records start on. Records already in flight keep the version they started on.
const KINDS = [["request", "Change request"], ["order", "Change order"], ["notice", "Change notice"]];
const STATUS_KINDS = ["start", "working", "decision", "approved", "released", "closed-negative", "done"];
const KIND_HELP = {
  start: "where a record is created (exactly one)",
  working: "being prepared or reviewed",
  decision: "waiting for a board or approver",
  approved: "accepted; a request here can be promoted, an order released",
  released: "orders only: entering it creates effectivity and the baseline",
  "closed-negative": "rejected, withdrawn or cancelled",
  done: "final and positive (promoted, acknowledged)",
};
const GUARDS = [["update", "Edit rights"], ["execute", "Execute rights"], ["board", "Change Board"]];

const list = (text) => String(text || "").split(",").map((v) => v.trim()).filter(Boolean);

function toEditable(wf) {
  return {
    name: wf.name,
    statuses: wf.statuses.map((s) => ({ code: s.code, label: s.label, kind: s.kind })),
    steps: wf.steps.map((t) => ({ code: t.code, label: t.label, verb: t.verb || "", from: t.from_status ?? t.from, to: t.to_status ?? t.to, guard: t.guard, roles: (t.roles || []).join(", "), approval_roles: (t.approval_roles || []).join(", "), requires_reason: !!t.requires_reason, is_skip: !!t.is_skip, skips: (t.skips || []).join(", ") })),
  };
}

function toPayload(edit) {
  return {
    name: edit.name,
    statuses: edit.statuses,
    steps: edit.steps.map((t) => ({ ...t, roles: list(t.roles), approval_roles: list(t.approval_roles), skips: list(t.skips) })),
  };
}

// `kinds` and `client` let another module reuse the designer for its own records (procurement does, for requisitions).
export default function ChangeWorkflowDesigner({ onPublished, kinds = KINDS, client = change, title = "Change workflows", intro = null }) {
  const [kind, setKind] = useState(kinds[0][0]);
  const [data, setData] = useState(null);
  const [edit, setEdit] = useState(null);
  const [problems, setProblems] = useState([]);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setError("");
    setProblems([]);
    try {
      const result = await client.workflow(kind);
      setData(result);
      setEdit(toEditable(result.draft || result.published));
    } catch (err) {
      setError(err.message);
    }
  }, [kind]);

  useEffect(() => {
    load();
  }, [load]);

  if (!edit) return error ? <p className="error" role="alert">{error}</p> : null;

  const patchStatus = (i, patch) => setEdit((e) => ({ ...e, statuses: e.statuses.map((s, n) => (n === i ? { ...s, ...patch } : s)) }));
  const patchStep = (i, patch) => setEdit((e) => ({ ...e, steps: e.steps.map((t, n) => (n === i ? { ...t, ...patch } : t)) }));
  const codes = edit.statuses.map((s) => s.code).filter(Boolean);

  async function run(action) {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await action();
    } catch (err) {
      setError(err.message);
      if (err.details?.problems) setProblems(err.details.problems);
    } finally {
      setBusy(false);
    }
  }

  const save = () =>
    run(async () => {
      const result = await client.saveWorkflow(kind, toPayload(edit));
      setProblems(result.problems || []);
      setMessage(result.problems?.length ? "Draft saved, but it cannot be published yet." : "Draft saved. It can be published.");
    });

  const publish = () =>
    run(async () => {
      const saved = await client.saveWorkflow(kind, toPayload(edit));
      setProblems(saved.problems || []);
      if (saved.problems?.length) {
        setMessage("Fix the problems below before publishing.");
        return;
      }
      const published = await client.publishWorkflow(kind);
      setMessage(`Version ${published.version} is published. New records start on it; records already in flight keep their version.`);
      await load();
      onPublished?.();
    });

  return (
    <div className="panel">
      <h3>{title}</h3>
      <p className="subtle">
        {intro || "Define your own statuses and steps. Every status has a kind; the product's rules (the requester cannot decide their own change, release creates effectivity and the baseline, a skip needs a reason and is recorded as skipped) attach to the kind, not to the name you choose."}
      </p>
      <label className="field">
        <span>Workflow for</span>
        <select value={kind} onChange={(e) => setKind(e.target.value)}>{kinds.map(([k, label]) => <option key={k} value={k}>{label}</option>)}</select>
      </label>
      <p className="subtle">
        Published: version {data.published.version} ({data.published.name}){data.draft ? ` — you are editing a draft (version ${data.draft.version})` : ""}
      </p>
      {error ? <p className="error" role="alert">{error}</p> : null}
      {message ? <p className="notice">{message}</p> : null}
      {problems.length ? (
        <ul className="error" aria-label="Problems">{problems.map((p) => <li key={p}>{p}</li>)}</ul>
      ) : null}

      <label className="field"><span>Name</span><input value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} /></label>

      <h4>Statuses</h4>
      <table className="table">
        <thead><tr><th>Code</th><th>Label</th><th>Kind</th><th></th></tr></thead>
        <tbody>
          {edit.statuses.map((s, i) => (
            <tr key={i}>
              <td><input aria-label={`Status code ${i + 1}`} value={s.code} onChange={(e) => patchStatus(i, { code: e.target.value.toUpperCase() })} /></td>
              <td><input aria-label={`Status label ${i + 1}`} value={s.label} onChange={(e) => patchStatus(i, { label: e.target.value })} /></td>
              <td>
                <select aria-label={`Status kind ${i + 1}`} value={s.kind} onChange={(e) => patchStatus(i, { kind: e.target.value })} title={KIND_HELP[s.kind]}>
                  {STATUS_KINDS.map((k) => <option key={k} value={k}>{k}</option>)}
                </select>
              </td>
              <td><button className="btn ghost" onClick={() => setEdit({ ...edit, statuses: edit.statuses.filter((_, n) => n !== i) })}>Remove</button></td>
            </tr>
          ))}
        </tbody>
      </table>
      <button className="btn ghost" onClick={() => setEdit({ ...edit, statuses: [...edit.statuses, { code: "", label: "", kind: "working" }] })}>Add status</button>

      <h4>Steps</h4>
      <table className="table">
        <thead><tr><th>Code</th><th>Button label</th><th>From</th><th>To</th><th>Needs</th><th>Only roles</th><th>Reason</th><th>Skip</th><th>Skips (step codes)</th><th>Second person (roles)</th><th></th></tr></thead>
        <tbody>
          {edit.steps.map((t, i) => (
            <tr key={i}>
              <td><input aria-label={`Step code ${i + 1}`} value={t.code} onChange={(e) => patchStep(i, { code: e.target.value })} /></td>
              <td><input aria-label={`Step label ${i + 1}`} value={t.label} onChange={(e) => patchStep(i, { label: e.target.value })} /></td>
              <td><select aria-label={`Step from ${i + 1}`} value={t.from} onChange={(e) => patchStep(i, { from: e.target.value })}><option value="" />{codes.map((c) => <option key={c}>{c}</option>)}</select></td>
              <td><select aria-label={`Step to ${i + 1}`} value={t.to} onChange={(e) => patchStep(i, { to: e.target.value })}><option value="" />{codes.map((c) => <option key={c}>{c}</option>)}</select></td>
              <td><select aria-label={`Step permission ${i + 1}`} value={t.guard} onChange={(e) => patchStep(i, { guard: e.target.value })}>{GUARDS.map(([g, label]) => <option key={g} value={g}>{label}</option>)}</select></td>
              <td><input aria-label={`Step roles ${i + 1}`} value={t.roles} onChange={(e) => patchStep(i, { roles: e.target.value })} placeholder="any" /></td>
              <td><input type="checkbox" aria-label={`Step reason ${i + 1}`} checked={t.requires_reason || t.is_skip} disabled={t.is_skip} onChange={(e) => patchStep(i, { requires_reason: e.target.checked })} /></td>
              <td><input type="checkbox" aria-label={`Step skip ${i + 1}`} checked={t.is_skip} onChange={(e) => patchStep(i, { is_skip: e.target.checked })} /></td>
              <td><input aria-label={`Step skips ${i + 1}`} value={t.skips} disabled={!t.is_skip} onChange={(e) => patchStep(i, { skips: e.target.value })} /></td>
              <td><input aria-label={`Step approvers ${i + 1}`} value={t.approval_roles} onChange={(e) => patchStep(i, { approval_roles: e.target.value })} placeholder="none" /></td>
              <td><button className="btn ghost" onClick={() => setEdit({ ...edit, steps: edit.steps.filter((_, n) => n !== i) })}>Remove</button></td>
            </tr>
          ))}
        </tbody>
      </table>
      <button className="btn ghost" onClick={() => setEdit({ ...edit, steps: [...edit.steps, { code: "", label: "", verb: "", from: "", to: "", guard: "update", roles: "", approval_roles: "", requires_reason: false, is_skip: false, skips: "" }] })}>Add step</button>

      <div className="stack-row">
        <button className="btn ghost" disabled={busy} onClick={() => { setEdit(toEditable({ ...data.template, steps: data.template.steps.map((t) => ({ ...t, from_status: t.from, to_status: t.to })) })); setProblems([]); }}>Start from the shipped template</button>
        <button className="btn ghost" disabled={busy} onClick={save}>Save draft</button>
        <button className="btn" disabled={busy} onClick={publish}>Publish</button>
      </div>
    </div>
  );
}
