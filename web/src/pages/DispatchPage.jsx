import React, { useCallback, useEffect, useState } from "react";
import { mes } from "../api.js";
import ErrorNotice from "../components/ErrorNotice.jsx";
import { DataState } from "../components/states/States.jsx";
import { useFeedback } from "../feedback/FeedbackProvider.jsx";
import CustomerForm from "../dispatch/CustomerForm.jsx";
import { STATUS_LABEL, STATUS_TONE, allowed, buildCreateBody, buildLines, listQuery, totalsRows } from "../dispatch/model.js";

// Dispatch: the finished goods that leave for a customer. An order is what is to be made; a dispatch list is what is sent out, and one order can be
// sent in several lists. The server holds every rule; this page checks the obvious mistakes first and shows the server's answer plainly.

function useAsync(loader, key) {
  const [state, setState] = useState({ status: "loading", data: null, error: null });
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    let live = true;
    setState((s) => ({ ...s, status: "loading" }));
    Promise.resolve()
      .then(loader)
      .then((data) => live && setState({ status: "ready", data, error: null }))
      .catch((error) => live && setState({ status: "error", data: null, error }));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, nonce]);
  return { ...state, reload: useCallback(() => setNonce((n) => n + 1), []) };
}

function useWrite(onDone) {
  const feedback = useFeedback();
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const run = async (fn, message) => {
    setBusy(true);
    setError(null);
    try {
      const res = await fn();
      feedback.success(message);
      await onDone?.(res);
      return res;
    } catch (e) {
      setError(e);
      return null;
    } finally {
      setBusy(false);
    }
  };
  return { run, error, busy, clear: () => setError(null) };
}

const Errors = ({ list }) =>
  list?.length ? (
    <ul className="sf-errors" role="alert">
      {list.map((e) => (
        <li key={e}>{e}</li>
      ))}
    </ul>
  ) : null;

function Field({ label, children }) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
    </label>
  );
}

/** An order's finished goods: tick free units, give a quantity of a lot. `onSubmit(lines)` is called with the lines the server takes. */
function GoodsPicker({ submitLabel, onSubmit, busy, initialOrder = "", children }) {
  const [order, setOrder] = useState(initialOrder);
  const [asked, setAsked] = useState(initialOrder || null);
  const [picked, setPicked] = useState({ serials: {}, lots: {} });
  const [problems, setProblems] = useState([]);
  const goods = useAsync(() => (asked ? mes.finishedGoods(asked) : null), asked || "none");
  const data = goods.data;
  return (
    <div className="dp-picker" role="group" aria-label="Finished goods">
      <div className="row">
        <Field label="Work order">
          <input value={order} onChange={(e) => setOrder(e.target.value)} placeholder="WO-000001" />
        </Field>
        <button type="button" className="btn secondary" disabled={!order.trim()} onClick={() => (setAsked(order.trim()), setPicked({ serials: {}, lots: {} }), setProblems([]))}>
          Show finished goods
        </button>
      </div>
      {asked && goods.error ? <ErrorNotice error={goods.error} ctx={{ method: "GET" }} /> : null}
      {data ? (
        <>
          <dl className="sv-report" aria-label={`${data.work_order.number} totals`}>
            {totalsRows(data.totals).map(([k, v]) => (
              <div key={k}>
                <dt>{k}</dt>
                <dd>{v}</dd>
              </div>
            ))}
          </dl>
          {data.serials.length ? (
            <table aria-label="Finished units">
              <thead>
                <tr><th>Pick</th><th>Unit</th><th>State</th></tr>
              </thead>
              <tbody>
                {data.serials.map((s) => (
                  <tr key={s.id}>
                    <td>
                      <input type="checkbox" aria-label={`Pick ${s.serial_number}`} disabled={s.state !== "FREE"} checked={Boolean(picked.serials[s.id])} onChange={(e) => setPicked({ ...picked, serials: { ...picked.serials, [s.id]: e.target.checked } })} />
                    </td>
                    <td>{s.item_number} {s.serial_number}</td>
                    <td>{s.state === "FREE" ? "Free" : `${s.state === "DISPATCHED" ? "Sent on" : "On"} ${s.dispatch_list}`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : null}
          {data.lots.length ? (
            <table aria-label="Finished lots">
              <thead>
                <tr><th>Lot</th><th>Made</th><th>On open lists</th><th>Sent</th><th>Free</th><th>Quantity to send</th></tr>
              </thead>
              <tbody>
                {data.lots.map((l) => (
                  <tr key={l.id}>
                    <td>{l.item_number} {l.lot_number}</td>
                    <td>{l.made} {l.uom}</td>
                    <td>{l.on_open_lists}</td>
                    <td>{l.dispatched}</td>
                    <td>{l.free}</td>
                    <td>
                      <input inputMode="decimal" aria-label={`Quantity of ${l.lot_number}`} disabled={l.free <= 0} value={picked.lots[l.id] ?? ""} onChange={(e) => setPicked({ ...picked, lots: { ...picked.lots, [l.id]: e.target.value } })} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : null}
          {!data.serials.length && !data.lots.length ? <p className="muted">This order has made no finished goods yet.</p> : null}
          {children}
          <Errors list={problems} />
          <button
            type="button"
            className="btn secondary"
            disabled={busy}
            onClick={async () => {
              const built = buildLines(data, picked);
              setProblems(built.errors || []);
              if (built.errors) return;
              const ok = await onSubmit(built.lines, data);
              if (ok) {
                setPicked({ serials: {}, lots: {} });
                goods.reload();
              }
            }}
          >
            {submitLabel}
          </button>
        </>
      ) : null}
    </div>
  );
}

function NewList({ onCreated }) {
  const [form, setForm] = useState({ customer: "", customer_ref: "", ship_to: "", carrier: "", planned_date: "" });
  const w = useWrite(onCreated);
  const set = (patch) => setForm((f) => ({ ...f, ...patch }));
  return (
    <section className="sk-form" aria-label="New dispatch list">
      <h4>New dispatch list</h4>
      <ErrorNotice error={w.error} ctx={{ method: "POST" }} onDismiss={w.clear} />
      <GoodsPicker
        submitLabel="Create dispatch list"
        busy={w.busy}
        onSubmit={async (lines) => Boolean(await w.run(() => mes.createDispatchList(buildCreateBody(form, lines)), "Dispatch list created."))}
      >
        <div className="row">
          <Field label="Customer (the order's, when empty)">
            <input value={form.customer} onChange={(e) => set({ customer: e.target.value })} />
          </Field>
          <Field label="Customer reference">
            <input value={form.customer_ref} onChange={(e) => set({ customer_ref: e.target.value })} />
          </Field>
          <Field label="Ship to">
            <input value={form.ship_to} onChange={(e) => set({ ship_to: e.target.value })} />
          </Field>
          <Field label="Carrier">
            <input value={form.carrier} onChange={(e) => set({ carrier: e.target.value })} />
          </Field>
          <Field label="Planned date">
            <input type="date" value={form.planned_date} onChange={(e) => set({ planned_date: e.target.value })} />
          </Field>
        </div>
      </GoodsPicker>
    </section>
  );
}

function Detail({ number, onChanged }) {
  const { status, data, error, reload } = useAsync(() => mes.dispatchList(number), number);
  const [text, setText] = useState({ carrier: "", tracking_ref: "", reason: "" });
  const [problems, setProblems] = useState([]);
  const done = async () => {
    reload();
    onChanged?.();
  };
  const w = useWrite(done);
  if (status === "loading" && !data) return <p role="status" className="muted">Loading…</p>;
  if (error && !data) return <ErrorNotice error={error} ctx={{ method: "GET" }} />;
  const d = data;
  const can = allowed(d.status);
  const step = (name, body, message) => w.run(() => mes.dispatchStep(d.number, name, body), message);
  return (
    <section className="sv-detail" aria-label={`Dispatch list ${d.number}`}>
      <h3>
        {d.number} <span className={`pill ${STATUS_TONE[d.status]}`}>{STATUS_LABEL[d.status]}</span>
      </h3>
      <p>
        <strong>{d.customer}</strong>
        {d.customer_ref ? ` · ${d.customer_ref}` : ""}
        {d.ship_to ? ` · to ${d.ship_to}` : ""}
      </p>
      <p className="muted">
        {d.work_orders.length ? `Orders: ${d.work_orders.join(", ")}` : "No goods yet"}
        {d.planned_date ? ` · planned ${d.planned_date}` : ""}
        {d.carrier ? ` · ${d.carrier}` : ""}
        {d.tracking_ref ? ` · tracking ${d.tracking_ref}` : ""}
        {d.dispatched_at ? ` · sent ${new Date(d.dispatched_at).toLocaleString()}` : ""}
        {d.delivered_at ? ` · delivered ${new Date(d.delivered_at).toLocaleString()}` : ""}
      </p>
      <ErrorNotice error={w.error} ctx={{ method: "POST" }} onDismiss={w.clear} />
      <Errors list={problems} />
      {d.lines.length ? (
        <table aria-label="Goods on the list">
          <thead>
            <tr><th>Item</th><th>Unit or lot</th><th>Quantity</th><th>Order</th>{can.addGoods ? <th></th> : null}</tr>
          </thead>
          <tbody>
            {d.lines.map((l) => (
              <tr key={l.id}>
                <td>{l.item_number}</td>
                <td>{l.serial_number ? `Serial ${l.serial_number}` : `Lot ${l.lot_number}`}</td>
                <td>{l.quantity} {l.uom}</td>
                <td>{l.work_order}</td>
                {can.addGoods ? (
                  <td>
                    <button type="button" className="btn ghost" disabled={w.busy} onClick={() => w.run(() => mes.removeDispatchLine(d.number, l.id), "Taken off the list.")}>
                      Take off
                    </button>
                  </td>
                ) : null}
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="muted">Nothing on this list yet.</p>
      )}
      <CustomerForm number={d.number} status={d.status} customer={d.customer} onChanged={done} />
      {can.addGoods ? (
        <details>
          <summary>Add goods</summary>
          <GoodsPicker submitLabel="Add to list" busy={w.busy} onSubmit={async (lines) => Boolean(await w.run(() => mes.addDispatchLines(d.number, lines), "Goods added."))} />
        </details>
      ) : null}
      <div className="row" role="group" aria-label="Steps">
        {can.release ? <button type="button" className="btn" disabled={w.busy} onClick={() => step("release", {}, "Marked ready.")}>Mark ready</button> : null}
        {can.reopen ? <button type="button" className="btn secondary" disabled={w.busy} onClick={() => step("reopen", {}, "Back to draft.")}>Back to draft</button> : null}
        {can.deliver ? <button type="button" className="btn" disabled={w.busy} onClick={() => step("deliver", {}, "Marked delivered.")}>Mark delivered</button> : null}
      </div>
      {can.dispatch ? (
        <div className="row" role="group" aria-label="Dispatch">
          <Field label="Carrier">
            <input value={text.carrier} onChange={(e) => setText({ ...text, carrier: e.target.value })} />
          </Field>
          <Field label="Tracking reference">
            <input value={text.tracking_ref} onChange={(e) => setText({ ...text, tracking_ref: e.target.value })} />
          </Field>
          <button
            type="button"
            className="btn"
            disabled={w.busy}
            onClick={() => step("dispatch", { ...(text.carrier.trim() ? { carrier: text.carrier.trim() } : {}), ...(text.tracking_ref.trim() ? { tracking_ref: text.tracking_ref.trim() } : {}) }, "Dispatched.")}
          >
            Dispatch
          </button>
        </div>
      ) : null}
      {can.cancel ? (
        <div className="row" role="group" aria-label="Cancel">
          <label className="field grow">
            <span>Reason for cancelling</span>
            <input value={text.reason} onChange={(e) => setText({ ...text, reason: e.target.value })} />
          </label>
          <button
            type="button"
            className="btn ghost"
            disabled={w.busy}
            onClick={async () => {
              if (!text.reason.trim()) return setProblems(["Say why it is cancelled."]);
              setProblems([]);
              await step("cancel", { reason: text.reason.trim() }, "Dispatch list cancelled.");
            }}
          >
            Cancel list
          </button>
        </div>
      ) : null}
      {d.cancel_reason ? <p className="muted">Cancelled: {d.cancel_reason}</p> : null}
    </section>
  );
}

export default function DispatchPage() {
  const [filters, setFilters] = useState({ status: "", q: "", workOrder: "" });
  const [open, setOpen] = useState(null);
  const query = listQuery(filters);
  const list = useAsync(() => mes.dispatchLists(query), query);
  const items = list.data?.items || [];
  return (
    <div className="sv-page">
      <div className="page-head">
        <div>
          <h2>Dispatch</h2>
          <p className="muted">Finished goods leaving for a customer. One order can be sent in several lists.</p>
        </div>
      </div>
      <NewList onCreated={(created) => (list.reload(), created?.number && setOpen(created.number))} />
      <div className="row">
        <Field label="Status">
          <select value={filters.status} onChange={(e) => setFilters({ ...filters, status: e.target.value })}>
            <option value="">All</option>
            <option value="DRAFT,READY">Not yet sent</option>
            {Object.entries(STATUS_LABEL).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Order">
          <input value={filters.workOrder} onChange={(e) => setFilters({ ...filters, workOrder: e.target.value })} />
        </Field>
        <Field label="Search">
          <input value={filters.q} onChange={(e) => setFilters({ ...filters, q: e.target.value })} />
        </Field>
      </div>
      <DataState loading={list.status === "loading"} error={list.error} hasData={items.length > 0} isFiltered={Boolean(query)} noun="dispatch lists" emptyTitle="No dispatch lists" emptyMessage="Create one above from an order's finished goods.">
        <table aria-label="Dispatch lists">
          <thead>
            <tr><th>List</th><th>Customer</th><th>Reference</th><th>Units</th><th>Status</th><th>Planned</th></tr>
          </thead>
          <tbody>
            {items.map((d) => (
              <tr key={d.id}>
                <td>
                  <button type="button" className="link" onClick={() => setOpen(d.number)}>
                    {d.number}
                  </button>
                </td>
                <td>{d.customer}</td>
                <td>{d.customer_ref}</td>
                <td>{d.unit_count}</td>
                <td>{STATUS_LABEL[d.status]}</td>
                <td>{d.planned_date || ""}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </DataState>
      {open ? <Detail key={open} number={open} onChanged={list.reload} /> : null}
    </div>
  );
}
