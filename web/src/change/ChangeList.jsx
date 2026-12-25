import React, { useMemo, useState } from "react";
import DataTable from "../components/DataTable.jsx";
import { Badge, Button, Input, Select } from "../ui/index.ts";
import { CLOSED_KINDS, KINDS, toneOfKind, toneOfPriority, words } from "./changeModel.js";

// One list of change records (requests, orders or notices): a search, an open / all filter, and the customer's own property
// columns. The number opens the record; steps are taken on the record, where there is room to say what they do.

export default function ChangeList({ kind, rows, loading, error, onRetry, onOpen, onNew, propertyColumns, orders = [] }) {
  const meta = KINDS[kind];
  const [text, setText] = useState("");
  const [scope, setScope] = useState("open");

  const shown = useMemo(() => {
    const q = text.trim().toLowerCase();
    return rows.filter((e) => {
      if (scope === "open" && CLOSED_KINDS.includes(e.status_kind)) return false;
      return !q || `${meta.number(e)} ${e.title} ${e.category || ""} ${e.status_label || e.status}`.toLowerCase().includes(q);
    });
  }, [rows, text, scope, kind, meta]);

  const orderNumber = (id) => orders.find((o) => o.id === id)?.order_number || id;

  const columns = [
    {
      key: "title", header: meta.short === "ECR" ? "Request" : meta.short === "ECO" ? "Order" : "Notice", sortable: true,
      render: (e) => (
        <button type="button" aria-label={`Open ${meta.number(e)}`} onClick={() => onOpen(e)} className="flex cursor-pointer flex-col items-start border-0 bg-transparent p-0 text-left">
          <span className="font-semibold text-accent hover:underline">{e.title || meta.number(e)}</span>
          <span className="text-xs text-muted">{meta.number(e)}</span>
        </button>
      ),
    },
    { key: "status", header: "Status", render: (e) => <Badge tone={toneOfKind(e.status_kind)} size="small">{e.status_label || words(e.status)}</Badge> },
    ...(kind === "request" ? [
      { key: "priority", header: "Priority", sortable: true, render: (e) => <Badge tone={toneOfPriority(e.priority)} size="small">{words(e.priority)}</Badge> },
      { key: "category", header: "Category", sortable: true, render: (e) => words(e.category) },
    ] : []),
    ...(kind === "order" ? [
      { key: "effective_strategy", header: "Takes effect", render: (e) => words(e.effective_strategy) || <span className="text-muted">Not set</span> },
      { key: "baseline_id", header: "Baseline", render: (e) => (e.baseline_id ? `#${e.baseline_id}` : <span className="text-muted">Not released</span>) },
    ] : []),
    ...(kind === "notice" ? [{ key: "change_order_id", header: "For order", render: (e) => orderNumber(e.change_order_id) }] : []),
    ...(propertyColumns?.columns || []),
  ];

  const filtered = Boolean(text.trim()) || scope === "open";
  return (
    <DataTable
      label={meta.plural}
      noun={meta.plural.toLowerCase()}
      columns={columns}
      rows={shown}
      loading={loading}
      error={error}
      onRetry={onRetry}
      isFiltered={filtered && rows.length > 0}
      emptyMessage={`No ${meta.plural.toLowerCase()} yet`}
      emptyFilteredMessage={scope === "open" && !text.trim() ? `No open ${meta.plural.toLowerCase()}. Choose “All” to see closed ones.` : `No ${meta.plural.toLowerCase()} match the search.`}
      emptyAction={onNew && !text ? <Button size="small" onClick={onNew}>New {meta.noun}</Button> : null}
      toolbar={
        <div className="flex w-full flex-wrap items-center gap-2 pb-3">
          <Input type="search" aria-label={`Search ${meta.plural.toLowerCase()}`} placeholder="Search number or title" value={text} onChange={(e) => setText(e.target.value)} className="h-10 max-w-sm flex-[1_1_240px] text-sm" />
          <Select aria-label="Show" value={scope} onChange={(e) => setScope(e.target.value)} className="h-10 w-auto text-sm">
            <option value="open">Open</option>
            <option value="all">All</option>
          </Select>
          {propertyColumns?.chooser}
        </div>
      }
    />
  );
}
