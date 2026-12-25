import React, { useCallback, useEffect, useMemo, useState } from "react";
import { procurement } from "../../api.js";
import DataTable from "../../components/DataTable.jsx";
import { Badge, Banner, Button, Drawer, Input, KeyValues, MenuButton, SavedViews, Select, buttonVariants, toneForStatusKind } from "../../ui/index.ts";
import { money, ordersToCsv } from "../orderModel.js";

// The list of purchase orders: saved views, a server-side search and vendor filter, pages, and a preview beside the list, so a buyer can look an
// order over without leaving the list. Statuses are the customer's own; the badge colour follows the kind of status.

export const VIEWS = [
  { key: "mine", label: "My orders" },
  { key: "open", label: "Open" },
  { key: "waiting", label: "Waiting for me" },
  { key: "late", label: "Late" },
  { key: "due_week", label: "Due this week" },
  { key: "unacknowledged", label: "Not acknowledged" },
  { key: "at_vendor", label: "At vendors" },
  { key: "all", label: "All orders" },
];
// "open" is the list the home card "Open purchase orders" counts (server/services/personas/cards.ts).
const SERVER_VIEWS = ["open", "late", "due_week", "unacknowledged"];
const PAGE_SIZES = [25, 50, 100];

const today = () => new Date().toISOString().slice(0, 10);

function download(name, text) {
  if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return false;
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  return true;
}

function NumberButton({ number, onClick, current }) {
  return (
    <button type="button" onClick={onClick} aria-current={current || undefined} className="cursor-pointer whitespace-nowrap border-0 bg-transparent p-0 text-left font-semibold text-accent hover:underline">
      {number}
    </button>
  );
}

/** What deserves a look on a row: late, warnings, kept in the ERP; or, on "Waiting for me", the stage that waits. */
function attention(o, view) {
  if (view === "waiting") return `${o.stage?.label || ""}${o.revision_no ? ` (amendment ${o.revision_no})` : ""}${o.on_behalf_of ? " (as deputy)" : ""}`;
  const out = [];
  if (o.sent_at && !o.closed_at && o.next_due && o.next_due < today()) out.push(<Badge key="late" tone="alert" size="small">Late</Badge>);
  if (o.warnings?.length) out.push(<Badge key="warn" tone="attention" size="small">{o.warnings.length} warning{o.warnings.length === 1 ? "" : "s"}</Badge>);
  if (o.mode === "ERP") out.push(<Badge key="erp" size="small">ERP</Badge>);
  return out.length ? <span className="flex gap-1 whitespace-nowrap">{out}</span> : "";
}

/** A quick look at one order, in a panel over the right edge: the list stays where it is, and another row's number changes what it shows. */
function Preview({ number, onOpen, onClose }) {
  const [order, setOrder] = useState(null);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!number) return undefined;
    let live = true;
    setOrder(null);
    setError("");
    procurement.order(number).then((o) => live && setOrder(o)).catch((e) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [number]);

  return (
    <Drawer open={Boolean(number)} onClose={onClose} title={number ? `Preview of ${number}` : ""}>
      <div className="text-sm text-muted">{order ? `${order.vendor_code} ${order.vendor_name}` : error ? "" : "Loading…"}</div>
      {error ? <p role="alert" className="m-0 text-sm text-danger">{error}</p> : null}
      {order ? (
        <>
          <Badge tone={toneForStatusKind(order.status_kind)} size="small" className="self-start">{order.status_label || order.status}</Badge>
          {order.my_stage?.can_decide ? <Banner tone="attention">Waiting for your decision: {order.my_stage.label}</Banner> : null}
          <KeyValues
            items={[
              { label: "Total", value: money(order.total_minor, order.currency) },
              { label: "Next delivery", value: order.next_due || order.lines?.flatMap((l) => l.schedules || []).map((s) => s.confirmed_date || s.due_date).filter(Boolean).sort()[0] },
              { label: "Lines", value: String(order.lines?.length ?? 0) },
              { label: "Source", value: order.source_kind && order.source_kind !== "MANUAL" ? `${order.source_kind.toLowerCase()} ${order.source_ref}` : "Entered by hand" },
            ]}
          />
          {order.lines?.length ? (
            <ul aria-label="Preview lines" className="m-0 flex list-none flex-col gap-1 p-0 text-sm">
              {order.lines.slice(0, 5).map((l) => (
                <li key={l.id ?? l.line_no} className="flex justify-between gap-3 rounded-md bg-surface-2 px-3 py-2">
                  <span className="font-semibold">{l.line_no} · {l.item_number || l.description}</span>
                  <span className="whitespace-nowrap text-muted">{l.received_quantity}/{l.quantity} {l.uom}</span>
                </li>
              ))}
              {order.lines.length > 5 ? <li className="text-xs text-muted">and {order.lines.length - 5} more</li> : null}
            </ul>
          ) : null}
          {order.warnings?.length ? (
            <ul aria-label="Preview warnings" className="m-0 flex list-disc flex-col gap-1 pl-5 text-sm text-warn">
              {order.warnings.map((w) => <li key={w}>{w}</li>)}
            </ul>
          ) : null}
          <Button onClick={onOpen} className="self-start">Open order</Button>
        </>
      ) : null}
    </Drawer>
  );
}

export default function OrderList({ view, onView, onOpen, onNew, notify, vendors }) {
  const [text, setText] = useState("");
  const [q, setQ] = useState("");
  const [vendor, setVendor] = useState("");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(PAGE_SIZES[0]);
  const [data, setData] = useState({ items: [], total: 0 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [preview, setPreview] = useState(null);
  const [selected, setSelected] = useState([]);

  // The search goes to the server a moment after typing stops.
  useEffect(() => {
    const t = setTimeout(() => setQ(text.trim()), 300);
    return () => clearTimeout(t);
  }, [text]);
  useEffect(() => {
    setPage(1);
    setSelected([]);
  }, [view, q, vendor, pageSize]);

  const clientFiltered = view === "waiting" || view === "at_vendor";
  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      if (view === "at_vendor") setData(await procurement.outside("?view=at_vendor"));
      else if (view === "waiting") setData(await procurement.orderApprovals());
      else {
        const qs = new URLSearchParams();
        if (view === "mine") qs.set("mine", "1");
        if (SERVER_VIEWS.includes(view)) qs.set("view", view);
        if (q) qs.set("q", q);
        if (vendor) qs.set("vendor", vendor);
        qs.set("page", String(page));
        qs.set("pageSize", String(pageSize));
        setData(await procurement.orders(`?${qs}`));
      }
    } catch (e) {
      setError(e);
    } finally {
      setLoading(false);
    }
  }, [view, q, vendor, page, pageSize]);
  useEffect(() => {
    load();
  }, [load]);

  // "Waiting for me" and "At vendors" come whole from the server: search and vendor apply here.
  const rows = useMemo(() => {
    const items = data.items || [];
    if (!clientFiltered) return items;
    const needle = q.toLowerCase();
    return items.filter((o) => {
      const number = o.number || o.order || "";
      if (vendor && (o.vendor_code || o.vendor) !== vendor) return false;
      return !needle || `${number} ${o.vendor_code || ""} ${o.vendor_name || o.vendor || ""}`.toLowerCase().includes(needle);
    });
  }, [data, clientFiltered, q, vendor]);

  const orderKey = (o) => (o.revision_no ? `${o.number}-${o.revision_no}` : o.number);
  const exportCsv = (keys) => {
    const chosen = keys?.length ? rows.filter((r) => keys.includes(orderKey(r))) : rows;
    const ok = download(`purchase-orders-${view}.csv`, ordersToCsv(chosen));
    notify(ok ? `Exported ${chosen.length} order${chosen.length === 1 ? "" : "s"} to CSV.` : "This browser cannot save files.");
  };

  const orderColumns = [
    { key: "number", header: "Number", render: (o) => <NumberButton number={o.number} current={preview === o.number} onClick={() => setPreview(o.number)} /> },
    { key: "vendor", header: "Vendor", render: (o) => <span className="flex flex-col"><span className="whitespace-nowrap font-semibold">{o.vendor_name}</span><span className="text-xs text-muted">{o.vendor_code}</span></span> },
    { key: "status", header: "Status", render: (o) => <Badge tone={toneForStatusKind(o.status_kind)} size="small" className="whitespace-nowrap">{o.status_label || o.status}</Badge> },
    { key: "total", header: "Total", align: "right", render: (o) => <span className="whitespace-nowrap tabular-nums">{money(o.total_minor, o.currency)}</span> },
    { key: "next_due", header: "Next delivery", render: (o) => <span className="whitespace-nowrap">{o.next_due || ""}</span> },
    { key: "attention", header: view === "waiting" ? "Waiting stage" : "Attention", render: (o) => attention(o, view) },
  ];
  const vendorColumns = [
    { key: "order", header: "Order", render: (i) => <NumberButton number={i.order} onClick={() => onOpen(i.order)} /> },
    { key: "vendor", header: "Vendor" },
    { key: "work_order", header: "Work order" },
    { key: "operation", header: "Operation", render: (i) => `${i.operation} ${i.operation_name || ""}`.trim() },
    { key: "item", header: "Part" },
    { key: "sent", header: "Sent", align: "right" },
    { key: "returned_good", header: "Back", align: "right" },
    { key: "returned_rejected", header: "Spoiled", align: "right" },
    { key: "at_vendor", header: "At vendor", align: "right" },
    { key: "next_due", header: "Due", render: (i) => `${i.next_due || ""}${i.late ? " (late)" : ""}` },
  ];

  const filtered = Boolean(q || vendor);
  const emptyMessage = {
    mine: "You have no purchase orders yet.",
    waiting: "Nothing is waiting for your decision.",
    late: "No order is late.",
    due_week: "Nothing is due this week.",
    unacknowledged: "Every sent order has been acknowledged.",
    at_vendor: "Nothing is out at a vendor.",
    all: "There are no purchase orders yet.",
  }[view];

  const secondary = buttonVariants({ variant: "secondary" });
  return (
    <div className="flex flex-col gap-4">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="m-0 text-3xl font-bold tracking-tight">Purchase orders</h1>
        <div className="flex flex-wrap items-center gap-2">
          <MenuButton
            label="Create from"
            variantClass={secondary}
            items={[
              { label: "An approved requisition", hint: "Turn a requisition into an order", onSelect: () => onNew("requisition") },
              { label: "An award or contract", hint: "Release lines from an agreement", onSelect: () => onNew("agreement") },
              { label: "An outside operation", hint: "Send a work-order step to a vendor", onSelect: () => onNew("operation") },
            ]}
          />
          <Button onClick={() => onNew("manual")}>New order</Button>
        </div>
      </header>

      <SavedViews views={VIEWS} value={view} onChange={onView} label="Order views" />

      <div className="min-w-0">
          <DataTable
            label={VIEWS.find((v) => v.key === view)?.label || "Purchase orders"}
            noun="orders"
            columns={view === "at_vendor" ? vendorColumns : orderColumns}
            rows={rows}
            rowKey={view === "at_vendor" ? (i) => `${i.order}-${i.line_no}` : orderKey}
            loading={loading}
            error={error}
            onRetry={load}
            isFiltered={filtered}
            emptyMessage={emptyMessage}
            emptyFilteredMessage="No orders match the search."
            emptyAction={view === "mine" && !filtered ? <Button size="small" onClick={() => onNew("manual")}>New order</Button> : null}
            toolbar={
              <div className="flex w-full flex-wrap items-center gap-2 pb-3">
                <Input type="search" aria-label="Search orders" placeholder="Search number, vendor or ERP reference" value={text} onChange={(e) => setText(e.target.value)} className="h-10 max-w-sm flex-[1_1_240px] text-sm" />
                <Select aria-label="Vendor filter" value={vendor} onChange={(e) => setVendor(e.target.value)} className="h-10 w-auto max-w-xs text-sm">
                  <option value="">All vendors</option>
                  {vendors.map((v) => <option key={v.code} value={v.code}>{v.name} ({v.code})</option>)}
                </Select>
                <span className="flex-1" />
                {view === "at_vendor" ? null : <Button variant="secondary" size="small" onClick={() => exportCsv()} disabled={!rows.length}>Export CSV</Button>}
              </div>
            }
            selectable={view !== "at_vendor"}
            selectedKeys={selected}
            onSelectionChange={setSelected}
            rowLabel={(o) => o.number}
            bulkActions={(keys) => <Button variant="secondary" size="small" onClick={() => exportCsv(keys)}>Export selected</Button>}
            pagination={clientFiltered ? null : { page, pageSize, total: data.total ?? rows.length, onPageChange: setPage, onPageSizeChange: setPageSize, pageSizeOptions: PAGE_SIZES }}
            clientPagination={clientFiltered ? { pageSize: 25 } : null}
          />
      </div>
      <Preview number={view === "at_vendor" ? null : preview} onOpen={() => onOpen(preview)} onClose={() => setPreview(null)} />
    </div>
  );
}
