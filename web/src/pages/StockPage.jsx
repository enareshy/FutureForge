import React, { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Button, Drawer, Page, SavedViews } from "../ui/index.ts";
import { mes } from "../api.js";
import ErrorNotice from "../components/ErrorNotice.jsx";
import { DataState } from "../components/states/States.jsx";
import { useFeedback } from "../feedback/FeedbackProvider.jsx";
import { REQUEST_ACTIONS, REQUEST_TONE, buildIssueBody, buildRequestBody, buildStockBody, requestLabel, stockQuery } from "../stock/model.js";

// Stock: where material is, the ledger of every movement, requests for material (approve, reject, issue) and what a work order needs
// against what is on hand. The server holds every rule (stock cannot go below zero, an expired lot needs the override permission,
// an issue is all or nothing); this page checks the obvious mistakes first and shows the server's answer plainly.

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

function Errors({ list }) {
  return list?.length ? (
    <ul className="sf-errors" role="alert">
      {list.map((e) => (
        <li key={e}>{e}</li>
      ))}
    </ul>
  ) : null;
}

// Runs a write: shows the server's answer if it fails, a message and a reload if it works.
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
      await onDone?.();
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

function StockForm({ title, signed, locations, onDone, label }) {
  const [form, setForm] = useState({ item: "", lot_number: "", serial_number: "", location: "", quantity: "", reason: "" });
  const [problems, setProblems] = useState([]);
  const w = useWrite(onDone);
  const listId = `sk-locations-${signed ? "correct" : "receive"}`; // one list per form: ids must be unique on the page
  const set = (patch) => setForm((f) => ({ ...f, ...patch }));
  return (
    <section className="flex flex-col gap-3" aria-label={title}>
      <p className="m-0 text-sm text-muted">{signed ? "Set what is really there after a count. A positive quantity adds, a negative one removes; say why." : "Book material into a location, with its lot or serial number when it has one."}</p>
      <ErrorNotice error={w.error} ctx={{ method: "POST" }} onDismiss={w.clear} />
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label className="field">
          <span>Item</span>
          <input value={form.item} onChange={(e) => set({ item: e.target.value })} />
        </label>
        <label className="field">
          <span>Lot number</span>
          <input value={form.lot_number} onChange={(e) => set({ lot_number: e.target.value })} />
        </label>
        <label className="field">
          <span>Serial number</span>
          <input value={form.serial_number} onChange={(e) => set({ serial_number: e.target.value })} />
        </label>
        <label className="field">
          <span>Location</span>
          <input list={listId} value={form.location} onChange={(e) => set({ location: e.target.value })} />
        </label>
        <datalist id={listId}>{(locations || []).map((l) => <option key={l.code} value={l.code} label={l.name} />)}</datalist>
        <label className="field">
          <span>Quantity</span>
          <input inputMode="decimal" value={form.quantity} onChange={(e) => set({ quantity: e.target.value })} />
        </label>
        <label className="field grow">
          <span>{signed ? "Why (required)" : "Note"}</span>
          <input value={form.reason} onChange={(e) => set({ reason: e.target.value })} />
        </label>
      </div>
      <div className="flex gap-2">
        <button
          type="button"
          className="btn"
          disabled={w.busy}
          onClick={async () => {
            const built = buildStockBody(form, { signed });
            setProblems(built.errors || []);
            if (built.errors) return;
            const res = await w.run(() => (signed ? mes.adjust(built.body) : mes.receive(built.body)), label);
            if (res) setForm({ item: "", lot_number: "", serial_number: "", location: "", quantity: "", reason: "" });
          }}
        >
          {signed ? "Adjust" : "Receive"}
        </button>
      </div>
      <Errors list={problems} />
    </section>
  );
}

function OnHand({ locations }) {
  const [filters, setFilters] = useState({ item: "", location: "" });
  const query = stockQuery(filters);
  const { status, data, error, reload } = useAsync(() => mes.stock(query), query);
  const items = data?.items || [];
  const [panel, setPanel] = useState(null); // "receive" | "correct"
  return (
    <>
      <div className="flex flex-wrap items-end gap-3">
        <label className="field">
          <span>Item</span>
          <input type="search" value={filters.item} onChange={(e) => setFilters({ ...filters, item: e.target.value })} />
        </label>
        <label className="field">
          <span>Location</span>
          <input type="search" value={filters.location} onChange={(e) => setFilters({ ...filters, location: e.target.value })} />
        </label>
        <span className="ml-auto flex gap-2">
          <Button variant="secondary" onClick={() => setPanel("correct")}>Correct stock</Button>
          <Button onClick={() => setPanel("receive")}>Receive stock</Button>
        </span>
      </div>
      <DataState loading={status === "loading"} error={error} hasData={items.length > 0} isFiltered={Boolean(query)} noun="stock" emptyTitle="No stock recorded" emptyMessage="Receive material into a location to see it here." onClearFilters={() => setFilters({ item: "", location: "" })} onRetry={reload}>
        <table aria-label="On hand">
          <thead>
            <tr>
              <th>Item</th>
              <th>Lot or serial</th>
              <th>Location</th>
              <th>On hand</th>
              <th>Expires</th>
            </tr>
          </thead>
          <tbody>
            {items.map((r, i) => (
              <tr key={`${r.item_number}-${r.lot_number}-${r.serial_number}-${r.location}-${i}`}>
                <td>{r.item_number}</td>
                <td>{r.lot_number || r.serial_number || ""}</td>
                <td>{r.location}</td>
                <td className="tabular-nums">
                  {r.quantity} {r.uom}
                </td>
                <td className={r.expired ? "pb-out" : ""}>
                  {r.expires_on || ""}
                  {r.expired ? " (expired)" : ""}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </DataState>
      <Drawer open={panel === "receive"} onClose={() => setPanel(null)} title="Receive stock" className="legacy-surface">
        <StockForm title="Receive stock" signed={false} locations={locations} onDone={reload} label="Stock received." />
      </Drawer>
      <Drawer open={panel === "correct"} onClose={() => setPanel(null)} title="Correct stock" className="legacy-surface">
        <StockForm title="Correct stock" signed locations={locations} onDone={reload} label="Stock corrected." />
      </Drawer>
    </>
  );
}

function Movements() {
  const [filters, setFilters] = useState({ item: "", kind: "" });
  const query = (() => {
    const p = new URLSearchParams();
    if (filters.item.trim()) p.set("item", filters.item.trim());
    if (filters.kind) p.set("kind", filters.kind);
    const t = p.toString();
    return t ? `?${t}` : "";
  })();
  const { status, data, error, reload } = useAsync(() => mes.movements(query), query);
  const items = data?.items || [];
  return (
    <>
      <div className="row">
        <label className="field">
          <span>Item</span>
          <input value={filters.item} onChange={(e) => setFilters({ ...filters, item: e.target.value })} />
        </label>
        <label className="field">
          <span>Kind</span>
          <select value={filters.kind} onChange={(e) => setFilters({ ...filters, kind: e.target.value })}>
            <option value="">All</option>
            {["RECEIPT", "ISSUE", "RETURN", "ADJUST"].map((k) => (
              <option key={k} value={k}>
                {requestLabel(k)}
              </option>
            ))}
          </select>
        </label>
      </div>
      <DataState loading={status === "loading"} error={error} hasData={items.length > 0} isFiltered={Boolean(query)} noun="movements" emptyTitle="No movements yet" onClearFilters={() => setFilters({ item: "", kind: "" })} onRetry={reload}>
        <table aria-label="Movements">
          <thead>
            <tr>
              <th>When</th>
              <th>Kind</th>
              <th>Item</th>
              <th>Lot or serial</th>
              <th>Location</th>
              <th>Quantity</th>
              <th>For</th>
            </tr>
          </thead>
          <tbody>
            {items.map((m) => (
              <tr key={m.id}>
                <td>{String(m.created_at).slice(0, 16)}</td>
                <td>{requestLabel(m.kind)}</td>
                <td>{m.item_number}</td>
                <td>{m.lot_number || m.serial_number || ""}</td>
                <td>{m.location}</td>
                <td className={m.quantity < 0 ? "pb-out" : ""}>{m.quantity}</td>
                <td>{m.request || m.work_order || m.reason || ""}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </DataState>
    </>
  );
}

function RequestCard({ request, onChanged }) {
  const [open, setOpen] = useState(null); // "reject" | "issue"
  const [note, setNote] = useState("");
  const [rows, setRows] = useState(() => request.lines.filter((l) => l.pending > 0).map((l) => ({ item: l.item_number, quantity: String(l.pending), location: "", lot_number: "", serial_number: "", expiry_override_reason: "" })));
  const [problems, setProblems] = useState([]);
  const w = useWrite(onChanged);
  const setRow = (i, patch) => setRows((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  return (
    <li className="sk-request" aria-label={request.number}>
      <div className="pb-title">
        <strong>{request.number}</strong> for {request.work_order}
        <span className={`badge ${REQUEST_TONE[request.status] || ""}`}>{requestLabel(request.status)}</span>
      </div>
      {request.purpose ? <p className="muted">{request.purpose}</p> : null}
      <ul className="pb-plain">
        {request.lines.map((l) => (
          <li key={l.id}>
            {l.item_number}: {l.quantity_issued} of {l.quantity_requested} {l.uom} issued
          </li>
        ))}
      </ul>
      {request.decision_note ? <p className="muted">Note: {request.decision_note}</p> : null}
      <ErrorNotice error={w.error} ctx={{ method: "POST" }} onDismiss={w.clear} />
      <div className="sf-actions">
        {(REQUEST_ACTIONS[request.status] || []).map((a) => (
          <button
            key={a}
            type="button"
            className={`btn ${a === "approve" || a === "issue" ? "secondary" : "ghost"}`}
            disabled={w.busy}
            onClick={() => {
              if (a === "approve") w.run(() => mes.decideRequest(request.number, "approve"), "Approved.");
              else if (a === "cancel") w.run(() => mes.decideRequest(request.number, "cancel"), "Cancelled.");
              else setOpen(open === a ? null : a);
            }}
          >
            {requestLabel(a)}
          </button>
        ))}
      </div>
      {open === "reject" ? (
        <div className="row">
          <label className="field grow">
            <span>Why is it rejected?</span>
            <input value={note} onChange={(e) => setNote(e.target.value)} />
          </label>
          <button type="button" className="btn" disabled={w.busy || note.trim().length < 3} onClick={() => w.run(() => mes.decideRequest(request.number, "reject", { note: note.trim() }), "Rejected.")}>
            Reject request
          </button>
        </div>
      ) : null}
      {open === "issue" ? (
        <div className="sk-issue" aria-label={`Issue ${request.number}`}>
          {rows.map((r, i) => (
            <div className="row" key={r.item}>
              <strong className="sk-item">{r.item}</strong>
              <label className="field">
                <span>Quantity</span>
                <input aria-label={`${r.item} quantity`} inputMode="decimal" value={r.quantity} onChange={(e) => setRow(i, { quantity: e.target.value })} />
              </label>
              <label className="field">
                <span>From location</span>
                <input aria-label={`${r.item} location`} value={r.location} onChange={(e) => setRow(i, { location: e.target.value })} />
              </label>
              <label className="field">
                <span>Lot</span>
                <input aria-label={`${r.item} lot`} value={r.lot_number} onChange={(e) => setRow(i, { lot_number: e.target.value })} />
              </label>
              <label className="field">
                <span>Serial</span>
                <input aria-label={`${r.item} serial`} value={r.serial_number} onChange={(e) => setRow(i, { serial_number: e.target.value })} />
              </label>
            </div>
          ))}
          <Errors list={problems} />
          <button
            type="button"
            className="btn"
            disabled={w.busy}
            onClick={() => {
              const built = buildIssueBody(rows);
              setProblems(built.errors || []);
              if (!built.errors) w.run(() => mes.issue(request.number, built.body), "Issued.");
            }}
          >
            Issue material
          </button>
        </div>
      ) : null}
    </li>
  );
}

function Requests() {
  const [status, setStatus] = useState("");
  const [creating, setCreating] = useState(false);
  const [form, setForm] = useState({ work_order: "", purpose: "", lines: "" });
  const [problems, setProblems] = useState([]);
  const query = status ? `?status=${status}` : "";
  const list = useAsync(() => mes.requests(query), query);
  const w = useWrite(async () => {
    setCreating(false);
    setForm({ work_order: "", purpose: "", lines: "" });
    list.reload();
  });
  const items = list.data?.items || [];
  return (
    <>
      <div className="row items-end">
        <label className="field">
          <span>Status</span>
          <select value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">All</option>
            {["SUBMITTED", "APPROVED", "FULFILLED", "REJECTED", "CANCELLED"].map((s) => (
              <option key={s} value={s}>
                {requestLabel(s)}
              </option>
            ))}
          </select>
        </label>
        <span className="ml-auto">
          <Button onClick={() => setCreating(true)}>New request</Button>
        </span>
      </div>
      <Drawer open={creating} onClose={() => setCreating(false)} title="New material request" className="legacy-surface">
        <section className="flex flex-col gap-3" aria-label="New request">
          <ErrorNotice error={w.error} ctx={{ method: "POST" }} onDismiss={w.clear} />
          <label className="field">
            <span>Work order</span>
            <input value={form.work_order} onChange={(e) => setForm({ ...form, work_order: e.target.value })} />
          </label>
          <label className="field">
            <span>Purpose</span>
            <input value={form.purpose} onChange={(e) => setForm({ ...form, purpose: e.target.value })} />
          </label>
          <label className="field">
            <span>What you need (one item per line, like NUT-M8=12)</span>
            <textarea rows={4} value={form.lines} onChange={(e) => setForm({ ...form, lines: e.target.value })} />
          </label>
          <Errors list={problems} />
          <div>
            <Button
              disabled={w.busy}
              onClick={() => {
                const built = buildRequestBody(form);
                setProblems(built.errors || []);
                if (!built.errors) w.run(() => mes.createRequest(built.body), "Request submitted.");
              }}
            >
              Submit request
            </Button>
          </div>
        </section>
      </Drawer>
      <DataState loading={list.status === "loading"} error={list.error} hasData={items.length > 0} isFiltered={Boolean(query)} noun="material requests" emptyTitle="No material requests" onClearFilters={() => setStatus("")} onRetry={list.reload}>
        <ul className="sk-requests" aria-label="Material requests">
          {items.map((r) => (
            <RequestCard key={`${r.number}-${r.status}-${r.lines.map((l) => l.quantity_issued).join("-")}`} request={r} onChanged={async () => list.reload()} />
          ))}
        </ul>
      </DataState>
    </>
  );
}

function Inventory() {
  const [wo, setWo] = useState("");
  const [asked, setAsked] = useState("");
  const { status, data, error } = useAsync(() => (asked ? mes.inventory(`?work_order=${encodeURIComponent(asked)}`) : Promise.resolve(null)), asked);
  return (
    <>
      <div className="row">
        <label className="field">
          <span>Work order</span>
          <input value={wo} onChange={(e) => setWo(e.target.value)} placeholder="WO-000001" />
        </label>
        <button type="button" className="btn secondary" disabled={!wo.trim()} onClick={() => setAsked(wo.trim())}>
          Show
        </button>
      </div>
      {!asked ? <p className="muted">Choose a work order to see what it needs against what is on hand.</p> : null}
      {asked ? (
        <DataState loading={status === "loading"} error={error} hasData={Boolean(data?.lines?.length)} noun="MBOM lines" emptyTitle="No MBOM lines" emptyMessage="This work order has no MBOM lines to compare.">
          <table aria-label="Inventory against the MBOM">
            <thead>
              <tr>
                <th>Item</th>
                <th>Needed</th>
                <th>On hand</th>
                <th>Requested</th>
                <th>Issued</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {(data?.lines || []).map((l) => (
                <tr key={`${l.find_number}-${l.item_number}`}>
                  <td>{l.item_number}</td>
                  <td>
                    {l.required} {l.uom}
                  </td>
                  <td>{l.inventory_qty}</td>
                  <td>{l.requested_qty}</td>
                  <td>{l.issued_qty}</td>
                  <td>{l.shortage ? <span className="badge locked">Short by {l.short_by}</span> : <span className="badge active">Covered</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </DataState>
      ) : null}
    </>
  );
}

const VIEWS = [
  { key: "hand", label: "On hand" },
  { key: "moves", label: "Movements" },
  { key: "requests", label: "Requests" },
  { key: "inventory", label: "Against the MBOM" },
];

export default function StockPage() {
  const [params, setParams] = useSearchParams();
  const tab = VIEWS.some((v) => v.key === params.get("view")) ? params.get("view") : "hand";
  const setTab = (key) => setParams(key === "hand" ? {} : { view: key }, { replace: true });
  const locations = useAsync(() => mes.locations().catch(() => ({ items: [] })), 0);
  return (
    <Page title="Stock" subtitle="Where material is, every movement, requests for material, and what a work order needs.">
      <SavedViews label="Views" views={VIEWS} value={tab} onChange={setTab} />
      {tab === "hand" ? <OnHand locations={locations.data?.items} /> : null}
      {tab === "moves" ? <Movements /> : null}
      {tab === "requests" ? <Requests /> : null}
      {tab === "inventory" ? <Inventory /> : null}
    </Page>
  );
}
