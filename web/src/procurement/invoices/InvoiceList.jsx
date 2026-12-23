import React, { useEffect, useMemo, useState } from "react";
import { procurement } from "../../api.js";
import DataTable from "../../components/DataTable.jsx";
import { Badge, Banner, Button, Field, Input, KeyValues, SavedViews, Section } from "../../ui/index.ts";
import { money } from "../orderModel.js";
import { MATCH, SITE, STATUS, VIEWS, tone, word } from "./invoiceModel.js";

// The invoice list: views for what is open, what needs attention (differences and holds), what the plant must confirm, and everything;
// then two finance views that are not invoice lists: payment proposals and goods received but not yet invoiced.

export default function InvoiceList({ items, loading, error, onRetry, view, onView, onOpen, onNew, notify }) {
  const [text, setText] = useState("");
  const rows = useMemo(() => {
    const q = text.trim().toLowerCase();
    return items.filter((i) => !q || `${i.number} ${i.vendor} ${i.vendor_name || ""} ${i.vendor_invoice_number} ${(i.orders || []).join(" ")}`.toLowerCase().includes(q));
  }, [items, text]);

  const columns = [
    {
      key: "vendor_invoice_number", header: "Invoice",
      render: (i) => (
        <button type="button" onClick={() => onOpen(i.number)} className="flex cursor-pointer flex-col items-start border-0 bg-transparent p-0 text-left">
          <span className="font-semibold text-accent hover:underline">{i.vendor_name || i.vendor} {i.vendor_invoice_number}</span>
          <span className="text-xs text-muted">{i.number}{i.orders?.length ? ` · ${i.orders.join(", ")}` : ""}</span>
        </button>
      ),
    },
    { key: "status", header: "Status", render: (i) => <Badge tone={tone(STATUS, i.status)} size="small">{word(STATUS, i.status)}</Badge> },
    {
      key: "match_status", header: "Checks",
      render: (i) => (
        <span className="flex flex-wrap gap-1">
          <Badge tone={tone(MATCH, i.match_status)} size="small">{word(MATCH, i.match_status)}</Badge>
          {i.site_status !== "PENDING" || view === "plant" ? <Badge tone={tone(SITE, i.site_status)} size="small">{word(SITE, i.site_status)}</Badge> : null}
          {i.hold ? <Badge tone="attention" size="small" title={i.hold_reason}>On hold</Badge> : null}
        </span>
      ),
    },
    { key: "due_date", header: "Due", sortable: true, render: (i) => i.due_date || <span className="text-muted">Not set</span> },
    { key: "total_minor", header: "Total", align: "right", sortable: true, render: (i) => (i.total_minor == null ? <span className="text-muted">Hidden</span> : <span className="tabular-nums font-semibold">{money(i.total_minor, i.currency)}</span>) },
  ];

  const header = (
    <div className="flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 className="m-0 text-2xl font-semibold">Invoices</h1>
        <p className="m-0 mt-1 text-sm text-muted">Vendor invoices are matched against the order and the receipt. Differences go on hold until someone decides.</p>
      </div>
      <Button onClick={onNew}>Enter invoice</Button>
    </div>
  );
  const views = <SavedViews views={VIEWS} value={view} onChange={onView} label="Invoice views" />;

  if (view === "payments") return <div className="flex flex-col gap-4">{header}{views}<Payments notify={notify} /></div>;
  if (view === "grni") return <div className="flex flex-col gap-4">{header}{views}<ReceivedNotInvoiced /></div>;

  const current = VIEWS.find((v) => v.key === view);
  return (
    <div className="flex flex-col gap-4">
      {header}
      {views}
      <DataTable
        label={current?.label || "Invoices"}
        noun="invoices"
        columns={columns}
        rows={rows}
        rowKey={(i) => i.number}
        loading={loading}
        error={error}
        onRetry={onRetry}
        isFiltered={Boolean(text.trim())}
        emptyMessage={view === "attention" ? "Nothing needs attention: no differences and no holds." : view === "plant" ? "Nothing waiting for your plant." : "No invoices here yet."}
        emptyFilteredMessage="No invoices match the search."
        emptyAction={view === "open" && !text ? <Button size="small" onClick={onNew}>Enter invoice</Button> : null}
        toolbar={
          <div className="flex w-full flex-wrap items-center gap-2 pb-3">
            <Input type="search" aria-label="Search invoices" placeholder="Search vendor, invoice number or order" value={text} onChange={(e) => setText(e.target.value)} className="h-10 max-w-sm flex-[1_1_240px] text-sm" />
          </div>
        }
      />
    </div>
  );
}

function Payments({ notify }) {
  const [proposals, setProposals] = useState(null);
  const [dueBy, setDueBy] = useState("");
  const [csv, setCsv] = useState({ number: "", text: "" });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const load = () => procurement.paymentProposals().then((r) => setProposals(r.items || [])).catch((e) => setError(e.message));
  useEffect(() => { load(); }, []);
  const run = async (fn, message) => {
    setBusy(true);
    setError("");
    try { const r = await fn(); if (message) notify(message); await load(); return r; } catch (e) { setError(e.message); return null; } finally { setBusy(false); }
  };
  return (
    <div className="flex flex-col gap-4">
      {error ? <Banner tone="alert" onClose={() => setError("")}>{error}</Banner> : null}
      <Section title="Propose a payment run">
        <p className="m-0 text-sm text-muted">Gathers the handed-off invoices that are due, leaving out any on hold or disputed. The platform proposes; your finance system pays.</p>
        <div className="flex flex-wrap items-end gap-2">
          <Field label="Pay what is due by"><Input type="date" value={dueBy} onChange={(e) => setDueBy(e.target.value)} /></Field>
          <Button disabled={busy} onClick={() => run(() => procurement.createPaymentProposal(dueBy ? { due_by: dueBy } : {}), "Payment proposal made")}>Make a proposal</Button>
        </div>
      </Section>
      {proposals === null ? <p className="text-muted">Loading proposals…</p> : proposals.length ? proposals.map((p) => (
        <Section key={p.id} aria-label={`Proposal ${p.number}`} title={<span className="flex items-center gap-2">{p.number} <Badge size="small" tone={p.status === "EXPORTED" ? "good" : "info"}>{word({}, p.status)}</Badge></span>}
          actions={<Button size="small" variant="secondary" disabled={busy} onClick={async () => { const r = await run(() => procurement.exportPaymentProposal(p.number), `${p.number} exported`); if (r) setCsv({ number: p.number, text: r.csv }); }}>Export {p.number}</Button>}>
          <KeyValues columns={3} items={[
            { label: "Due by", value: p.due_by },
            { label: "Invoices", value: String(p.lines.length) },
            { label: "Amount", value: <span className="font-semibold">{p.totals.map((t) => money(t.amount_minor, t.currency)).join(", ") || "Nothing"}</span> },
          ]} />
          {p.excluded.length ? (
            <details className="text-sm">
              <summary className="cursor-pointer text-muted">{p.excluded.length} left out</summary>
              <ul className="m-0 mt-2 pl-5">{p.excluded.map((e) => <li key={e.invoice}>{e.invoice}: {e.reasons.join(", ")}</li>)}</ul>
            </details>
          ) : null}
          {csv.number === p.number ? <pre aria-label="Export file" className="m-0 max-h-60 overflow-auto rounded-md bg-surface-2 p-3 text-xs">{csv.text}</pre> : null}
        </Section>
      )) : <p className="m-0 text-sm text-muted">No payment proposals yet.</p>}
    </div>
  );
}

function ReceivedNotInvoiced() {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const load = () => { setError(""); procurement.receivedNotInvoiced().then(setData).catch((e) => setError(e.message)); };
  useEffect(() => { load(); }, []);
  const columns = [
    { key: "order", header: "Order", render: (l) => <span className="font-semibold">{l.order}<span className="block text-xs font-normal text-muted">line {l.line_no}</span></span> },
    { key: "vendor", header: "Vendor" },
    { key: "item", header: "Item" },
    { key: "received", header: "Received", align: "right" },
    { key: "invoiced", header: "Invoiced", align: "right" },
    { key: "open", header: "Not invoiced", align: "right", render: (l) => <span className="font-semibold tabular-nums">{l.open}</span> },
    { key: "value_minor", header: "Value", align: "right", render: (l) => <span className="tabular-nums">{money(l.value_minor, l.currency)}</span> },
  ];
  return (
    <div className="flex flex-col gap-4">
      {data?.by_vendor?.length ? (
        <div className="flex flex-wrap gap-3" aria-label="By vendor">
          {data.by_vendor.map((t) => (
            <div key={`${t.vendor}-${t.currency}`} className="rounded-ui border border-solid border-border bg-surface px-4 py-3">
              <span className="block text-sm text-muted">{t.vendor}</span>
              <span className="text-xl font-semibold tabular-nums">{money(t.value_minor, t.currency)}</span>
            </div>
          ))}
        </div>
      ) : null}
      <DataTable label="Received, not invoiced" noun="lines" columns={columns} rows={data?.lines || []} rowKey={(l) => `${l.order}-${l.line_no}`} loading={!data && !error} error={error} onRetry={load} emptyMessage="Everything received has been invoiced." />
    </div>
  );
}
