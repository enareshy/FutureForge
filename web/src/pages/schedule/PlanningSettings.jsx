import React, { useCallback, useEffect, useState } from "react";
import { mes } from "../../api.js";
import Changeovers from "./Changeovers.jsx";

// Scheduling profiles and planning settings, for the customer's planning administrator.
const RULES = [["EDD", "Earliest due date"], ["PRIORITY", "Priority, then due date"], ["CRITICAL_RATIO", "Critical ratio"], ["SPT", "Shortest operation first"], ["LPT", "Longest operation first"], ["FIFO", "First released first"]];
const DIRECTIONS = [["FORWARD", "Forward from today"], ["BACKWARD", "Backward from the due date"], ["BACKWARD_THEN_FORWARD", "Backward, forward if too late"]];
const MODES = [["KEEP", "Keep what is already scheduled"], ["REPLAN", "Replan everything not started"]];
const MATERIALS = [["IGNORE", "Ignore material"], ["WARN", "Place, and warn about material"], ["WAIT", "Wait for material"]];
const SOLVERS = [["list", "Rule-based (fast)"], ["optimise", "Optimising (tries many orders: fewer late orders and changeovers)"], ["cpsat", "Constraint solver (needs the planner-solver service; falls back to the optimiser)"]];
const blank = { id: null, name: "", rule: "EDD", direction: "FORWARD", mode: "KEEP", material: "WARN", horizonDays: 60, solver: "list", timeLimit: 5, options: {} };
// The profile options other than the solver choice are kept as they are.
const optionsOf = (d) => { const o = { ...(d.options || {}) }; delete o.solver; delete o.time_limit_seconds; if (d.solver === "optimise" || d.solver === "cpsat") { o.solver = d.solver; o.time_limit_seconds = Number(d.timeLimit); } return o; };

export default function PlanningSettings() {
  const [profiles, setProfiles] = useState([]);
  const [draft, setDraft] = useState(blank);
  const [settings, setSettings] = useState(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    try { setProfiles((await mes.planningProfiles()).items); setSettings(await mes.planningSettings()); } catch (e) { setError(e.message); }
  }, []);
  useEffect(() => { load(); }, [load]);
  const guard = async (fn, done) => { setError(""); setMessage(""); try { await fn(); setMessage(done); await load(); } catch (e) { setError(e.message); } };
  const set = (k) => (e) => setDraft((d) => ({ ...d, [k]: e.target.value }));
  const select = (key, options, label) => <label className="field"><span>{label}</span><select value={draft[key]} onChange={set(key)}>{options.map(([v, t]) => <option key={v} value={v}>{t}</option>)}</select></label>;
  return (
    <section className="panel" aria-label="Planning settings">
      <h3>Scheduling profiles</h3>
      {error ? <p className="error" role="alert">{error}</p> : null}
      {message ? <p className="notice">{message}</p> : null}
      <table aria-label="Profiles">
        <thead><tr><th>Name</th><th>Rule</th><th>Direction</th><th>Mode</th><th>Material</th><th>Horizon</th><th /></tr></thead>
        <tbody>{profiles.map((p) => (
          <tr key={p.id}><td>{p.name}</td><td>{p.rule}</td><td>{p.direction}</td><td>{p.mode}</td><td>{p.material}</td><td>{p.horizonDays} days</td>
            <td><button type="button" className="btn ghost" onClick={() => setDraft({ ...blank, ...p, solver: p.options?.solver || "list", timeLimit: p.options?.time_limit_seconds ?? 5 })}>Edit {p.name}</button><button type="button" className="btn ghost" onClick={() => guard(() => mes.deletePlanningProfile(p.id), `${p.name} deleted.`)}>Delete {p.name}</button></td></tr>
        ))}</tbody>
      </table>
      <div className="row">
        <label className="field"><span>Profile name</span><input value={draft.name} onChange={set("name")} /></label>
        {select("rule", RULES, "Rule")}
        {select("direction", DIRECTIONS, "Direction")}
        {select("mode", MODES, "Existing schedule")}
        {select("material", MATERIALS, "Material")}
        {select("solver", SOLVERS, "Solver")}
        {draft.solver === "optimise" || draft.solver === "cpsat" ? <label className="field"><span>Optimiser time limit (seconds)</span><input type="number" min="1" max="30" value={draft.timeLimit} onChange={set("timeLimit")} /></label> : null}
        <label className="field"><span>Horizon (days)</span><input type="number" min="1" max="365" value={draft.horizonDays} onChange={set("horizonDays")} /></label>
        <button type="button" className="btn" onClick={() => guard(() => mes.savePlanningProfile(draft.id, { name: draft.name, rule: draft.rule, direction: draft.direction, mode: draft.mode, material: draft.material, horizon_days: Number(draft.horizonDays), ...(draft.id || Object.keys(optionsOf(draft)).length ? { options: optionsOf(draft) } : {}) }).then(() => setDraft(blank)), "Profile saved.")}>Save profile</button>
      </div>
      {settings ? (
        <div className="row">
          <label className="field"><span>Days added to a purchase order with no confirmed date</span><input type="number" min="0" max="365" value={settings.no_date_buffer_days} onChange={(e) => setSettings({ ...settings, no_date_buffer_days: e.target.value })} /></label>
          <label className="field"><span>Count approved requisitions as supply</span><input type="checkbox" checked={settings.count_requisitions} onChange={(e) => setSettings({ ...settings, count_requisitions: e.target.checked })} /></label>
          <button type="button" className="btn" onClick={() => guard(() => mes.savePlanningSettings({ no_date_buffer_days: Number(settings.no_date_buffer_days), count_requisitions: settings.count_requisitions }), "Planning settings saved.")}>Save planning settings</button>
        </div>
      ) : null}
      <Changeovers />
    </section>
  );
}
