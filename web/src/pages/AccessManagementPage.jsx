import React, { useCallback, useEffect, useMemo, useState } from "react";
import { access, iam } from "../api.js";
import ErrorNotice from "../components/ErrorNotice.jsx";

// Access management for a customer's administrators.
//
//   * Direct grants: give or block one permission for one user, for the whole tenant or one department (and everything
//     below it), optionally until a date. Roles and groups are managed on their own pages; this is for the exceptions.
//   * Explain: why can (or can't) this user do this, with the grants, roles and shares that decided it.
//
// Sharing of an individual record is done on the record itself (for example a PDM item).

const ACTIONS = [
  { value: "read", label: "View" },
  { value: "update", label: "Modify" },
  { value: "delete", label: "Delete" },
  { value: "create", label: "Create" },
  { value: "execute", label: "Run / approve" },
];
const TABS = [
  { key: "grants", label: "Direct grants" },
  { key: "explain", label: "Explain access" },
];

const EMPTY_GRANT = { resource: "", action: "read", organizationId: "0", effect: "allow", validTo: "", reason: "" };

function useDirectory() {
  const [users, setUsers] = useState([]);
  const [orgs, setOrgs] = useState([]);
  const [resources, setResources] = useState([]);
  const [error, setError] = useState(null);
  useEffect(() => {
    let cancelled = false;
    Promise.all([iam.users("?pageSize=200"), iam.orgs("?pageSize=500"), iam.resources("?pageSize=1000")])
      .then(([u, o, r]) => {
        if (cancelled) return;
        setUsers(u.items || []);
        setOrgs(o.items || []);
        setResources((r.items || []).map((x) => x.code).sort());
      })
      .catch((err) => !cancelled && setError(err));
    return () => {
      cancelled = true;
    };
  }, []);
  return { users, orgs, resources, error };
}

function OrganizationSelect({ orgs, value, onChange, label = "Applies to" }) {
  return (
    <label className="field">
      <span>{label}</span>
      <select value={value} onChange={onChange}>
        <option value="0">The whole tenant</option>
        {orgs.map((org) => <option key={org.id} value={org.id}>{org.name} [{org.kind}] and everything below</option>)}
      </select>
    </label>
  );
}

function DirectGrants({ directory }) {
  const { users, orgs, resources } = directory;
  const [userId, setUserId] = useState("");
  const [grants, setGrants] = useState([]);
  const [form, setForm] = useState(EMPTY_GRANT);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const orgName = useMemo(() => new Map(orgs.map((o) => [Number(o.id), o.name])), [orgs]);

  const load = useCallback(async () => {
    if (!userId) {
      setGrants([]);
      return;
    }
    setError(null);
    try {
      setGrants((await access.userGrants(userId)).items || []);
    } catch (err) {
      setError(err);
    }
  }, [userId]);
  useEffect(() => {
    load();
  }, [load]);

  const set = (name) => (event) => setForm((current) => ({ ...current, [name]: event.target.value }));

  async function add() {
    setBusy(true);
    setError(null);
    try {
      await access.createUserGrant({
        userId: Number(userId),
        resource: form.resource.trim(),
        action: form.action,
        organizationId: Number(form.organizationId),
        effect: form.effect,
        validTo: form.validTo ? new Date(form.validTo).toISOString() : undefined,
        reason: form.reason,
      });
      setForm(EMPTY_GRANT);
      await load();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  async function revoke(grant) {
    setBusy(true);
    setError(null);
    try {
      await access.deleteUserGrant(grant.id);
      await load();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="panel">
      <h3>Direct grants for one user</h3>
      <p className="subtle">
        Use these for exceptions. A block always wins over anything a role or group gives. You can only grant what you hold yourself,
        inside the part of the organization you administer.
      </p>
      {error ? <ErrorNotice error={error} onRetry={load} compact /> : null}
      <label className="field"><span>User</span>
        <select value={userId} onChange={(e) => setUserId(e.target.value)}>
          <option value="">Select a user…</option>
          {users.map((u) => <option key={u.id} value={u.id}>{u.display_name} ({u.username})</option>)}
        </select>
      </label>

      {userId ? (
        <>
          <table className="table">
            <thead><tr><th>Permission</th><th>Applies to</th><th>Effect</th><th>Until</th><th>Reason</th><th></th></tr></thead>
            <tbody>
              {grants.length === 0 ? (
                <tr><td colSpan={6} className="subtle">No direct grants. This user only has what their roles and groups give.</td></tr>
              ) : (
                grants.map((g) => (
                  <tr key={g.id}>
                    <td className="mono">{g.resource}:{g.action}</td>
                    <td>{Number(g.organization_id) === 0 ? "The whole tenant" : `${orgName.get(Number(g.organization_id)) || `#${g.organization_id}`} and below`}</td>
                    <td><span className={`badge ${g.effect === "deny" ? "danger" : "ok"}`}>{g.effect === "deny" ? "blocked" : "allowed"}</span></td>
                    <td className="subtle">{g.valid_to || "no end"}</td>
                    <td className="subtle">{g.reason || "-"}</td>
                    <td><button className="btn ghost" disabled={busy} onClick={() => revoke(g)}>Revoke</button></td>
                  </tr>
                ))
              )}
            </tbody>
          </table>

          <h4>Add a grant</h4>
          <div className="grid">
            <label className="field grow"><span>Permission area</span>
              <input list="access-resources" value={form.resource} onChange={set("resource")} placeholder="iam.pdm.items" />
              <datalist id="access-resources">{resources.map((code) => <option key={code} value={code} />)}</datalist>
            </label>
            <label className="field"><span>Action</span>
              <select value={form.action} onChange={set("action")}>{ACTIONS.map((a) => <option key={a.value} value={a.value}>{a.label}</option>)}</select>
            </label>
            <OrganizationSelect orgs={orgs} value={form.organizationId} onChange={set("organizationId")} />
            <label className="field"><span>Effect</span>
              <select value={form.effect} onChange={set("effect")}><option value="allow">Allow</option><option value="deny">Block</option></select>
            </label>
            <label className="field"><span>Until (optional)</span><input type="datetime-local" value={form.validTo} onChange={set("validTo")} /></label>
          </div>
          <label className="field"><span>Reason (kept in the audit trail)</span><input value={form.reason} onChange={set("reason")} /></label>
          <button className="btn secondary" disabled={busy || !form.resource.trim()} onClick={add}>
            {form.effect === "deny" ? "Block" : "Grant"}
          </button>
        </>
      ) : null}
    </div>
  );
}

function Explain({ directory }) {
  const { users, orgs, resources } = directory;
  const [form, setForm] = useState({ userId: "", resource: "iam.pdm.items", action: "read", objectType: "", objectId: "" });
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const orgName = useMemo(() => new Map(orgs.map((o) => [Number(o.id), o.name])), [orgs]);
  const names = (ids) => (ids.length ? ids.map((id) => orgName.get(Number(id)) || `#${id}`).join(", ") : "none");
  const set = (name) => (event) => setForm((current) => ({ ...current, [name]: event.target.value }));

  async function run() {
    setBusy(true);
    setError(null);
    try {
      setResult(await access.explain({ ...form, objectType: form.objectId ? form.objectType || "pdm_item" : "" }));
    } catch (err) {
      setResult(null);
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="panel">
      <h3>Why can this user do this?</h3>
      {error ? <ErrorNotice error={error} compact /> : null}
      <div className="grid">
        <label className="field"><span>User</span>
          <select value={form.userId} onChange={set("userId")}>
            <option value="">Select a user…</option>
            {users.map((u) => <option key={u.id} value={u.id}>{u.display_name} ({u.username})</option>)}
          </select>
        </label>
        <label className="field grow"><span>Permission area</span>
          <input list="explain-resources" value={form.resource} onChange={set("resource")} />
          <datalist id="explain-resources">{resources.map((code) => <option key={code} value={code} />)}</datalist>
        </label>
        <label className="field"><span>Action</span>
          <select value={form.action} onChange={set("action")}>{ACTIONS.map((a) => <option key={a.value} value={a.value}>{a.label}</option>)}</select>
        </label>
        <label className="field"><span>Record id (optional)</span><input value={form.objectId} onChange={set("objectId")} placeholder="a PDM item id" /></label>
      </div>
      <button className="btn secondary" disabled={busy || !form.userId || !form.resource} onClick={run}>Explain</button>

      {result ? (
        <div role="region" aria-label="Explanation">
          {result.decision ? (
            <p>
              <span className={`badge ${result.decision.allowed ? "ok" : "danger"}`}>{result.decision.allowed ? "Allowed" : "Not allowed"}</span>{" "}
              <span className="subtle">
                {{ scope: "by their department scope", share: "because the record is shared with them", "scope-deny": "a block applies to this department", "share-deny": "the record is blocked for them", none: "nothing gives them access" }[result.decision.via] || result.decision.via}
              </span>
            </p>
          ) : null}
          <p>
            <strong>Reaches:</strong> {result.scope.allow_everywhere ? "everything in the tenant" : names(result.scope.allow_organizations)}
            {result.scope.deny_everywhere || result.scope.deny_organizations.length ? (
              <> · <strong>Blocked:</strong> {result.scope.deny_everywhere ? "everything" : names(result.scope.deny_organizations)}</>
            ) : null}
          </p>
          {result.record ? <p className="subtle">The record belongs to: {result.record.owner_organization_id ? names([result.record.owner_organization_id]) : "no department"}.</p> : null}
          <table className="table">
            <thead><tr><th>Given by</th><th>Permission</th><th>Effect</th><th>Granted at</th><th>Held at</th></tr></thead>
            <tbody>
              {result.matches.length === 0 ? (
                <tr><td colSpan={5} className="subtle">No role, group or direct grant gives this permission.</td></tr>
              ) : (
                result.matches.map((m, index) => (
                  <tr key={index}>
                    <td>{m.source === "user" ? "A direct grant" : `Role ${m.role}`}</td>
                    <td className="mono">{m.permission}</td>
                    <td><span className={`badge ${m.effect === "deny" ? "danger" : "ok"}`}>{m.effect}</span></td>
                    <td>{Number(m.grant_organization_id) ? names([m.grant_organization_id]) : "whole tenant"}</td>
                    <td>{m.assignment_organization_id === null ? "-" : Number(m.assignment_organization_id) ? names([m.assignment_organization_id]) : "whole tenant"}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
          {result.shares?.length ? (
            <>
              <h4>Shares that apply to this user</h4>
              <ul>{result.shares.map((s) => <li key={s.id}>{s.effect === "deny" ? "Blocked" : "Shared"} via {s.subject_type} {s.subject_name || `#${s.subject_id}`}</li>)}</ul>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export default function AccessManagementPage() {
  const [tab, setTab] = useState("grants");
  const directory = useDirectory();
  return (
    <div className="page">
      <h1 className="m-0 mb-4 text-2xl font-semibold">Access management</h1>
      <p className="subtle">
        Who can see, change and delete what. Department access comes from roles held in a department and reaches everything below it;
        use direct grants and record sharing for the exceptions.
      </p>
      {directory.error ? <ErrorNotice error={directory.error} compact /> : null}
      <div className="tabs" role="tablist">
        {TABS.map((t) => (
          <button key={t.key} role="tab" aria-selected={tab === t.key} className={`btn ${tab === t.key ? "" : "ghost"}`} onClick={() => setTab(t.key)}>{t.label}</button>
        ))}
      </div>
      {tab === "grants" ? <DirectGrants directory={directory} /> : <Explain directory={directory} />}
    </div>
  );
}
