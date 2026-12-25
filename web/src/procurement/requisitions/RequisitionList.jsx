import React, { useMemo, useState } from "react";
import DataTable from "../../components/DataTable.jsx";
import { Badge, Banner, Button, Drawer, Field, Input, SavedViews } from "../../ui/index.ts";
import { formatMoney } from "../currency.js";
import { VIEWS, toneOfKind } from "./requisitionModel.js";

// The requisition list: views (mine, waiting for me, all, templates), a search, and the two ways to start one:
// "New requisition" opens the form, "From a shortage" asks for a work order in a side panel.
// Approved requisitions can be ticked and turned into one sourcing event.

export default function RequisitionList({ items, loading, error, onRetry, view, onView, onOpen, onNew, onFromShortage, onConsolidate }) {
  const [text, setText] = useState("");
  const [selected, setSelected] = useState([]);
  const [shortage, setShortage] = useState(false);

  const rows = useMemo(() => {
    const q = text.trim().toLowerCase();
    return items.filter((r) => !q || `${r.number} ${r.title} ${r.project || ""} ${r.status_label || r.status}`.toLowerCase().includes(q));
  }, [items, text]);

  const waiting = view === "waiting";
  const columns = [
    {
      key: "title", header: "Requisition", sortable: true,
      render: (r) => (
        <button type="button" onClick={() => onOpen(r.number)} className="flex cursor-pointer flex-col items-start border-0 bg-transparent p-0 text-left">
          <span className="font-semibold text-accent hover:underline">{r.title || r.number}</span>
          <span className="text-xs text-muted">{r.number}{r.project ? ` · ${r.project}` : ""}</span>
        </button>
      ),
    },
    { key: "status", header: "Status", render: (r) => <Badge tone={toneOfKind(r.status_kind)} size="small">{r.status_label || r.status}</Badge> },
    ...(waiting ? [{ key: "stage", header: "Your step", render: (r) => <span className="text-sm">{r.stage?.label || ""}{r.on_behalf_of ? <span className="block text-xs text-muted">as deputy</span> : null}</span> }] : []),
    { key: "total_minor", header: "Value", align: "right", sortable: true, render: (r) => <span className="tabular-nums">{formatMoney(r.total_minor, r.currency)}</span> },
    { key: "need_by", header: "Need by", sortable: true, render: (r) => r.need_by || <span className="text-muted">Not set</span> },
    ...(items.some((r) => r.warnings?.length) ? [{ key: "warnings", header: "Check", render: (r) => (r.warnings?.length ? <Badge tone="attention" size="small">{r.warnings.length} warning{r.warnings.length === 1 ? "" : "s"}</Badge> : null) }] : []),
  ];

  const approvedPicked = items.filter((r) => selected.includes(r.number) && r.status_kind === "approved");
  const current = VIEWS.find((v) => v.key === view);

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="m-0 text-2xl font-semibold">Requisitions</h1>
          <p className="m-0 mt-1 text-sm text-muted">Ask for what you need. Once approved, buyers turn it into an order or a sourcing event.</p>
        </div>
        <div className="flex gap-2">
          <Button variant="secondary" onClick={() => setShortage(true)}>From a shortage</Button>
          <Button onClick={onNew}>New requisition</Button>
        </div>
      </div>

      <SavedViews views={VIEWS} value={view} onChange={(v) => { setSelected([]); onView(v); }} label="Requisition views" />

      <DataTable
        label={current?.label || "Requisitions"}
        noun="requisitions"
        columns={columns}
        rows={rows}
        rowKey={(r) => r.number}
        loading={loading}
        error={error}
        onRetry={onRetry}
        isFiltered={Boolean(text.trim())}
        emptyMessage={waiting ? "Nothing is waiting for your decision." : view === "templates" ? "No templates yet. Open a requisition and choose “Save as template”." : "No requisitions yet."}
        emptyFilteredMessage="No requisitions match the search."
        emptyAction={view === "mine" && !text ? <Button size="small" onClick={onNew}>New requisition</Button> : null}
        selectable={view !== "templates"}
        selectedKeys={selected}
        onSelectionChange={setSelected}
        rowSelectionLabel={(r) => `Select ${r.number}`}
        bulkActions={() => (approvedPicked.length
          ? <Button size="small" onClick={async () => { if (await onConsolidate(approvedPicked.map((r) => r.number))) setSelected([]); }}>Make one sourcing event from {approvedPicked.length} approved</Button>
          : <span className="text-sm text-muted">Tick approved requisitions to source them together.</span>)}
        toolbar={
          <div className="flex w-full flex-wrap items-center gap-2 pb-3">
            <Input type="search" aria-label="Search requisitions" placeholder="Search number, title or project" value={text} onChange={(e) => setText(e.target.value)} className="h-10 max-w-sm flex-[1_1_240px] text-sm" />
          </div>
        }
      />

      <Drawer open={shortage} onClose={() => setShortage(false)} title="Requisition from a shortage">
        <FromShortage onCancel={() => setShortage(false)} onCreate={async (wo) => { if (await onFromShortage(wo)) setShortage(false); }} />
      </Drawer>
    </div>
  );
}

function FromShortage({ onCancel, onCreate }) {
  const [workOrder, setWorkOrder] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try { await onCreate(workOrder.trim()); } catch (err) { setError(err.message); } finally { setBusy(false); }
  };
  return (
    <form onSubmit={submit} className="flex flex-col gap-4">
      <p className="m-0 text-sm text-muted">The missing material of a work order becomes a draft requisition you can check and send.</p>
      {error ? <Banner tone="alert">{error}</Banner> : null}
      <Field label="Work order number"><Input value={workOrder} onChange={(e) => setWorkOrder(e.target.value)} autoFocus /></Field>
      <div className="flex gap-2">
        <Button type="submit" disabled={busy || !workOrder.trim()}>Create draft</Button>
        <Button type="button" variant="secondary" onClick={onCancel}>Cancel</Button>
      </div>
    </form>
  );
}
