import React, { useCallback, useEffect, useState } from "react";
import { advancedPlanning } from "../api.js";

const OPEN = ["PROPOSED", "FIRM"];

// Planned orders: what the planning run proposes to make or buy. Review them (edit, firm, merge, split, cancel) and release them as work orders or requisitions.
export default function AdvancedPlanningOrdersPage() {
  const [rows, setRows] = useState([]);
  const [filter, setFilter] = useState({ status: "", kind: "", item: "" });
  const [applied, setApplied] = useState({ status: "", kind: "", item: "" });
  const [paging, setPaging] = useState({ page: 1, total: 0, size: 50 });
  const [picked, setPicked] = useState([]);
  const [why, setWhy] = useState(null);
  const [form, setForm] = useState(null);
  const [splitting, setSplitting] = useState(null);
  const [splitQty, setSplitQty] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");

  const load = useCallback((f = applied, page = paging.page) => {
    const qs = new URLSearchParams(Object.fromEntries(Object.entries(f).filter(([, v]) => v)));
    if (page > 1) qs.set("page", String(page));
    const text = qs.toString();
    return advancedPlanning.plannedOrders(text ? `?${text}` : "").then((d) => { setRows(d.items || []); setPaging({ page: d.page || page, total: d.total || 0, size: d.page_size || 50 }); setPicked([]); }).catch((e) => setError(e.message));
  }, [applied, paging.page]);
  useEffect(() => { load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);

  async function act(fn, done) {
    setError(""); setMessage("");
    try { const r = await fn(); if (done) setMessage(done(r)); await load(); return true; } catch (err) { setError(err.message); return false; }
  }

  const startEdit = (o) => { setError(""); setForm({ ref: o.number, quantity: String(o.quantity), start_date: o.start_date || "", due_date: o.due_date || "", priority: String(o.priority), notes: o.notes || "" }); };
  async function saveOrder(e) {
    e.preventDefault();
    const ok = await act(() => advancedPlanning.updatePlanned(form.ref, { quantity: Number(form.quantity), start_date: form.start_date, due_date: form.due_date, priority: Number(form.priority), notes: form.notes }), () => `${form.ref} saved.`);
    if (ok) setForm(null);
  }
  const setF = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const toggle = (ref) => setPicked((p) => (p.includes(ref) ? p.filter((x) => x !== ref) : [...p, ref]));
  const detail = rows.find((o) => o.number === why);

  return (
    <section>
      <h2>Planned orders</h2>
      {error && <p className="error" role="alert">{error}</p>}
      {message && <p className="notice" role="status">{message}</p>}

      <form className="panel" onSubmit={(e) => { e.preventDefault(); setApplied(filter); load(filter, 1); }}>
        <label>Status
          <select value={filter.status} onChange={(e) => setFilter({ ...filter, status: e.target.value })}>
            <option value="">All</option><option value="PROPOSED">Proposed</option><option value="FIRM">Firm</option><option value="RELEASED">Released</option><option value="CANCELLED">Cancelled</option>
          </select>
        </label>
        <label>Kind
          <select value={filter.kind} onChange={(e) => setFilter({ ...filter, kind: e.target.value })}>
            <option value="">All</option><option value="MAKE">Make</option><option value="BUY">Buy</option>
          </select>
        </label>
        <label>Item <input value={filter.item} onChange={(e) => setFilter({ ...filter, item: e.target.value })} /></label>
        <button className="btn ghost" type="submit">Filter</button>
      </form>

      <p><button className="btn" type="button" disabled={picked.length < 2} onClick={() => act(() => advancedPlanning.mergePlanned(picked), (o) => `Merged into ${o.number}.`).then((ok) => ok && setPicked([]))}>Merge selected</button></p>

      {paging.total > paging.size && (
        <p>
          <button className="btn ghost" type="button" disabled={paging.page <= 1} onClick={() => load(applied, paging.page - 1)}>Previous page</button>{" "}
          <span>Page {paging.page} of {Math.ceil(paging.total / paging.size)}</span>{" "}
          <button className="btn ghost" type="button" disabled={paging.page >= Math.ceil(paging.total / paging.size)} onClick={() => load(applied, paging.page + 1)}>Next page</button>
        </p>
      )}

      <table aria-label="Planned orders">
        <thead><tr><th /><th>Number</th><th>Kind</th><th>Item</th><th>Quantity</th><th>Start</th><th>Due</th><th>Status</th><th>Warnings</th><th /></tr></thead>
        <tbody>
          {rows.map((o) => (
            <tr key={o.id}>
              <td>{OPEN.includes(o.status) && <input type="checkbox" aria-label={`Select ${o.number}`} checked={picked.includes(o.number)} onChange={() => toggle(o.number)} />}</td>
              <td>{o.number}</td><td>{o.kind === "MAKE" ? "Make" : "Buy"}</td><td>{o.item}</td><td>{o.quantity}</td><td>{o.start_date}</td><td>{o.due_date}</td>
              <td>{o.status === "RELEASED" ? `Released as ${o.released_ref}` : o.status}</td>
              <td>{(o.warnings || []).join("; ")}</td>
              <td>
                <button className="btn ghost" type="button" aria-label={`Why ${o.number}`} onClick={() => setWhy(why === o.number ? null : o.number)}>Why</button>
                {OPEN.includes(o.status) && (<>
                  {" "}<button className="btn ghost" type="button" aria-label={`Edit ${o.number}`} onClick={() => startEdit(o)}>Edit</button>
                  {" "}<button className="btn ghost" type="button" aria-label={`${o.status === "FIRM" ? "Unfirm" : "Firm"} ${o.number}`} onClick={() => act(() => advancedPlanning.updatePlanned(o.number, { status: o.status === "FIRM" ? "PROPOSED" : "FIRM" }))}>{o.status === "FIRM" ? "Unfirm" : "Firm"}</button>
                  {" "}<button className="btn ghost" type="button" aria-label={`Split ${o.number}`} onClick={() => { setSplitting(o.number); setSplitQty(""); }}>Split</button>
                  {" "}<button className="btn ghost" type="button" aria-label={`Cancel ${o.number}`} onClick={() => act(() => advancedPlanning.cancelPlanned(o.number))}>Cancel</button>
                  {" "}<button className="btn" type="button" aria-label={`Release ${o.number}`} onClick={() => act(() => advancedPlanning.releasePlanned(o.number), (r) => `${o.number} released as ${r.created.number}.`)}>Release</button>
                </>)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      {detail && (
        <section className="panel" aria-label={`Demand behind ${detail.number}`}>
          <h3>Demand behind {detail.number}</h3>
          <table>
            <thead><tr><th>Demand</th><th>Quantity</th></tr></thead>
            <tbody>{(detail.pegging || []).map((p) => <tr key={p.demand_id}><td>{p.number}</td><td>{p.quantity}</td></tr>)}</tbody>
          </table>
        </section>
      )}

      {form && (
        <form className="panel" onSubmit={saveOrder}>
          <h3>Edit {form.ref}</h3>
          <label>Quantity <input type="number" value={form.quantity} onChange={setF("quantity")} /></label>
          <label>Start date <input type="date" value={form.start_date} onChange={setF("start_date")} /></label>
          <label>Due date <input type="date" value={form.due_date} onChange={setF("due_date")} /></label>
          <label>Priority <input type="number" value={form.priority} onChange={setF("priority")} /></label>
          <label>Notes <input value={form.notes} onChange={setF("notes")} /></label>
          <button className="btn" type="submit">Save order</button>{" "}
          <button className="btn ghost" type="button" onClick={() => setForm(null)}>Stop editing</button>
        </form>
      )}

      {splitting && (
        <form className="panel" onSubmit={async (e) => { e.preventDefault(); const ok = await act(() => advancedPlanning.splitPlanned(splitting, Number(splitQty)), (r) => `Split: ${r.created.number} takes ${r.created.quantity}.`); if (ok) setSplitting(null); }}>
          <h3>Split {splitting}</h3>
          <label>Quantity to split off <input type="number" value={splitQty} onChange={(e) => setSplitQty(e.target.value)} /></label>
          <button className="btn" type="submit">Split</button>{" "}
          <button className="btn ghost" type="button" onClick={() => setSplitting(null)}>Stop splitting</button>
        </form>
      )}
    </section>
  );
}
