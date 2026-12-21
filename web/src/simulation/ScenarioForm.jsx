import React, { useState } from "react";
import { CHANGE_KINDS, MODELS, changeFrom, sentence } from "./scenarios.js";

const WORDS = {
  code: "Machine or rack", x: "Across (m)", y: "Down (m)", work_centre: "Work centre", model: "Kind of machine", start: "From", end: "To", crew: "Operators on it",
  count: "How many", size: "Batch size", item: "Item (optional)", order: "Order", days: "Days",
};

/** One what-if as a small form in plain words; the choices come from the factory (machines, work centres, open orders). */
function ChangeEditor({ options, onAdd }) {
  const [kind, setKind] = useState("add_shift");
  const [values, setValues] = useState({ start: "14:00", end: "22:00", crew: 1, count: 1, days: 1, model: "mill" });
  const def = CHANGE_KINDS.find((c) => c.kind === kind);
  const set = (k, v) => setValues((o) => ({ ...o, [k]: v }));
  const choices = {
    code: [...options.machines, ...options.fixtures].map((m) => [m.code, `${m.code}${m.name && m.name !== m.code ? ` (${m.name})` : ""}`]),
    work_centre: options.work_centres.map((w) => [w.code, w.name || w.code]),
    model: MODELS.map((m) => [m, m]),
    order: options.orders.map((o) => [o.number, `${o.number} (${o.item})`]),
    item: [["", "All items"], ...options.items.map((i) => [i, i])],
  };
  const pickCode = (code) => {
    const at = [...options.machines, ...options.fixtures].find((m) => m.code === code);
    setValues((o) => ({ ...o, code, ...(at ? { x: at.x, y: at.y } : {}) }));
  };
  return (
    <fieldset className="sim-change">
      <legend>Add a what-if</legend>
      <label>What to change
        <select value={kind} onChange={(e) => setKind(e.target.value)}>{CHANGE_KINDS.map((c) => <option key={c.kind} value={c.kind}>{c.label}</option>)}</select>
      </label>
      {def.fields.map((f) => (
        <label key={f}>{WORDS[f]}
          {choices[f] ? (
            <select value={values[f] ?? ""} onChange={(e) => (f === "code" ? pickCode(e.target.value) : set(f, e.target.value))}>
              <option value="">Choose…</option>
              {choices[f].map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
          ) : (
            <input type={f === "start" || f === "end" ? "time" : "number"} step={f === "x" || f === "y" ? 1 : undefined} min={f === "x" || f === "y" ? undefined : 0} value={values[f] ?? ""} onChange={(e) => set(f, e.target.value)} />
          )}
        </label>
      ))}
      <button type="button" className="btn secondary" onClick={() => onAdd(changeFrom(kind, values))}>Add to this scenario</button>
    </fieldset>
  );
}

/** The scenario: a name and the number of days; the what-ifs are behind "More". */
export default function ScenarioForm({ options, busy, disabled, draft, onRun }) {
  const [name, setName] = useState("");
  const [days, setDays] = useState(30);
  const [more, setMore] = useState(Boolean(draft?.length));
  const [seed, setSeed] = useState(1);
  const [changes, setChanges] = useState(draft || []);
  const [layout, setLayout] = useState("published");
  const layouts = options?.layouts ?? {};
  const draftBlocked = layouts.draft?.unlinked?.length ? `${layouts.draft.unlinked.slice(0, 3).join(", ")} ${layouts.draft.unlinked.length === 1 ? "is" : "are"} not linked to a work centre` : "";
  return (
    <form className="sim-form" onSubmit={(e) => { e.preventDefault(); onRun({ name: name.trim(), days: Number(days), seed: Number(seed), changes, layout }); }}>
      <label>Scenario name
        <input value={name} placeholder={changes.length ? "What-if" : "Baseline"} onChange={(e) => setName(e.target.value)} maxLength={80} />
      </label>
      <label>Days to simulate
        <input type="number" min={1} max={120} value={days} onChange={(e) => setDays(e.target.value)} />
      </label>
      <button type="submit" className="btn primary" disabled={busy || disabled}>{busy ? "Starting…" : "Run simulation"}</button>
      <button type="button" className="btn ghost" aria-expanded={more} onClick={() => setMore((m) => !m)}>{more ? "Fewer details" : "More"}</button>
      {layout === "draft" ? <p className="sim-layout-note">On your draft layout (version {layouts.draft?.version}).</p> : null}
      {more ? (
        <div className="sim-more">
          <fieldset className="sim-layouts">
            <legend>Layout</legend>
            <label><input type="radio" name="sim-layout" checked={layout === "published"} onChange={() => setLayout("published")} /> Published{layouts.published ? ` (version ${layouts.published.version})` : options ? " (none yet: the places on the factory records are used)" : ""}</label>
            <label><input type="radio" name="sim-layout" checked={layout === "draft"} disabled={!layouts.draft || Boolean(draftBlocked)} onChange={() => setLayout("draft")} /> Your draft{layouts.draft ? ` (version ${layouts.draft.version})` : " (none: change the layout in Edit to try it here)"}</label>
            {draftBlocked ? <p className="muted">The draft cannot be simulated yet: {draftBlocked}. Link it in Edit.</p> : <p className="muted">Move or add machines on a draft in Edit, then run it here before you publish it.</p>}
          </fieldset>
          {changes.length ? (
            <ul className="sim-changes" aria-label="What-ifs in this scenario">
              {changes.map((c, i) => <li key={i}>{sentence(c)} <button type="button" className="btn ghost" aria-label={`Remove: ${sentence(c)}`} onClick={() => setChanges((l) => l.filter((_, k) => k !== i))}>Remove</button></li>)}
            </ul>
          ) : <p className="muted">No what-ifs yet: this runs the factory as it is now.</p>}
          {options ? <ChangeEditor options={options} onAdd={(c) => setChanges((l) => [...l, c])} /> : <p className="muted">Loading the factory…</p>}
          <label>Random seed
            <input type="number" min={1} value={seed} onChange={(e) => setSeed(e.target.value)} />
          </label>
          <p className="muted">The same seed gives the same breakdowns, so a baseline and a what-if are compared fairly. Everything runs on a copy: nothing in your factory changes.</p>
        </div>
      ) : null}
    </form>
  );
}
