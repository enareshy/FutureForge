import React, { useEffect, useState } from "react";
import { Badge, Button, Page, RecordHeader } from "../ui/index.ts";
import { Link, useNavigate, useParams } from "react-router-dom";
import { iam } from "../api.js";
import DeleteConfirm from "../components/DeleteConfirm.jsx";
import ConfirmDialog from "../components/ConfirmDialog.jsx";

export default function RoleDetailPage() {
  const { id } = useParams();
  const nav = useNavigate();
  const [role, setRole] = useState(null);
  const [roles, setRoles] = useState([]);
  const [form, setForm] = useState({});
  const [error, setError] = useState("");
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [revoking, setRevoking] = useState(null);

  async function load() {
    const [r, all] = await Promise.all([iam.role(id), iam.roles("?pageSize=100")]);
    setRole(r);
    setRoles(all.items);
    setForm({ name: r.name, code: r.code, description: r.description, parent_id: r.parent_id || "" });
  }
  useEffect(() => { load().catch((e) => setError(e.message)); }, [id]);

  async function save(e) {
    e.preventDefault();
    setError("");
    try {
      await iam.updateRole(id, { ...form, parent_id: form.parent_id || null });
      await load();
    } catch (err) { setError(err.message); }
  }

  if (!role) return error ? <div className="error">{error}</div> : null;

  return (
    <Page>
      <nav aria-label="Breadcrumb" className="text-sm text-muted"><Link to="/roles" className="font-semibold">Roles</Link> / <span className="font-semibold text-foreground">{role.name}</span></nav>
      <RecordHeader title={role.name} meta={<span>{role.code}</span>} actions={<Button variant="danger" onClick={() => setConfirmingDelete(true)}>Delete…</Button>} />
      {error ? <div className="error">{error}</div> : null}
      {confirmingDelete ? (
        <DeleteConfirm
          kind="role"
          id={id}
          title="Delete this role?"
          typedConfirm={(impact) => impact.target.code}
          run={() => iam.deleteRole(id)}
          onDone={() => nav("/roles")}
          onCancel={() => setConfirmingDelete(false)}
        />
      ) : null}
      <div className="split">
        <form className="panel" onSubmit={save}>
          <h3>Edit role</h3>
          <label className="field"><span>Name</span><input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></label>
          <label className="field"><span>Code</span><input value={form.code} onChange={(e) => setForm({ ...form, code: e.target.value })} /></label>
          <label className="field"><span>Description</span><textarea value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></label>
          <label className="field">
            <span>Inherits from</span>
            <select value={form.parent_id} onChange={(e) => setForm({ ...form, parent_id: e.target.value })}>
              <option value="">None</option>
              {roles.filter((r) => String(r.id) !== String(id)).map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
            </select>
          </label>
          <button className="btn">Save</button>
        </form>
        <div>
          <div className="panel">
            <h3>Assignments</h3>
            <p className="sub">Users</p>
            {(role.assignments?.users || []).map((u) => (
              <div key={`${u.id}-${u.assignment_organization_id}`}><Link to={`/users/${u.id}`}>{u.username}</Link> <span className="mono">{u.assignment_organization_id ? `org ${u.assignment_organization_id}` : "global"}</span></div>
            ))}
            <p className="sub">Groups</p>
            {(role.assignments?.groups || []).map((g) => (
              <div key={`${g.id}-${g.assignment_organization_id}`}><Link to={`/groups/${g.id}`}>{g.name}</Link></div>
            ))}
          </div>
          <div className="panel">
            <h3>Permissions</h3>
            {(role.permissions || []).map((p) => (
              <div key={`${p.permission_id}-${p.organization_id}`} className="row" style={{ marginTop: 8 }}>
                <span>
                  <span className={`badge ${p.effect === "allow" ? "active" : "locked"}`}>{p.effect}</span>{" "}
                  {p.permission_code}{" "}
                  <span className="mono">{p.organization_id ? `org ${p.organization_id}` : "global"}</span>
                </span>
                <button
                  className="btn ghost"
                  type="button"
                  onClick={() => setRevoking(p)}
                >
                  Revoke
                </button>
              </div>
            ))}
            {(role.permissions || []).length === 0 ? <p className="mono">No direct grants. Fail-safe deny.</p> : null}
          </div>
        </div>
      </div>
      {revoking ? (
        <ConfirmDialog
          title="Revoke this permission?"
          target={{ name: revoking.permission_code, code: revoking.organization_id ? `org ${revoking.organization_id}` : "global", type: `permission of role ${role.name}` }}
          severity="high"
          reversible
          undoHint="Grant it to the role again."
          consequences={["Everyone with this role loses what this permission allows, immediately.", "Other grants to the role are not affected."]}
          confirmLabel="Revoke permission"
          busyLabel="Revoking…"
          onConfirm={async () => {
            await iam.revokeRolePermission(id, revoking.permission_id, revoking.organization_id);
            await load();
            setRevoking(null);
          }}
          onCancel={() => setRevoking(null)}
        />
      ) : null}
    </Page>
  );
}
