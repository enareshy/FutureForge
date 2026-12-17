import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { mes, personas, planPreviews } from "../api.js";
import { DRAFT_KEY } from "../simulation/draft.js";
import { draftToChanges } from "../simulation/scenarios.js";
import ErrorNotice from "../components/ErrorNotice.jsx";
import { buildPlan } from "../factory/model.js";
import PlanSvg from "./PlanSvg.jsx";
import SidePanel from "./SidePanel.jsx";
import Builder from "./Builder.jsx";
import { useWorld } from "./useWorld.js";
import { useLiving } from "./living/useLiving.js";
import { flatPlan, trafficHeat } from "./living/liveModel.js";
import { itemsFromBoxes, rotateQuarter, canPlace } from "./layoutStore.js";
import { modelOf } from "./kit.js";
import { nodeAt, tryMove, tryPlace, saveDraft } from "./builderLogic.js";
import { byResource, personaOf, webglAvailable, STATES } from "./worldModel.js";

const Scene3D = React.lazy(() => import("./Scene3D.jsx"));

const centreOf = (b) => [b.x + b.w / 2, b.y + b.d / 2];

/** The plant in 3D: live machines, overlays, one action per role, and a quick builder. Falls back to a flat plan where the browser has no WebGL. */
export default function WorldPage({ forceFlat = false }) {
  const world = useWorld();
  const [persona, setPersona] = useState("planner");
  const [flat, setFlat] = useState(() => forceFlat || !webglAvailable());
  const [heat, setHeat] = useState(false);
  const [liveOn, setLiveOn] = useState(true);
  const [trafficOn, setTrafficOn] = useState(false);
  const [personId, setPersonId] = useState(null);
  const [stored, setStored] = useState(() => new Map());
  const [selected, setSelected] = useState(null);
  const [orders, setOrders] = useState([]);
  const [orderRef, setOrderRef] = useState("");
  const [flow, setFlow] = useState(null);
  const [building, setBuilding] = useState(false);
  const [kitKey, setKitKey] = useState(null);
  const [draft, setDraft] = useState([]);
  const [message, setMessage] = useState("");
  const [saving, setSaving] = useState(false);
  const [dragKey, setDragKey] = useState(null);
  const [ground, setGround] = useState(null);
  const [events, setEvents] = useState([]);
  const [notice, setNotice] = useState("");
  const navigate = useNavigate();
  const pickRef = useRef(null);
  const counter = useRef(1);

  useEffect(() => {
    personas.me().then((m) => setPersona(personaOf(m?.persona?.code))).catch(() => {});
    mes.worldOrders().then((o) => setOrders(o.items || [])).catch(() => {});
    planPreviews.testEvents().then((e) => setEvents((e.events || []).filter((x) => /machine|pallet/.test(x.key || "")))).catch(() => {});
  }, []);

  const roots = world.tree || [];
  const root = roots[0] || null;
  const boxes = useMemo(() => buildPlan(root, world.resources), [root, world.resources]);
  const nodes = useMemo(() => boxes.filter((b) => b.kind === "node"), [boxes]);
  const base = useMemo(() => itemsFromBoxes(boxes, modelOf, { all: true }), [boxes]);
  const items = useMemo(() => {
    const over = new Map(draft.map((d) => [d.key, d]));
    return [...base.map((i) => over.get(i.key) || i), ...draft.filter((d) => d.isNew)];
  }, [base, draft]);
  // The draft layout, as what-ifs for the factory simulation: nothing is saved, the simulation runs on a copy.
  const trySimulation = () => {
    const was = new Map(base.map((i) => [i.key, { x: i.x, y: i.y, r: i.r || 0 }]));
    sessionStorage.setItem(DRAFT_KEY, JSON.stringify(draftToChanges(draft.map((d) => ({ ...d, saved: was.get(d.key) })), nodes)));
    navigate("/simulation");
  };
  const live = useMemo(() => ({ machines: byResource(world.state?.machines), centres: world.state?.centres || [] }), [world.state]);
  const livingOn = liveOn && !building && !flat;
  const crowd = useLiving(livingOn);
  const view = useMemo(() => (livingOn ? flatPlan(nodes, items) : { nodes, items }), [livingOn, nodes, items]);
  const traffic = useMemo(() => (trafficOn && livingOn ? trafficHeat(crowd.traffic) : null), [trafficOn, livingOn, crowd.traffic]);
  const person = crowd.people.find((x) => x.id === personId) || null;
  const livingProps = useMemo(() => ({
    active: livingOn, people: crowd.people, pallets: crowd.pallets, stored, traffic, selectedId: personId,
    onPickPerson: (x) => { setPersonId(x.id); setSelected(null); },
    onStored: (pallet, rack) => setStored((m) => new Map(m).set(pallet.id, rack)),
  }), [livingOn, crowd.people, crowd.pallets, stored, traffic, personId]);
  const rootBox = nodes[0] || { x: 0, y: 0, w: 40, d: 30 };
  const bounds = useMemo(() => ({ x: rootBox.x, y: rootBox.y, w: rootBox.w, d: rootBox.d }), [rootBox.x, rootBox.y, rootBox.w, rootBox.d]);

  // The picture on the floor of the first hall (the root of the plan).
  useEffect(() => {
    if (!root) return undefined;
    let url = null;
    let live_ = true;
    mes.floorPlanInfo(root.id).then(async (info) => {
      if (!info?.has_picture) return setGround(null);
      url = await mes.floorPlanImage(root.id);
      if (live_ && url) setGround({ url, info });
    }).catch(() => setGround(null));
    return () => { live_ = false; if (url) URL.revokeObjectURL(url); };
  }, [root]);

  const chooseOrder = async (ref) => {
    setOrderRef(ref);
    if (!ref) return setFlow(null);
    try {
      const f = await mes.worldFlow(ref);
      const pts = [];
      for (const s of f.steps || []) {
        const it = items.find((i) => i.id === s.resource_id);
        const nb = nodes.find((n) => n.id === s.node_id);
        if (it) pts.push([it.x + it.w / 2, it.z + it.h + 1, it.y + it.d / 2]);
        else if (nb) { const [cx, cy] = centreOf(nb); pts.push([cx, nb.z + nb.h + 1, cy]); }
      }
      setFlow(pts);
    } catch (e) { setNotice(e.message); setFlow(null); }
  };

  const selectedItem = items.find((i) => i.key === selected) || null;
  const selectedMachine = selectedItem ? live.machines.get(selectedItem.id) : (live.machines.get(selected) || null);
  const upsert = (item) => setDraft((d) => (d.some((x) => x.key === item.key) ? d.map((x) => (x.key === item.key ? item : x)) : [...d, item]));

  const onGround = useCallback((pt) => {
    if (!building || !kitKey) return;
    const r = tryPlace(boxes, items, kitKey, pt, counter.current);
    if (!r.check.ok) return setMessage(r.check.reason);
    counter.current += 1;
    setMessage("");
    upsert(r.item);
    setSelected(r.item.key);
  }, [building, kitKey, boxes, items]);
  const onMove = useCallback((pt) => {
    if (!dragKey) return;
    const it = items.find((i) => i.key === dragKey);
    if (!it) return;
    const r = tryMove(boxes, items, it, pt);
    if (!r.check.ok) return setMessage(r.check.reason);
    setMessage("");
    upsert(r.item);
  }, [dragKey, items, boxes]);
  useEffect(() => {
    const up = () => setDragKey(null);
    window.addEventListener("pointerup", up);
    return () => window.removeEventListener("pointerup", up);
  }, []);
  const onDrop = (e) => {
    const key = e.dataTransfer?.getData("text/kit");
    if (!key || !building) return;
    e.preventDefault();
    const pt = pickRef.current?.(e.clientX, e.clientY);
    if (!pt) return;
    const r = tryPlace(boxes, items, key, pt, counter.current);
    if (!r.check.ok) return setMessage(r.check.reason);
    counter.current += 1;
    setMessage("");
    upsert(r.item);
    setSelected(r.item.key);
  };

  const edit = (patch) => selectedItem && upsert({ ...selectedItem, ...patch });
  const rotate = () => {
    if (!selectedItem) return;
    const turned = { ...selectedItem, r: rotateQuarter(selectedItem.r || 0) };
    const check = canPlace(items, turned, { bounds: nodes.find((n) => n.id === selectedItem.nodeId), ignoreId: selectedItem.key });
    if (!check.ok) return setMessage(check.reason);
    setMessage("");
    upsert(turned);
  };
  const relink = (nodeId) => {
    const n = nodes.find((x) => x.id === nodeId);
    if (!n || !selectedItem) return;
    edit({ nodeId: n.id, nodeCode: n.code, z: n.z + n.h, origin: { x: n.x, y: n.y } });
  };
  const importLayout = ({ machines }) => {
    let n = 0;
    for (const m of machines) {
      const own = base.find((i) => i.code === m.code);
      const node = nodeAt(boxes, { x: m.x + m.w / 2, y: m.y + m.d / 2 });
      if (!node) continue;
      const item = own ? { ...own } : { key: `new:import:${(counter.current += 1)}`, id: null, isNew: true, code: m.code || "" };
      upsert({ ...item, name: m.name || item.name, model: m.model, x: m.x, y: m.y, w: m.w, d: m.d, h: m.h, r: m.r, nodeId: node.id, nodeCode: node.code, z: node.z + node.h, origin: { x: node.x, y: node.y } });
      n += 1;
    }
    setMessage(`${n} machine${n === 1 ? "" : "s"} read from the file. Save to keep them.`);
  };
  const save = async () => {
    setSaving(true);
    const { saved, failed } = await saveDraft(mes, draft, { resources: world.resources, existingCodes: world.resources.map((r) => r.code) });
    setSaving(false);
    setDraft(failed.map((f) => f.item));
    setMessage(failed.length ? `${failed.length} could not be saved: ${failed[0].message === "Forbidden" ? "you are not allowed to change the plant layout" : failed[0].message}` : `Saved ${saved.length}.`);
    world.reload();
  };
  const sendPicture = async (img) => {
    const w = Math.round(rootBox.w);
    await mes.setFloorPlan(root.id, { mime: img.mime, data_base64: img.data_base64, width_m: w, depth_m: Math.round(w / img.aspect) });
    setMessage("Floor plan picture saved.");
    const info = await mes.floorPlanInfo(root.id);
    const url = await mes.floorPlanImage(root.id);
    if (url) setGround({ url, info });
  };
  const trigger = async (ev) => {
    try { await planPreviews.runTestEvent(ev.path, {}); setNotice(`${ev.label || "Event"} sent.`); world.reload(); crowd.reload(); } catch (e) { setNotice(e.message); }
  };

  if (world.status === "error") return <ErrorNotice error={world.error} />;
  const centres = nodes.filter((n) => n.type === "LINE" || n.type === "CELL");
  const clash = null;
  const lateCount = world.state?.late?.length || 0;

  return (
    <div className="world-page">
      <header className="world-bar">
        <h2>Plant world</h2>
        <div className="world-legend" aria-label="Legend">
          {Object.entries(STATES).map(([k, s]) => <span key={k}><span className="world-dot" style={{ background: s.color }} /> {s.label}</span>)}
        </div>
        <label><input type="checkbox" checked={heat} onChange={(e) => setHeat(e.target.checked)} /> Bottleneck heat</label>
        <label>Order flow
          <select value={orderRef} onChange={(e) => chooseOrder(e.target.value)}>
            <option value="">None</option>
            {orders.map((o) => <option key={o.number} value={o.number}>{o.number}</option>)}
          </select>
        </label>
        <span className="muted">{lateCount ? `${lateCount} late order${lateCount === 1 ? "" : "s"} (purple halo)` : "No late orders"}</span>
        <label><input type="checkbox" checked={liveOn} onChange={(e) => setLiveOn(e.target.checked)} /> Live mode</label>
        {livingOn ? <label><input type="checkbox" checked={trafficOn} onChange={(e) => setTrafficOn(e.target.checked)} /> Traffic per area (last hour)</label> : null}
        {livingOn ? <span id="world-fps" className="muted" aria-label="Frame rate" /> : null}
        <button type="button" className="btn secondary" onClick={() => setFlat((f) => !f)}>{flat ? "3D view" : "Flat plan"}</button>
        <button type="button" className={`btn ${building ? "primary" : "secondary"}`} aria-pressed={building} onClick={() => { setBuilding((b) => !b); setKitKey(null); }}>Build</button>
        {events.map((ev) => <button key={ev.key} type="button" className="btn ghost" onClick={() => trigger(ev)}>{ev.label}</button>)}
      </header>
      {notice ? <p role="status" className="muted">{notice}</p> : null}
      <div className="world-main">
        <div className="world-stage" onDragOver={(e) => building && e.preventDefault()} onDrop={onDrop} data-mode={flat ? "flat" : "3d"}>
          {flat ? (
            <PlanSvg tree={roots} resources={world.resources} machines={world.state?.machines} selectedId={selectedItem?.id ?? selected} onSelect={(id) => setSelected(id)} heat={heat} />
          ) : (
            <Suspense fallback={<p className="muted">Loading the plant…</p>}>
              <Scene3D nodes={view.nodes} items={view.items} living={livingProps} live={live} selectedKey={selected} onPick={(it) => { setSelected(it.key); setPersonId(null); }} heat={heat} flow={flow} groundImage={ground} bounds={bounds} clash={clash} pickRef={pickRef}
                dragging={Boolean(dragKey)} onDown={(it) => building && setDragKey(it.key)}
                builder={{ active: building, onGround, onMove }} />
            </Suspense>
          )}
        </div>
        <div className="world-right">
          {building ? <Builder kitKey={kitKey} onKit={setKitKey} selected={selectedItem} onRename={(name) => edit({ name })} onRotate={rotate} onRemove={() => { setDraft((d) => d.filter((x) => x.key !== selected)); setSelected(null); }}
            draftCount={draft.length} message={message} onSave={save} saving={saving} onDiscard={() => { setDraft([]); setMessage(""); }} onSimulate={trySimulation} items={items} onImport={importLayout} hallId={root?.id} onPicture={sendPicture} centres={centres} onCentre={relink} /> : null}
          <SidePanel machine={selectedMachine} person={person} place={selectedItem && !selectedItem.isMachine ? selectedItem : null} stored={stored} machines={live.machines} persona={persona} onClose={() => { setSelected(null); setPersonId(null); }} onChanged={world.reload} onFlow={chooseOrder} />
        </div>
      </div>
    </div>
  );
}
