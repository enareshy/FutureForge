import React, { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { iam } from "../api.js";
import { useFeedback } from "../feedback/FeedbackProvider.jsx";
import { Form, FormField, FormActions, useFormSubmit, requiredErrors } from "../components/forms/index.js";

const empty = { name: "", code: "", description: "", parent_id: "", organization_id: "" };

export default function GroupsPage() {
  const feedback = useFeedback();
  const [data, setData] = useState({ items: [], total: 0 });
  const [orgs, setOrgs] = useState([]);
  const [q, setQ] = useState("");
  const [form, setForm] = useState(empty);
  const [error, setError] = useState("");

  function load() {
    const qs = q ? `?q=${encodeURIComponent(q)}&pageSize=100` : "?pageSize=100";
    iam.groups(qs).then(setData).catch((e) => setError(e.message));
  }
  useEffect(() => { load(); iam.orgs().then((r) => setOrgs(r.items)); }, []);

  const f = useFormSubmit({
    validate: () => requiredErrors(form, { name: "Name", code: "Code" }),
    onSubmit: async () => {
      await iam.createGroup({
        ...form,
        parent_id: form.parent_id ? Number(form.parent_id) : null,
        organization_id: form.organization_id ? Number(form.organization_id) : null,
      });
      feedback.success(`Group ${form.name.trim()} created.`, { title: "Created" });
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
      <div className="topbar"><div><div className="brand">Directory</div><h1>Groups</h1></div></div>
      <div className="panel row">
        <label className="field grow"><span>Search</span><input value={q} onChange={(e) => setQ(e.target.value)} /></label>
        <button className="btn secondary" onClick={load}>Search</button>
      </div>
      <div className="split">
        <div className="panel">
          {error ? <div className="error">{error}</div> : null}
          <table>
            <thead><tr><th>Name</th><th>Code</th><th>Members</th></tr></thead>
            <tbody>
              {data.items.map((g) => (
                <tr key={g.id}>
                  <td><Link to={`/groups/${g.id}`}>{g.name}</Link></td>
                  <td className="mono">{g.code}</td>
                  <td>{g.member_count}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <Form
          className="panel"
          onSubmit={f.handleSubmit}
          submitting={f.submitting}
          fieldErrors={f.fieldErrors}
          formError={f.formError}
          focusSignal={f.focusSignal}
          labels={{ name: "Name", code: "Code", parent_id: "Parent group", organization_id: "Organization" }}
        >
          <h3>Create group</h3>
          <FormField name="name" label="Name" required error={f.fieldErrors.name}>
            <input value={form.name} onChange={set("name")} />
          </FormField>
          <FormField name="code" label="Code" required error={f.fieldErrors.code}>
            <input value={form.code} onChange={set("code")} />
          </FormField>
          <FormField name="description" label="Description" optionalLabel error={f.fieldErrors.description}>
            <textarea value={form.description} onChange={set("description")} />
          </FormField>
          <FormField name="parent_id" label="Parent group" optionalLabel error={f.fieldErrors.parent_id}>
            <select value={form.parent_id} onChange={set("parent_id")}>
              <option value="">None</option>
              {data.items.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
            </select>
          </FormField>
          <FormField name="organization_id" label="Organization" optionalLabel error={f.fieldErrors.organization_id}>
            <select value={form.organization_id} onChange={set("organization_id")}>
              <option value="">None</option>
              {orgs.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
            </select>
          </FormField>
          <FormActions submitLabel="Create" busyLabel="Creating…" submitting={f.submitting} />
        </Form>
      </div>
    </>
  );
}
