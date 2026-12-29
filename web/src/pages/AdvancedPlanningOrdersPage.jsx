import React, { useCallback, useEffect, useState } from "react";
import { advancedPlanning } from "../api.js";
import { localStamp } from "../ui/time.ts";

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
  const [pegging, setPegging] = useState(null);
  const [check, setCheck] = useState(null);
  const [runs, setRuns] = useState([]);
  const [pickedRuns, setPickedRuns] = useState([]);
  const [comparison, setComparison] = useState(null);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");

  const load = useCallback((f = applied, page = paging.page) => {
    const qs = new URLSearchParams(Object.fromEntries(Object.entries(f).filter(([, v]) => v)));
    if (page > 1) qs.set("page", String(page));
    const text = qs.toString();
    return advancedPlanning.plannedOrders(text ? `?${text}` : "").then((d) => { setRows(d.items || []); setPaging({ page: d.page || page, total: d.total || 0, size: d.page_size || 50 }); setPicked([]); }).catch((e) => setError(e.message));
  }, [applied, paging.page]);
  useEffect(() => { load(); loadRuns(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);
  async function showPegging(ref) {
    setError("");
    if (pegging?.order?.number === ref) { setPegging(null); return; }
    try { setPegging(await advancedPlanning.peggingForOrder(ref)); } catch (err) { setError(err.message); }
  }
  async function checkOrder(ref) {
    setError(""); setCheck(null);
    try { setCheck(await advancedPlanning.checkSchedule(ref)); } catch (err) { setError(err.message); }
  }
  async function compareRuns() {
    setError("");
    try { setComparison(await advancedPlanning.compareRuns(pickedRuns)); } catch (err) { setError(err.message); }
  }

  const loadRuns = () => advancedPlanning.mrpRuns().then((d) => setRuns(d.items || [])).catch(() => {});
  async function act(fn, done) {
    setError(""); setMessage("");
    setCheck(null);
    try { const r = await fn(); if (done) setMessage(done(r)); await load(); loadRuns(); return true; } catch (err) { setError(err.message); return false; }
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
      <h1 className="m-0 mb-4 text-2xl font-semibold">Planned orders</h1>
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
        <thead><tr><th /><th>Number</th><th>Level</th><th>Kind</th><th>Item</th><th>Variant</th><th>Quantity</th><th>Start</th><th>Due</th><th>Status</th><th>Warnings</th><th /></tr></thead>
        <tbody>
          {rows.map((o) => (
            <tr key={o.id}>
              <td>{OPEN.includes(o.status) && <input type="checkbox" aria-label={`Select ${o.number}`} checked={picked.includes(o.number)} onChange={() => toggle(o.number)} />}</td>
              <td>{o.number}</td><td>{o.level ?? 0}</td><td>{o.kind === "MAKE" ? "Make" : "Buy"}</td><td>{o.item}</td><td>{o.variant}</td><td>{o.quantity}</td><td>{o.start_date}</td><td>{o.due_date}</td>
              <td>{o.status === "RELEASED" ? `Released as ${o.released_ref}` : o.status}</td>
              <td>{(o.warnings || []).join("; ")}</td>
              <td>
                <button className="btn ghost" type="button" aria-label={`Why ${o.number}`} onClick={() => setWhy(why === o.number ? null : o.number)}>Why</button>
                {" "}<button className="btn ghost" type="button" aria-label={`Pegging ${o.number}`} onClick={() => showPegging(o.number)}>Pegging</button>
                {OPEN.includes(o.status) && (<>
                  {" "}<button className="btn ghost" type="button" aria-label={`Edit ${o.number}`} onClick={() => startEdit(o)}>Edit</button>
                  {" "}<button className="btn ghost" type="button" aria-label={`${o.status === "FIRM" ? "Unfirm" : "Firm"} ${o.number}`} onClick={() => act(() => advancedPlanning.updatePlanned(o.number, { status: o.status === "FIRM" ? "PROPOSED" : "FIRM" }))}>{o.status === "FIRM" ? "Unfirm" : "Firm"}</button>
                  {o.kind === "MAKE" && <>{" "}<button className="btn ghost" type="button" aria-label={`Check schedule ${o.number}`} onClick={() => checkOrder(o.number)}>Check schedule</button></>}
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
            <thead><tr><th>Demand</th><th>Source</th><th>Quantity</th></tr></thead>
            <tbody>{(detail.pegging || []).map((p, i) => <tr key={`${p.demand_id ?? "f"}-${p.forecast_id ?? i}`}><td>{p.number}</td><td>{p.kind === "FORECAST" ? "Forecast" : "Customer demand"}</td><td>{p.quantity}</td></tr>)}</tbody>
          </table>
        </section>
      )}

      {pegging && (
        <section className="panel" aria-label={`Pegging of ${pegging.order.number}`}>
          <h3>Pegging of {pegging.order.number}</h3>
          <p>Serves: {pegging.roots.length ? pegging.roots.map((r) => `${r.number} (${r.quantity})`).join(", ") : "nothing directly (safety stock)"}</p>
          <h4>Asked for by</h4>
          {pegging.parents.length ? <ul>{pegging.parents.map((p) => <li key={p.number}><span>{p.number}</span> {p.item} (level {p.level})</li>)}</ul> : <p className="muted">No order above it.</p>}
          <h4>Causes</h4>
          {pegging.children.length ? <ul>{pegging.children.map((c) => <li key={c.number}><span>{c.number}</span> {c.item} (level {c.level}, quantity {c.quantity})</li>)}</ul> : <p className="muted">No component orders.</p>}
        </section>
      )}

      {check && (
        <section className="panel" aria-label={`Schedule check for ${check.order.number}`}>
          <h3>Schedule check for {check.order.number}</h3>
          {check.fits && <p className="notice">{`Fits: it would finish ${check.finish.slice(0, 10)}${check.due_date ? `, before the due date ${check.due_date}` : ""}.`}</p>}
          {!check.fits && check.finish && <p className="muted">{`Does not fit: it would finish ${check.finish.slice(0, 10)}, ${check.late_by_days} days after the due date ${check.due_date}.`}</p>}
          {!check.fits && !check.finish && <p className="muted">Does not fit: it cannot be placed on the machines.</p>}
          {check.notes.map((n) => <p key={n} className="muted">{n}</p>)}
          {check.operations.length > 0 && (
            <table>
              <thead><tr><th>Operation</th><th>Start</th><th>End</th><th>Machine</th></tr></thead>
              <tbody>{check.operations.map((op, i) => <tr key={`${op.code}-${i}`}><td>{op.code}</td><td>{localStamp(op.start)}</td><td>{localStamp(op.end)}</td><td>{op.resources.map((r) => <span key={r}>{r}</span>)}</td></tr>)}</tbody>
            </table>
          )}
          <p className="muted">An advice only: nothing is booked, and the order is released as it is.</p>
        </section>
      )}

      <section className="panel" aria-label="Planning runs">
        <h3>Planning runs</h3>
        <ul>
          {runs.map((r) => (
            <li key={r.id}>
              <input type="checkbox" aria-label={`Select run ${r.name}`} checked={pickedRuns.includes(r.id)} onChange={() => setPickedRuns((p) => (p.includes(r.id) ? p.filter((x) => x !== r.id) : [...p, r.id]))} /> {r.name}
              {" "}<span className="muted">{r.kpis?.orders ?? 0} orders, {r.kpis?.late_starts ?? 0} late starts, {r.kpis?.unplanned ?? 0} unplanned</span>
            </li>
          ))}
        </ul>
        <button className="btn ghost" type="button" disabled={pickedRuns.length < 2} onClick={compareRuns}>Compare runs</button>
        {comparison && (
          <table aria-label="Run comparison">
            <thead><tr><th>Run</th><th>Orders</th><th>Make</th><th>Buy</th><th>Late starts</th><th>Warnings</th><th>Unplanned</th><th>Levels</th></tr></thead>
            <tbody>{comparison.runs.map((r) => <tr key={r.id}><td>{r.name}</td><td>{r.kpis.orders}</td><td>{r.kpis.make}</td><td>{r.kpis.buy}</td><td>{r.kpis.late_starts}</td><td>{r.kpis.warnings}</td><td>{r.kpis.unplanned}</td><td>{r.kpis.levels}</td></tr>)}</tbody>
          </table>
        )}
      </section>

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
