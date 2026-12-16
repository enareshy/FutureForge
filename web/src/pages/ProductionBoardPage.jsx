import React, { useCallback, useEffect, useState } from "react";
import { useFloorLive } from "../live/useLive.ts";
import { mes } from "../api.js";
import ErrorNotice from "../components/ErrorNotice.jsx";
import { DataState } from "../components/states/States.jsx";
import { useFeedback } from "../feedback/FeedbackProvider.jsx";
import { useDebouncedValue } from "../hooks.js";
import MaterialBadge, { useMaterialOutlooks } from "./schedule/MaterialBadge.jsx";
import WorkOrderDetail from "../production/WorkOrderDetail.jsx";
import { STATUS_TONE, buildWorkOrderBody, dispatchRange, dueLabel, groupByDay, minutesLabel, statusLabel, stepState, whenLabel, wipQuery } from "../production/model.js";

// The production board for planners and supervisors: what is on the floor now (every released or running work order, where it stands and who is
// working on it) and what is dispatched (the operations to run today or this week). Read only: the page reads what the server computes, and
// refreshes itself every half minute so it can stay open on a screen.

const REFRESH_MS = 30000;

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
    ["Overdue", summary.overdue, summary.overdue > 0 ? "pb-out" : ""],
    ["Working now", summary.working_now],
  ];
  return (
    <div className="grid pb-tiles" aria-label="Summary">
      {tiles.map(([label, value, cls]) => (
        <div className="stat" key={label}>
          <span className="muted">{label}</span>
          <b className={cls || ""}>{value}</b>
        </div>
      ))}
    </div>
  );
}

function OrderRow({ order, selected, onOpen }) {
  const current = order.current_operation;
  return (
    <li className={`pb-row${selected ? " selected" : ""}${order.overdue ? " overdue" : ""}`}>
      <button type="button" className="pb-open" aria-pressed={selected} aria-label={`Open ${order.number}`} onClick={() => onOpen(order.number)}>
        <span className="pb-title">
          <strong>{order.number}</strong> {order.name}
          <span className={`badge ${STATUS_TONE[order.status] || ""}`}>{statusLabel(order.status)}</span>
          {order.overdue ? <span className="badge locked">Overdue</span> : null}
        </span>
        <span className="muted">
          {order.quantity} {order.uom} · {dueLabel(order)}
          {order.working_now ? ` · ${order.working_now} working now` : ""}
        </span>
        <span className="pb-bar" role="progressbar" aria-valuenow={order.progress_percent} aria-valuemin={0} aria-valuemax={100} aria-label={`${order.number} progress`}>
          <span style={{ width: `${order.progress_percent}%` }} />
        </span>
        <span className="pb-steps">
          {order.operations.map((o) => {
            const state = stepState(o, current);
            return (
              <span key={o.code} className={`pb-step ${state}`} title={`${o.name}: ${o.accepted} accepted of ${o.received} received`}>
                {o.code} <em>{o.accepted}/{o.received}</em>
                {o.working.length ? ` · ${o.working.map((w) => `${w.operator}${w.paused ? " (paused)" : ""}`).join(", ")}` : ""}
              </span>
            );
          })}
        </span>
      </button>
    </li>
  );
}

function Floor({ selected, onOpen }) {
  const [filters, setFilters] = useState({ q: "", overdue: false });
  const q = useDebouncedValue(filters.q, 300);
  const query = wipQuery({ q, overdue: filters.overdue });
  const { status, data, error, reload } = useLoad(() => mes.wip(query), query);
  useFloorLive(reload); // an operation started, finished or blocked on the floor
  const items = data?.items || [];
  const filtered = Boolean(q || filters.overdue);
  return (
    <>
      <div className="row">
        <label className="field grow">
          <span>Search work orders</span>
          <input value={filters.q} onChange={(e) => setFilters({ ...filters, q: e.target.value })} placeholder="Number, name or reference" />
        </label>
        <label className="sf-check">
          <input type="checkbox" checked={filters.overdue} onChange={(e) => setFilters({ ...filters, overdue: e.target.checked })} /> Overdue only
        </label>
        <button type="button" className="btn ghost" onClick={reload}>
          Refresh
        </button>
      </div>
      {data?.summary ? <Tiles summary={data.summary} /> : null}
      <DataState loading={status === "loading"} error={error} hasData={items.length > 0} isFiltered={filtered} noun="work orders" emptyTitle="Nothing on the floor" emptyMessage="Released and running work orders appear here." onClearFilters={() => setFilters({ q: "", overdue: false })} onRetry={reload}>
        <ul className="pb-list" aria-label="Work orders">
          {items.map((o) => (
            <OrderRow key={o.id} order={o} selected={selected === o.number} onOpen={onOpen} />
          ))}
        </ul>
      </DataState>
    </>
  );
}

function Dispatch({ onOpen }) {
  const [mode, setMode] = useState("today");
  const query = dispatchRange(mode);
  const { status, data, error, reload } = useLoad(() => mes.dispatch(query), query);
  const days = groupByDay(data?.items);
  const outlooks = useMaterialOutlooks((data?.items || []).map((r) => r.operation_id));
  return (
    <>
      <div className="row">
        <div className="pb-tabs" role="group" aria-label="Range">
          {[["today", "Today"], ["week", "Next 7 days"]].map(([key, label]) => (
            <button key={key} type="button" className={`btn ${mode === key ? "" : "ghost"}`} aria-pressed={mode === key} onClick={() => setMode(key)}>
              {label}
            </button>
          ))}
        </div>
        <button type="button" className="btn ghost" onClick={reload}>
          Refresh
        </button>
      </div>
      <DataState loading={status === "loading"} error={error} hasData={days.length > 0} noun="dispatched operations" emptyTitle="Nothing dispatched" emptyMessage="No operation is scheduled in this range." onRetry={reload}>
        {days.map(({ day, rows }) => (
          <section key={day} className="pb-day" aria-label={day}>
            <h4>{day}</h4>
            <table>
              <thead>
                <tr>
                  <th>Start</th>
                  <th>Work order</th>
                  <th>Operation</th>
                  <th>Work centre</th>
                  <th>Resources</th>
                  <th>Time</th>
                  <th>Material</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.operation_id}>
                    <td>{whenLabel(r.start).slice(11)}</td>
                    <td>
                      <button type="button" className="pb-link" onClick={() => onOpen(r.work_order)}>
                        {r.work_order}
                      </button>{" "}
                      <span className="muted">{r.work_order_name}</span>
                    </td>
                    <td>
                      {r.operation} {r.operation_name}
                    </td>
                    <td>{r.work_centre}</td>
                    <td>{r.resources.map((x) => x.code).join(", ")}</td>
                    <td>{minutesLabel(r.planned_minutes)}</td>
                    <td><MaterialBadge outlook={outlooks[r.operation_id]} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        ))}
      </DataState>
    </>
  );
}

// Not yet on the floor: drafts, to open and release.
function Drafts({ onOpen }) {
  const { status, data, error } = useLoad(() => mes.wip("?status=DRAFT"), "drafts");
  const items = data?.items || [];
  return (
    <DataState loading={status === "loading"} error={error} hasData={items.length > 0} noun="draft work orders" emptyTitle="No draft work orders" emptyMessage="A new work order starts as a draft until it is released to the floor.">
      <table aria-label="Draft work orders">
        <thead>
          <tr><th>Work order</th><th>Name</th><th>Quantity</th><th>Due</th></tr>
        </thead>
        <tbody>
          {items.map((o) => (
            <tr key={o.id}>
              <td>
                <button type="button" className="link" onClick={() => onOpen(o.number)}>
                  {o.number}
                </button>
              </td>
              <td>{o.name}</td>
              <td>{o.quantity} {o.uom}</td>
              <td>{o.due_date || ""}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </DataState>
  );
}

// A new work order, made from a released process plan.
function NewOrder({ onCreated }) {
  const feedback = useFeedback();
  const plans = useLoad(() => mes.plans("?status=RELEASED&latest_only=true"), "plans");
  const [form, setForm] = useState({ plan: "", quantity: "", name: "", customer: "", reference: "", due_date: "", priority: "3", start_date: "", end_date: "" });
  const [problems, setProblems] = useState([]);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const set = (patch) => setForm((f) => ({ ...f, ...patch }));
  const submit = async () => {
    const built = buildWorkOrderBody(form);
    setProblems(built.errors || []);
    if (built.errors) return;
    setBusy(true);
    setError(null);
    try {
      const created = await mes.createWorkOrder(built.body);
      feedback.success(`Work order ${created.number} created as a draft.`);
      onCreated(created.number);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="sk-form" aria-label="New work order">
      <h4>New work order</h4>
      <ErrorNotice error={error} ctx={{ method: "POST" }} onDismiss={() => setError(null)} />
      {problems.length ? (
        <ul className="sf-errors" role="alert">
          {problems.map((e) => (
            <li key={e}>{e}</li>
          ))}
        </ul>
      ) : null}
      <div className="row">
        <label className="field">
          <span>Process plan</span>
          <select value={form.plan} onChange={(e) => set({ plan: e.target.value })}>
            <option value="">Choose a released plan…</option>
            {(plans.data?.items || []).map((p) => (
              <option key={p.id} value={`${p.code}@${p.revision}`}>
                {p.code} rev {p.revision} {p.name}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Quantity</span>
          <input inputMode="decimal" value={form.quantity} onChange={(e) => set({ quantity: e.target.value })} />
        </label>
        <label className="field grow">
          <span>Name</span>
          <input value={form.name} onChange={(e) => set({ name: e.target.value })} />
        </label>
        <label className="field">
          <span>Customer</span>
          <input value={form.customer} onChange={(e) => set({ customer: e.target.value })} />
        </label>
        <label className="field">
          <span>Customer reference</span>
          <input value={form.reference} onChange={(e) => set({ reference: e.target.value })} />
        </label>
      </div>
      <div className="row">
        <label className="field">
          <span>Due date</span>
          <input type="date" value={form.due_date} onChange={(e) => set({ due_date: e.target.value })} />
        </label>
        <label className="field">
          <span>Start date</span>
          <input type="date" value={form.start_date} onChange={(e) => set({ start_date: e.target.value })} />
        </label>
        <label className="field">
          <span>End date</span>
          <input type="date" value={form.end_date} onChange={(e) => set({ end_date: e.target.value })} />
        </label>
        <label className="field">
          <span>Priority (1 most urgent)</span>
          <select value={form.priority} onChange={(e) => set({ priority: e.target.value })}>
            {[1, 2, 3, 4, 5].map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        </label>
        <button type="button" className="btn secondary" disabled={busy} onClick={submit}>
          Create work order
        </button>
      </div>
    </section>
  );
}

export default function ProductionBoardPage() {
  const [tab, setTab] = useState("floor");
  const [open, setOpen] = useState(null);
  const [version, setVersion] = useState(0); // bumped when the open order changes, so the lists behind it reload
  return (
    <div className="pb-page">
      <div className="page-head">
        <div>
          <h2>Production board</h2>
          <p className="muted">What is on the floor and what is dispatched. Open a work order to see what was done, by whom, and what it used.</p>
        </div>
      </div>
      <div className="pb-tabs" role="tablist" aria-label="Views">
        {[["floor", "On the floor"], ["dispatch", "Dispatch"], ["drafts", "Drafts"], ["new", "New work order"]].map(([key, label]) => (
          <button key={key} type="button" role="tab" aria-selected={tab === key} className={`btn ${tab === key ? "" : "ghost"}`} onClick={() => setTab(key)}>
            {label}
          </button>
        ))}
      </div>
      <div className={open ? "pb-split" : ""}>
        <div>
          {tab === "floor" ? <Floor key={version} selected={open} onOpen={setOpen} /> : null}
          {tab === "dispatch" ? <Dispatch onOpen={setOpen} /> : null}
          {tab === "drafts" ? <Drafts key={version} onOpen={setOpen} /> : null}
          {tab === "new" ? (
            <NewOrder
              onCreated={(number) => {
                setOpen(number);
                setTab("drafts");
              }}
            />
          ) : null}
        </div>
        {open ? <WorkOrderDetail key={open} number={open} onClose={() => setOpen(null)} onChanged={() => setVersion((n) => n + 1)} /> : null}
      </div>
    </div>
  );
}
