import React, { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { iam } from "../api.js";
import { useFeedback } from "../feedback/FeedbackProvider.jsx";
import { Form, FormField, FormActions, useFormSubmit, requiredErrors } from "../components/forms/index.js";

const empty = { name: "", code: "", kind: "company", parent_id: "", description: "" };

function flatten(nodes, depth = 0, acc = []) {
  for (const node of nodes || []) {
    acc.push({ ...node, depth });
    flatten(node.children, depth + 1, acc);
  }
  return acc;
}

export default function OrganizationsPage() {
  const feedback = useFeedback();
  const [tree, setTree] = useState({ items: [], total: 0 });
  const [q, setQ] = useState("");
  const [kind, setKind] = useState("");
  const [status, setStatus] = useState("");
  const [form, setForm] = useState(empty);
  const [error, setError] = useState("");
  const [parents, setParents] = useState([]);
  const [levels, setLevels] = useState([]);
  const [path, setPath] = useState("Tenant → Enterprise → Company → Business unit → Plant → Site → Department");
  const [loading, setLoading] = useState(true);

  function load() {
    const qs = new URLSearchParams();
    if (q) qs.set("q", q);
    if (kind) qs.set("kind", kind);
    if (status) qs.set("status", status);
    const suffix = qs.toString() ? `?${qs}` : "";
    setLoading(true);
    iam.orgTree(suffix)
      .then((data) => setTree({ items: data?.items || [], total: data?.total || 0 }))
      .catch((e) => setError(e.message))
      .finally(() => setLoading(false));
    iam.orgs("?pageSize=100").then((r) => setParents(r.items || [])).catch(() => {});
    iam.hierarchy().then((h) => {
      setLevels(h.levels || []);
      if (h.path) setPath(h.path);
      if (h.levels?.length) {
        const codes = h.levels.map((l) => l.code);
        const first = h.levels.find((l) => l.code !== "organization") || h.levels[0];
        setForm((prev) => (codes.includes(prev.kind) ? prev : { ...prev, kind: first.code }));
      }
    }).catch(() => {});
  }

  useEffect(() => { load(); }, [kind, status]);
  const kindOptions = [{ value: "", label: "All levels" }, ...levels.map((l) => ({ value: l.code, label: l.name }))];

  const rows = useMemo(() => flatten(tree.items), [tree]);
  const parentOptions = rows.length ? rows : parents;

  const f = useFormSubmit({
    validate: () => ({
      ...requiredErrors(form, { name: "Name", code: "Code" }),
      // The level list comes from the platform hierarchy; with levels loaded one must be chosen.
      ...(levels.length && !form.kind ? { kind: "Level is required." } : {}),
    }),
    onSubmit: async () => {
      await iam.createOrganization({
        ...form,
        parent_id: form.parent_id ? Number(form.parent_id) : null,
      });
      feedback.success(`${form.name.trim()} created.`, { title: "Created" });
      setForm(empty);
      load();
    },
  });
  const set = (key) => (e) => {
    setForm({ ...form, [key]: e.target.value });
    f.clearFieldError(key);
  };

  return (
    <>
      <div className="topbar">
        <div>
          <div className="brand">Directory</div>
          <h1>Organization &amp; site structure</h1>
          <p className="sub">{path}. Super Admin can change this under Platform properties. Grants on an ancestor apply to descendants.</p>
        </div>
      </div>
      <div className="panel row">
        <label className="field grow"><span>Search</span><input value={q} onChange={(e) => setQ(e.target.value)} placeholder="name, code, description" /></label>
        <label className="field">
          <span>Level</span>
          <select value={kind} onChange={(e) => setKind(e.target.value)}>
            {kindOptions.map((k) => <option key={k.value || "all"} value={k.value}>{k.label}</option>)}
          </select>
        </label>
        <label className="field">
          <span>Status</span>
          <select value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">All</option>
            <option value="active">Active</option>
            <option value="inactive">Inactive</option>
          </select>
        </label>
        <button className="btn secondary" onClick={load}>Search</button>
      </div>
      {error ? <div className="error">{error}</div> : null}
      <div className="split">
        <div className="panel">
          <table>
            <thead><tr><th>Name</th><th>Code</th><th>Level</th><th>Status</th><th>Children</th></tr></thead>
            <tbody>
              {rows.map((o) => (
                <tr key={o.id}>
                  <td style={{ paddingLeft: 8 + o.depth * 18 }}><Link to={`/organizations/${o.id}`}>{o.name}</Link></td>
                  <td className="mono">{o.code}</td>
                  <td><span className="badge">{o.kind}</span></td>
                  <td><span className={`badge ${o.status}`}>{o.status}</span></td>
                  <td className="mono">{o.child_count ?? (o.children || []).length}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {loading ? <p className="mono">Loading organizations…</p> : null}
          {!loading && !rows.length ? <p className="mono">{error || "No organizations"}</p> : null}
        </div>
        <Form
          className="panel"
          onSubmit={f.handleSubmit}
          submitting={f.submitting}
          fieldErrors={f.fieldErrors}
          formError={f.formError}
          focusSignal={f.focusSignal}
          labels={{ name: "Name", code: "Code", kind: "Level", parent_id: "Parent", description: "Description" }}
        >
          <h3>Create node</h3>
          <FormField name="name" label="Name" required error={f.fieldErrors.name}>
            <input value={form.name} onChange={set("name")} />
          </FormField>
          <FormField name="code" label="Code" required error={f.fieldErrors.code}>
            <input value={form.code} onChange={set("code")} />
          </FormField>
          <FormField name="kind" label="Level" required={levels.length > 0} error={f.fieldErrors.kind}>
            <select value={form.kind} onChange={set("kind")}>
              {levels.map((k) => <option key={k.code} value={k.code}>{k.name}</option>)}
            </select>
          </FormField>
          <FormField name="parent_id" label="Parent" optionalLabel error={f.fieldErrors.parent_id}>
            <select value={form.parent_id} onChange={set("parent_id")}>
              <option value="">None (root)</option>
              {parentOptions.map((o) => (
                <option key={o.id} value={o.id}>{"— ".repeat(o.depth || 0)}{o.name} ({o.kind})</option>
              ))}
            </select>
          </FormField>
          <FormField name="description" label="Description" optionalLabel error={f.fieldErrors.description}>
            <textarea value={form.description} onChange={set("description")} />
          </FormField>
          <FormActions submitLabel="Create" busyLabel="Creating…" submitting={f.submitting} />
        </Form>
      </div>
    </>
  );
}
