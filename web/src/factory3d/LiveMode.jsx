import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { layouts, mes, personas, places, planPreviews } from "../api.js";
import { useWorld } from "../world/useWorld.js";
import { useLiving } from "../world/living/useLiving.js";
import { badgeOf, byResource, heatColor, personaOf } from "../world/worldModel.js";
import { STATE_COLORS, STATE_LABELS } from "../world/living/liveModel.js";
import SidePanel from "../world/SidePanel.jsx";
import { layoutFromRecords } from "./fromRecords.js";
import { ConveyorParts, FlowPath, LateHalos, TrafficPads, runningConveyors } from "./liveOverlays.jsx";

const FactoryScene = React.lazy(() => import("./FactoryScene.jsx"));
const LivingLayer = React.lazy(() => import("./LivingLayer.jsx"));

/** The published layout of a site with what links each drawn machine to its record (the living factory and the simulation read the same). */
function usePublished(siteId) {
  const [s, setS] = useState({ status: "loading" });
  const load = useCallback(async () => {
    try {
      const [pub, plan] = await Promise.all([layouts.published(siteId), layouts.plan(siteId)]);
      setS({ status: "ready", layout: pub.layout, plan: plan.plan });
    } catch (error) {
      // someone who may not open the factory screens still sees their home factory: the drawing alone, from the places service
      if (error?.status !== 403 && error?.status !== 404) { setS({ status: "error", error }); return; }
      try { const scene = await places.scene(siteId); setS({ status: "ready", layout: scene.layout, plan: scene.plan }); } catch (again) { setS({ status: "error", error: again }); }
    }
  }, [siteId]);
  useEffect(() => { load(); }, [load]);
  return { ...s, reload: load };
}

const isPlace = (o, def) => def?.link === "storage" || o.type === "storage" || o.type === "dock";

// Development builds only: /factory?mode=live&stress=50x100 copies the crowd and the machines up to those numbers, to measure the frame rate against the
// target (50 people, 100 machines). Never part of a production build (import.meta.env.DEV is false there).
function stressOf() {
  if (!import.meta.env?.DEV || typeof window === "undefined") return null;
  const m = /^(\d+)x(\d+)$/.exec(new URLSearchParams(window.location.search).get("stress") || "");
  return m ? { people: Number(m[1]), machines: Number(m[2]) } : null;
}
function stressObjects(objects, want) {
  const machines = objects.filter((o) => o.type === "machine" || o.type === "workstation");
  const out = [...objects];
  for (let i = 0; machines.length && out.filter((o) => o.type === "machine" || o.type === "workstation").length < want; i += 1) {
    const src = machines[i % machines.length];
    const row = Math.floor(i / 12), col = i % 12;
    out.push({ ...src, key: `stress-${i}`, name: `${src.name} ${i + 2}`, x: 4 + col * 4.6, y: 44 + row * 5.5, r: 0, resource_id: undefined });
  }
  return out;
}
function stressPeople(people, want) {
  const out = [...people];
  for (let i = 0; people.length && out.length < want; i += 1) out.push({ ...people[i % people.length], id: 1e6 + i, name: `${people[i % people.length].name} ${i + 2}` });
  return out;
}

/** A rack, a pallet place or a dock: what is stored at its stock location, and what the forklift brought since the screen opened. */
function PlacePanel({ o, def, stored, onClose }) {
  const go = useNavigate();
  const [stock, setStock] = useState({ status: o.storage_location_id ? "loading" : "none", items: [] });
  useEffect(() => {
    if (!o.storage_location_id) return undefined;
    let alive = true;
    mes.stock(`?location=${o.storage_location_id}&pageSize=12`).then((r) => alive && setStock({ status: "ready", items: r.items || [] })).catch((e) => alive && setStock({ status: e.status === 403 ? "denied" : "error", items: [] }));
    return () => { alive = false; };
  }, [o.storage_location_id]);
  const brought = [...stored.values()].filter((rack) => rack?.layoutKey === o.key).length;
  return (
    <aside className="world-side panel" aria-label={`Place ${o.name}`}>
      <div className="panel-head"><h3>{o.name}</h3><button type="button" className="btn ghost" onClick={onClose} aria-label="Close">×</button></div>
      <p className="muted">{def?.label}</p>
      {stock.status === "none" ? <p className="muted">Not linked to a stock location. Link it in Edit to see what is stored here.</p> : null}
      {stock.status === "loading" ? <p className="muted">Reading the stock…</p> : null}
      {stock.status === "denied" ? <p className="muted">You may not see stock.</p> : null}
      {stock.status === "error" ? <p className="muted">The stock could not be read.</p> : null}
      {stock.status === "ready" ? (stock.items.length ? (
        <ul className="world-jobs">{stock.items.map((s, i) => <li key={i}>{s.item_number} {s.item_name ? <span className="muted">{s.item_name}</span> : null} · {Number(s.quantity)} {s.uom || ""}</li>)}</ul>
      ) : <p className="muted">Nothing is stored here.</p>) : null}
      {brought ? <p>{brought} pallet{brought === 1 ? "" : "s"} stored here by the forklift since you opened this screen.</p> : null}
      <button type="button" className="btn primary world-action" onClick={() => go("/stock")}>Open the stock</button>
    </aside>
  );
}

/**
 * Live: the published layout comes alive. Machines show their state as a light and a ring (green running, amber idle, red down, violet setup, blue
 * waiting for material) with a badge (job, queue, load); conveyors carry parts while their machines run; the people on shift walk to their work and do it
 * (D9 behaviour, from the factory's data); the forklift stores pallets as they arrive. Overlays: one order's route, the load heat map, late orders,
 * traffic per area over the last hour. Tap anything for what it is doing and the one thing your role can do about it.
 */
/**
 * `extra` (D16): more to draw inside the same scene (the home's places); never a second scene. `compact` (D16): the home's version, without the edit bar,
 * with the machine details only while something is selected.
 */
export default function LiveMode({ site, lib, quality, apiRef: outerApi, extra = null, compact = false }) {
  const world = useWorld();
  const pub = usePublished(site.id);
  const [people, setPeople] = useState(true);
  const [persona, setPersona] = useState("planner");
  const [selected, setSelected] = useState(null);
  const [personId, setPersonId] = useState(null);
  const [stored, setStored] = useState(() => new Map());
  const [events, setEvents] = useState([]);
  const [notice, setNotice] = useState("");
  const [menu, setMenu] = useState(null); // "events" | "overlays"
  const [overlay, setOverlay] = useState({ heat: false, late: true, traffic: false });
  const [orders, setOrders] = useState([]);
  const [order, setOrder] = useState("");
  const [flow, setFlow] = useState(null);
  const innerApi = useRef(null);
  const apiRef = outerApi || innerApi;
  useEffect(() => {
    personas.me().then((m) => setPersona(personaOf(m?.persona?.code))).catch(() => {});
    planPreviews.testEvents().then((e) => setEvents((e.events || []).filter((x) => /machine|pallet/.test(x.key || "")))).catch(() => {});
    mes.worldOrders().then((o) => setOrders(o.items || [])).catch(() => {});
  }, []);

  // what is drawn: the published layout, or (none yet) the places saved on the factory records
  const view = useMemo(() => {
    if (pub.status !== "ready") return null;
    if (pub.layout) {
      const rid = new Map((pub.plan?.items || []).filter((i) => i.id).map((i) => [i.layoutKey, i.id]));
      return { layout: { floor: pub.layout.floor, grid: pub.layout.grid, objects: pub.layout.objects }, resourceOf: (k) => rid.get(k) ?? null, items: pub.plan?.items || [], bounds: pub.plan?.bounds, fromRecords: false };
    }
    const fb = layoutFromRecords(world.tree, world.resources, lib.lookup);
    if (!fb) return { empty: true };
    const rid = new Map(fb.objects.map((o) => [o.key, o.resource_id ?? null]));
    return { layout: { floor: fb.floor, grid: 0.5, objects: fb.objects }, resourceOf: (k) => rid.get(k) ?? null, items: fb.items, bounds: fb.bounds, fromRecords: true };
  }, [pub, world.tree, world.resources, lib.lookup]);
  const stress = useMemo(() => stressOf(), []);
  const objects = useMemo(() => (stress ? stressObjects(view?.layout?.objects ?? [], stress.machines) : view?.layout?.objects ?? []), [view, stress]);
  const sceneLayout = useMemo(() => (view?.layout ? { ...view.layout, objects, floor: stress ? { w: view.layout.floor.w, d: Math.max(view.layout.floor.d, Math.max(...objects.map((o) => o.y)) + 4) } : view.layout.floor } : null), [view, objects, stress]);

  const live = useMemo(() => byResource(world.state?.machines), [world.state]);
  const machineOf = useCallback((o) => { const id = view?.resourceOf(o.key); return id ? live.get(id) ?? null : null; }, [view, live]);
  const stateOf = useCallback((o) => { const id = view?.resourceOf(o.key); return id ? live.get(id)?.state ?? "idle" : "unknown"; }, [view, live]);
  const labelOf = useCallback((o) => {
    if (o.type !== "machine" && o.type !== "workstation") return null;
    if (!view?.resourceOf(o.key)) return null; // only machines with a record have something to say
    const m = machineOf(o);
    if (!m) return { title: o.name, sub: "Idle", dot: STATE_COLORS.idle };
    const b = badgeOf(m);
    const load = b.state === "down" || b.load >= 999 ? "no capacity" : `${b.load}%`; // a machine that is down has no capacity left to load
    return { title: o.name, sub: `${b.job === "No job" ? b.label : b.job} · queue ${b.queue} · ${load}`, dot: b.color, tone: b.late && overlay.late ? "late" : "" };
  }, [view, machineOf, overlay.late]);
  const ringColorOf = useMemo(() => (overlay.heat ? (o) => { const m = machineOf(o); return m ? heatColor(m.load_percent) : null; } : null), [overlay.heat, machineOf]);
  const isLate = useCallback((o) => Boolean(machineOf(o)?.late), [machineOf]);
  const running = useMemo(() => runningConveyors(objects, stateOf), [objects, stateOf]);

  const crowdLive = useLiving(people);
  const crowd = useMemo(() => (stress ? { ...crowdLive, people: stressPeople(crowdLive.people, stress.people) } : crowdLive), [crowdLive, stress]);
  useEffect(() => { if (import.meta.env?.DEV) window.__livingStored = stored.size; }, [stored]); // development builds only: for the browser checks
  const person = crowd.people.find((x) => x.id === personId) || null;
  const selObj = objects.find((o) => o.key === selected) || null;
  const selMachine = selObj ? machineOf(selObj) : null;
  const selDef = selObj ? lib.lookup(selObj.item) : null;

  // one order's route: the places of its operations, in order (its machine when known, else the first machine of its work centre)
  const chooseOrder = async (ref) => {
    setOrder(ref);
    setMenu(null);
    if (!ref) { setFlow(null); return; }
    try {
      const f = await mes.worldFlow(ref);
      const byResourceId = new Map(objects.filter((o) => view.resourceOf(o.key)).map((o) => [view.resourceOf(o.key), o]));
      const pts = [];
      for (const s of f.steps || []) {
        const o = byResourceId.get(s.resource_id) || objects.find((x) => x.work_centre_id === s.node_id);
        if (o) pts.push({ x: o.x, y: o.y });
      }
      setFlow(pts.length > 1 ? pts : null);
      setNotice(pts.length > 1 ? `Route of ${ref}: ${pts.length} steps.` : `${ref} has fewer than two steps on this layout.`);
    } catch (e) { setNotice(e.message); setFlow(null); }
  };
  const trigger = async (ev) => {
    setMenu(null);
    try { await planPreviews.runTestEvent(ev.path, {}); setNotice(`${ev.label || "Event"} sent.`); world.reload(); crowd.reload(); } catch (e) { setNotice(e.status === 403 || e.status === 404 ? `Your role may not do “${ev.label}”: it changes records your role cannot change (try the sample administrator or maintenance).` : e.message); }
  };
  const sceneEvents = useMemo(() => ({
    onPick: (key) => { setSelected(key); setPersonId(null); const o = objects.find((x) => x.key === key); if (o) apiRef.current?.fit([o]); },
    onFloor: () => { setSelected(null); setPersonId(null); },
  }), [objects, apiRef]);

  if (pub.status === "loading" || world.status === "loading") return <p className="muted f3-wait" role="status">Loading the factory…</p>;
  if (pub.status === "error") return <p className="f3-notice bad" role="alert">The layout could not be read: {pub.error?.message}</p>;
  if (!view || view.empty) return <p className="f3-notice">This site has no layout yet. Draw it in Edit, then publish it.</p>;
  const counts = objects.reduce((m, o) => { const st = stateOf(o); if (o.type === "machine" || o.type === "workstation") m[st] = (m[st] || 0) + 1; return m; }, {});
  const toggle = (k) => setOverlay((x) => ({ ...x, [k]: !x[k] }));
  return (
    <div className={`f3-live${compact ? " f3-compact" : ""}`}>
      {compact ? null : <div className="f3-editbar">
        <div className="f3-legend" aria-label="Machine states">
          {["running", "idle", "down", "setup", "waiting"].map((k) => <span key={k}><span className="dot" style={{ background: STATE_COLORS[k] }} /> {STATE_LABELS[k]} {counts[k] ? <b>{counts[k]}</b> : null}</span>)}
        </div>
        <span className="f3-spacer" />
        <label className="f3-toggle"><input type="checkbox" checked={people} onChange={(e) => setPeople(e.target.checked)} /> People</label>
        <div className="f3-events">
          <button type="button" className="btn secondary" aria-expanded={menu === "overlays"} onClick={() => setMenu(menu === "overlays" ? null : "overlays")}>Show{overlay.heat || overlay.traffic || order ? " •" : ""}</button>
          {menu === "overlays" ? (
            <div className="f3-menu-list f3-overlays" role="menu">
              <label><input type="checkbox" checked={overlay.heat} onChange={() => toggle("heat")} /> Busy and idle machines (load)</label>
              <label><input type="checkbox" checked={overlay.late} onChange={() => toggle("late")} /> Late orders</label>
              <label><input type="checkbox" checked={overlay.traffic} onChange={() => toggle("traffic")} /> Traffic per area, last hour</label>
              <label className="f3-field"><span>Route of an order</span>
                <select value={order} onChange={(e) => chooseOrder(e.target.value)} aria-label="Route of an order">
                  <option value="">None</option>
                  {orders.map((o) => <option key={o.number} value={o.number}>{o.number}{o.late ? " (late)" : ""}</option>)}
                </select>
              </label>
            </div>
          ) : null}
        </div>
        <span id="world-fps" className="muted" aria-label="Frame rate" />
        {events.length ? (
          <div className="f3-events">
            <button type="button" className="btn secondary" aria-expanded={menu === "events"} onClick={() => setMenu(menu === "events" ? null : "events")}>Try an event</button>
            {menu === "events" ? <div className="f3-menu-list" role="menu">{events.map((ev) => <button key={ev.key} type="button" role="menuitem" onClick={() => trigger(ev)}>{ev.label}</button>)}</div> : null}
          </div>
        ) : null}
      </div>}
      {view.fromRecords && !compact ? <p className="f3-message warn" role="status">No layout is published for this site yet, so the machines stand where the factory records place them. Draw the real layout in Edit.</p> : null}
      {notice ? <p className="f3-message ok" role="status">{notice}</p> : null}
      <div className="f3-workspace live">
        <div className="f3-stage">
          <div className="f3-toolbar" role="toolbar" aria-label="View">
            <button type="button" className="btn ghost" onClick={() => apiRef.current?.plan()}>Plan</button>
            <button type="button" className="btn ghost" onClick={() => apiRef.current?.view3d()}>3D</button>
            <button type="button" className="btn ghost" onClick={() => apiRef.current?.fit(selObj ? [selObj] : objects)}>Fit</button>
          </div>
          <Suspense fallback={<p className="muted f3-wait">Loading the 3D view…</p>}>
            <FactoryScene layout={sceneLayout} lookup={lib.lookup} mode="live" quality={quality} selection={selected ? [selected] : []} stateOf={stateOf} labelOf={labelOf}
              ringColorOf={ringColorOf} events={sceneEvents} apiRef={apiRef} moving>
              <Suspense fallback={null}><ConveyorParts objects={objects} lookup={lib.lookup} running={running} /></Suspense>
              {overlay.late ? <LateHalos objects={objects} isLate={isLate} /> : null}
              {overlay.traffic ? <TrafficPads objects={objects} traffic={crowd.traffic || []} /> : null}
              {flow ? <FlowPath points={flow} /> : null}
              {extra}
              {people && view.bounds ? (
                <Suspense fallback={null}>
                  <LivingLayer items={view.items} bounds={view.bounds} people={crowd.people} pallets={crowd.pallets} stored={stored} selectedId={personId} poolSize={quality === "high" ? 28 : 14}
                    onPickPerson={(x) => { setPersonId(x.id); setSelected(null); }} onStored={(pallet, rack) => setStored((m) => new Map(m).set(pallet.id, rack))} />
                </Suspense>
              ) : null}
            </FactoryScene>
          </Suspense>
        </div>
        {compact && !selObj && !person ? null : <aside className="f3-inspector" aria-label="Details">
          {selObj && !selMachine && isPlace(selObj, selDef) ? <PlacePanel o={selObj} def={selDef} stored={stored} onClose={() => setSelected(null)} /> : null}
          {selObj && !selMachine && !isPlace(selObj, selDef) ? <div className="f3-one"><h3>{selObj.name}</h3><p className="f3-what">{selDef?.label}</p><p className="f3-hint">{view.resourceOf(selObj.key) ? "Idle: nothing is running here now." : "Not linked to a machine record, so it has no live state. Link it to a work centre in Edit."}</p></div> : null}
          <SidePanel machine={selMachine} person={person} place={null} stored={stored} machines={live} persona={persona} onClose={() => { setSelected(null); setPersonId(null); }} onChanged={world.reload} onFlow={chooseOrder} />
          {!selObj && !person ? <p className="f3-hint">Tap a machine, a person or a rack for what it is doing and what you can do about it. {crowd.people.length ? `${crowd.people.length} people on shift.` : "Nobody is on shift now."}</p> : null}
        </aside>}
      </div>
    </div>
  );
}
