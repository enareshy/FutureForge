import React, { useEffect, useState } from "react";
import { Badge, Button, Page, RecordHeader } from "../ui/index.ts";
import { Link, useNavigate, useParams } from "react-router-dom";
import { iam } from "../api.js";
import DeleteConfirm from "../components/DeleteConfirm.jsx";
import ConfirmDialog from "../components/ConfirmDialog.jsx";
import CreatePanel from "../components/CreatePanel.jsx";

export default function OrganizationDetailPage() {
  const { id } = useParams();
  const nav = useNavigate();
  const [org, setOrg] = useState(null);
  const [all, setAll] = useState([]);
  const [users, setUsers] = useState([]);
  const [form, setForm] = useState({});
  const [child, setChild] = useState({ code: "", name: "", kind: "site" });
  const [memberId, setMemberId] = useState("");
  const [error, setError] = useState("");
  const [levels, setLevels] = useState([]);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [confirmingDeactivate, setConfirmingDeactivate] = useState(false);

  async function load() {
    const [detail, list, people, h] = await Promise.all([
      iam.organization(id),
      iam.orgs("?pageSize=100"),
      iam.users("?pageSize=100"),
      iam.hierarchy().catch(() => ({ levels: [] })),
    ]);
    setLevels(h.levels || []);
    setOrg(detail);
    setAll(list.items || []);
    setUsers(people.items || []);
    setForm({
      name: detail.name,
      code: detail.code,
      kind: detail.kind,
      description: detail.description || "",
      parent_id: detail.parent_id || "",
    });
  }

  useEffect(() => { load().catch((e) => setError(e.message)); }, [id]);

  async function act(fn) {
    setError("");
    try { await fn(); await load(); } catch (e) { setError(e.message); }
  }

  if (!org) return error ? <div className="error">{error}</div> : <p className="mono">Loading organization…</p>;
  const crumbs = (Array.isArray(org.path) ? org.path : [org]).slice(0, -1);

  return (
    <Page>
      <nav aria-label="Breadcrumb" className="text-sm text-muted">
        <Link to="/organizations" className="font-semibold">Organizations</Link>
        {crumbs.filter((c) => c.id !== org.id).map((c) => (
          <span key={c.id}> / <Link to={`/organizations/${c.id}`} className="font-semibold">{c.name}</Link></span>
        ))}
        {" / "}<span className="font-semibold text-foreground">{org.name}</span>
      </nav>
      <RecordHeader title={org.name} status={<Badge tone={org.status === "active" ? "good" : "neutral"}>{org.status}</Badge>} meta={<span>{org.code} · {org.kind}</span>} actions={
        <>
          {org.status === "active" ? <Button variant="secondary" onClick={() => setConfirmingDeactivate(true)}>Deactivate</Button> : <Button variant="secondary" onClick={() => act(() => iam.activateOrganization(id))}>Activate</Button>}
          <Button variant="danger" onClick={() => setConfirmingDelete(true)}>Delete…</Button>
        </>
      } />
      {error ? <div className="error">{error}</div> : null}
      {confirmingDeactivate ? (
        <ConfirmDialog
          title="Deactivate this organization?"
          target={{ name: org.name, code: org.code, type: org.kind }}
          severity="high"
          reversible
          undoHint="Use Activate on this page."
          consequences={["The organization is switched off; access that depends on it stops working while it is inactive.", "Nothing is deleted, and it can be activated again."]}
          confirmLabel="Deactivate"
          busyLabel="Deactivating…"
          onConfirm={async () => {
            await iam.deactivateOrganization(id);
            await load();
            setConfirmingDeactivate(false);
          }}
          onCancel={() => setConfirmingDeactivate(false)}
        />
      ) : null}
      {confirmingDelete ? (
        <DeleteConfirm
          kind="organization"
          id={id}
          title="Delete this organization?"
          typedConfirm={(impact) => impact.target.code}
          run={() => iam.deleteOrganization(id)}
          onDone={() => nav("/organizations")}
          onCancel={() => setConfirmingDelete(false)}
        />
      ) : null}
      <div className="split">
        <form className="panel" onSubmit={(e) => { e.preventDefault(); act(() => iam.updateOrganization(id, { ...form, parent_id: form.parent_id || null })); }}>
          <h3>Details and position</h3>
          <label className="field"><span>Name</span><input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></label>
          <label className="field"><span>Code</span><input value={form.code} onChange={(e) => setForm({ ...form, code: e.target.value })} /></label>
          <label className="field">
            <span>Level</span>
            <select value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value })}>
              {(levels.length ? levels : [{ code: form.kind, name: form.kind }]).map((k) => (
                <option key={k.code} value={k.code}>{k.name || k.code}</option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Parent (move)</span>
            <select value={form.parent_id} onChange={(e) => setForm({ ...form, parent_id: e.target.value })}>
              <option value="">None (root)</option>
              {all.filter((o) => String(o.id) !== String(id)).map((o) => (
                <option key={o.id} value={o.id}>{o.name} ({o.kind})</option>
              ))}
            </select>
          </label>
          <label className="field"><span>Description</span><textarea value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></label>
          <button className="btn">Save</button>
        </form>
        <div>
          <div className="panel">
            <h3>Children</h3>
            {(org.children || []).map((c) => (
              <div key={c.id}><Link to={`/organizations/${c.id}`}>{c.name}</Link> <span className="mono">{c.kind}</span></div>
            ))}
            {(org.children || []).length === 0 ? <p className="mono">None</p> : null}
          </div>
          <CreatePanel title="Add child">
            <form className="flex flex-col" onSubmit={(e) => { e.preventDefault(); act(async () => { await iam.createOrganization({ ...child, parent_id: Number(id) }); setChild({ code: "", name: "", kind: child.kind }); }); }}>
            <label className="field"><span>Name</span><input value={child.name} onChange={(e) => setChild({ ...child, name: e.target.value })} required /></label>
            <label className="field"><span>Code</span><input value={child.code} onChange={(e) => setChild({ ...child, code: e.target.value })} required /></label>
            <label className="field">
              <span>Level</span>
              <select value={child.kind} onChange={(e) => setChild({ ...child, kind: e.target.value })}>
                {(levels.length ? levels : [{ code: child.kind, name: child.kind }]).map((k) => (
                  <option key={k.code} value={k.code}>{k.name || k.code}</option>
                ))}
              </select>
            </label>
            <button className="btn secondary">Create child</button>
            </form>
          </CreatePanel>
          <div className="panel">
            <h3>Assigned people</h3>
            <div className="row">
              <select className="grow" value={memberId} onChange={(e) => setMemberId(e.target.value)}>
                <option value="">Assign user</option>
                {users.map((u) => <option key={u.id} value={u.id}>{u.display_name} ({u.username})</option>)}
              </select>
              <button className="btn secondary" onClick={() => memberId && act(() => iam.addOrgMember(id, { userId: Number(memberId) }))}>Add</button>
            </div>
            {(org.members || []).map((m) => (
              <div key={m.id} className="row" style={{ marginTop: 8 }}>
                <Link to={`/users/${m.id}`}>{m.display_name}</Link>
                <span className="mono">{m.is_primary ? "primary" : "site"}</span>
                <button className="btn ghost" onClick={() => act(() => iam.removeOrgMember(id, m.id))}>Remove</button>
              </div>
            ))}
            {!(org.members || []).length ? <p className="mono">None</p> : null}
          </div>
        </div>
      </div>
    </Page>
  );
}
