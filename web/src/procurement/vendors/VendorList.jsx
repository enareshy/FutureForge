import React, { useMemo, useState } from "react";
import DataTable from "../../components/DataTable.jsx";
import { Badge, Banner, Button, Drawer, Field, Input, SavedViews } from "../../ui/index.ts";
import { STATUS, statusOf } from "./vendorModel.js";

// The vendor list: views by qualification, a search, and "New vendor" in a side panel, so the list stays the first thing on the screen.

export const VIEWS = [
  { key: "all", label: "All vendors" },
  { key: "QUALIFIED", label: "Qualified" },
  { key: "CANDIDATE", label: "Candidates" },
  { key: "SUSPENDED", label: "Suspended" },
  { key: "DISQUALIFIED", label: "Disqualified" },
];

export default function VendorList({ vendors, loading, error, onRetry, view, onView, onOpen, onCreate }) {
  const [text, setText] = useState("");
  const [adding, setAdding] = useState(false);

  const counts = useMemo(() => {
    const c = { all: vendors.length };
    vendors.forEach((v) => { c[v.status] = (c[v.status] || 0) + 1; });
    return c;
  }, [vendors]);
  const views = VIEWS.filter((v) => v.key === "all" || v.key === view || counts[v.key]).map((v) => ({ ...v, label: `${v.label} ${counts[v.key] || 0}` }));

  const rows = useMemo(() => {
    const q = text.trim().toLowerCase();
    return vendors.filter((v) => (view === "all" || v.status === view) && (!q || `${v.code} ${v.name} ${v.contact || ""}`.toLowerCase().includes(q)));
  }, [vendors, view, text]);

  const columns = [
    {
      key: "name", header: "Vendor",
      render: (v) => (
        <button type="button" onClick={() => onOpen(v.code)} className="flex cursor-pointer flex-col items-start border-0 bg-transparent p-0 text-left">
          <span className="font-semibold text-accent hover:underline">{v.name}</span>
          <span className="text-xs text-muted">{v.code}</span>
        </button>
      ),
    },
    { key: "status", header: "Status", render: (v) => <Badge tone={STATUS[v.status]?.tone || "neutral"} size="small">{statusOf(v.status)}</Badge> },
    { key: "contact", header: "Contact", render: (v) => <span className="text-muted">{v.contact || ""}</span> },
    ...(vendors.some((v) => v.status_reason) ? [{ key: "status_reason", header: "Why", render: (v) => <span className="text-sm text-muted">{v.status_reason || ""}</span> }] : []),
  ];

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="m-0 text-2xl font-semibold">Vendors</h1>
          <p className="m-0 mt-1 text-sm text-muted">Only qualified vendors with valid documents can be invited and awarded.</p>
        </div>
        <Button onClick={() => setAdding(true)}>New vendor</Button>
      </div>

      <SavedViews views={views} value={view} onChange={onView} label="Vendor views" />

      <DataTable
        label={VIEWS.find((v) => v.key === view)?.label || "Vendors"}
        noun="vendors"
        columns={columns}
        rows={rows}
        rowKey={(v) => v.code}
        loading={loading}
        error={error}
        onRetry={onRetry}
        isFiltered={Boolean(text.trim())}
        emptyMessage={view === "all" ? "No vendors yet." : `No ${VIEWS.find((v) => v.key === view)?.label.toLowerCase()} vendors.`}
        emptyFilteredMessage="No vendors match the search."
        emptyAction={view === "all" && !text ? <Button size="small" onClick={() => setAdding(true)}>New vendor</Button> : null}
        toolbar={
          <div className="flex w-full flex-wrap items-center gap-2 pb-3">
            <Input type="search" aria-label="Search vendors" placeholder="Search code, name or contact" value={text} onChange={(e) => setText(e.target.value)} className="h-10 max-w-sm flex-[1_1_240px] text-sm" />
          </div>
        }
      />

      <Drawer open={adding} onClose={() => setAdding(false)} title="New vendor">
        <NewVendor onCancel={() => setAdding(false)} onCreate={async (body) => { const made = await onCreate(body); if (made) setAdding(false); }} />
      </Drawer>
    </div>
  );
}

function NewVendor({ onCancel, onCreate }) {
  const [form, setForm] = useState({ code: "", name: "", contact: "" });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try { await onCreate(form); } catch (err) { setError(err.message); } finally { setBusy(false); }
  };
  return (
    <form onSubmit={submit} className="flex flex-col gap-4">
      <p className="m-0 text-sm text-muted">A new vendor starts as a candidate. Qualify it from its page once its documents are in.</p>
      {error ? <Banner tone="alert">{error}</Banner> : null}
      <Field label="Code" hint="Short and unique, for example CASTWELL"><Input value={form.code} onChange={set("code")} autoFocus /></Field>
      <Field label="Name"><Input value={form.name} onChange={set("name")} /></Field>
      <Field label="Contact (optional)"><Input value={form.contact} onChange={set("contact")} placeholder="orders@vendor.example" /></Field>
      <p className="text-sm text-muted">The category, payment terms, documents and qualification are set on the vendor's page once it is saved.</p>
      <div className="flex gap-2">
        <Button type="submit" disabled={busy || !form.code.trim() || !form.name.trim()}>Add vendor</Button>
        <Button type="button" variant="secondary" onClick={onCancel}>Cancel</Button>
      </div>
    </form>
  );
}
