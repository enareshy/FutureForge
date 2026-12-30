import React, { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { ProjectPicker } from "../projects/ProjectPicker.tsx";
import { useFloorLive } from "../live/useLive.ts";
import { mes } from "../api.js";
import DataTable from "../components/DataTable.jsx";
import { formatError } from "../errors.js";
import { useFeedback } from "../feedback/FeedbackProvider.jsx";
import { useDebouncedValue } from "../hooks.js";
import MaterialBadge, { useMaterialOutlooks } from "./schedule/MaterialBadge.jsx";
import WorkOrderRecord from "../production/WorkOrderRecord.jsx";
import { WO_TONE } from "../production/workOrderTones.js";
import { buildWorkOrderBody, dispatchRange, groupByDay, minutesLabel, statusLabel, stepState, whenLabel, wipQuery } from "../production/model.js";
import { Badge, Banner, Button, Drawer, Field, Input, Page, SavedViews, Section, Select } from "../ui/index.ts";

// Work orders for planners and supervisors, on the same list / record templates as purchase orders. The address says what shows:
//   ?view=overdue|drafts|dispatch    the list on a view (the default is what is on the floor)
//   ?wo=WO-000012                    one work order
// The lists read what the server computes and refresh every half minute, and at once when something happens on the floor.

const REFRESH_MS = 30000;
const VIEWS = [
  { key: "floor", label: "On the floor" },
  { key: "overdue", label: "Overdue" },
  { key: "drafts", label: "Drafts" },
  { key: "dispatch", label: "Dispatch" },
];

function useLoad(loader, key) {
  const [state, setState] = useState({ status: "loading", data: null, error: null });
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    let live = true;
    Promise.resolve()
      .then(loader)
      .then((data) => live && setState({ status: "ready", data, error: null }))
      .catch((error) => live && setState((s) => ({ status: "error", data: s.data, error })));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, nonce]);
  useEffect(() => {
    const t = setInterval(() => setNonce((n) => n + 1), REFRESH_MS);
    return () => clearInterval(t);
  }, []);
  return { ...state, reload: useCallback(() => setNonce((n) => n + 1), []) };
}

function Tiles({ summary }) {
  const tiles = [
    ["On the board", summary.orders],
    ["In progress", summary.in_progress],
    ["Overdue", summary.overdue, summary.overdue > 0],
    ["Working now", summary.working_now],
  ];
  return (
    <div className="grid grid-cols-2 gap-3 md:grid-cols-4" aria-label="Summary">
      {tiles.map(([label, value, alert]) => (
        <div key={label} className="rounded-ui border border-solid border-border bg-surface px-4 py-3">
          <span className="block text-sm text-muted">{label}</span>
          <span className={`text-2xl font-semibold tabular-nums${alert ? " text-danger" : ""}`}>{value}</span>
        </div>
      ))}
    </div>
  );
}

/** The routing of an order as small chips: done, being worked on, next, waiting. */
function Routing({ order }) {
  const tones = { done: "good", working: "info", current: "attention", waiting: "neutral" };
  return (
    <span className="flex flex-wrap gap-1">
      {order.operations.map((o) => {
        const state = stepState(o, order.current_operation);
        return (
          <Badge key={o.code} size="small" tone={tones[state]} title={`${o.name}: ${o.accepted} accepted of ${o.received} received${o.working.length ? `; ${o.working.map((w) => `${w.operator}${w.paused ? " (paused)" : ""}`).join(", ")} working` : ""}`}>
            {o.code} {o.accepted}/{o.received}
          </Badge>
        );
      })}
    </span>
  );
}

function OrderTable({ view, onOpen, onNew }) {
  const [text, setText] = useState("");
  const q = useDebouncedValue(text, 300);
  const query = view === "drafts" ? wipQuery({ q, status: "DRAFT" }) : wipQuery({ q, overdue: view === "overdue" });
  const { status, data, error, reload } = useLoad(() => mes.wip(query), query);
  useFloorLive(reload); // an operation started, finished or blocked on the floor
  const rows = data?.items || [];
  const columns = [
    {
      key: "name", header: "Work order",
      render: (o) => (
        <button type="button" aria-label={`Open ${o.number}`} onClick={() => onOpen(o.number)} className="flex cursor-pointer flex-col items-start border-0 bg-transparent p-0 text-left">
          <span className="font-semibold text-accent hover:underline">{o.name || o.number}</span>
          <span className="text-xs text-muted">{o.number} · {o.quantity} {o.uom}</span>
        </button>
      ),
    },
    { key: "status", header: "Status", render: (o) => <span className="flex flex-wrap gap-1"><Badge size="small" tone={WO_TONE[o.status] || "neutral"}>{statusLabel(o.status)}</Badge>{o.overdue ? <Badge size="small" tone="alert">Overdue</Badge> : null}</span> },
    ...(view !== "drafts" ? [
      {
        key: "progress_percent", header: "Progress", sortable: true,
        render: (o) => (
          <span className="flex min-w-28 items-center gap-2">
            <span className="h-2 flex-1 overflow-hidden rounded-full bg-surface-2" role="progressbar" aria-valuenow={o.progress_percent} aria-valuemin={0} aria-valuemax={100} aria-label={`${o.number} progress`}>
              <span className="block h-full bg-accent" style={{ width: `${o.progress_percent}%` }} />
            </span>
            <span className="w-9 text-right text-sm tabular-nums">{o.progress_percent}%</span>
          </span>
        ),
      },
      { key: "operations", header: "Routing", render: (o) => <Routing order={o} /> },
      { key: "working_now", header: "Working now", align: "right", render: (o) => (o.working_now ? <span className="font-semibold tabular-nums">{o.working_now}</span> : <span className="text-muted">0</span>) },
    ] : []),
    { key: "due_date", header: "Due", sortable: true, render: (o) => (o.due_date ? <span className={o.overdue ? "font-semibold text-danger" : ""}>{o.due_date}</span> : <span className="text-muted">Not set</span>) },
  ];
  return (
    <div className="flex flex-col gap-4">
      {view !== "drafts" && data?.summary ? <Tiles summary={data.summary} /> : null}
      <DataTable
        label={VIEWS.find((v) => v.key === view)?.label || "Work orders"}
        noun="work orders"
        columns={columns}
        rows={rows}
        rowKey={(o) => o.number}
        loading={status === "loading"}
        error={error}
        onRetry={reload}
        isFiltered={Boolean(q)}
        emptyMessage={view === "drafts" ? "No drafts. A new work order starts as a draft until it is released." : view === "overdue" ? "Nothing is overdue." : "Nothing on the floor. Released and running work orders appear here."}
        emptyFilteredMessage="No work orders match the search."
        emptyAction={view === "drafts" && !q ? <Button size="small" onClick={onNew}>New work order</Button> : null}
        toolbar={
          <div className="flex w-full flex-wrap items-center gap-2 pb-3">
            <Input type="search" aria-label="Search work orders" placeholder="Number, name or reference" value={text} onChange={(e) => setText(e.target.value)} className="h-10 max-w-sm flex-[1_1_240px] text-sm" />
            <Button size="small" variant="ghost" className="ml-auto" onClick={reload}>Refresh</Button>
          </div>
        }
      />
    </div>
  );
}

function Dispatch({ onOpen }) {
  const [mode, setMode] = useState("today");
  const query = dispatchRange(mode);
  const { status, data, error, reload } = useLoad(() => mes.dispatch(query), query);
  const days = groupByDay(data?.items);
  const outlooks = useMaterialOutlooks((data?.items || []).map((r) => r.operation_id));
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="inline-flex rounded-ui border border-solid border-border bg-surface p-1" role="group" aria-label="Range">
          {[["today", "Today"], ["week", "Next 7 days"]].map(([key, label]) => (
            <button key={key} type="button" aria-pressed={mode === key} onClick={() => setMode(key)} className={`cursor-pointer rounded-md border-0 px-3 py-1.5 text-sm font-semibold ${mode === key ? "bg-accent text-accent-foreground" : "bg-transparent text-foreground"}`}>{label}</button>
          ))}
        </div>
        <Button size="small" variant="ghost" className="ml-auto" onClick={reload}>Refresh</Button>
      </div>
      {status === "loading" ? <p className="m-0 text-sm text-muted">Loading the dispatch list…</p> : null}
      {error ? <Banner tone="alert">{formatError(error, { method: "GET" })} <Button size="small" variant="secondary" onClick={reload}>Try again</Button></Banner> : null}
      {status === "ready" && !days.length ? <p className="m-0 rounded-ui border border-dashed border-border p-4 text-sm text-muted">No operation is scheduled in this range.</p> : null}
      {days.map(({ day, rows }) => (
        <Section key={day} title={day} aria-label={day}>
          <div className="overflow-x-auto">
            <table>
              <thead><tr><th>Start</th><th>Work order</th><th>Operation</th><th>Work centre</th><th>Resources</th><th className="text-right">Time</th><th>Material</th></tr></thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.operation_id}>
                    <td className="tabular-nums">{whenLabel(r.start).slice(11)}</td>
                    <td>
                      <button type="button" className="cursor-pointer border-0 bg-transparent p-0 font-semibold text-accent hover:underline" onClick={() => onOpen(r.work_order)}>{r.work_order}</button>
                      <span className="block text-xs text-muted">{r.work_order_name}</span>
                    </td>
                    <td>{r.operation} {r.operation_name}</td>
                    <td>{r.work_centre}</td>
                    <td className="text-sm">{r.resources.map((x) => x.code).join(", ")}</td>
                    <td className="text-right tabular-nums">{minutesLabel(r.planned_minutes)}</td>
                    <td><MaterialBadge outlook={outlooks[r.operation_id]} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Section>
      ))}
    </div>
  );
}

// A new work order, made from a released process plan.
function NewOrder({ onCancel, onCreated }) {
  const feedback = useFeedback();
  const plans = useLoad(() => mes.plans("?status=RELEASED&latest_only=true"), "plans");
  const [form, setForm] = useState({ plan: "", quantity: "", name: "", customer: "", reference: "", due_date: "", priority: "3", start_date: "", end_date: "", project_id: null });
  const [problems, setProblems] = useState([]);
  const [busy, setBusy] = useState(false);
  const [more, setMore] = useState(false);
  const set = (patch) => setForm((f) => ({ ...f, ...patch }));
  const submit = async (e) => {
    e.preventDefault();
    const built = buildWorkOrderBody(form);
    setProblems(built.errors || []);
    if (built.errors) return;
    setBusy(true);
    try {
      const created = await mes.createWorkOrder(built.body);
      feedback.success(`Work order ${created.number} created as a draft.`);
      onCreated(created.number);
    } catch (err) {
      setProblems([formatError(err, { method: "POST" })]);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form onSubmit={submit} className="flex flex-col gap-4" aria-label="New work order">
      <p className="m-0 text-sm text-muted">Made from a released process plan. It starts as a draft; release it to the floor from its page.</p>
      {problems.length ? <Banner tone="alert"><ul role="alert" className="m-0 pl-5">{problems.map((p) => <li key={p}>{p}</li>)}</ul></Banner> : null}
      <Field label="Process plan">
        <Select value={form.plan} onChange={(e) => set({ plan: e.target.value })} autoFocus>
          <option value="">Choose a released plan…</option>
          {(plans.data?.items || []).map((p) => <option key={p.id} value={`${p.code}@${p.revision}`}>{p.code} rev {p.revision} {p.name}</option>)}
        </Select>
      </Field>
      <ProjectPicker value={form.project_id} initialNumber={typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("project")} onChange={(id) => set({ project_id: id })} onPicked={(p) => { if (p) setForm((f) => (f.customer.trim() ? f : { ...f, customer: p.customer })); }} />
      <div className="grid grid-cols-2 gap-3">
        <Field label="Quantity"><Input inputMode="decimal" value={form.quantity} onChange={(e) => set({ quantity: e.target.value })} /></Field>
        <Field label="Due date"><Input type="date" value={form.due_date} onChange={(e) => set({ due_date: e.target.value })} /></Field>
      </div>
      <Field label="Name (optional)"><Input value={form.name} onChange={(e) => set({ name: e.target.value })} /></Field>
      <Field label="Priority">
        <Select value={form.priority} onChange={(e) => set({ priority: e.target.value })}>
          {[1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>{n}{n === 1 ? " (most urgent)" : n === 5 ? " (least urgent)" : ""}</option>)}
        </Select>
      </Field>
      <button type="button" className="self-start border-0 bg-transparent p-0 text-sm text-accent hover:underline" aria-expanded={more} onClick={() => setMore(!more)}>{more ? "Fewer options" : "More options: customer and planned dates"}</button>
      {more ? (
        <>
          <Field label="Customer"><Input value={form.customer} onChange={(e) => set({ customer: e.target.value })} /></Field>
          <Field label="Customer reference"><Input value={form.reference} onChange={(e) => set({ reference: e.target.value })} /></Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Start date"><Input type="date" value={form.start_date} onChange={(e) => set({ start_date: e.target.value })} /></Field>
            <Field label="End date"><Input type="date" value={form.end_date} onChange={(e) => set({ end_date: e.target.value })} /></Field>
          </div>
        </>
      ) : null}
      <div className="flex gap-2">
        <Button type="submit" disabled={busy}>Create work order</Button>
        <Button type="button" variant="secondary" onClick={onCancel}>Cancel</Button>
      </div>
    </form>
  );
}

export default function ProductionBoardPage() {
  const [params, setParams] = useSearchParams();
  const [adding, setAdding] = useState(false);
  const [version, setVersion] = useState(0); // bumped when an order changes, so the list reloads
  const view = VIEWS.some((v) => v.key === params.get("view")) ? params.get("view") : "floor";
  const wo = params.get("wo");
  const go = (next = {}) => {
    const p = new URLSearchParams();
    if (view !== "floor") p.set("view", view);
    Object.entries(next).forEach(([k, v]) => (v ? p.set(k, v) : p.delete(k)));
    setParams(p);
  };

  if (wo) {
    return (
      <Page>
        <WorkOrderRecord key={wo} number={wo} onBack={() => go({})} onChanged={() => setVersion((n) => n + 1)} />
      </Page>
    );
  }
  return (
    <Page>
      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="m-0 text-2xl font-semibold">Work orders</h1>
            <p className="m-0 mt-1 text-sm text-muted">What is on the floor, what is late and what runs next. Open an order to see what was done, by whom, and what it used.</p>
          </div>
          <Button onClick={() => setAdding(true)}>New work order</Button>
        </div>
        <SavedViews views={VIEWS} value={view} onChange={(v) => { const p = new URLSearchParams(); if (v !== "floor") p.set("view", v); setParams(p); }} label="Work order views" />
        {view === "dispatch" ? <Dispatch onOpen={(n) => go({ wo: n })} /> : <OrderTable key={`${view}:${version}`} view={view} onOpen={(n) => go({ wo: n })} onNew={() => setAdding(true)} />}
      </div>
      <Drawer open={adding} onClose={() => setAdding(false)} title="New work order">
        <NewOrder onCancel={() => setAdding(false)} onCreated={(n) => { setAdding(false); go({ wo: n }); }} />
      </Drawer>
    </Page>
  );
}
