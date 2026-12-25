import React, { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { mes } from "../api.js";
import DataTable from "../components/DataTable.jsx";
import ErrorNotice from "../components/ErrorNotice.jsx";
import { useFeedback } from "../feedback/FeedbackProvider.jsx";
import CustomerForm from "../dispatch/CustomerForm.jsx";
import { STATUS_LABEL, allowed, buildCreateBody, buildLines, listQuery, totalsRows } from "../dispatch/model.js";
import { Badge, Banner, Breadcrumbs, Button, Field, Input, KeyValues, MenuButton, Page, RecordHeader, SavedViews, Section, Steps, Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/index.ts";

// Dispatch: the finished goods that leave for a customer. An order is what is to be made; a dispatch list is what is sent out, and one order can be
// sent in several lists. The server holds every rule; this page checks the obvious mistakes first and shows the server's answer plainly.
// The address says what shows:  ?view=sent  a list  ·  ?list=DSP-000001  one dispatch list  ·  ?new=1  the form for a new one.

const VIEWS = [
  { key: "open", label: "To send", status: "DRAFT,READY" },
  { key: "sent", label: "On the way", status: "DISPATCHED" },
  { key: "delivered", label: "Delivered", status: "DELIVERED" },
  { key: "cancelled", label: "Cancelled", status: "CANCELLED" },
  { key: "all", label: "All", status: "" },
];
const TONE = { DRAFT: "neutral", READY: "attention", DISPATCHED: "info", DELIVERED: "good", CANCELLED: "neutral" };
const PATH = ["DRAFT", "READY", "DISPATCHED", "DELIVERED"];
const when = (v) => (v ? new Date(v).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "");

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

const Problems = ({ list }) =>
  list?.length ? (
    <Banner tone="alert">
      <ul className="m-0 list-none p-0">{list.map((e) => <li key={e}>{e}</li>)}</ul>
    </Banner>
  ) : null;

/** An order's finished goods: tick free units, give a quantity of a lot. `onSubmit(lines)` is called with the lines the server takes. */
function GoodsPicker({ submitLabel, onSubmit, busy, initialOrder = "", children }) {
  const [order, setOrder] = useState(initialOrder);
  const [asked, setAsked] = useState(initialOrder || null);
  const [picked, setPicked] = useState({ serials: {}, lots: {} });
  const [problems, setProblems] = useState([]);
  const goods = useAsync(() => (asked ? mes.finishedGoods(asked) : null), asked || "none");
  const data = goods.data;
  const show = () => (setAsked(order.trim()), setPicked({ serials: {}, lots: {} }), setProblems([]));
  return (
    <div className="flex flex-col gap-4" role="group" aria-label="Finished goods">
      <div className="flex flex-wrap items-end gap-2">
        <div className="w-60"><Field label="Work order"><Input value={order} onChange={(e) => setOrder(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && order.trim()) { e.preventDefault(); show(); } }} placeholder="WO-000001" /></Field></div>
        <Button variant="secondary" disabled={!order.trim()} onClick={show}>Show finished goods</Button>
      </div>
      {asked && goods.error ? <ErrorNotice error={goods.error} ctx={{ method: "GET" }} /> : null}
      {data ? (
        <>
          <dl className="m-0 grid grid-cols-3 gap-3 sm:grid-cols-6" aria-label={`${data.work_order.number} totals`}>
            {totalsRows(data.totals).map(([k, v]) => (
              <div key={k} className="rounded-ui border border-solid border-border bg-surface-2 px-3 py-2">
                <dt className="text-xs text-muted">{k}</dt>
                <dd className="m-0 text-lg font-semibold tabular-nums">{v}</dd>
              </div>
            ))}
          </dl>
          {data.serials.length ? (
            <div className="overflow-x-auto">
              <table aria-label="Finished units">
                <thead><tr><th className="w-12">Pick</th><th>Unit</th><th>Where it is</th></tr></thead>
                <tbody>
                  {data.serials.map((s) => (
                    <tr key={s.id}>
                      <td><input type="checkbox" className="h-5 w-5" aria-label={`Pick ${s.serial_number}`} disabled={s.state !== "FREE"} checked={Boolean(picked.serials[s.id])} onChange={(e) => setPicked({ ...picked, serials: { ...picked.serials, [s.id]: e.target.checked } })} /></td>
                      <td><span className="font-semibold">{s.serial_number}</span> <span className="text-muted">{s.item_number}</span></td>
                      <td>{s.state === "FREE" ? <Badge tone="good" size="small">Free</Badge> : <span className="text-muted">{s.state === "DISPATCHED" ? "Sent on" : "On"} {s.dispatch_list}</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
          {data.lots.length ? (
            <div className="overflow-x-auto">
              <table aria-label="Finished lots">
                <thead><tr><th>Lot</th><th className="text-right">Made</th><th className="text-right">On open lists</th><th className="text-right">Sent</th><th className="text-right">Free</th><th>Quantity to send</th></tr></thead>
                <tbody>
                  {data.lots.map((l) => (
                    <tr key={l.id}>
                      <td><span className="font-semibold">{l.lot_number}</span> <span className="text-muted">{l.item_number}</span></td>
                      <td className="text-right tabular-nums">{l.made} {l.uom}</td>
                      <td className="text-right tabular-nums">{l.on_open_lists}</td>
                      <td className="text-right tabular-nums">{l.dispatched}</td>
                      <td className="text-right font-semibold tabular-nums">{l.free}</td>
                      <td><Input inputMode="decimal" className="h-9 w-28" aria-label={`Quantity of ${l.lot_number}`} disabled={l.free <= 0} value={picked.lots[l.id] ?? ""} onChange={(e) => setPicked({ ...picked, lots: { ...picked.lots, [l.id]: e.target.value } })} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
          {!data.serials.length && !data.lots.length ? <p className="m-0 text-sm text-muted">This order has made no finished goods yet.</p> : null}
          {children}
          <Problems list={problems} />
          <Button
            className="self-start"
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
          </Button>
        </>
      ) : <p className="m-0 text-sm text-muted">Type the work order whose goods are leaving, then show what it has made.</p>}
    </div>
  );
}

function NewList({ onCreated, onCancel }) {
  const [form, setForm] = useState({ customer: "", customer_ref: "", ship_to: "", carrier: "", planned_date: "" });
  const w = useWrite(onCreated);
  const set = (patch) => setForm((f) => ({ ...f, ...patch }));
  return (
    <div className="flex flex-col gap-4">
      <Breadcrumbs items={[{ label: "Production" }, { label: "Dispatch", onClick: onCancel }, { label: "New dispatch list" }]} />
      <div>
        <h1 className="m-0 text-2xl font-semibold">New dispatch list</h1>
        <p className="m-0 mt-1 text-sm text-muted">Pick the finished units and lot quantities that leave together, and where they go.</p>
      </div>
      <section aria-label="New dispatch list" className="flex flex-col gap-4">
        <ErrorNotice error={w.error} ctx={{ method: "POST" }} onDismiss={w.clear} />
        <Section title="Goods">
          <GoodsPicker
            submitLabel="Create dispatch list"
            busy={w.busy}
            onSubmit={async (lines) => Boolean(await w.run(() => mes.createDispatchList(buildCreateBody(form, lines)), "Dispatch list created."))}
          >
            <div className="flex flex-col gap-3 border-0 border-t border-solid border-border pt-4">
              <h3 className="m-0 text-base font-semibold">Where it goes</h3>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                <Field label="Customer (the order's, when empty)"><Input value={form.customer} onChange={(e) => set({ customer: e.target.value })} /></Field>
                <Field label="Customer reference"><Input value={form.customer_ref} onChange={(e) => set({ customer_ref: e.target.value })} /></Field>
                <Field label="Ship to"><Input value={form.ship_to} onChange={(e) => set({ ship_to: e.target.value })} /></Field>
                <Field label="Carrier"><Input value={form.carrier} onChange={(e) => set({ carrier: e.target.value })} /></Field>
                <Field label="Planned date"><Input type="date" value={form.planned_date} onChange={(e) => set({ planned_date: e.target.value })} /></Field>
              </div>
            </div>
          </GoodsPicker>
        </Section>
        <Button variant="secondary" className="self-start" onClick={onCancel}>Cancel</Button>
      </section>
    </div>
  );
}

function Detail({ number, onChanged, onBack }) {
  const { status, data, error, reload } = useAsync(() => mes.dispatchList(number), number);
  const [ask, setAsk] = useState(null); // "dispatch" | "cancel" while its box is open
  const [text, setText] = useState({ carrier: "", tracking_ref: "", reason: "" });
  const [problems, setProblems] = useState([]);
  const [tab, setTab] = useState("goods");
  const done = async () => {
    reload();
    setAsk(null);
    onChanged?.();
  };
  const w = useWrite(done);
  const crumbs = <Breadcrumbs items={[{ label: "Production" }, { label: "Dispatch", onClick: onBack }, { label: number }]} />;
  if (status === "loading" && !data) return <div className="flex flex-col gap-4">{crumbs}<p role="status" className="text-muted">Loading the dispatch list…</p></div>;
  if (error && !data) return <div className="flex flex-col gap-4">{crumbs}<ErrorNotice error={error} ctx={{ method: "GET" }} onRetry={reload} /></div>;
  const d = data;
  const can = allowed(d.status);
  const step = (name, body, message) => w.run(() => mes.dispatchStep(d.number, name, body), message);
  const at = PATH.indexOf(d.status);
  const path = PATH.map((s, i) => ({ label: STATUS_LABEL[s], state: at < 0 ? "todo" : i < at || (i === at && s === "DELIVERED") ? "done" : i === at ? "current" : "todo" }));
  const more = can.cancel ? [{ label: "Cancel list", hint: "Takes the goods off it", onSelect: () => { setAsk("cancel"); setProblems([]); } }] : [];
  const openBox = (which) => { setAsk(which); setProblems([]); if (which === "dispatch") setText((t) => ({ ...t, carrier: t.carrier || d.carrier || "" })); };

  return (
    <section className="flex flex-col gap-4" aria-label={`Dispatch list ${d.number}`}>
      {crumbs}
      <RecordHeader
        title={d.customer || d.number}
        status={<Badge tone={TONE[d.status]}>{STATUS_LABEL[d.status]}</Badge>}
        meta={[d.number, d.customer_ref, d.ship_to ? `to ${d.ship_to}` : null].filter(Boolean).join(" · ")}
        actions={
          <div role="group" aria-label="Steps" className="flex flex-wrap items-center gap-2">
            {can.release ? <Button size="small" disabled={w.busy || !d.lines.length} title={d.lines.length ? undefined : "Add goods first"} onClick={() => step("release", {}, "Marked ready.")}>Mark ready</Button> : null}
            {can.dispatch ? <Button size="small" disabled={w.busy} onClick={() => openBox("dispatch")}>Dispatch</Button> : null}
            {can.deliver ? <Button size="small" disabled={w.busy} onClick={() => step("deliver", {}, "Marked delivered.")}>Mark delivered</Button> : null}
            {can.reopen ? <Button size="small" variant="secondary" disabled={w.busy} onClick={() => step("reopen", {}, "Back to draft.")}>Back to draft</Button> : null}
            {more.length ? <MenuButton label="More" items={more} /> : null}
          </div>
        }
      >
        {d.status !== "CANCELLED" ? <Steps label="Progress" steps={path} /> : null}
        {ask === "dispatch" ? (
          <div className="flex max-w-xl flex-col gap-3 rounded-ui border border-solid border-border bg-surface-2 p-3" role="group" aria-label="Dispatch">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label="Carrier"><Input value={text.carrier} onChange={(e) => setText({ ...text, carrier: e.target.value })} autoFocus /></Field>
              <Field label="Tracking reference"><Input value={text.tracking_ref} onChange={(e) => setText({ ...text, tracking_ref: e.target.value })} /></Field>
            </div>
            <div className="flex gap-2">
              <Button size="small" disabled={w.busy} onClick={() => step("dispatch", { ...(text.carrier.trim() ? { carrier: text.carrier.trim() } : {}), ...(text.tracking_ref.trim() ? { tracking_ref: text.tracking_ref.trim() } : {}) }, "Dispatched.")}>Dispatch now</Button>
              <Button size="small" variant="secondary" onClick={() => setAsk(null)}>Not now</Button>
            </div>
          </div>
        ) : null}
        {ask === "cancel" ? (
          <div className="flex max-w-xl flex-col gap-3 rounded-ui border border-solid border-border bg-surface-2 p-3" role="group" aria-label="Cancel">
            <Field label="Reason for cancelling"><Input value={text.reason} onChange={(e) => setText({ ...text, reason: e.target.value })} autoFocus /></Field>
            <div className="flex gap-2">
              <Button
                size="small"
                variant="danger"
                disabled={w.busy}
                onClick={async () => {
                  if (!text.reason.trim()) return setProblems(["Say why it is cancelled."]);
                  setProblems([]);
                  await step("cancel", { reason: text.reason.trim() }, "Dispatch list cancelled.");
                }}
              >
                Cancel list
              </Button>
              <Button size="small" variant="secondary" onClick={() => setAsk(null)}>Keep it</Button>
            </div>
          </div>
        ) : null}
      </RecordHeader>

      <ErrorNotice error={w.error} ctx={{ method: "POST" }} onDismiss={w.clear} />
      <Problems list={problems} />
      {d.cancel_reason ? <Banner tone="info">Cancelled: {d.cancel_reason}</Banner> : null}

      <div className="flex flex-wrap items-start gap-4">
        <div className="min-w-0 flex-[999_1_560px]">
          <Tabs value={tab} onValueChange={setTab}>
            <TabsList aria-label="Dispatch list sections">
              <TabsTrigger value="goods">Goods ({d.lines.length})</TabsTrigger>
              <TabsTrigger value="form">Delivery form</TabsTrigger>
            </TabsList>
            <TabsContent value="goods">
              <div className="flex flex-col gap-4">
                <Section title="Goods on the list">
                  {d.lines.length ? (
                    <div className="overflow-x-auto">
                      <table aria-label="Goods on the list">
                        <thead><tr><th>Item</th><th>Unit or lot</th><th className="text-right">Quantity</th><th>Order</th>{can.addGoods ? <th /> : null}</tr></thead>
                        <tbody>
                          {d.lines.map((l) => (
                            <tr key={l.id}>
                              <td className="font-semibold">{l.item_number}</td>
                              <td>{l.serial_number ? `Serial ${l.serial_number}` : `Lot ${l.lot_number}`}</td>
                              <td className="text-right tabular-nums">{l.quantity} {l.uom}</td>
                              <td>{l.work_order}</td>
                              {can.addGoods ? <td className="text-right"><Button size="small" variant="secondary" disabled={w.busy} onClick={() => w.run(() => mes.removeDispatchLine(d.number, l.id), "Taken off the list.")}>Take off</Button></td> : null}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : <p className="m-0 text-sm text-muted">Nothing on this list yet.</p>}
                </Section>
                {can.addGoods ? (
                  <Section title="Add goods">
                    <GoodsPicker submitLabel="Add to list" busy={w.busy} initialOrder="" onSubmit={async (lines) => Boolean(await w.run(() => mes.addDispatchLines(d.number, lines), "Goods added."))} />
                  </Section>
                ) : null}
              </div>
            </TabsContent>
            <TabsContent value="form">
              <Section title="Delivery form">
                <CustomerForm number={d.number} status={d.status} customer={d.customer} onChanged={done} />
              </Section>
            </TabsContent>
          </Tabs>
        </div>
        <aside className="grid min-w-0 flex-[1_1_300px] content-start gap-4 sm:grid-cols-2 xl:max-w-sm xl:grid-cols-1">
          <Section title="Summary">
            <KeyValues columns={1} items={[
              { label: "Customer", value: d.customer || "Not set" },
              { label: "Their reference", value: d.customer_ref || "None" },
              { label: "Ship to", value: d.ship_to || "Not set" },
              { label: "Orders", value: d.work_orders.length ? d.work_orders.join(", ") : "No goods yet" },
              { label: "Planned", value: d.planned_date || "Not set" },
              { label: "Carrier", value: d.carrier || "Not set" },
              ...(d.tracking_ref ? [{ label: "Tracking", value: d.tracking_ref }] : []),
              ...(d.dispatched_at ? [{ label: "Sent", value: when(d.dispatched_at) }] : []),
              ...(d.delivered_at ? [{ label: "Delivered", value: when(d.delivered_at) }] : []),
            ]} />
          </Section>
        </aside>
      </div>
    </section>
  );
}

export default function DispatchPage() {
  const [params, setParams] = useSearchParams();
  const view = VIEWS.find((v) => v.key === params.get("view")) || VIEWS[0];
  const open = params.get("list");
  const creating = params.get("new") === "1";
  const [filters, setFilters] = useState({ q: "", workOrder: "" });
  const query = listQuery({ ...filters, status: view.status });
  const list = useAsync(() => mes.dispatchLists(query), query);
  const items = list.data?.items || [];

  const go = (next = {}) => {
    const p = new URLSearchParams();
    if (view.key !== "open") p.set("view", view.key);
    Object.entries(next).forEach(([k, v]) => (v ? p.set(k, v) : p.delete(k)));
    setParams(p);
  };

  const columns = [
    {
      key: "number", header: "Dispatch list", sortable: true,
      render: (d) => (
        <button type="button" aria-label={d.number} onClick={() => go({ list: d.number })} className="flex cursor-pointer flex-col items-start border-0 bg-transparent p-0 text-left">
          <span className="font-semibold text-accent hover:underline">{d.customer || d.number}</span>
          <span className="text-xs text-muted">{d.number}{d.customer_ref ? ` · ${d.customer_ref}` : ""}</span>
        </button>
      ),
    },
    { key: "status", header: "Status", render: (d) => <Badge tone={TONE[d.status]} size="small">{STATUS_LABEL[d.status]}</Badge> },
    { key: "unit_count", header: "Units", align: "right", sortable: true, render: (d) => <span className="tabular-nums">{d.unit_count}</span> },
    { key: "work_orders", header: "Orders", render: (d) => (d.work_orders || []).join(", ") || <span className="text-muted">None</span> },
    { key: "planned_date", header: "Planned", sortable: true, render: (d) => d.planned_date || <span className="text-muted">Not set</span> },
  ];

  let body;
  if (creating) {
    body = <NewList onCancel={() => go({})} onCreated={(created) => { list.reload(); if (created?.number) go({ list: created.number }); }} />;
  } else if (open) {
    body = <Detail key={open} number={open} onChanged={list.reload} onBack={() => go({})} />;
  } else {
    const filtered = Boolean(filters.q.trim() || filters.workOrder.trim());
    body = (
      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="m-0 text-2xl font-semibold">Dispatch</h1>
            <p className="m-0 mt-1 text-sm text-muted">Finished goods leaving for a customer. One order can be sent in several lists.</p>
          </div>
          <Button onClick={() => go({ new: "1" })}>New dispatch list</Button>
        </div>
        <SavedViews label="Dispatch views" views={VIEWS} value={view.key} onChange={(k) => { const p = new URLSearchParams(); if (k !== "open") p.set("view", k); setParams(p); }} />
        <DataTable
          label="Dispatch lists"
          noun="dispatch lists"
          columns={columns}
          rows={items}
          rowKey={(d) => d.number}
          loading={list.status === "loading"}
          error={list.error}
          onRetry={list.reload}
          isFiltered={filtered}
          emptyMessage={view.key === "open" ? "Nothing waiting to be sent." : "No dispatch lists here."}
          emptyFilteredMessage="No dispatch lists match."
          emptyAction={view.key === "open" && !filtered ? <Button size="small" onClick={() => go({ new: "1" })}>New dispatch list</Button> : null}
          toolbar={
            <div className="flex w-full flex-wrap items-center gap-2 pb-3">
              <Input type="search" aria-label="Search dispatch lists" placeholder="Search customer, reference or number" value={filters.q} onChange={(e) => setFilters({ ...filters, q: e.target.value })} className="h-10 max-w-sm flex-[1_1_240px] text-sm" />
              <Input aria-label="Work order" placeholder="Work order" value={filters.workOrder} onChange={(e) => setFilters({ ...filters, workOrder: e.target.value })} className="h-10 w-40 text-sm" />
            </div>
          }
        />
      </div>
    );
  }
  return <Page>{body}</Page>;
}
