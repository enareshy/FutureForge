import React, { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { iam } from "../api.js";
import ConfirmDialog from "../components/ConfirmDialog.jsx";
import { useFeedback } from "../feedback/FeedbackProvider.jsx";
import { Badge, Breadcrumbs, Button, Page, RecordHeader, Section } from "../ui/index.ts";

export default function UserDetailPage() {
  const { id } = useParams();
  const [user, setUser] = useState(null);
  const [orgs, setOrgs] = useState([]);
  const [groups, setGroups] = useState([]);
  const [roles, setRoles] = useState([]);
  const [form, setForm] = useState({});
  const [password, setPassword] = useState("");
  const [groupId, setGroupId] = useState("");
  const [roleId, setRoleId] = useState("");
  const [orgScope, setOrgScope] = useState("0");
  const [siteOrgId, setSiteOrgId] = useState("");
  const [error, setError] = useState("");
  const [pendingStatus, setPendingStatus] = useState(null);
  const feedback = useFeedback();

  async function load() {
    const [u, o, g, r] = await Promise.all([iam.user(id), iam.orgs("?pageSize=100"), iam.groups("?pageSize=100"), iam.roles("?pageSize=100")]);
    setUser(u);
    setForm({ email: u.email, employee_id: u.employee_id, display_name: u.display_name, organization_id: u.organization_id || "" });
    setOrgs(o.items);
    setGroups(g.items);
    setRoles(r.items);
  }

  useEffect(() => { load().catch((e) => setError(e.message)); }, [id]);

  async function save(e) {
    e.preventDefault();
    setError("");
    try {
      await iam.updateUser(id, { ...form, organization_id: form.organization_id || null });
      await load();
    } catch (err) { setError(err.message); }
  }

  async function act(fn) {
    setError("");
    try { await fn(); await load(); } catch (err) { setError(err.message); }
  }

  if (!user) return error ? <div className="error">{error}</div> : null;
  const TONE = { active: "good", inactive: "neutral", locked: "alert" };

  return (
    <Page>
      <nav aria-label="Breadcrumb" className="text-sm text-muted"><Link to="/users" className="font-semibold">Users</Link> / <span className="font-semibold text-foreground">{user.display_name}</span></nav>
      <RecordHeader
        title={user.display_name}
        status={<Badge tone={TONE[user.status] || "neutral"}>{user.status}</Badge>}
        meta={<span>{user.username}{user.employee_id ? ` · ${user.employee_id}` : ""}{user.email ? ` · ${user.email}` : ""}</span>}
        actions={
          <>
            {user.status !== "active" ? <Button variant="secondary" onClick={() => act(() => iam.activate(id))}>Activate</Button> : null}
            {user.status === "locked" ? <Button variant="secondary" onClick={() => act(() => iam.unlock(id))}>Unlock</Button> : null}
            {user.status === "active" ? <Button variant="secondary" onClick={() => setPendingStatus("deactivate")}>Deactivate…</Button> : null}
            {user.status !== "locked" ? <Button variant="danger" onClick={() => setPendingStatus("lock")}>Lock…</Button> : null}
          </>
        }
      />
      {error ? <div className="error" role="alert">{error}</div> : null}
      {pendingStatus ? (
        <ConfirmDialog
          title={pendingStatus === "lock" ? "Lock this account?" : "Deactivate this account?"}
          target={{ name: user.display_name, code: user.username, type: "user" }}
          severity="routine"
          reversible
          undoHint={pendingStatus === "lock" ? "Use Unlock on this page." : "Use Activate on this page."}
          consequences={[
            "They will not be able to sign in while the account is " + (pendingStatus === "lock" ? "locked." : "inactive."),
            "Their data, roles and group memberships are kept.",
          ]}
          confirmLabel={pendingStatus === "lock" ? "Lock account" : "Deactivate account"}
          busyLabel="Working…"
          onConfirm={async () => {
            await (pendingStatus === "lock" ? iam.lock(id) : iam.deactivate(id));
            feedback.success(
              pendingStatus === "lock" ? "The account is locked." : "The account is deactivated.",
              { title: "Done" }
            );
            setPendingStatus(null);
            await load();
          }}
          onCancel={() => setPendingStatus(null)}
        />
      ) : null}
      <div className="grid items-start gap-5 lg:grid-cols-[1fr_1fr]">
        <form className="panel" onSubmit={save}>
          <h3>Profile</h3>
          <label className="field"><span>Email</span><input value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} /></label>
          <label className="field"><span>Employee ID</span><input value={form.employee_id} onChange={(e) => setForm({ ...form, employee_id: e.target.value })} /></label>
          <label className="field"><span>Display name</span><input value={form.display_name} onChange={(e) => setForm({ ...form, display_name: e.target.value })} /></label>
          <label className="field">
            <span>Home organization</span>
            <select value={form.organization_id} onChange={(e) => setForm({ ...form, organization_id: e.target.value })}>
              <option value="">None</option>
              {orgs.map((o) => <option key={o.id} value={o.id}>{o.name} ({o.kind})</option>)}
            </select>
          </label>
          <button className="btn">Save profile</button>
          <h3 className="mt-6">Sign-in</h3>
          <label className="field"><span>New password</span><input type="password" value={password} onChange={(e) => setPassword(e.target.value)} /></label>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="btn secondary" onClick={() => act(async () => { await iam.resetPassword(id, password); setPassword(""); })}>Reset</button>
            <button type="button" className="btn ghost" onClick={() => act(() => iam.adminResetMfa(id))}>Reset MFA</button>
          </div>
        </form>
        <div>
          <div className="panel">
            <h3>Sites &amp; organizations</h3>
            <div className="row">
              <select className="grow" aria-label="Site or organization to add" value={siteOrgId} onChange={(e) => setSiteOrgId(e.target.value)}>
                <option value="">Assign additional site</option>
                {orgs.map((o) => <option key={o.id} value={o.id}>{o.name} ({o.kind})</option>)}
              </select>
              <button className="btn secondary" onClick={() => siteOrgId && act(() => iam.addUserOrganization(id, { organizationId: Number(siteOrgId) }))}>Add</button>
            </div>
            {(user.organizations || []).map((o) => (
              <div key={o.id} className="row" style={{ marginTop: 8 }}>
                <Link to={`/organizations/${o.id}`}>{o.name}</Link>
                <span className="mono">{o.kind}{o.is_primary ? " · home" : ""}</span>
                <button className="btn ghost" onClick={() => act(() => iam.removeUserOrganization(id, o.id))}>Remove</button>
              </div>
            ))}
            {!(user.organizations || []).length ? <p className="mono">Home org only</p> : null}
          </div>
          <div className="panel">
            <h3>Groups</h3>
            <div className="row">
              <select className="grow" aria-label="Group to add" value={groupId} onChange={(e) => setGroupId(e.target.value)}>
                <option value="">Assign group</option>
                {groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
              </select>
              <button className="btn secondary" onClick={() => groupId && act(() => iam.addUserGroup(id, Number(groupId)))}>Add</button>
            </div>
            {user.groups.map((g) => (
              <div key={g.id} className="row" style={{ marginTop: 8 }}>
                <Link to={`/groups/${g.id}`}>{g.name}</Link>
                <button className="btn ghost" onClick={() => act(() => iam.removeUserGroup(id, g.id))}>Remove</button>
              </div>
            ))}
          </div>
          <div className="panel">
            <h3>Direct roles</h3>
            <div className="row">
              <select className="grow" aria-label="Role to assign" value={roleId} onChange={(e) => setRoleId(e.target.value)}>
                <option value="">Assign role</option>
                {roles.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
              </select>
              <select aria-label="Where the role applies" value={orgScope} onChange={(e) => setOrgScope(e.target.value)}>
                <option value="0">Global</option>
                {orgs.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
              </select>
              <button className="btn secondary" onClick={() => roleId && act(() => iam.assignUserRole(id, Number(roleId), Number(orgScope)))}>Add</button>
            </div>
            {user.roles.map((r) => (
              <div key={`${r.id}-${r.assignment_organization_id}`} className="row" style={{ marginTop: 8 }}>
                <span>{r.name} <span className="mono">{r.assignment_organization_id ? `org ${r.assignment_organization_id}` : "global"}</span></span>
                <button className="btn ghost" onClick={() => act(() => iam.unassignUserRole(id, r.id, r.assignment_organization_id))}>Remove</button>
              </div>
            ))}
          </div>
          <div className="panel">
            <h3>Effective access</h3>
            <div className="chips">
              {(user.access?.roles || []).map((r) => (
                <span className="chip" key={`${r.id}-${r.organizationId}`}>{r.code}{r.inherited ? " (inherited)" : ""}</span>
              ))}
            </div>
          </div>
        </div>
      </div>
    </Page>
  );
}
