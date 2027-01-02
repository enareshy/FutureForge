import React, { useCallback, useEffect, useRef, useState } from "react";
import { useFloorLive } from "../live/useLive.ts";
import { Link } from "react-router-dom";
import { advancedPlanning } from "../api.js";

const STATUS = { COVERED: "Covered", AT_RISK: "At risk", SHORT: "Short" };
const SOURCE = { STOCK: "Stock", WORK_ORDER: null, PURCHASE_ORDER: null, REQUISITION: null };
const label = (s) => (s.ref || (SOURCE[s.source] ?? "Stock"));

// The planner's view: is each customer order covered by stock, production or purchasing, and is there machine capacity to make it.
export default function AdvancedPlanningWorkbenchPage() {
  const [filter, setFilter] = useState({ item: "", customer: "", from: "", to: "" });
  const [coverage, setCoverage] = useState(null);
  const [capacity, setCapacity] = useState(null);
  const [open, setOpen] = useState(null);
  const [runs, setRuns] = useState([]);
  const [picked, setPicked] = useState([]);
  const [comparison, setComparison] = useState(null);
  const [runName, setRunName] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [planned, setPlanned] = useState(null);
  const [serving, setServing] = useState([]);
  const openRef = useRef(null);

  const scope = useCallback((f) => Object.fromEntries(Object.entries(f).filter(([, v]) => v)), []);
  const load = useCallback((f) => {
    const qs = new URLSearchParams(scope(f)).toString();
    advancedPlanning.coverage(qs ? `?${qs}` : "").then(setCoverage).catch((e) => setError(e.message));
    advancedPlanning.capacity("").then(setCapacity).catch((e) => setError(e.message));
  }, [scope]);
  const loadRuns = useCallback(() => advancedPlanning.runs().then((d) => setRuns(d.items || [])).catch((e) => setError(e.message)), []);
  useFloorLive(() => load(filter)); // the plan follows the floor
  useEffect(() => { load(filter); loadRuns(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);

  const set = (key) => (e) => setFilter((f) => ({ ...f, [key]: e.target.value }));

  async function saveRun() {
    setError(""); setMessage("");
    try {
      const run = await advancedPlanning.createRun({ name: runName.trim(), scope: scope(filter) });
      setMessage(`Run ${run.name} saved.`); setRunName("");
      await loadRuns();
    } catch (err) { setError(err.message); }
  }
  async function planShortages() {
    setError(""); setMessage(""); setPlanned(null);
    try {
      const r = await advancedPlanning.planRun({ ...(runName.trim() ? { name: runName.trim() } : {}), scope: scope(filter) });
      setPlanned(r.run?.kpis?.orders ?? r.orders.length);
    } catch (err) { setError(err.message); }
  }
  async function compare() {
    setError("");
    try { setComparison(await advancedPlanning.compareRuns(picked)); } catch (err) { setError(err.message); }
  }
  const toggle = (id) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));

  const k = coverage?.kpis;
  const detail = coverage?.lines.find((l) => l.number === open);

  return (
    <section>
      <h1 className="m-0 mb-4 text-2xl font-semibold">Planning workbench</h1>
      {error && <p className="error" role="alert">{error}</p>}
      {message && <p className="notice" role="status">{message}</p>}
      {planned != null && <p className="notice" role="status"><span>{`Planned: ${planned} orders.`}</span> <Link to="/planning/orders">Review the planned orders</Link></p>}
      {coverage && !coverage.purchasing_available && <p className="muted">Purchasing is not available for this customer; purchase orders are not counted as supply.</p>}

      <form className="panel" onSubmit={(e) => { e.preventDefault(); setError(""); load(filter); }}>
        <label>Item <input value={filter.item} onChange={set("item")} /></label>
        <label>Customer <input value={filter.customer} onChange={set("customer")} /></label>
        <label>Due from <input type="date" value={filter.from} onChange={set("from")} /></label>
        <label>Due to <input type="date" value={filter.to} onChange={set("to")} /></label>
        <button className="btn ghost" type="submit">Refresh</button>{" "}
        <button className="btn" type="button" onClick={planShortages}>Plan shortages</button>
      </form>

      {k && <p>{`${k.lines} lines: ${k.covered} covered, ${k.at_risk} at risk, ${k.short} short`}</p>}
      {coverage && (
        <table aria-label="Coverage">
          <thead><tr><th>Demand</th><th>Item</th><th>Customer</th><th>Quantity</th><th>Due</th><th>Status</th><th>Covered by</th><th>Why</th><th /></tr></thead>
          <tbody>
            {coverage.lines.map((l) => (
              <tr key={l.number}>
                <td>{l.number}</td><td>{l.item}</td><td>{l.customer}</td><td>{l.quantity}</td><td>{l.due_date}</td>
                <td className={`status-${l.status.toLowerCase()}`}>{STATUS[l.status] || l.status}</td>
                <td>{l.covered.map((s) => `${label(s)} ${s.quantity}`).join(", ")}</td>
                <td>{l.reasons.join("; ")}</td>
                <td><button className="btn ghost" type="button" aria-label={`Details ${l.number}`} onClick={() => { const next = open === l.number ? null : l.number; openRef.current = next; setOpen(next); setServing([]); if (next) advancedPlanning.peggingForDemand(next).then((d) => setServing((cur) => (openRef.current === next ? d.orders || [] : cur))).catch(() => {}); }}>Details</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {detail && (
        <section className="panel" aria-label={`Supply for ${detail.number}`}>
          <h3>Supply for {detail.number}</h3>
          <table>
            <thead><tr><th>Source</th><th>Reference</th><th>Quantity</th><th>Date</th><th>Risks</th></tr></thead>
            <tbody>{detail.covered.map((s, i) => <tr key={i}><td>{s.source}</td><td>{s.ref || ""}</td><td>{s.quantity}</td><td>{s.date || ""}</td><td>{(s.risks || []).join(", ")}</td></tr>)}</tbody>
          </table>
          {serving.length > 0 && (<>
            <h4>Planned orders serving this line</h4>
            <table>
              <thead><tr><th>Order</th><th>Level</th><th>Kind</th><th>Item</th><th>Quantity</th><th>Status</th></tr></thead>
              <tbody>{serving.map((o) => <tr key={o.number}><td>{o.number}</td><td>{o.level}</td><td>{o.kind}</td><td>{o.item}</td><td>{o.quantity}</td><td>{o.status}</td></tr>)}</tbody>
            </table>
          </>)}
        </section>
      )}

      <h3>Machine capacity</h3>
      {capacity && (
        // many weeks make a wide table: it scrolls on its own, so the page (and the menu beside it) stays put
        <div className="dt-scroll"><table aria-label="Capacity">
          <thead><tr><th>Work centre</th>{capacity.buckets.map((b) => <th key={b.start}>{b.label}</th>)}</tr></thead>
          <tbody>
            {capacity.centres.map((c) => (
              <tr key={c.node_id}>
                <th scope="row">{`${c.code} ${c.name}`}</th>
                {c.buckets.map((b, i) => (
                  <td key={i} className={b.overloaded ? "overloaded" : undefined} title={`${b.load_minutes} of ${b.available_minutes} minutes`}>
                    {b.utilisation_percent == null ? (b.load_minutes ? "no capacity" : "–") : `${b.utilisation_percent}%${b.overloaded ? " overloaded" : ""}`}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table></div>
      )}

      <div className="panel">
        <h3>Saved runs</h3>
        <label>Run name <input value={runName} onChange={(e) => setRunName(e.target.value)} /></label>
        <button className="btn" type="button" onClick={saveRun}>Save run</button>
        <ul>
          {runs.map((r) => (
            <li key={r.id}>
              <input type="checkbox" aria-label={`Select ${r.name}`} checked={picked.includes(r.id)} onChange={() => toggle(r.id)} /> {r.name}
            </li>
          ))}
        </ul>
        <button className="btn ghost" type="button" disabled={picked.length < 2} onClick={compare}>Compare selected runs</button>
        {comparison && (
          <table aria-label="Comparison">
            <thead><tr><th>Run</th><th>Lines</th><th>Covered</th><th>At risk</th><th>Short</th></tr></thead>
            <tbody>{comparison.runs.map((r) => <tr key={r.id}><td>{r.name}</td><td>{r.kpis.lines}</td><td>{r.kpis.covered}</td><td>{r.kpis.at_risk}</td><td>{r.kpis.short}</td></tr>)}</tbody>
          </table>
        )}
      </div>
    </section>
  );
}
