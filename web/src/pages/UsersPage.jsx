import React, { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { iam } from "../api.js";
import DataTable from "../components/DataTable.jsx";
import { Badge, Button, Drawer, Page, SavedViews } from "../ui/index.ts";

const TONE = { active: "good", inactive: "neutral", locked: "alert" };
const STATUS_VIEWS = [
  { key: "", label: "All" },
  { key: "active", label: "Active" },
  { key: "inactive", label: "Inactive" },
  { key: "locked", label: "Locked" },
];

const columns = [
  {
    key: "username",
    header: "User",
    render: (u) => (
      <div className="flex flex-col">
        <Link to={`/users/${u.id}`} className="font-semibold">{u.display_name || u.username}</Link>
        <span className="text-xs text-muted">{u.username}</span>
      </div>
    ),
  },
  { key: "employee_id", header: "Employee ID" },
  { key: "email", header: "Email" },
  { key: "status", header: "Status", render: (u) => <Badge tone={TONE[u.status] || "neutral"}>{u.status ? u.status[0].toUpperCase() + u.status.slice(1) : ""}</Badge> },
];

const FIELDS = [
  ["username", "Username"],
  ["display_name", "Display name"],
  ["email", "Email"],
  ["employee_id", "Employee ID"],
  ["password", "Password"],
];
const empty = { username: "", email: "", employee_id: "", display_name: "", password: "", organization_id: "" };

export default function UsersPage() {
  const [q, setQ] = useState("");
  const [status, setStatus] = useState("");
  const [page, setPage] = useState(1);
  const [data, setData] = useState({ items: [], total: 0, page: 1, pageSize: 20 });
  const [orgs, setOrgs] = useState([]);
  const [form, setForm] = useState(empty);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState(null);
  const [loading, setLoading] = useState(true);

  function load(nextPage = page) {
    const qs = new URLSearchParams({ page: String(nextPage), pageSize: "20" });
    if (q) qs.set("q", q);
    if (status) qs.set("status", status);
    setLoading(true);
    setLoadError(null);
    iam.users(`?${qs}`).then(setData).catch(setLoadError).finally(() => setLoading(false));
  }

  useEffect(() => { iam.orgs("?pageSize=100").then((r) => setOrgs(r.items)).catch(() => {}); }, []);
  useEffect(() => { load(1); }, [status]);

  async function create(e) {
    e.preventDefault();
    setError("");
    try {
      await iam.createUser({
        ...form,
        organization_id: form.organization_id ? Number(form.organization_id) : null,
      });
      setForm(empty);
      setCreating(false);
      load(1);
    } catch (err) {
      setError(err.message + (err.details ? `: ${err.details.join(", ")}` : ""));
    }
  }

  return (
    <Page title="Users" subtitle="Everyone who can sign in, the organization they belong to and whether they can sign in now." actions={<Button onClick={() => setCreating(true)}>New user</Button>}>
      <SavedViews label="Status" views={STATUS_VIEWS} value={status} onChange={(s) => { setStatus(s); setPage(1); }} />
      <DataTable
        label="Users"
        noun="users"
        columns={columns}
        rows={data.items}
        loading={loading}
        error={loadError}
        onRetry={() => load(page)}
        isFiltered={Boolean(q || status)}
        emptyAction={<Button variant="secondary" onClick={() => setCreating(true)}>New user</Button>}
        toolbar={
          <form className="flex flex-wrap items-center gap-2" role="search" onSubmit={(e) => { e.preventDefault(); setPage(1); load(1); }}>
            <input type="search" aria-label="Search users" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Name, email or employee ID" className="min-w-[260px]" />
            <Button variant="secondary" type="submit">Search</Button>
          </form>
        }
        pagination={{
          page,
          pageSize: data.pageSize || 20,
          total: data.total,
          onPageChange: (p) => { setPage(p); load(p); },
        }}
      />
      <Drawer open={creating} onClose={() => setCreating(false)} title="New user" className="legacy-surface">
        <form className="flex flex-col" onSubmit={create} aria-label="New user">
          {error ? <div className="error" role="alert">{error}</div> : null}
          {FIELDS.map(([k, label]) => (
            <label className="field" key={k}>
              <span>{label}</span>
              <input type={k === "password" ? "password" : k === "email" ? "email" : "text"} value={form[k]} onChange={(e) => setForm({ ...form, [k]: e.target.value })} required autoComplete={k === "password" ? "new-password" : "off"} />
            </label>
          ))}
          <label className="field">
            <span>Organization</span>
            <select value={form.organization_id} onChange={(e) => setForm({ ...form, organization_id: e.target.value })}>
              <option value="">None</option>
              {orgs.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
            </select>
          </label>
          <div><Button type="submit">Create user</Button></div>
        </form>
      </Drawer>
    </Page>
  );
}
