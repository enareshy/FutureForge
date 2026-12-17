import React, { useMemo, useRef } from "react";
import { useFrame } from "@react-three/fiber";
import { Html } from "@react-three/drei";
import * as THREE from "three";
import { machineAt, personAt, placeCounts } from "./playback.js";

// The simulation's layer of the 3D plant (D10): people, the forklift, boxes queuing in front of stations and pallets at goods in and the racks, all read from the
// timeline at the clock's time. The people are placed by a function of time (not by the crowd of the live view), so the slider can jump anywhere.
const FLOOR_Y = 0.2;
const MAX_PEOPLE = 80;
const MAX_QUEUE = 900;
const MAX_PALLETS = 300;
const LABELS = 10;
const STATE_COLOR = { working: "#2f9e5f", walking: "#2f7fd6", idle: "#8a97a6", break: "#c9a227", driving: "#e08a1a" };
const m4 = new THREE.Matrix4();
const q = new THREE.Quaternion();
const v = new THREE.Vector3();
const s = new THREE.Vector3(1, 1, 1);
const up = new THREE.Vector3(0, 1, 0);
const col = new THREE.Color();

/** The direction a machine's front faces on the floor (where its operator stands and where its queue forms), as a unit step in x and z. */
export const frontOf = (r = 0) => (r === 90 ? [-1, 0] : r === 180 ? [0, -1] : r === 270 ? [1, 0] : [0, 1]);

function Boxes({ refObj, count, size, color }) {
  return (
    <instancedMesh ref={refObj} args={[null, null, count]} frustumCulled={false}>
      <boxGeometry args={size} />
      <meshStandardMaterial color={color} roughness={0.8} />
    </instancedMesh>
  );
}

export function ReplayLayer({ timeline, clock, pathOf, items, showLabels = true }) {
  const torso = useRef();
  const head = useRef();
  const legL = useRef();
  const legR = useRef();
  const fork = useRef();
  const mast = useRef();
  const load = useRef();
  const queue = useRef();
  const pallets = useRef();
  const labels = useRef([]);
  const last = useRef({ slow: -1 });
  const [labelIds, setLabelIds] = React.useState([]);
  const codes = useMemo(() => [...timeline.people.keys()], [timeline]);
  const byCode = useMemo(() => new Map(items.map((i) => [i.code, i])), [items]);
  const places = useMemo(() => items.filter((i) => i.zone === "goods_in" || i.zone === "storage" || i.model === "rack"), [items]);

  useFrame((state) => {
    const t = clock.current.t;
    // people and the forklift: every frame
    let nPeople = 0;
    let nFork = 0;
    let nLoad = 0;
    const shown = [];
    const seconds = state.clock.elapsedTime;
    for (const code of codes) {
      const p = personAt(timeline, code, t, pathOf);
      if (!p || !p.visible) continue;
      if (p.role === "forklift") {
        q.setFromAxisAngle(up, p.heading);
        fork.current.setMatrixAt(nFork, m4.compose(v.set(p.x, FLOOR_Y + 0.45, p.z), q, s));
        mast.current.setMatrixAt(nFork, m4.compose(v.set(p.x + Math.sin(p.heading) * 0.6, FLOOR_Y + 0.95, p.z + Math.cos(p.heading) * 0.6), q, s));
        nFork += 1;
        if (p.carrying) {
          load.current.setMatrixAt(nLoad, m4.compose(v.set(p.x + Math.sin(p.heading) * 0.9, FLOOR_Y + 0.55, p.z + Math.cos(p.heading) * 0.9), q, s));
          nLoad += 1;
        }
        shown.push({ code, x: p.x, z: p.z });
        continue;
      }
      if (nPeople >= MAX_PEOPLE) continue;
      const swing = p.moving ? Math.sin(seconds * 8 + nPeople) * 0.5 : 0;
      q.setFromAxisAngle(up, p.heading);
      torso.current.setMatrixAt(nPeople, m4.compose(v.set(p.x, FLOOR_Y + 1.15, p.z), q, s));
      torso.current.setColorAt(nPeople, col.set(STATE_COLOR[p.state] || STATE_COLOR.idle));
      head.current.setMatrixAt(nPeople, m4.compose(v.set(p.x, FLOOR_Y + 1.62, p.z), q, s));
      const lean = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), swing);
      legL.current.setMatrixAt(nPeople, m4.compose(v.set(p.x - Math.cos(p.heading) * 0.1, FLOOR_Y + 0.42, p.z + Math.sin(p.heading) * 0.1), q.clone().multiply(lean), s));
      legR.current.setMatrixAt(nPeople, m4.compose(v.set(p.x + Math.cos(p.heading) * 0.1, FLOOR_Y + 0.42, p.z - Math.sin(p.heading) * 0.1), q.clone().multiply(lean.invert()), s));
      shown.push({ code, x: p.x, z: p.z });
      nPeople += 1;
    }
    for (const [ref, n] of [[torso, nPeople], [head, nPeople], [legL, nPeople], [legR, nPeople], [fork, nFork], [mast, nFork], [load, nLoad]]) {
      ref.current.count = n;
      ref.current.instanceMatrix.needsUpdate = true;
      if (ref.current.instanceColor) ref.current.instanceColor.needsUpdate = true;
    }
    labels.current = shown;

    // queues and pallets change slowly: five times a second is enough
    if (Math.abs(t - last.current.slow) > 0 && state.clock.elapsedTime - (last.current.at || 0) > 0.2) {
      last.current = { slow: t, at: state.clock.elapsedTime };
      let nq = 0;
      for (const [code, mach] of timeline.machines) {
        const it = byCode.get(code);
        const st = timeline.stations[code];
        if (!it || !st) continue;
        const n = Math.min(machineAt(timeline, code, t).queue, 36);
        const [fx, fz] = frontOf(it.r);
        for (let i = 0; i < n && nq < MAX_QUEUE; i += 1) {
          const colIdx = Math.floor(i / 3);
          const level = i % 3;
          const side = (colIdx % 2 ? 1 : -1) * 0.25;
          queue.current.setMatrixAt(nq, m4.compose(v.set(st.x + fx * (0.9 + Math.floor(colIdx / 2) * 0.55) - fz * side, FLOOR_Y + 0.16 + level * 0.33, st.y + fz * (0.9 + Math.floor(colIdx / 2) * 0.55) + fx * side), q.identity(), s));
          nq += 1;
        }
      }
      queue.current.count = nq;
      queue.current.instanceMatrix.needsUpdate = true;
      const counts = placeCounts(timeline, t);
      let np = 0;
      for (const it of places) {
        const st = timeline.stations[it.code];
        const n = Math.min(counts.get(it.code) || 0, 24);
        if (!st) continue;
        const [fx, fz] = frontOf(it.r);
        for (let i = 0; i < n && np < MAX_PALLETS; i += 1) {
          const level = Math.floor(i / 6);
          const k = i % 6;
          const along = 1.4 + Math.floor(k / 3) * 1.1;
          const across = (k % 3 - 1) * 1.1;
          pallets.current.setMatrixAt(np, m4.compose(v.set(st.x + fx * along + fz * across, FLOOR_Y + 0.3 + level * 0.55, st.y + fz * along - fx * across), q.identity(), s));
          np += 1;
        }
      }
      pallets.current.count = np;
      pallets.current.instanceMatrix.needsUpdate = true;
      if (showLabels) {
        const ids = shown.slice(0, LABELS).map((p) => p.code);
        setLabelIds((old) => (old.length === ids.length && old.every((x, i) => x === ids[i]) ? old : ids));
      }
    }
  });

  return (
    <group>
      <Boxes refObj={torso} count={MAX_PEOPLE} size={[0.42, 0.6, 0.24]} color="#ffffff" />
      <Boxes refObj={head} count={MAX_PEOPLE} size={[0.22, 0.24, 0.22]} color="#e0b48a" />
      <Boxes refObj={legL} count={MAX_PEOPLE} size={[0.16, 0.85, 0.18]} color="#2b3441" />
      <Boxes refObj={legR} count={MAX_PEOPLE} size={[0.16, 0.85, 0.18]} color="#2b3441" />
      <Boxes refObj={fork} count={12} size={[1.0, 0.9, 1.0]} color="#e08a1a" />
      <Boxes refObj={mast} count={12} size={[0.9, 1.9, 0.12]} color="#454f5b" />
      <Boxes refObj={load} count={12} size={[1.0, 0.6, 1.0]} color="#b98a52" />
      <Boxes refObj={queue} count={MAX_QUEUE} size={[0.4, 0.3, 0.4]} color="#c9a46a" />
      <Boxes refObj={pallets} count={MAX_PALLETS} size={[1.0, 0.5, 1.0]} color="#b98a52" />
      {showLabels ? labelIds.map((id) => <PersonLabel key={id} id={id} labels={labels} />) : null}
    </group>
  );
}

function PersonLabel({ id, labels }) {
  const g = useRef();
  useFrame(() => {
    const p = labels.current.find((x) => x.code === id);
    if (p && g.current) g.current.position.set(p.x, FLOOR_Y + 2.2, p.z);
  });
  return (
    <group ref={g}>
      <Html center distanceFactor={30} zIndexRange={[5, 0]} style={{ pointerEvents: "none" }}><span className="world-name">{id}</span></Html>
    </group>
  );
}
