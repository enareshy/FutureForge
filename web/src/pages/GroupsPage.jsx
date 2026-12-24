import React, { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { iam } from "../api.js";
import { useFeedback } from "../feedback/FeedbackProvider.jsx";
import { Form, FormField, FormActions, useFormSubmit, requiredErrors } from "../components/forms/index.js";
import DataTable from "../components/DataTable.jsx";
import { Button, Drawer, Page } from "../ui/index.ts";

const empty = { name: "", code: "", description: "", parent_id: "", organization_id: "" };

export default function GroupsPage() {
  const feedback = useFeedback();
  const [data, setData] = useState({ items: [], total: 0 });
  const [orgs, setOrgs] = useState([]);
  const [q, setQ] = useState("");
  const [form, setForm] = useState(empty);
  const [error, setError] = useState("");
  const [creating, setCreating] = useState(false);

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
      setCreating(false);
      load();
    },
  });
  const set = (key) => (e) => {
    setForm({ ...form, [key]: e.target.value });
    f.clearFieldError(key);
  };

  const columns = [
    { key: "name", header: "Name", sortable: true, render: (g) => <Link to={`/groups/${g.id}`} className="font-semibold">{g.name}</Link> },
    { key: "code", header: "Code", mono: true },
    { key: "member_count", header: "Members", align: "right", sortable: true },
  ];

  return (
    <Page title="Groups" subtitle="Teams of people who share access. Give a group a role once instead of each person." actions={<Button onClick={() => setCreating(true)}>New group</Button>}>
      {error ? <div className="error">{error}</div> : null}
      <DataTable
        label="Groups"
        noun="groups"
        columns={columns}
        rows={data.items}
        isFiltered={Boolean(q)}
        emptyAction={<Button variant="secondary" onClick={() => setCreating(true)}>New group</Button>}
        toolbar={
          <form className="flex flex-wrap items-center gap-2" role="search" onSubmit={(e) => { e.preventDefault(); load(); }}>
            <input type="search" aria-label="Search groups" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Name or code" className="min-w-[240px]" />
            <Button variant="secondary" type="submit">Search</Button>
          </form>
        }
      />
      <Drawer open={creating} onClose={() => setCreating(false)} title="New group" className="legacy-surface">
        <Form
          onSubmit={f.handleSubmit}
          submitting={f.submitting}
          fieldErrors={f.fieldErrors}
          formError={f.formError}
          focusSignal={f.focusSignal}
          labels={{ name: "Name", code: "Code", parent_id: "Parent group", organization_id: "Organization" }}
        >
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
      </Drawer>
    </Page>
  );
}
