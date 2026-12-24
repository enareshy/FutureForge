import React, { useEffect, useState } from "react";
import { LINKABLE, PLACE_KEYS } from "../../../shared/layout/geometry.ts";

// D16: a painted area can be one of the ten departments (a place in the factory home). One area per department per site; the layout check says so. The
// names are the customer's (refs.placeNames, from the places settings); without them the key is shown in plain words.
const placeChoices = (names) => PLACE_KEYS.map((key) => [key, names?.[key] || key.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase())]);

// The right-hand panel of the layout editor: what is selected, in plain words, with its one link (a work centre or a stock location) up front and the expert
// fields (place, turn, size, machine record, ports, properties) behind "More".

function NumberField({ label, value, onCommit, unit = "m", step = 0.5, min }) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const commit = () => { const n = Number(text); if (Number.isFinite(n) && (min == null || n >= min) && n !== value) onCommit(n); else setText(String(value)); };
  return (
    <label className="f3-field">
      <span>{label}</span>
      <span className="f3-unit"><input inputMode="decimal" type="number" step={step} value={text} onChange={(e) => setText(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === "Enter" && commit()} />{unit}</span>
    </label>
  );
}

function NewWorkCentre({ onCreate, onCancel }) {
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const go = async () => {
    if (!code.trim() || !name.trim()) return setError("Give a code and a name.");
    setBusy(true);
    setError("");
    try { await onCreate({ code: code.trim().toUpperCase(), name: name.trim() }); } catch (e) { setError(e.status === 403 ? "You may not add work centres; ask your factory administrator." : e.message); } finally { setBusy(false); }
  };
  return (
    <div className="f3-new-wc" role="group" aria-label="New work centre">
      <label className="f3-field"><span>Code</span><input value={code} onChange={(e) => setCode(e.target.value)} placeholder="e.g. CNC2" /></label>
      <label className="f3-field"><span>Name</span><input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. CNC cell 2" /></label>
      {error ? <p className="f3-error" role="alert">{error}</p> : null}
      <div className="f3-row"><button type="button" className="btn primary" disabled={busy} onClick={go}>Create and link</button><button type="button" className="btn ghost" onClick={onCancel}>Cancel</button></div>
    </div>
  );
}

function One({ o, def, issues, refs, act, onFit, onCreateWorkCentre }) {
  const [more, setMore] = useState(false);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState(o.name);
  useEffect(() => { setName(o.name); setAdding(false); }, [o.key, o.name]);
  const update = (patch) => act({ type: "update", key: o.key, patch });
  const linkable = LINKABLE.has(o.type) || def?.link === "work_centre";
  const wc = refs.workCentres.find((w) => w.id === o.work_centre_id);
  const mine = issues.filter((i) => i.keys.includes(o.key));
  const { place: _place, ...props } = { ...(def?.defaults || {}), ...(o.props || {}) };
  return (
    <div className="f3-one">
      <label className="f3-field f3-name">
        <span>Name</span>
        <input value={name} maxLength={120} onChange={(e) => setName(e.target.value)} onBlur={() => name !== o.name && update({ name })} onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()} />
      </label>
      <p className="f3-what">{def?.label ?? o.item} · {o.w} × {o.d} m{o.r ? ` · turned ${o.r}°` : ""}</p>
      {linkable ? (
        <div className="f3-link">
          <label className="f3-field">
            <span>Work centre {wc ? null : <em className="f3-badge warn">Unlinked</em>}</span>
            <select value={o.work_centre_id ?? ""} onChange={(e) => (e.target.value === "+" ? setAdding(true) : update({ work_centre_id: e.target.value ? Number(e.target.value) : null }))}>
              <option value="">Not linked</option>
              {refs.workCentres.map((w) => <option key={w.id} value={w.id}>{w.code} · {w.name}</option>)}
              {onCreateWorkCentre ? <option value="+">New work centre…</option> : null}
            </select>
          </label>
          {adding ? <NewWorkCentre onCancel={() => setAdding(false)} onCreate={async (b) => { const made = await onCreateWorkCentre(b); update({ work_centre_id: made.id }); setAdding(false); }} /> : null}
          <p className="f3-hint">{wc ? `Work for ${wc.code} is done here: Live shows its jobs, Simulate sends its operations here.` : "Link it so work reaches it in Live and Simulate."}</p>
        </div>
      ) : null}
      {def?.link === "storage" ? (
        <label className="f3-field">
          <span>Stock location</span>
          <select value={o.storage_location_id ?? ""} onChange={(e) => update({ storage_location_id: e.target.value ? Number(e.target.value) : null })}>
            <option value="">None</option>
            {refs.locations.map((l) => <option key={l.id} value={l.id}>{l.code} · {l.name}</option>)}
          </select>
        </label>
      ) : null}
      {mine.length ? <ul className="f3-problems">{mine.map((i, k) => <li key={k} className={i.blocking ? "bad" : "warn"}>{i.message}</li>)}</ul> : null}
      <div className="f3-row f3-actions">
        <button type="button" className="btn secondary" onClick={() => act({ type: "rotate", keys: [o.key] })} title="Turn 90° (R; Shift+R turns 15°)">Turn</button>
        <button type="button" className="btn secondary" onClick={() => act({ type: "duplicate", keys: [o.key] })} title="Duplicate (Ctrl+D)">Duplicate</button>
        <button type="button" className="btn secondary" onClick={() => onFit([o])} title="Fit the view to it (F)">Fit</button>
        <button type="button" className="btn danger-ghost" onClick={() => act({ type: "remove", keys: [o.key] })} title="Delete (Del)">Delete</button>
      </div>
      <button type="button" className="f3-more" aria-expanded={more} onClick={() => setMore((m) => !m)}>{more ? "Less" : "More"}</button>
      {more ? (
        <div className="f3-more-body">
          <div className="f3-grid2">
            <NumberField label="X (from left)" value={o.x} onCommit={(x) => update({ x })} />
            <NumberField label="Y (from back)" value={o.y} onCommit={(y) => update({ y })} />
            <NumberField label="Turn" value={o.r} unit="°" step={15} onCommit={(r) => act({ type: "rotate", keys: [o.key], to: r })} />
            <NumberField label="Height" value={o.h} min={0} onCommit={(h) => update({ h })} />
            <NumberField label="Width" value={o.w} min={0.05} onCommit={(w) => update({ w })} />
            <NumberField label="Depth" value={o.d} min={0.05} onCommit={(d) => update({ d })} />
          </div>
          {linkable ? (
            <label className="f3-field">
              <span>Machine record</span>
              <select value={o.resource_id ?? ""} onChange={(e) => update({ resource_id: e.target.value ? Number(e.target.value) : null })}>
                <option value="">The work centre's machine (automatic)</option>
                {refs.machines.map((m) => <option key={m.id} value={m.id}>{m.code} · {m.name}</option>)}
              </select>
            </label>
          ) : null}
          {o.type === "area" ? (
            <label className="f3-field">
              <span>Department</span>
              <select value={typeof o.props?.place === "string" ? o.props.place : ""} data-place-choice
                onChange={(e) => { const { place: _old, ...rest } = o.props || {}; update({ props: e.target.value ? { ...rest, place: e.target.value } : rest }); }}>
                <option value="">None: only paint on the floor</option>
                {placeChoices(refs.placeNames).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
              </select>
            </label>
          ) : null}
          {def?.ports?.length ? (
            <div className="f3-ports"><span>Ports</span>
              <ul>{def.ports.map((p) => { const l = (o.ports || []).find((x) => x.id === p.id)?.to; return <li key={p.id}>{p.kind === "in" ? "In" : "Out"} ({p.id}): {l ? `linked to ${l.key}, ${l.port}` : "free"}</li>; })}</ul>
            </div>
          ) : null}
          {Object.keys(props).length ? (
            <div className="f3-props"><span>Properties</span>
              {Object.entries(props).map(([k, v]) => (
                <label key={k} className="f3-field f3-prop"><span>{k.replace(/_/g, " ")}</span>
                  <input value={String(v)} onChange={(e) => { const raw = e.target.value; const n = Number(raw); update({ props: { ...(o.props || {}), [k]: raw !== "" && Number.isFinite(n) ? n : raw === "true" ? true : raw === "false" ? false : raw } }); }} />
                </label>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export default function Inspector({ layout, selection, lookup, issues, refs, act, onFit, onSelect, onCreateWorkCentre }) {
  const sel = selection.map((k) => layout.objects.find((o) => o.key === k)).filter(Boolean);
  if (sel.length === 1) {
    return <aside className="f3-inspector" aria-label="Selected part"><One o={sel[0]} def={lookup(sel[0].item)} issues={issues} refs={refs} act={act} onFit={onFit} onCreateWorkCentre={onCreateWorkCentre} /></aside>;
  }
  if (sel.length > 1) {
    return (
      <aside className="f3-inspector" aria-label="Selected parts">
        <h3>{sel.length} selected</h3>
        <p className="f3-hint">Line them up, or space them evenly between the first and the last.</p>
        <div className="f3-grid3" role="group" aria-label="Align">
          {[["left", "Left"], ["centre-x", "Centre"], ["right", "Right"], ["top", "Back"], ["centre-y", "Middle"], ["bottom", "Front"]].map(([how, label]) => <button key={how} type="button" className="btn secondary" onClick={() => act({ type: "align", how })}>{label}</button>)}
        </div>
        <div className="f3-row" role="group" aria-label="Distribute">
          <button type="button" className="btn secondary" disabled={sel.length < 3} onClick={() => act({ type: "distribute", axis: "x" })}>Space across</button>
          <button type="button" className="btn secondary" disabled={sel.length < 3} onClick={() => act({ type: "distribute", axis: "y" })}>Space down</button>
        </div>
        <div className="f3-row f3-actions">
          <button type="button" className="btn secondary" onClick={() => act({ type: "rotate" })}>Turn</button>
          <button type="button" className="btn secondary" onClick={() => act({ type: "duplicate" })}>Duplicate</button>
          <button type="button" className="btn secondary" onClick={() => onFit(sel)}>Fit</button>
          <button type="button" className="btn danger-ghost" onClick={() => act({ type: "remove" })}>Delete</button>
        </div>
      </aside>
    );
  }
  const blocking = issues.filter((i) => i.blocking);
  const unlinked = issues.filter((i) => i.kind === "unlinked");
  return (
    <aside className="f3-inspector" aria-label="Layout">
      <h3>{layout.name}</h3>
      <p className="f3-what">{layout.objects.length} parts on a {layout.floor.w} × {layout.floor.d} m floor</p>
      {blocking.length ? (
        <>
          <p className="f3-hint bad">{blocking.length === 1 ? "One problem stops" : `${blocking.length} problems stop`} publishing. Pick one to see it.</p>
          <ul className="f3-problems">{blocking.slice(0, 30).map((i, k) => <li key={k} className="bad"><button type="button" className="link" onClick={() => onSelect(i.keys)}>{i.message}</button></li>)}</ul>
        </>
      ) : <p className="f3-hint ok">Nothing clashes. You can publish.</p>}
      {unlinked.length ? <p className="f3-hint warn">{unlinked.length} {unlinked.length === 1 ? "machine or station is" : "machines or stations are"} not linked to a work centre yet. <button type="button" className="link" onClick={() => onSelect(unlinked.map((i) => i.keys[0]))}>Show them</button></p> : null}
      <details className="f3-howto">
        <summary>How to</summary>
        <ul className="f3-tips">
          <li>Drag a part from the library onto the floor, or tap it and tap the floor.</li>
          <li>Drag a part to move it; it snaps to the {layout.grid} m grid (hold Alt to place freely). Conveyors snap end to end.</li>
          <li>R turns 90°, Shift+R 15°. Shift-drag draws a box to pick several.</li>
          <li>Ctrl+Z undoes, Ctrl+Y redoes, Del deletes, Ctrl+D duplicates.</li>
        </ul>
      </details>
    </aside>
  );
}
