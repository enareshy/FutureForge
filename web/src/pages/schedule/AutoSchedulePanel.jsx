import React, { useCallback, useEffect, useState } from "react";
import { mes } from "../../api.js";
import PlanningSettings from "./PlanningSettings.jsx";

// Automatic scheduling: choose a profile, run it, look at what it proposes (and why), apply or discard. A run changes nothing until it is applied.
const RULES = [["", "As in the profile"], ["EDD", "Earliest due date"], ["PRIORITY", "Priority"], ["CRITICAL_RATIO", "Critical ratio"], ["SPT", "Shortest first"], ["LPT", "Longest first"], ["FIFO", "First released"]];

export default function AutoSchedulePanel({ onProposal, onApplied }) {
  const [profiles, setProfiles] = useState([]);
  const [profileId, setProfileId] = useState("");
  const [rule, setRule] = useState("");
  const [orders, setOrders] = useState("");
  const [run, setRun] = useState(null);
  const [runs, setRuns] = useState([]);
  const [picked, setPicked] = useState([]);
  const [compare, setCompare] = useState(null);
  const [showSettings, setShowSettings] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  const refresh = useCallback(async () => {
    try {
      const p = await mes.planningProfiles();
      setProfiles(p.items);
      setProfileId((cur) => cur || (p.items[0] ? String(p.items[0].id) : ""));
      setRuns((await mes.planningRuns()).items);
    } catch (e) { setError(e.message); }
  }, []);
  useEffect(() => { refresh(); }, [refresh]);
  const show = (r) => { setRun(r); onProposal?.(r && r.status === "PROPOSED" ? r.proposal : null); };
  const guard = async (fn, done = "") => {
    setBusy(true); setError(""); setMessage("");
    try { const r = await fn(); if (done) setMessage(typeof done === "function" ? done(r) : done); return r; } catch (e) { setError(e.message); return null; } finally { setBusy(false); refresh(); }
  };

  const start = async () => {
    const profile = profiles.find((p) => String(p.id) === profileId);
    const scope = orders.trim() ? { workOrders: orders.split(",").map((s) => s.trim()).filter(Boolean) } : {};
    const body = rule ? { profile: { name: profile?.name, rule, direction: profile?.direction, mode: profile?.mode, material: profile?.material, horizon_days: profile?.horizonDays }, scope } : { profileId: Number(profileId), scope };
    const r = await guard(() => mes.planningRun(body), (x) => `Run ${x.name}: ${x.proposal.placements.length} operations placed, ${x.proposal.unplaced.length} could not be placed. Nothing has changed yet.`);
    if (r) show(r);
  };
  const apply = async () => {
    const r = await guard(() => mes.planningApply(run.id), (x) => `Applied to ${x.applied.length} work order${x.applied.length === 1 ? "" : "s"}${x.skipped.length ? `; skipped ${x.skipped.map((s) => `${s.workOrder} (${s.reason})`).join(", ")}` : ""}.`);
    if (r) { show(null); onApplied?.(); }
  };
  const stale = error && /run it again/i.test(error);
  const discard = async () => { const r = await guard(() => mes.planningDiscard(run.id), "Run discarded."); if (r) show(null); };
  const togglePick = (id) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id].slice(-2)));
  const k = run?.kpis;
  const lateOrders = (run?.proposal.workOrders || []).filter((w) => w.latenessMinutes > 0);

  return (
    <section className="panel" aria-label="Auto schedule">
      <div className="panel-head"><h3>Auto schedule</h3><button type="button" className="btn ghost" onClick={() => setShowSettings((s) => !s)}>{showSettings ? "Hide profiles and settings" : "Profiles and settings"}</button></div>
      {showSettings ? <PlanningSettings /> : null}
      {error ? <p className="error" role="alert">{error}{stale ? " The schedule changed after this run was made." : ""}</p> : null}
      {message ? <p className="notice">{message}</p> : null}
      <div className="row">
        <label className="field"><span>Profile</span><select value={profileId} onChange={(e) => setProfileId(e.target.value)}>{profiles.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
        <label className="field"><span>Rule</span><select value={rule} onChange={(e) => setRule(e.target.value)}>{RULES.map(([v, t]) => <option key={v} value={v}>{t}</option>)}</select></label>
        <label className="field"><span>Work orders (optional, comma separated)</span><input value={orders} onChange={(e) => setOrders(e.target.value)} /></label>
        <button type="button" className="btn" disabled={busy || !profileId} onClick={start}>Run</button>
      </div>
      {run ? (
        <div className="panel" aria-label="Proposal">
          <h4>{run.name} <span className="muted">({run.status.toLowerCase()})</span></h4>
          <p aria-label="Run results">
            On time: {k.ordersOnTime}. Late: {k.ordersLate}. Total lateness: {k.totalLatenessMinutes} min. Longest: {k.maxLatenessMinutes} min. Operations moved: {k.moved}.
          </p>
          {k.utilisation?.length ? <p className="muted">Utilisation: {k.utilisation.map((u) => `${u.resource} ${u.percent}%`).join(", ")}</p> : null}
          {run.proposal.unplaced.length ? (
            <div><strong>Could not be placed</strong><ul aria-label="Not placed">{run.proposal.unplaced.map((u) => <li key={u.operationId}>{u.workOrder} {u.operation}: {u.reason}</li>)}</ul></div>
          ) : null}
          {lateOrders.length ? (
            <div><strong>Late</strong><ul aria-label="Late orders">{lateOrders.map((w) => <li key={w.number}>{w.number}: {w.latenessMinutes} min late (due {String(w.dueDate).slice(0, 10)})</li>)}</ul></div>
          ) : null}
          <table aria-label="Proposed schedule">
            <thead><tr><th>Work order</th><th>Operation</th><th>Start</th><th>End</th><th>Why</th></tr></thead>
            <tbody>{run.proposal.placements.map((p) => <tr key={p.operationId}><td>{p.workOrder}</td><td>{p.operation}</td><td>{p.start}</td><td>{p.end}</td><td>{p.reasons.join("; ")}{p.late ? " (late)" : ""}</td></tr>)}</tbody>
          </table>
          {run.status === "PROPOSED" ? (
            <div className="row"><button type="button" className="btn" disabled={busy} onClick={apply}>Apply</button><button type="button" className="btn ghost" disabled={busy} onClick={discard}>Discard</button></div>
          ) : null}
        </div>
      ) : null}
      {runs.length ? (
        <div>
          <h4>Runs</h4>
          <table aria-label="Runs">
            <thead><tr><th /><th>Name</th><th>Status</th><th>Late</th><th>Lateness</th><th /></tr></thead>
            <tbody>{runs.map((r) => (
              <tr key={r.id}><td><input type="checkbox" aria-label={`Select ${r.name}`} checked={picked.includes(r.id)} onChange={() => togglePick(r.id)} /></td><td>{r.name}</td><td>{r.status.toLowerCase()}</td><td>{r.kpis.ordersLate ?? "-"}</td><td>{r.kpis.totalLatenessMinutes ?? "-"} min</td>
                <td><button type="button" className="btn ghost" onClick={async () => { const x = await guard(() => mes.planningRunGet(r.id)); if (x) show(x); }}>Open {r.name}</button></td></tr>
            ))}</tbody>
          </table>
          <button type="button" className="btn ghost" disabled={picked.length !== 2} onClick={async () => { const c = await guard(() => mes.planningCompare(picked)); if (c) setCompare(c); }}>Compare selected runs</button>
          {compare ? (
            <table aria-label="Comparison">
              <thead><tr><th>Run</th><th>On time</th><th>Late</th><th>Total lateness</th><th>Longest</th></tr></thead>
              <tbody>{compare.runs.map((r) => <tr key={r.id}><td>{r.name}</td><td>{r.kpis.ordersOnTime}</td><td>{r.kpis.ordersLate}</td><td>{r.kpis.totalLatenessMinutes} min</td><td>{r.kpis.maxLatenessMinutes} min</td></tr>)}</tbody>
            </table>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
