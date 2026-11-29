import React, { useCallback, useEffect, useState } from "react";
import { iam, workflow } from "../api.js";
import ConfirmDialog from "../components/ConfirmDialog.jsx";
import { DataState } from "../components/states/States.jsx";
import { Form, FormActions, FormField, useFormSubmit } from "../components/forms/index.js";
import { useFeedback } from "../feedback/FeedbackProvider.jsx";
import { delegationStatus } from "./model.js";

// Who may decide on whose behalf. Shows the delegations the workflow API returns - either those you
// created ("by me") or those made to you ("to me") - and lets you create or revoke your own.
//
// This is a view over the existing workflow-delegations API; the server decides what may be created or
// revoked and records the audit trail. Revoke is offered only on active delegations you created. Choosing
// a delegate needs the user directory: if the account cannot read it, creating is switched off with an
// explanation rather than asking people to type internal ids.
const VIEWS = [
  { key: "from", label: "Delegated by me" },
  { key: "to", label: "Delegated to me" },
];

export default function DelegationsPane({ me }) {
  const feedback = useFeedback();
  const [view, setView] = useState("from");
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  const [users, setUsers] = useState({ status: "loading", items: [] });
  const [form, setForm] = useState({ to_user_id: "", ends_at: "", reason: "" });
  const [revoking, setRevoking] = useState(null);
  const [revokeBusy, setRevokeBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await workflow.delegations(`?direction=${view}&pageSize=100`);
      setRows(res.items || []);
    } catch (err) {
      setLoadError(err);
    } finally {
      setLoading(false);
    }
  }, [view]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    let live = true;
    iam
      .users("?status=active&pageSize=100")
      .then((res) => live && setUsers({ status: "ready", items: (res.items || []).filter((u) => u.id !== me?.id) }))
      .catch(() => live && setUsers({ status: "unavailable", items: [] }));
    return () => {
      live = false;
    };
  }, [me?.id]);

  const f = useFormSubmit({
    validate: () => ({ to_user_id: form.to_user_id ? "" : "Choose who should act for you." }),
    onSubmit: async () => {
      const body = { to_user_id: Number(form.to_user_id), reason: form.reason.trim() };
      if (form.ends_at) body.ends_at = `${form.ends_at} 23:59:59`;
      await workflow.createDelegation(body);
      feedback.success("Delegation created.", { title: "Created" });
      setForm({ to_user_id: "", ends_at: "", reason: "" });
      setView("from");
      await load();
    },
  });

  async function revoke(row) {
    // A refusal is thrown to the dialog, which shows the server's explanation and keeps the dialog open.
    await workflow.revokeDelegation(row.id);
    feedback.success(`Delegation to ${row.to_username || "the delegate"} ended.`, { title: "Revoked" });
    await load();
  }

  return (
    <>
      <div className="panel">
        <div className="panel-head">
          <h3>Delegations</h3>
          <div className="tabs" role="group" aria-label="Which delegations">
            {VIEWS.map((v) => (
              <button key={v.key} type="button" className={`tab ${view === v.key ? "active" : ""}`} aria-pressed={view === v.key} onClick={() => setView(v.key)}>
                {v.label}
              </button>
            ))}
          </div>
        </div>
        <p className="muted">
          While a delegation is active, the delegate can see and decide the approvals assigned to you, except ones you started yourself.
          The approval service makes the final call and explains any refusal. Decisions are recorded under the delegate&apos;s own name,
          and you are told when a delegate decides for you.
        </p>
        <DataState
          loading={loading}
          error={loadError}
          onRetry={load}
          hasData={rows.length > 0}
          noun="delegations"
          emptyTitle={view === "from" ? "You haven't delegated your approvals" : "Nobody has delegated to you"}
          emptyMessage={view === "from" ? "Create a delegation below if someone should cover for you." : "Delegations made to you will be listed here."}
        >
          <table>
            <thead>
              <tr>
                <th>From</th>
                <th>To</th>
                <th>Starts</th>
                <th>Ends</th>
                <th>Reason</th>
                <th>Status</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const status = delegationStatus(r);
                return (
                  <tr key={r.id}>
                    <td>{r.from_username || "—"}</td>
                    <td>{r.to_username || "—"}</td>
                    <td className="mono">{r.starts_at || "—"}</td>
                    <td className="mono">{r.ends_at || "No end date"}</td>
                    <td>{r.reason || "—"}</td>
                    <td><span className={`badge ${status.tone}`}>{status.label}</span></td>
                    <td>
                      {r.status === "active" && r.from_user_id === me?.id ? (
                        <button type="button" className="btn ghost" onClick={() => setRevoking(r)}>Revoke</button>
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </DataState>
      </div>

      <div className="panel">
        <Form
          onSubmit={f.handleSubmit}
          submitting={f.submitting}
          fieldErrors={f.fieldErrors}
          formError={f.formError}
          focusSignal={f.focusSignal}
          labels={{ to_user_id: "Delegate" }}
        >
          <h3>Delegate my approvals</h3>
          {users.status === "unavailable" ? (
            <p className="muted">
              Your account can't look up other users, so a delegation can't be created here. Ask an administrator to set one up for you.
            </p>
          ) : null}
          <FormField name="to_user_id" label="Delegate" required error={f.fieldErrors.to_user_id} hint="Who should be able to decide approvals assigned to you.">
            <select
              value={form.to_user_id}
              disabled={users.status !== "ready"}
              onChange={(e) => {
                setForm({ ...form, to_user_id: e.target.value });
                f.clearFieldError("to_user_id");
              }}
            >
              <option value="">{users.status === "loading" ? "Loading people…" : "Choose a person"}</option>
              {users.items.map((u) => (
                <option key={u.id} value={u.id}>{u.display_name || u.username} ({u.username})</option>
              ))}
            </select>
          </FormField>
          <FormField name="ends_at" label="Until" optionalLabel hint="Leave empty to keep it until you revoke it.">
            <input type="date" value={form.ends_at} onChange={(e) => setForm({ ...form, ends_at: e.target.value })} />
          </FormField>
          <FormField name="reason" label="Reason" optionalLabel>
            <input value={form.reason} maxLength={200} onChange={(e) => setForm({ ...form, reason: e.target.value })} />
          </FormField>
          <FormActions submitLabel="Create delegation" busyLabel="Creating…" submitting={f.submitting} disabled={users.status !== "ready"} />
        </Form>
      </div>

      {revoking ? (
        <ConfirmDialog
          title="End this delegation?"
          target={{ name: `Delegation to ${revoking.to_username || "the delegate"}`, code: `#${revoking.id}`, type: "delegation" }}
          severity="high"
          reversible
          undoHint="Create a new delegation to restore it."
          consequences={["They will no longer be shown the approvals assigned to you.", "Decisions they already made stay on record."]}
          confirmLabel="End delegation"
          busyLabel="Ending…"
          onConfirm={async () => {
            if (revokeBusy) return;
            setRevokeBusy(true);
            try {
              await revoke(revoking);
              setRevoking(null);
            } finally {
              setRevokeBusy(false);
            }
          }}
          onCancel={() => setRevoking(null)}
        />
      ) : null}
    </>
  );
}
