import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { simulation } from "../api.js";
import ErrorNotice from "../components/ErrorNotice.jsx";
import ReplayPanel from "./ReplayPanel.jsx";
import ScenarioForm from "./ScenarioForm.jsx";
import { CompareTable, RunResults } from "./Results.jsx";
import { DRAFT_KEY } from "./draft.js";
import { nameFor, sentence } from "./scenarios.js";

const take = (list, id, max) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id].slice(-max));

/** The factory simulation (D10): try a layout or a plan on a copy of the factory, watch it in 3D, compare what-ifs, and turn the better one into a plan preview. */
/** The factory simulation (D10). On the factory page it is the Simulate mode (`embedded`: the page gives the title). */
export default function SimulationPage({ embedded = false }) {
  const [status, setStatus] = useState(null);
  const [options, setOptions] = useState(null);
  const [runs, setRuns] = useState([]);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [compare, setCompare] = useState([]);
  const [watch, setWatch] = useState([]);
  const [handed, setHanded] = useState(null);
  const [draft] = useState(() => { try { const d = JSON.parse(sessionStorage.getItem(DRAFT_KEY) || "null"); sessionStorage.removeItem(DRAFT_KEY); return Array.isArray(d) ? d : []; } catch { return []; } });
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const reload = useCallback(async () => {
    try { const r = await simulation.list(); if (alive.current) setRuns(r.items || []); } catch (e) { if (alive.current) setError(e); }
  }, []);
  useEffect(() => {
    reload();
    simulation.status().then((s) => alive.current && setStatus(s)).catch(() => alive.current && setStatus({ configured: false, ready: false, message: "The simulator could not be reached." }));
    simulation.options().then((o) => alive.current && setOptions(o)).catch(() => undefined);
  }, [reload]);
  const running = runs.some((r) => r.status === "Running");
  useEffect(() => {
    if (!running) return undefined;
    const timer = setInterval(reload, 700);
    return () => clearInterval(timer);
  }, [running, reload]);

  const run = async (body) => {
    setBusy(true);
    setError(null);
    try {
      const made = await simulation.run({ ...body, name: body.name || nameFor(body.changes) });
      setRuns((l) => [made, ...l.filter((r) => r.id !== made.id)]);
    } catch (e) { setError(e); } finally { setBusy(false); }
  };
  const cancel = async (id) => { try { await simulation.cancel(id); await reload(); } catch (e) { setError(e); } };
  const toPreview = async (id) => {
    setError(null);
    try { setHanded({ id, ...(await simulation.toPreview(id)) }); await reload(); } catch (e) { setError(e); }
  };

  const done = runs.filter((r) => r.status === "Done");
  const compared = useMemo(() => compare.map((id) => runs.find((r) => r.id === id)).filter(Boolean), [compare, runs]);
  const watched = useMemo(() => watch.map((id) => runs.find((r) => r.id === id)).filter((r) => r?.status === "Done"), [watch, runs]);
  const focus = compared[0] || done[0];

  return (
    <div className="sim-page">
      <header className="sim-head">
        {embedded ? null : <h2>Factory simulation</h2>}
        <p>Try a plan on the published layout before you commit it. A simulation runs on a copy of your factory, so nothing here changes your live data.</p>
      </header>
      {status && !status.ready ? <p role="alert" className="sim-alert">{status.message || "The simulator is not running."} You can look at earlier results, but new runs need it.</p> : null}
      {error ? <ErrorNotice error={error} /> : null}
      <ScenarioForm options={options} busy={busy} disabled={Boolean(status && !status.ready)} draft={draft} onRun={run} />

      <section aria-label="Simulations">
        <h3>Simulations</h3>
        {!runs.length ? <p className="muted">No simulations yet. Press “Run simulation” to see how the factory behaves over the next weeks.</p> : (
          <ul className="sim-runs">
            {runs.map((r) => (
              <li key={r.id} data-status={r.status} data-run={r.name}>
                <div className="sim-run-head">
                  <b>{r.name}</b> <span className="sim-chip" data-chip={r.status}>{r.status === "Running" ? `Running ${Math.round(r.progress * 100)}%` : r.status}</span>
                  <span className="muted"> {r.days} days{r.changes?.length ? ` · ${r.changes.map(sentence).join("; ")}` : " · the factory as it is"}</span>
                </div>
                {r.status === "Running" ? <div className="sim-progress" role="progressbar" aria-valuenow={Math.round(r.progress * 100)} aria-valuemin={0} aria-valuemax={100}><span style={{ width: `${Math.round(r.progress * 100)}%` }} /> <button type="button" className="btn ghost" onClick={() => cancel(r.id)}>Cancel</button></div> : null}
                {r.status === "Refused" ? <ul role="alert" className="sim-refused">{(r.messages?.length ? r.messages : [r.error]).map((m, i) => <li key={i}>{m}</li>)}</ul> : null}
                {r.status === "Failed" ? <p role="alert" className="text-danger">{r.error}</p> : null}
                {r.warnings?.length ? <ul className="sim-warnings">{r.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul> : null}
                {r.status === "Done" ? (
                  <div className="sim-run-actions">
                    <label><input type="checkbox" checked={compare.includes(r.id)} onChange={() => setCompare((l) => take(l, r.id, 4))} /> Compare</label>
                    <label><input type="checkbox" checked={watch.includes(r.id)} onChange={() => setWatch((l) => take(l, r.id, 2))} /> Watch in 3D</label>
                    <button type="button" className="btn secondary" onClick={() => toPreview(r.id)} disabled={Boolean(r.plan_preview_id)}>{r.plan_preview_id ? "Sent to plan previews" : "Make this a plan preview"}</button>
                    <span className="muted">{r.kpis.throughput_per_day} units a day · {r.kpis.late_orders} late · {r.kpis.bottleneck && r.kpis.bottleneck.holds_back !== false ? `bottleneck ${r.kpis.bottleneck.station}` : "no bottleneck"}</span>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        )}
        {handed ? (
          <div role="status" className="sim-handed">
            <p>Sent to the plan previews. <Link to="/planning/previews">Open plan previews</Link>. Only the planning head turns a preview into the plan.</p>
            {handed.applied?.length ? <p>Applied: {handed.applied.join("; ")}.</p> : null}
            {handed.not_applied?.length ? <p>Not part of the plan: {handed.not_applied.join("; ")}.</p> : null}
          </div>
        ) : null}
      </section>

      {watched.length ? (
        <section aria-label="Replay">
          <h3>Watch</h3>
          <ReplayPanel key={watched.map((r) => r.id).join("-")} runs={watched} />
        </section>
      ) : null}

      {compared.length > 1 ? (
        <section aria-label="Comparison"><h3>Compare</h3><CompareTable runs={compared} /></section>
      ) : null}
      {focus ? <section aria-label="Details"><h3>Results: {focus.name}</h3><RunResults run={focus} /></section> : null}
    </div>
  );
}
