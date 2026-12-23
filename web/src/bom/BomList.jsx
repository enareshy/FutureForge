import React, { useMemo, useState } from "react";
import DataTable from "../components/DataTable.jsx";
import { Badge, Banner, Button, Drawer, Field, Input, MenuButton, SavedViews, Select, buttonVariants } from "../ui/index.ts";
import { statusLabel, statusTone } from "./bomModel.js";
import { TABS as TOOL_TABS } from "../pages/BomToolsPage.jsx";

// The list of bills of material: views by kind, a search, "New BOM" in a side panel, and the specialist tools behind one menu.

const TYPE_NAMES = { EBOM: "Engineering", MBOM: "Manufacturing", BOP: "Process" };

export default function BomList({ boms, types, loading, error, onRetry, view, onView, onOpen, onCreate, onTools }) {
  const [text, setText] = useState("");
  const [adding, setAdding] = useState(false);

  const views = useMemo(() => [
    { key: "all", label: `All ${boms.length}` },
    ...types.filter((t) => t === view || boms.some((b) => b.bom_type === t)).map((t) => ({ key: t, label: `${TYPE_NAMES[t] || t.charAt(0) + t.slice(1).toLowerCase()} ${boms.filter((b) => b.bom_type === t).length}` })),
  ], [boms, types, view]);

  const rows = useMemo(() => {
    const q = text.trim().toLowerCase();
    return boms.filter((b) => (view === "all" || b.bom_type === view) && (!q || `${b.bom_number} ${b.name} ${b.description || ""}`.toLowerCase().includes(q)));
  }, [boms, view, text]);

  const columns = [
    {
      key: "bom", header: "Bill of material",
      render: (b) => (
        <button type="button" onClick={() => onOpen(b.bom_number)} className="flex cursor-pointer flex-col items-start border-0 bg-transparent p-0 text-left">
          <span className="font-semibold text-accent hover:underline">{b.name || b.bom_number}</span>
          <span className="text-xs text-muted">{b.bom_number}</span>
        </button>
      ),
    },
    { key: "type", header: "Kind", render: (b) => <span className="whitespace-nowrap">{TYPE_NAMES[b.bom_type] || b.bom_type}</span> },
    { key: "status", header: "Status", render: (b) => <Badge tone={statusTone(b.status)} size="small">{statusLabel(b.status)}</Badge> },
    { key: "updated", header: "Last change", render: (b) => <span className="whitespace-nowrap text-muted">{String(b.updated_at || "").slice(0, 10)}</span> },
  ];

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="m-0 text-2xl font-semibold">Bills of material</h1>
          <p className="m-0 mt-1 text-sm text-muted">Open a BOM to see its structure, level by level.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <MenuButton label="Tools" variantClass={buttonVariants({ variant: "secondary", size: "default" })} items={TOOL_TABS.map((t) => ({ label: t.label, onSelect: () => onTools(t.key) }))} />
          <Button onClick={() => setAdding(true)}>New BOM</Button>
        </div>
      </div>

      <SavedViews views={views} value={view} onChange={onView} label="BOM kinds" />

      <DataTable
        label="Bills of material"
        noun="BOMs"
        columns={columns}
        rows={rows}
        rowKey={(b) => b.bom_number}
        loading={loading}
        error={error}
        onRetry={onRetry}
        isFiltered={Boolean(text.trim())}
        emptyMessage="No bills of material yet."
        emptyFilteredMessage="No BOMs match the search."
        emptyAction={!text ? <Button size="small" onClick={() => setAdding(true)}>New BOM</Button> : null}
        toolbar={
          <div className="flex w-full flex-wrap items-center gap-2 pb-3">
            <Input type="search" aria-label="Search BOMs" placeholder="Search number or name" value={text} onChange={(e) => setText(e.target.value)} className="h-10 max-w-sm flex-[1_1_240px] text-sm" />
          </div>
        }
      />

      <Drawer open={adding} onClose={() => setAdding(false)} title="New bill of material">
        <NewBom types={types} defaultType={view !== "all" ? view : types[0]} onCancel={() => setAdding(false)} onCreate={async (body) => { const made = await onCreate(body); if (made) setAdding(false); }} />
      </Drawer>
    </div>
  );
}

function NewBom({ types, defaultType, onCancel, onCreate }) {
  const [form, setForm] = useState({ bom_number: "", name: "", bom_type: defaultType || "EBOM", description: "", revision_number: "A1" });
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
      <p className="m-0 text-sm text-muted">The BOM starts with a first revision in draft. Add its lines next.</p>
      {error ? <Banner tone="alert">{error}</Banner> : null}
      <Field label="Kind">
        <Select value={form.bom_type} onChange={set("bom_type")}>
          {types.map((t) => <option key={t} value={t}>{TYPE_NAMES[t] ? `${TYPE_NAMES[t]} (${t})` : t}</option>)}
        </Select>
      </Field>
      <Field label="BOM number" hint="For example MBOM-PX-300"><Input value={form.bom_number} onChange={set("bom_number")} autoFocus /></Field>
      <Field label="Name"><Input value={form.name} onChange={set("name")} /></Field>
      <Field label="Description (optional)"><Input value={form.description} onChange={set("description")} /></Field>
      <Field label="First revision"><Input value={form.revision_number} onChange={set("revision_number")} /></Field>
      <div className="flex gap-2">
        <Button type="submit" disabled={busy || !form.bom_number.trim() || !form.name.trim()}>Create BOM</Button>
        <Button type="button" variant="secondary" onClick={onCancel}>Cancel</Button>
      </div>
    </form>
  );
}
