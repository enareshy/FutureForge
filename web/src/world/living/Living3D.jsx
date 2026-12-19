import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useFrame, useThree } from "@react-three/fiber";
import { Html, useGLTF } from "@react-three/drei";
import * as THREE from "three";
import { buildNavMesh } from "./navmesh.js";
import { LivingCrowd } from "./crowd.js";
import { obstaclesOf, placesOf, stationPoint } from "./stations.js";
import { poseOf, roleColor, ROLE_LABELS } from "./animationMap.js";
import { STATE_COLORS } from "./liveModel.js";
import { useModel } from "../../factory3d/models.js";
import { CharacterPool } from "./characters.js";

// The living layer of the 3D plant (D9). The people nearest the camera are rigged characters playing the clip of what they do (characters.js,
// animationMap.js); people beyond 40 m, or past the pool, are simple shapes; everyone has a ring in their role's colour. Pallets are the pallet model.
// Names show only when the camera is close.
export const FLOOR_Y = 0; // the factory floor of the D8 scene is at 0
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
const PALLET = new THREE.Vector3(1.1, 0.6, 1.0);
const col = new THREE.Color();
const tint = new THREE.Color();
const FORK_BODY = new THREE.Vector3(1.0, 1.0, 1.6);
const FORK_RING = new THREE.Vector3(2.4, 1, 2.4);
const CARRIED = new THREE.Vector3(0.45, 0.32, 0.4);

/** The character pool, made once from the two characters and the clips (all CC0, Quaternius). */
function useCharacterPool(size) {
  const male = useGLTF("/people/person_m.glb", false, true);
  const female = useGLTF("/people/person_f.glb", false, true);
  const library = useGLTF("/people/clips.glb", false, true);
  const pool = useMemo(() => new CharacterPool([male, female].map((g) => ({ scene: g.scene, scale: CharacterPool.scaleOf(g.scene) })), library.animations, size), [male, female, library, size]);
  useEffect(() => () => pool.dispose(), [pool]);
  return pool;
}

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

export function People({ items, bounds, people, pallets, stored, onPickPerson, onStored, selectedId, poolSize = 24 }) {
  const { crowdRef, places, ready } = usePeopleCrowd(items, bounds, people, pallets, stored);
  const { camera, size } = useThree();
  const far = useRef(); const farList = useRef([]); const ring = useRef();
  const fkBody = useRef(); const fkMast = useRef(); const palletMesh = useRef();
  const pallet = useModel("pallet");
  const pool = useCharacterPool(poolSize);
  const ringGeo = useMemo(() => { const g = new THREE.RingGeometry(0.32, 0.42, 28); g.rotateX(-Math.PI / 2); return g; }, []);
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
    for (const s of all) s.dist = camera.position.distanceTo(v.set(s.x, 1, s.z));
    const walkers = all.filter((s) => s.person.role !== "forklift");
    near.current = all;
    // the nearest people within FAR_METRES are animated characters; anyone further, or past the pool, is a simple shape
    const close = walkers.filter((s) => s.dist <= FAR_METRES).sort((a, b) => a.dist - b.dist);
    const animated = pool ? pool.update(close, dt, camera, FLOOR_Y) : new Set();
    const t = c.t;
    let nFar = 0; let nRing = 0; let nFork = 0; let nBox = 0;
    const shapes = [];
    for (const s of all) {
      const sel = s.id === selectedId;
      base.compose(v.set(s.x, FLOOR_Y, s.z), q.setFromEuler(e.set(0, s.heading, 0)), one);
      // a ring in the role's colour at everyone's feet (blue when picked)
      ring.current.setMatrixAt(nRing, m4.compose(v.set(s.x, FLOOR_Y + 0.02, s.z), q.identity(), s.person.role === "forklift" ? FORK_RING : one));
      ring.current.setColorAt(nRing, col.set(sel ? "#2f7bf6" : roleColor(s.person.role)));
      nRing += 1;
      if (s.person.role === "forklift") {
        // the forklift: a simple model (a body, a mast and forks), as the prompt allows; it carries the pallet it is moving
        const fb = nFork++;
        fkBody.current.setMatrixAt(fb, part.multiplyMatrices(base, m4.compose(v.set(0, 0.55, -0.2), q.identity(), FORK_BODY)));
        fkMast.current.setMatrixAt(fb, part.multiplyMatrices(base, m4.compose(v.set(0, 1.1, 0.62), q.identity(), one)));
        fkBody.current.setColorAt(fb, col.set(sel ? "#1f6feb" : roleColor("forklift")));
        if (s.carrying) {
          palletMesh.current.setMatrixAt(nBox, part.multiplyMatrices(base, m4.compose(v.set(0, 0.12, 1.15), q.identity(), PALLET)));
          nBox += 1;
        }
        continue;
      }
      if (!animated.has(s.id)) {
        const pose = poseOf(s.action, t + s.id * 0.37);
        far.current.setMatrixAt(nFar, m4.compose(v.set(s.x, FLOOR_Y + 0.85 + pose.bob, s.z), q.identity(), one));
        far.current.setColorAt(nFar, col.set(sel ? "#7fb2ff" : roleColor(s.person.role)));
        shapes.push(s);
        nFar += 1;
      }
      if (s.carrying) {
        palletMesh.current.setMatrixAt(nBox, part.multiplyMatrices(base, m4.compose(v.set(0, 0.85, 0.5), q.identity(), CARRIED)));
        nBox += 1;
      }
    }
    farList.current = shapes;
    for (const [ref, n] of [[far, nFar], [ring, nRing], [fkBody, nFork], [fkMast, nFork]]) {
      ref.current.count = n;
      ref.current.instanceMatrix.needsUpdate = true;
      if (ref.current.instanceColor) ref.current.instanceColor.needsUpdate = true;
    }
    const nearList = all.filter((s) => s.dist <= FAR_METRES);
    if (import.meta.env?.DEV && c.label === 0) window.__people = all.map((s) => ({ name: s.person.name, x: Math.round(s.x * 10) / 10, z: Math.round(s.z * 10) / 10, action: s.action, task: s.person.task?.kind })); // development builds only
    palletMesh.current.count = nBox;
    palletMesh.current.instanceMatrix.needsUpdate = true;
    // names for the few people close enough to read
    c.label += dt;
    if (c.label > 0.5) {
      c.label = 0;
      // nearest first, and only where a label has room on screen (labels never pile up over a group of people)
      const placed = [];
      const ids = [];
      for (const s of nearList.filter((x) => x.dist <= LABEL_METRES).sort((a, b) => a.dist - b.dist)) {
        if (ids.length >= MAX_LABELS) break;
        v.set(s.x, FLOOR_Y + 2.1, s.z).project(camera);
        if (v.z > 1) continue;
        const sx = ((v.x + 1) / 2) * size.width, sy = ((1 - v.y) / 2) * size.height;
        if (placed.some((p) => Math.abs(p.x - sx) < 120 && Math.abs(p.y - sy) < 40)) continue;
        placed.push({ x: sx, y: sy });
        ids.push(s.id);
      }
      setLabelIds((old) => (old.length === ids.length && old.every((x, k) => x === ids[k]) ? old : ids));
    }
  });

  const pickCharacter = (e) => {
    e.stopPropagation();
    const person = pool?.personOf(e.object);
    if (person) onPickPerson?.(person);
  };
  const pickFar = (e) => {
    e.stopPropagation();
    const s = farList.current[e.instanceId];
    if (s) onPickPerson?.(s.person);
  };
  const pickFork = (e) => {
    e.stopPropagation();
    const s = near.current.filter((x) => x.person.role === "forklift")[e.instanceId];
    if (s) onPickPerson?.(s.person);
  };

  return (
    <group>
      {pool ? <primitive object={pool.group} onClick={pickCharacter} /> : null}
      {/* far away (beyond 40 m) or past the pool: a simple shape in the role's colour */}
      <instancedMesh ref={far} args={[null, null, max]} frustumCulled={false} castShadow onClick={pickFar}><capsuleGeometry args={[0.24, 1.1, 4, 8]} /><meshStandardMaterial roughness={0.7} /></instancedMesh>
      <instancedMesh ref={ring} args={[ringGeo, null, max]} frustumCulled={false}><meshBasicMaterial toneMapped={false} transparent opacity={0.85} depthWrite={false} /></instancedMesh>
      <instancedMesh ref={fkBody} args={[null, null, max]} frustumCulled={false} castShadow onClick={pickFork}><boxGeometry args={[1.0, 0.9, 1.0]} /><meshStandardMaterial roughness={0.6} metalness={0.2} /></instancedMesh>
      <Instanced refObj={fkMast} count={max} args={<boxGeometry args={[0.9, 2.1, 0.12]} />} color="#454f5b" />
      <instancedMesh ref={palletMesh} args={[pallet.geometry, pallet.material, max * 2]} frustumCulled={false} castShadow />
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
        <Html center zIndexRange={[5, 0]} style={{ pointerEvents: "none" }}>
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
  const pallet = useModel("pallet");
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
      mesh.setMatrixAt(i, m4.compose(v.set(x, (spot.z || 0) + (spot.zone === "goods_in" ? 0 : spot.h) + Math.floor(k / 4) * 0.65, z), q.identity(), PALLET));
      i += 1;
    }
    mesh.count = i;
    mesh.instanceMatrix.needsUpdate = true;
  }, [pallets, places, stored]);
  return (
    <instancedMesh ref={ref} args={[pallet.geometry, pallet.material, Math.max(pallets.length, 1) + 8]} frustumCulled={false} castShadow />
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
