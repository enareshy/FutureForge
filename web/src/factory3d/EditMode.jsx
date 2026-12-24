import React, { Suspense, useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { layouts, mes, places as placesApi } from "../api.js";
import { clashKeys, exportLayout, findIssues, importLayout, snapAngle } from "../../../shared/layout/geometry.ts";
import { editorReducer, initialState, keysInBox } from "./editorModel.js";
import LibraryPanel from "./LibraryPanel.jsx";
import Inspector from "./Inspector.jsx";
import { refreshLibrary } from "./library.js";

const FactoryScene = React.lazy(() => import("./FactoryScene.jsx"));
const MAX_PICTURE = 1600;

/** The plain sentence for a failed save or publish, with the server's list of reasons when it sent one. */
function failure(e, what) {
  if (e.status === 409 && e.details?.issues) return { tone: "bad", text: e.message, list: e.details.issues.map((i) => i.message) };
  if (e.status === 409) return { tone: "bad", text: e.message, reload: true };
  if (e.status === 422 && e.details?.errors) return { tone: "bad", text: `The layout was not ${what}: it has ${e.details.errors.length} mistake${e.details.errors.length === 1 ? "" : "s"}.`, list: e.details.errors };
  if (e.status === 403) return { tone: "bad", text: `You may not ${what === "saved" ? "save" : "publish"} layouts. Ask your administrator for the layout role.` };
  return { tone: "bad", text: e.message || `The layout was not ${what}.` };
}

/** Reference lists the inspector links to: work centres (lines and cells), stock locations, machine records. */
function useRefs() {
  const [refs, setRefs] = useState({ workCentres: [], locations: [], machines: [], areaId: null });
  const load = useCallback(async () => {
    const flat = (nodes, root = null) => nodes.flatMap((n) => [{ ...n, root: root ?? n.id }, ...flat(n.children || [], root ?? n.id)]);
    const [tree, locs, res, pl] = await Promise.all([mes.factoryTree().catch(() => ({ items: [] })), mes.locations().catch(() => ({ items: [] })), mes.resources("?type=MACHINE&pageSize=500").catch(() => ({ items: [] })), Promise.resolve(placesApi?.list?.()).catch(() => null)]);
    const nodes = flat(tree.items || []);
    setRefs({
      workCentres: nodes.filter((n) => n.node_type === "LINE" || n.node_type === "CELL").map((n) => ({ id: n.id, code: n.code, name: n.name })),
      locations: (locs.items || locs || []).map((l) => ({ id: l.id, code: l.code, name: l.name })),
      machines: (res.items || []).filter((r) => r.resource_type === "MACHINE").map((r) => ({ id: r.id, code: r.code, name: r.name })),
      nodes,
      // the customer's names of the ten departments, for the "Department" choice of a painted area (D16)
      placeNames: Object.fromEntries(((pl && pl.places) || []).map((p) => [p.key, p.name])),
    });
  }, []);
  useEffect(() => { load(); }, [load]);
  return { refs, reload: load };
}

function downscale(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const k = Math.min(1, MAX_PICTURE / Math.max(img.width, img.height));
      const c = document.createElement("canvas");
      c.width = Math.round(img.width * k);
      c.height = Math.round(img.height * k);
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
      const url = c.toDataURL("image/jpeg", 0.82);
      URL.revokeObjectURL(img.src);
      resolve({ mime: "image/jpeg", data_base64: url.split(",")[1], aspect: img.width / img.height, url });
    };
    img.onerror = () => reject(new Error("This file is not a picture the browser can read."));
    img.src = URL.createObjectURL(file);
  });
}

export default function EditMode({ site, lib, quality, onPublished, onDirty }) {
  const [state, dispatch] = useReducer(editorReducer, undefined, () => initialState(null));
  const act = useCallback((a) => dispatch({ lookup: lib.lookup, ...a }), [lib.lookup]);
  const [load, setLoad] = useState({ status: "loading" });
  const [message, setMessage] = useState(null);
  const [busy, setBusy] = useState(false);
  const [armed, setArmed] = useState(null);
  const [hover, setHover] = useState(null);
  const [drag, setDrag] = useState(null);
  const [box, setBox] = useState(null);
  const [boxTool, setBoxTool] = useState(false);
  const [menu, setMenu] = useState(null); // "floor" | "picture" | "own" | null
  const [measure, setMeasure] = useState(null); // { points: [], length }
  const [picture, setPicture] = useState(null); // { url, width_m, depth_m, data? }
  const [placeholders, setPlaceholders] = useState([]);
  const apiRef = useRef(null);
  const stageRef = useRef(null);
  const moved = useRef(false);
  const fileRef = useRef(null);
  const { refs, reload: reloadRefs } = useRefs();
  const L = state.layout;

  const open = useCallback(async () => {
    setLoad({ status: "loading" });
    try {
      const d = await layouts.openDraft(site.id);
      act({ type: "load", layout: d });
      setLoad({ status: "ready" });
    } catch (e) {
      setLoad({ status: e.status === 403 ? "denied" : "error", error: e });
    }
  }, [site.id, act]);
  useEffect(() => { open(); }, [open]);
  useEffect(() => { onDirty?.(state.dirty); }, [state.dirty, onDirty]);
  useEffect(() => {
    if (!state.dirty) return undefined;
    const warn = (e) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [state.dirty]);
  // the floor picture of the site
  useEffect(() => {
    let alive = true;
    let url = null;
    mes.floorPlanInfo(site.id).then(async (info) => {
      if (!info?.has_picture) return;
      url = await mes.floorPlanImage(site.id);
      if (alive && url) setPicture({ url, width_m: info.width_m, depth_m: info.depth_m });
    }).catch(() => {});
    return () => { alive = false; if (url) URL.revokeObjectURL(url); };
  }, [site.id]);

  const issues = useMemo(() => (L ? findIssues(L, lib.lookup) : []), [L, lib.lookup]);
  const clash = useMemo(() => clashKeys(issues), [issues]);
  const blocking = issues.filter((i) => i.blocking).length;
  const selection = state.selection;

  const fit = useCallback((objs) => apiRef.current?.fit(objs), []);
  const selectKeys = useCallback((keys) => { act({ type: "select", keys }); fit(L.objects.filter((o) => keys.includes(o.key))); }, [act, fit, L]);

  // ── saving ──
  const save = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const saved = await layouts.save(L.id, { version: L.version, name: L.name, units: "m", grid: L.grid, floor: L.floor, objects: L.objects });
      act({ type: "saved", layout: saved });
      const b = saved.issues.filter((i) => i.blocking).length;
      setMessage({ tone: "ok", text: `Saved as version ${saved.version}.${b ? ` ${b} problem${b === 1 ? "" : "s"} still stop${b === 1 ? "s" : ""} publishing.` : " Ready to publish."}` });
      return saved;
    } catch (e) {
      setMessage(failure(e, "saved"));
      return null;
    } finally { setBusy(false); }
  };
  const publish = async () => {
    let version = L.version;
    if (state.dirty) { const s = await save(); if (!s) return; version = s.version; }
    setBusy(true);
    try {
      const p = await layouts.publish(L.id, version);
      const next = await layouts.openDraft(site.id);
      act({ type: "load", layout: next });
      const cut = p.walkways?.unreachable ?? [];
      setMessage(cut.length
        ? { tone: "warn", text: `Published version ${p.version}. ${cut.length} station${cut.length === 1 ? " has" : "s have"} no way on foot to a rack: people cannot fetch material there.`, list: cut.map((u) => `${u.station}${u.rack ? ` cannot reach ${u.rack}` : ": there is no rack"}`) }
        : { tone: "ok", text: `Published version ${p.version}. Live and Simulate use it now; every station can be reached on foot from a rack. Your next changes go into a new draft.` });
      onPublished?.(p);
    } catch (e) { setMessage(failure(e, "published")); } finally { setBusy(false); }
  };
  const discard = async () => {
    if (!window.confirm("Throw away the draft and start again from the published layout?")) return;
    try { await layouts.discard(L.id); await open(); setMessage({ tone: "ok", text: "Draft thrown away." }); } catch (e) { setMessage(failure(e, "saved")); }
    setMenu(null);
  };

  // ── files ──
  const exportFile = () => {
    const codes = new Map(refs.workCentres.map((w) => [w.id, w.code]));
    const res = new Map(refs.machines.map((m) => [m.id, m.code]));
    const blob = new Blob([JSON.stringify(exportLayout(L, { workCentres: codes, resources: res }), null, 1)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${(L.name || "layout").replace(/[^\w.-]+/g, "_")}.layout.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    setMenu(null);
  };
  const importFile = async (file) => {
    try {
      const r = importLayout(await file.text(), { workCentres: new Map(refs.workCentres.map((w) => [w.code, w.id])), resources: new Map(refs.machines.map((m) => [m.code, m.id])) });
      act({ type: "replace", layout: r.layout });
      setMessage({ tone: r.notes.length ? "warn" : "ok", text: `Read ${r.layout.objects.length} parts from the file. Save to keep them.`, list: r.notes });
      setTimeout(() => apiRef.current?.view3d(), 50);
    } catch (e) { setMessage({ tone: "bad", text: e.message }); }
    setMenu(null);
  };

  // ── the floor picture ──
  const sendPicture = async (img, width, depth) => {
    await mes.setFloorPlan(site.id, { mime: img.mime, data_base64: img.data_base64, width_m: Math.round(width * 100) / 100, depth_m: Math.round(depth * 100) / 100 });
    setPicture({ url: img.url, width_m: width, depth_m: depth, data: img });
  };
  const choosePicture = async (file) => {
    try {
      const img = await downscale(file);
      await sendPicture(img, L.floor.w, L.floor.w / img.aspect);
      setMessage({ tone: "ok", text: "Floor picture added. Measure one wall you know the length of, so the picture has the right size." });
      setMeasure({ points: [], length: "" });
    } catch (e) { setMessage({ tone: "bad", text: e.message }); }
    setMenu(null);
  };
  const applyMeasure = async () => {
    const [a, b] = measure.points;
    const drawn = Math.hypot(b.x - a.x, b.y - a.y);
    const real = Number(measure.length);
    if (!(drawn > 0.1) || !(real > 0)) return setMessage({ tone: "bad", text: "Pick two points and give the real length in metres." });
    const k = real / drawn;
    let img = picture.data;
    if (!img) {
      const blob = await (await fetch(picture.url)).blob();
      const b64 = await new Promise((resolve) => { const r = new FileReader(); r.onload = () => resolve(String(r.result).split(",")[1]); r.readAsDataURL(blob); });
      img = { mime: blob.type || "image/jpeg", data_base64: b64, url: picture.url };
    }
    try {
      await sendPicture(img, picture.width_m * k, picture.depth_m * k);
      setMessage({ tone: "ok", text: `Picture scaled: the wall you picked is now ${real} m.` });
    } catch (e) { setMessage({ tone: "bad", text: e.message }); }
    setMeasure(null);
  };

  // ── a customer's own model ──
  const addOwn = async (form) => {
    try {
      const made = await layouts.addPart({ key: form.key, label: form.label, category: form.category, type: form.type, w: form.w, d: form.d, h: form.h }, form.file);
      refreshLibrary();
      setMessage({ tone: "ok", text: `${made.label} is in the library. Reload the page to see it.` });
      setMenu(null);
    } catch (e) { setMessage({ tone: "bad", text: e.status === 403 ? "Only your MES administrator can add models." : e.message, list: e.details?.errors }); }
  };

  // ── pointer: drop, drag, box ──
  const onDrop = (e) => {
    const key = e.dataTransfer?.getData("text/x-layout-part");
    if (!key) return;
    e.preventDefault();
    const pt = apiRef.current?.floorAt(e.clientX, e.clientY);
    const part = lib.lookup(key);
    if (pt && part) act({ type: "add", part, at: pt });
  };
  const events = useMemo(() => ({
    onPick: (key, e) => { if (key && !boxTool) act({ type: "select", keys: [key], additive: e.shiftKey || e.ctrlKey || e.metaKey }); },
    onDown: (key, e, floor) => {
      if (!key || !floor || e.shiftKey || boxTool || measure || armed) return;
      e.stopPropagation();
      const keys = selection.includes(key) ? selection : [key];
      if (!selection.includes(key)) act({ type: "select", keys: [key] });
      moved.current = false;
      setDrag({ from: floor, keys });
      // the release is caught right away: a quick click or a tap can let go before the drag has even been drawn
      const release = () => { window.removeEventListener("pointerup", release); window.removeEventListener("pointercancel", release); endDrag.current(); };
      window.addEventListener("pointerup", release);
      window.addEventListener("pointercancel", release);
    },
    onHover: (key) => setHover(key),
    onFloor: (pt, e) => {
      if (measure) {
        const points = [...measure.points, pt].slice(-2);
        setMeasure({ ...measure, points });
        return;
      }
      if (armed) {
        const part = lib.lookup(armed);
        if (part) act({ type: "add", part, at: pt });
        if (!e.shiftKey) setArmed(null);
        return;
      }
      if (!e.shiftKey) act({ type: "select", keys: [] });
    },
  }), [act, boxTool, measure, armed, selection, lib.lookup]);
  const onDragMove = useCallback((dx, dy, e) => {
    if (!moved.current && Math.hypot(dx, dy) < 0.15) return;
    moved.current = true;
    act({ type: "move", keys: drag.keys, dx, dy, transient: true, free: e.altKey });
  }, [act, drag]);
  const onDragEnd = useCallback(() => { act({ type: moved.current ? "commit" : "cancelDrag" }); moved.current = false; setDrag(null); }, [act]);
  const endDrag = useRef(onDragEnd);
  endDrag.current = onDragEnd;
  const gizmo = useMemo(() => ({
    onMove: (dx, dy) => act({ type: "move", keys: selection, dx, dy, transient: true }),
    onMoveEnd: () => act({ type: "commit" }),
    onTurn: (deg, fine) => act({ type: "rotate", keys: selection, to: snapAngle(deg, fine), transient: true }),
    onTurnEnd: () => act({ type: "commit" }),
  }), [act, selection]);

  const startBox = (e) => {
    if (!(e.shiftKey || boxTool) || e.button !== 0 || e.target.tagName !== "CANVAS") return;
    const r = stageRef.current.getBoundingClientRect();
    const start = { x: e.clientX - r.left, y: e.clientY - r.top };
    apiRef.current?.setEnabled(false);
    setBox({ x0: start.x, y0: start.y, x1: start.x, y1: start.y });
    const additive = e.shiftKey && !boxTool;
    const move = (m) => setBox((b) => b && { ...b, x1: m.clientX - r.left, y1: m.clientY - r.top });
    const up = (u) => {
      window.removeEventListener("pointermove", move);
      apiRef.current?.setEnabled(true);
      const end = { x: u.clientX - r.left, y: u.clientY - r.top };
      setBox(null);
      if (Math.hypot(end.x - start.x, end.y - start.y) < 6) return; // a click: picking is done by the 3D view
      const keys = keysInBox(L.objects, { x0: start.x, y0: start.y, x1: end.x, y1: end.y }, (x, y) => apiRef.current?.project(x, y));
      act({ type: "select", keys: additive ? [...new Set([...selection, ...keys])] : keys });
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up, { once: true });
  };

  // ── keys ──
  useEffect(() => {
    const onKey = (e) => {
      if (/^(INPUT|TEXTAREA|SELECT)$/.test(e.target?.tagName || "") || e.target?.isContentEditable) return;
      const ctrl = e.ctrlKey || e.metaKey;
      const k = e.key.toLowerCase();
      if (ctrl && k === "z") { e.preventDefault(); act({ type: e.shiftKey ? "redo" : "undo" }); }
      else if (ctrl && k === "y") { e.preventDefault(); act({ type: "redo" }); }
      else if (ctrl && k === "d") { e.preventDefault(); act({ type: "duplicate" }); }
      else if (ctrl && k === "s") { e.preventDefault(); if (state.dirty && !busy) save(); }
      else if (k === "delete" || k === "backspace") { if (selection.length) { e.preventDefault(); act({ type: "remove" }); } }
      else if (k === "r" && !ctrl) act({ type: "rotate", fine: e.shiftKey });
      else if (k === "f" && !ctrl) fit(selection.length ? L.objects.filter((o) => selection.includes(o.key)) : L.objects);
      else if (k === "escape") { setArmed(null); setMeasure(null); setBoxTool(false); act({ type: "select", keys: [] }); }
      else if (k.startsWith("arrow") && selection.length) {
        e.preventDefault();
        const step = e.shiftKey ? 1 : L.grid || 0.5;
        const [dx, dy] = { arrowleft: [-step, 0], arrowright: [step, 0], arrowup: [0, -step], arrowdown: [0, step] }[k];
        act({ type: "move", keys: selection, dx, dy });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  if (load.status === "loading" || (load.status === "ready" && !L)) return <p className="muted f3-wait" role="status">Opening the draft layout…</p>;
  if (load.status === "denied") return <p className="f3-notice">You can see this factory in Live and Simulate. Drawing the layout needs the layout role: ask your administrator.</p>;
  if (load.status === "error") return <p className="f3-notice bad" role="alert">The layout could not be opened: {load.error?.message}. <button type="button" className="link" onClick={open}>Try again</button></p>;

  const hint = measure ? (measure.points.length < 2 ? `Measure: click ${measure.points.length ? "the other end of" : "one end of"} a wall you know.` : null) : armed ? `Tap the floor to place a ${lib.lookup(armed)?.label}. Hold Shift to place several. Esc stops.` : null;

  return (
    <div className="f3-edit">
      <div className="f3-editbar">
        <label className="f3-title"><span className="sr-only">Layout name</span>
          <input value={L.name} maxLength={120} onChange={(e) => act({ type: "rename", name: e.target.value })} aria-label="Layout name" />
        </label>
        <span className={`f3-status ${state.dirty ? "dirty" : ""}`}>Draft · version {L.version}{state.dirty ? " · unsaved changes" : " · saved"}</span>
        <span className={`f3-status ${blocking ? "bad" : "ok"}`} title={blocking ? "Publishing is refused while something clashes" : "Nothing clashes"}>{blocking ? `${blocking} problem${blocking === 1 ? "" : "s"}` : "No clashes"}</span>
        <span className="f3-spacer" />
        <button type="button" className="btn secondary" disabled={busy || blocking > 0} onClick={publish} title={blocking ? "Fix the problems first: publishing is refused while something clashes" : "Make this the layout Live and Simulate use"}>Publish</button>
        <button type="button" className="btn primary f3-save" disabled={busy || !state.dirty} onClick={save}>{busy ? "Saving…" : "Save"}</button>
      </div>
      {message ? (
        <div className={`f3-message ${message.tone}`} role={message.tone === "bad" ? "alert" : "status"}>
          <span>{message.text}</span>
          {message.reload ? <button type="button" className="link" onClick={open}>Reload</button> : null}
          {message.list?.length ? <ul>{message.list.slice(0, 8).map((m, i) => <li key={i}>{m}</li>)}{message.list.length > 8 ? <li>… and {message.list.length - 8} more</li> : null}</ul> : null}
          <button type="button" className="f3-close" aria-label="Close message" onClick={() => setMessage(null)}>×</button>
        </div>
      ) : null}
      <div className="f3-workspace">
        <LibraryPanel items={lib.items} categories={lib.categories} armed={armed} onArm={(k) => { setArmed(k); setMeasure(null); }} onAddOwn={() => setMenu("own")} />
        <div className={`f3-stage ${armed ? "placing" : ""} ${boxTool ? "boxing" : ""}`} ref={stageRef} onDragOver={(e) => e.preventDefault()} onDrop={onDrop} onPointerDownCapture={startBox}>
          <div className="f3-toolbar" role="toolbar" aria-label="Layout tools">
            <button type="button" className="btn ghost" onClick={() => act({ type: "undo" })} disabled={!state.past.length} title="Undo (Ctrl+Z)">Undo</button>
            <button type="button" className="btn ghost" onClick={() => act({ type: "redo" })} disabled={!state.future.length} title="Redo (Ctrl+Y)">Redo</button>
            <span className="f3-sep" />
            <button type="button" className="btn ghost" disabled={!selection.length} onClick={() => act({ type: "rotate" })} title="Turn the selection 90° (R; Shift+R turns 15°)">Turn</button>
            <button type="button" className={`btn ghost ${boxTool ? "on" : ""}`} aria-pressed={boxTool} onClick={() => setBoxTool((b) => !b)} title="Draw a box to pick several (or Shift-drag)">Box select</button>
            <span className="f3-sep" />
            <button type="button" className="btn ghost" onClick={() => apiRef.current?.plan()} title="Look straight down">Plan</button>
            <button type="button" className="btn ghost" onClick={() => apiRef.current?.view3d()} title="Look at the hall in 3D">3D</button>
            <button type="button" className="btn ghost" onClick={() => fit(selection.length ? L.objects.filter((o) => selection.includes(o.key)) : L.objects)} title="Fit the view (F)">Fit</button>
            <span className="f3-sep" />
            <div className="f3-menu">
              <button type="button" className="btn ghost" aria-expanded={menu === "more"} onClick={() => setMenu(menu === "more" ? null : "more")}>More</button>
              {menu === "more" ? (
                <div className="f3-menu-list" role="menu">
                  <button type="button" role="menuitem" onClick={() => setMenu("floor")}>Floor size and grid…</button>
                  <button type="button" role="menuitem" onClick={() => setMenu("picture")}>Floor-plan picture…</button>
                  <button type="button" role="menuitem" disabled={!picture} onClick={() => { setMeasure({ points: [], length: "" }); setMenu(null); }}>Measure a wall…</button>
                  <button type="button" role="menuitem" onClick={() => fileRef.current?.click()}>Import a layout file…</button>
                  <button type="button" role="menuitem" onClick={exportFile}>Export as a file</button>
                  <button type="button" role="menuitem" onClick={discard}>Throw away the draft</button>
                </div>
              ) : null}
            </div>
            <input ref={fileRef} type="file" accept=".json,application/json" hidden onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) importFile(f); }} />
          </div>
          {hint ? <p className="f3-hint-bar" role="status">{hint}</p> : null}
          {measure?.points.length === 2 ? (
            <div className="f3-dialog" role="dialog" aria-label="Measure a wall">
              <label className="f3-field"><span>The real length of that wall</span><span className="f3-unit"><input autoFocus inputMode="decimal" value={measure.length} onChange={(e) => setMeasure({ ...measure, length: e.target.value })} />m</span></label>
              <div className="f3-row"><button type="button" className="btn primary" onClick={applyMeasure}>Scale the picture</button><button type="button" className="btn ghost" onClick={() => setMeasure(null)}>Cancel</button></div>
            </div>
          ) : null}
          {menu === "floor" ? <FloorDialog layout={L} onApply={(floor, grid) => { act({ type: "floor", floor, grid }); setMenu(null); }} onCancel={() => setMenu(null)} /> : null}
          {menu === "picture" ? <PictureDialog has={Boolean(picture)} onChoose={choosePicture} onRemove={async () => { await mes.clearFloorPlan(site.id); setPicture(null); setMenu(null); }} onCancel={() => setMenu(null)} /> : null}
          {menu === "own" ? <OwnPartDialog categories={lib.categories} onAdd={addOwn} onCancel={() => setMenu(null)} /> : null}
          {box ? <div className="f3-box" style={{ left: Math.min(box.x0, box.x1), top: Math.min(box.y0, box.y1), width: Math.abs(box.x1 - box.x0), height: Math.abs(box.y1 - box.y0) }} /> : null}
          {placeholders.length ? <p className="f3-placeholder-note">Shown as striped boxes (model missing): {placeholders.join(", ")}</p> : null}
          <Suspense fallback={<p className="muted f3-wait">Loading the 3D view…</p>}>
            <FactoryScene layout={L} lookup={lib.lookup} mode="edit" quality={quality} selection={selection} hover={hover} clash={clash} events={events}
              gizmo={gizmo} drag={drag} onDragMove={onDragMove} apiRef={apiRef} floorImage={picture ? { ...picture, opacity: 0.8 } : null}
              labelOf={unlinkedLabel} onMissing={(name) => setPlaceholders((p) => (p.includes(name) ? p : [...p, name]))} />
          </Suspense>
        </div>
        <Inspector layout={L} selection={selection} lookup={lib.lookup} issues={issues} refs={refs} act={act} onFit={fit} onSelect={selectKeys}
          onCreateWorkCentre={async ({ code, name }) => {
            // a new work centre goes into the site's first area (or under the site itself when it has none)
            const parent = refs.nodes?.find((n) => n.node_type === "AREA" && n.root === site.id) || { id: site.id };
            const made = await mes.createNode({ node_type: "CELL", code, name, parent_id: parent.id });
            await reloadRefs();
            return made;
          }} />
      </div>
    </div>
  );
}

const unlinkedLabel = (o) => ((o.type === "machine" || o.type === "workstation") && !o.work_centre_id ? { title: o.name, sub: "Unlinked", tone: "warn" } : null);

function FloorDialog({ layout, onApply, onCancel }) {
  const [w, setW] = useState(String(layout.floor.w));
  const [d, setD] = useState(String(layout.floor.d));
  const [g, setG] = useState(String(layout.grid));
  const ok = Number(w) > 0 && Number(w) <= 2000 && Number(d) > 0 && Number(d) <= 2000 && Number(g) >= 0 && Number(g) <= 10;
  return (
    <div className="f3-dialog" role="dialog" aria-label="Floor size and grid">
      <div className="f3-grid2">
        <label className="f3-field"><span>Floor width</span><span className="f3-unit"><input inputMode="decimal" value={w} onChange={(e) => setW(e.target.value)} />m</span></label>
        <label className="f3-field"><span>Floor depth</span><span className="f3-unit"><input inputMode="decimal" value={d} onChange={(e) => setD(e.target.value)} />m</span></label>
        <label className="f3-field"><span>Grid</span><span className="f3-unit"><input inputMode="decimal" value={g} onChange={(e) => setG(e.target.value)} />m</span></label>
      </div>
      <div className="f3-row"><button type="button" className="btn primary" disabled={!ok} onClick={() => onApply({ w: Number(w), d: Number(d) }, Number(g))}>Apply</button><button type="button" className="btn ghost" onClick={onCancel}>Cancel</button></div>
    </div>
  );
}

function PictureDialog({ has, onChoose, onRemove, onCancel }) {
  return (
    <div className="f3-dialog" role="dialog" aria-label="Floor-plan picture">
      <p>Lay a drawing or a photo of your floor plan under the layout (PNG, JPEG or WebP). Then measure one wall to give it its true size.</p>
      <label className="btn secondary f3-file">Choose a picture…<input type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) onChoose(f); }} /></label>
      <div className="f3-row">{has ? <button type="button" className="btn ghost" onClick={onRemove}>Remove the picture</button> : null}<button type="button" className="btn ghost" onClick={onCancel}>Close</button></div>
    </div>
  );
}

function OwnPartDialog({ categories, onAdd, onCancel }) {
  const [f, setF] = useState({ key: "", label: "", category: "machines", type: "machine", w: "2", d: "2", h: "2", file: null });
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  return (
    <div className="f3-dialog wide" role="dialog" aria-label="Add your own model">
      <p>Add a model of your own as a GLB file (glTF 2.0, everything in one file, at most 5 MB). Give its true size in metres; it is scaled to it.</p>
      <div className="f3-grid2">
        <label className="f3-field"><span>Name</span><input value={f.label} onChange={set("label")} /></label>
        <label className="f3-field"><span>Short key</span><input value={f.key} onChange={set("key")} placeholder="robot_cell" /></label>
        <label className="f3-field"><span>Category</span><select value={f.category} onChange={set("category")}>{categories.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}</select></label>
        <label className="f3-field"><span>Kind</span><select value={f.type} onChange={set("type")}>{["machine", "workstation", "conveyor", "storage", "wall", "door", "column"].map((t) => <option key={t} value={t}>{t}</option>)}</select></label>
        <label className="f3-field"><span>Width</span><span className="f3-unit"><input inputMode="decimal" value={f.w} onChange={set("w")} />m</span></label>
        <label className="f3-field"><span>Depth</span><span className="f3-unit"><input inputMode="decimal" value={f.d} onChange={set("d")} />m</span></label>
        <label className="f3-field"><span>Height</span><span className="f3-unit"><input inputMode="decimal" value={f.h} onChange={set("h")} />m</span></label>
        <label className="f3-field"><span>GLB file</span><input type="file" accept=".glb,model/gltf-binary" onChange={(e) => setF({ ...f, file: e.target.files?.[0] ?? null })} /></label>
      </div>
      <div className="f3-row"><button type="button" className="btn primary" disabled={!f.file || !f.label || !f.key} onClick={() => onAdd(f)}>Add to the library</button><button type="button" className="btn ghost" onClick={onCancel}>Cancel</button></div>
    </div>
  );
}
