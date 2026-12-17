import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useFrame, useThree } from "@react-three/fiber";
import { Html } from "@react-three/drei";
import * as THREE from "three";
import { buildNavMesh } from "./navmesh.js";
import { LivingCrowd } from "./crowd.js";
import { obstaclesOf, placesOf, stationPoint } from "./stations.js";
import { poseOf, roleColor, ROLE_LABELS } from "./animationMap.js";
import { STATE_COLORS } from "./liveModel.js";

// The living layer of the 3D plant (D9). All people share a handful of instanced meshes (head, torso, two arms, two legs, a carried box, a far-away marker),
// so fifty people cost about the same number of draw calls as one. Beyond FAR_METRES a person is one box; names show only when the camera is close.
export const FLOOR_Y = 0.2;
const FAR_METRES = 40;
const LABEL_METRES = 28;
const MAX_LABELS = 24;
const STEP = 1 / 30; // the people are moved at 30 steps a second whatever the screen's rate

const m4 = new THREE.Matrix4();
const base = new THREE.Matrix4();
const part = new THREE.Matrix4();
const q = new THREE.Quaternion();
const e = new THREE.Euler();
const v = new THREE.Vector3();
const one = new THREE.Vector3(1, 1, 1);
const col = new THREE.Color();

function Instanced({ refObj, count, args, color, children }) {
  return (
    <instancedMesh ref={refObj} args={[null, null, count]} frustumCulled={false}>
      {args}
      <meshStandardMaterial color={color} roughness={0.8} />
      {children}
    </instancedMesh>
  );
}

/** Builds the walking floor for the layout and keeps the crowd in step with the people on shift. */
export function usePeopleCrowd(items, bounds, peopleIn, pallets = [], stored = new Map()) {
  // a forklift driver keeps hauling until every waiting pallet is stored; each stored pallet starts the next trip, and with none left they stop
  const pending = pallets.filter((p) => !stored.has(p.id)).length;
  const people = useMemo(() => peopleIn.map((p) => (p.role === "forklift" && p.task?.kind === "haul" ? (pending > 0 ? { ...p, task: { ...p.task, cycle: stored.size } } : { ...p, task: { ...p.task, kind: "idle" } }) : p)), [peopleIn, pending, stored.size]);
  const [nav, setNav] = useState(null);
  const crowdRef = useRef(null);
  const places = useMemo(() => {
    const p = placesOf(items);
    p.byResource = new Map(p.machines.map((m) => [m.id, m]));
    return p;
  }, [items]);
  const obstacles = useMemo(() => obstaclesOf(items), [items]);

  useEffect(() => {
    let alive = true;
    buildNavMesh(bounds, obstacles).then((n) => alive && setNav((old) => (old && old.version === n.version ? old : n))).catch((err) => console.warn("walking floor:", err.message));
    return () => { alive = false; };
  }, [bounds, obstacles]);

  useEffect(() => {
    if (!nav) return undefined;
    const crowd = new LivingCrowd(nav, { maxPeople: 120 });
    crowdRef.current = crowd;
    return () => { crowd.destroy(); crowdRef.current = null; };
  }, [nav]);

  const spawn = useMemo(() => (places.breakArea ? stationPoint(places.breakArea) : { x: bounds.x + 2, z: bounds.y + 2 }), [places, bounds]);
  useEffect(() => { crowdRef.current?.sync(people, places, spawn); }, [people, places, spawn, nav]);
  return { crowdRef, places, ready: Boolean(nav) };
}

export function People({ items, bounds, people, pallets, stored, onPickPerson, onStored, selectedId }) {
  const { crowdRef, places, ready } = usePeopleCrowd(items, bounds, people, pallets, stored);
  const { camera } = useThree();
  const head = useRef(); const torso = useRef(); const armL = useRef(); const armR = useRef(); const legL = useRef(); const legR = useRef(); const box = useRef(); const far = useRef();
  const fkBody = useRef(); const fkMast = useRef(); const palletMesh = useRef();
  const [labelIds, setLabelIds] = useState([]);
  const snap = useRef([]);
  const near = useRef([]);
  const clock = useRef({ t: 0, acc: 0, label: 0 });
  const storedIds = useRef(new Set()); // pallets already handed to onStored (the page keeps which rack holds each)
  const onStoredRef = useRef(onStored);
  onStoredRef.current = onStored;
  const max = Math.max(people.length, 1);

  useFrame((_, dt) => {
    const crowd = crowdRef.current;
    if (!crowd) return;
    const c = clock.current;
    c.t += dt;
    c.acc += dt;
    while (c.acc >= STEP) { crowd.update(STEP); c.acc -= STEP; }
    for (const d of crowd.takeDelivered()) {
      if (d.role !== "forklift") continue;
      const waiting = pallets.find((p) => !storedIds.current.has(p.id));
      if (!waiting) continue;
      const rack = places.racks.slice().sort((a, b) => Math.hypot(a.x - d.at.x, a.y - d.at.z) - Math.hypot(b.x - d.at.x, b.y - d.at.z))[0] || null;
      storedIds.current.add(waiting.id);
      onStoredRef.current?.(waiting, rack);
    }
    const all = crowd.snapshot();
    snap.current = all;
    camera.updateMatrixWorld();
    const nearList = [];
    const farList = [];
    for (const s of all) {
      const d = Math.hypot(camera.position.x - s.x, camera.position.z - s.z);
      s.dist = d;
      (s.person.role === "forklift" || d <= FAR_METRES ? nearList : farList).push(s);
    }
    near.current = nearList;
    const t = c.t;
    let nBody = 0; let nFork = 0; let nBox = 0;
    for (const s of nearList) {
      const pose = poseOf(s.action, t + s.id * 0.37);
      const sel = s.id === selectedId ? 1.0 : 0;
      base.compose(v.set(s.x, FLOOR_Y + pose.bob, s.z), q.setFromEuler(e.set(0, s.heading, 0)), one);
      if (s.person.role === "forklift") {
        const fb = nFork++;
        fkBody.current.setMatrixAt(fb, part.multiplyMatrices(base, m4.compose(v.set(0, 0.55, 0), q.identity(), new THREE.Vector3(1, 1, 1.5))));
        fkMast.current.setMatrixAt(fb, part.multiplyMatrices(base, m4.compose(v.set(0, 0.95, 0.9), q.identity(), one)));
        fkBody.current.setColorAt(fb, col.set(sel ? "#1f6feb" : roleColor("forklift")));
        if (s.carrying) {
          palletMesh.current.setMatrixAt(nBox, part.multiplyMatrices(base, m4.compose(v.set(0, 0.45, 1.25), q.identity(), one)));
          nBox += 1;
        }
        continue;
      }
      const i = nBody++;
      const rc = sel ? "#1f6feb" : roleColor(s.person.role);
      const put = (ref, x, y, z, rx, sx, sy, sz, color) => {
        part.multiplyMatrices(base, m4.compose(v.set(x, y, z), q.setFromEuler(e.set(rx, 0, 0)), new THREE.Vector3(sx, sy, sz)));
        ref.current.setMatrixAt(i, part);
        if (color) ref.current.setColorAt(i, col.set(color));
      };
      put(torso, 0, 1.15, 0, pose.lean, 1, 1, 1, rc);
      put(head, 0, 1.6 + 0.0, pose.lean * 0.4, pose.lean, 1, 1, 1, null);
      // legs and arms swing from the hip and the shoulder
      const swingPart = (ref, ox, oy, len, angle, color) => {
        m4.compose(v.set(ox, oy, 0), q.setFromEuler(e.set(angle, 0, 0)), one);
        part.multiplyMatrices(base, m4).multiply(new THREE.Matrix4().makeTranslation(0, -len / 2, 0));
        ref.current.setMatrixAt(i, part);
        if (color) ref.current.setColorAt(i, col.set(color));
      };
      swingPart(legL, -0.11, 0.85, 0.85, pose.legL, null);
      swingPart(legR, 0.11, 0.85, 0.85, pose.legR, null);
      swingPart(armL, -0.27, 1.42, 0.55, pose.armL, rc);
      swingPart(armR, 0.27, 1.42, 0.55, pose.armR, rc);
      if (s.carrying) {
        box.current.setMatrixAt(nBox, part.multiplyMatrices(base, m4.compose(v.set(0, 1.1, 0.38), q.identity(), one)));
        nBox += 1;
      }
    }
    let nFar = 0;
    for (const s of farList) {
      far.current.setMatrixAt(nFar, part.compose(v.set(s.x, FLOOR_Y + 0.85, s.z), q.identity(), one));
      far.current.setColorAt(nFar, col.set(roleColor(s.person.role)));
      nFar += 1;
    }
    for (const [ref, n] of [[torso, nBody], [head, nBody], [armL, nBody], [armR, nBody], [legL, nBody], [legR, nBody], [box, nBox], [far, nFar], [fkBody, nFork], [fkMast, nFork]]) {
      ref.current.count = n;
      ref.current.instanceMatrix.needsUpdate = true;
      if (ref.current.instanceColor) ref.current.instanceColor.needsUpdate = true;
    }
    palletMesh.current.count = nBox;
    palletMesh.current.instanceMatrix.needsUpdate = true;
    // names for the few people close enough to read
    c.label += dt;
    if (c.label > 0.5) {
      c.label = 0;
      const ids = nearList.filter((s) => s.dist <= LABEL_METRES).sort((a, b) => a.dist - b.dist).slice(0, MAX_LABELS).map((s) => s.id);
      setLabelIds((old) => (old.length === ids.length && old.every((x, k) => x === ids[k]) ? old : ids));
    }
  });

  const pick = (e) => {
    e.stopPropagation();
    const s = near.current.filter((x) => x.person.role !== "forklift")[e.instanceId];
    if (s) onPickPerson?.(s.person);
  };
  const pickFork = (e) => {
    e.stopPropagation();
    const s = near.current.filter((x) => x.person.role === "forklift")[e.instanceId];
    if (s) onPickPerson?.(s.person);
  };
  const pickFar = (e) => {
    e.stopPropagation();
    const s = snap.current.filter((x) => !near.current.includes(x))[e.instanceId];
    if (s) onPickPerson?.(s.person);
  };

  return (
    <group>
      <instancedMesh ref={torso} args={[null, null, max]} frustumCulled={false} onClick={pick}><boxGeometry args={[0.42, 0.6, 0.24]} /><meshStandardMaterial roughness={0.8} /></instancedMesh>
      <Instanced refObj={head} count={max} args={<boxGeometry args={[0.22, 0.24, 0.22]} />} color="#e0b48a" />
      <Instanced refObj={armL} count={max} args={<boxGeometry args={[0.12, 0.55, 0.14]} />} color="#2f7fd6" />
      <Instanced refObj={armR} count={max} args={<boxGeometry args={[0.12, 0.55, 0.14]} />} color="#2f7fd6" />
      <Instanced refObj={legL} count={max} args={<boxGeometry args={[0.16, 0.85, 0.18]} />} color="#2b3441" />
      <Instanced refObj={legR} count={max} args={<boxGeometry args={[0.16, 0.85, 0.18]} />} color="#2b3441" />
      <Instanced refObj={box} count={max} args={<boxGeometry args={[0.35, 0.3, 0.35]} />} color="#b98a52" />
      <instancedMesh ref={far} args={[null, null, max]} frustumCulled={false} onClick={pickFar}><boxGeometry args={[0.4, 1.7, 0.4]} /><meshStandardMaterial roughness={0.8} /></instancedMesh>
      <instancedMesh ref={fkBody} args={[null, null, max]} frustumCulled={false} onClick={pickFork}><boxGeometry args={[1.0, 0.9, 1.0]} /><meshStandardMaterial roughness={0.7} /></instancedMesh>
      <Instanced refObj={fkMast} count={max} args={<boxGeometry args={[0.9, 1.9, 0.12]} />} color="#454f5b" />
      <Instanced refObj={palletMesh} count={max} args={<boxGeometry args={[1.0, 0.6, 1.0]} />} color="#b98a52" />
      {ready ? labelIds.map((id) => <Label key={id} id={id} snap={snap} selected={id === selectedId} />) : null}
    </group>
  );
}

function Label({ id, snap, selected }) {
  const g = useRef();
  const [text, setText] = useState(null);
  useFrame(() => {
    const s = snap.current.find((x) => x.id === id);
    if (!s || !g.current) return;
    g.current.position.set(s.x, FLOOR_Y + 2.1, s.z);
    if (!text || text.name !== s.person.name || text.role !== s.person.role) setText({ name: s.person.name, role: s.person.role });
  });
  return (
    <group ref={g}>
      {text ? (
        <Html center distanceFactor={28} zIndexRange={[5, 0]} style={{ pointerEvents: "none" }}>
          <div className={`world-name ${selected ? "on" : ""}`} style={{ borderColor: roleColor(text.role) }} data-testid="person-label">
            <span className="dot" style={{ background: roleColor(text.role) }} /> {text.name}
            <small>{ROLE_LABELS[text.role] || text.role}</small>
          </div>
        </Html>
      ) : null}
    </group>
  );
}

/** Pallets: the ones booked in and not yet stored wait at goods-in; stored ones stand at their rack. */
export function Pallets({ pallets, places, stored }) {
  const ref = useRef();
  useLayoutEffect(() => {
    const mesh = ref.current;
    if (!mesh) return;
    let i = 0;
    const dock = places.goodsIn;
    let waiting = 0;
    const perRack = new Map();
    // pallets stand on top of the rack that holds them, or on top of the goods-in dock while they wait
    for (const p of pallets) {
      const rack = stored.get(p.id);
      const spot = rack || dock;
      if (!spot) continue;
      const k = rack ? perRack.get(rack.id) ?? 0 : waiting;
      if (rack) perRack.set(rack.id, k + 1); else waiting += 1;
      const along = spot.w >= spot.d;
      const slot = (k % 4) * 1.1;
      const x = along ? spot.x + 0.7 + slot : spot.x + spot.w / 2;
      const z = along ? spot.y + spot.d / 2 : spot.y + 0.7 + slot;
      mesh.setMatrixAt(i, m4.compose(v.set(x, (spot.z || 0) + spot.h + 0.3 + Math.floor(k / 4) * 0.65, z), q.identity(), one));
      i += 1;
    }
    mesh.count = i;
    mesh.instanceMatrix.needsUpdate = true;
  }, [pallets, places, stored]);
  return (
    <instancedMesh ref={ref} args={[null, null, Math.max(pallets.length, 1) + 8]} frustumCulled={false}>
      <boxGeometry args={[1.0, 0.6, 1.0]} />
      <meshStandardMaterial color="#c79a5b" roughness={0.9} />
    </instancedMesh>
  );
}

/** The light on each machine (its state), a spindle that turns while a lathe or mill runs, and parts that travel along a running conveyor. */
export function MachineFX({ items, live }) {
  const lamp = useRef(); const spindle = useRef(); const parts = useRef();
  const machines = useMemo(() => items.filter((i) => i.isMachine), [items]);
  const t = useRef(0);
  useFrame((_, dt) => {
    t.current += dt;
    let ns = 0; let np = 0;
    machines.forEach((it, k) => {
      const m = live.get(it.id);
      const state = m?.state || "idle";
      const fw = it.r === 90 || it.r === 270 ? it.d : it.w;
      const fd = it.r === 90 || it.r === 270 ? it.w : it.d;
      lamp.current.setMatrixAt(k, m4.compose(v.set(it.x + fw / 2, it.z + it.h + 0.35, it.y + fd / 2), q.identity(), one));
      lamp.current.setColorAt(k, col.set(STATE_COLORS[state] || STATE_COLORS.idle));
      if (state === "running" && (it.model === "lathe" || it.model === "mill")) {
        spindle.current.setMatrixAt(ns, m4.compose(v.set(it.x + fw / 2, it.z + it.h * 0.62, it.y + fd / 2), q.setFromEuler(e.set(0, t.current * 14 + k, 0)), one));
        ns += 1;
      }
      if (state === "running" && it.model === "conveyor") {
        const along = it.w >= it.d;
        const len = along ? it.w : it.d;
        for (let j = 0; j < 4 && np < 80; j += 1) {
          const f = ((t.current * 0.35 + j / 4) % 1) * len;
          parts.current.setMatrixAt(np, m4.compose(v.set(along ? it.x + f : it.x + it.w / 2, it.z + it.h + 0.12, along ? it.y + it.d / 2 : it.y + f), q.identity(), one));
          np += 1;
        }
      }
    });
    lamp.current.count = machines.length;
    spindle.current.count = ns;
    parts.current.count = np;
    for (const r of [lamp, spindle, parts]) { r.current.instanceMatrix.needsUpdate = true; if (r.current.instanceColor) r.current.instanceColor.needsUpdate = true; }
  });
  const n = Math.max(machines.length, 1);
  return (
    <group>
      <instancedMesh ref={lamp} args={[null, null, n]} frustumCulled={false}><sphereGeometry args={[0.22, 10, 8]} /><meshBasicMaterial /></instancedMesh>
      <instancedMesh ref={spindle} args={[null, null, n]} frustumCulled={false}><boxGeometry args={[0.5, 0.2, 0.08]} /><meshStandardMaterial color="#d8dde3" metalness={0.6} roughness={0.3} /></instancedMesh>
      <instancedMesh ref={parts} args={[null, null, 80]} frustumCulled={false}><boxGeometry args={[0.3, 0.2, 0.3]} /><meshStandardMaterial color="#e3a21a" /></instancedMesh>
    </group>
  );
}

/** Measures the frame rate and publishes it as window.__fps ({ fps, min, frames }) for the log script and the on-screen counter. */
export function FpsMeter() {
  const acc = useRef({ t: 0, n: 0, min: Infinity });
  useFrame((_, dt) => {
    const a = acc.current;
    a.t += dt; a.n += 1; a.min = Math.min(a.min, 1 / Math.max(dt, 1e-3));
    if (a.t >= 1) {
      window.__fps = { fps: Math.round(a.n / a.t), min: Math.round(a.min), at: Date.now() };
      (window.__fpsLog ||= []).push(window.__fps);
      if (window.__fpsLog.length > 600) window.__fpsLog.shift();
      const el = document.getElementById("world-fps");
      if (el) el.textContent = `${window.__fps.fps} fps (low ${window.__fps.min})`;
      a.t = 0; a.n = 0; a.min = Infinity;
    }
  });
  return null;
}
