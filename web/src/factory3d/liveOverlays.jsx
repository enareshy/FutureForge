import React, { useLayoutEffect, useMemo, useRef } from "react";
import { useFrame } from "@react-three/fiber";
import { Html } from "@react-three/drei";
import * as THREE from "three";
import { bounds as boundsOf, worldPorts } from "../../../shared/layout/geometry.ts";
import { useModel } from "./models.js";
import { heatColor } from "../world/worldModel.js";

// What Live (D9) draws on top of the layout: parts riding running conveyors, the route of one order through the factory, and how busy each work centre's
// area has been in the last hour. All of it is read from the factory's own data; nothing here belongs to a person.

const m4 = new THREE.Matrix4();
const q = new THREE.Quaternion();
const v = new THREE.Vector3();
const yAxis = new THREE.Vector3(0, 1, 0);
const PART = new THREE.Vector3(0.36, 0.26, 0.32);
const RUN_REACH = 6; // metres: a conveyor runs while a running machine stands this close to it

/**
 * The conveyors that run now: a conveyor line (conveyors joined end to end through their ports) runs while a running machine or station stands within
 * a few metres of any of its pieces. Returns the keys of the running conveyors.
 */
export function runningConveyors(objects, stateOf) {
  const conveyors = objects.filter((o) => o.type === "conveyor");
  const byKey = new Map(conveyors.map((o) => [o.key, o]));
  const lineOf = new Map();
  let line = 0;
  for (const c of conveyors) {
    if (lineOf.has(c.key)) continue;
    const stack = [c];
    while (stack.length) {
      const x = stack.pop();
      if (lineOf.has(x.key)) continue;
      lineOf.set(x.key, line);
      for (const p of x.ports ?? []) if (p.to && byKey.has(p.to.key) && !lineOf.has(p.to.key)) stack.push(byKey.get(p.to.key));
    }
    line += 1;
  }
  const running = objects.filter((o) => (o.type === "machine" || o.type === "workstation") && stateOf(o) === "running");
  const lines = new Set();
  for (const c of conveyors) if (running.some((m) => Math.hypot(m.x - c.x, m.y - c.y) <= RUN_REACH + Math.max(c.w, c.d) / 2)) lines.add(lineOf.get(c.key));
  return new Set(conveyors.filter((c) => lines.has(lineOf.get(c.key))).map((c) => c.key));
}

/** Small boxes travelling along each running conveyor, from its in end to its out end (round a curve through its middle). */
export function ConveyorParts({ objects, lookup, running }) {
  const ref = useRef();
  const pallet = useModel("pallet");
  const paths = useMemo(() => objects.filter((o) => running.has(o.key)).map((o) => {
    const ports = worldPorts(o, lookup(o.item));
    const a = ports.find((p) => p.kind === "in");
    const b = ports.find((p) => p.kind === "out");
    if (!a || !b) return null;
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    const straight = Math.abs(a.dir - b.dir) < 1;
    return { a, b, mid: { x: o.x, y: o.y }, straight, z: (o.z ?? 0) + o.h, n: Math.max(1, Math.round(len / 1.1)) };
  }).filter(Boolean), [objects, lookup, running]);
  const count = paths.reduce((n, p) => n + p.n, 0);
  const t = useRef(0);
  useFrame((_, dt) => {
    const mesh = ref.current;
    if (!mesh) return;
    t.current += dt * 0.35; // about 0.35 of a conveyor piece a second
    let i = 0;
    for (const p of paths) {
      for (let k = 0; k < p.n; k += 1) {
        const f = (t.current + k / p.n) % 1;
        const x = p.straight ? p.a.x + (p.b.x - p.a.x) * f : (1 - f) * (1 - f) * p.a.x + 2 * (1 - f) * f * p.mid.x + f * f * p.b.x;
        const y = p.straight ? p.a.y + (p.b.y - p.a.y) * f : (1 - f) * (1 - f) * p.a.y + 2 * (1 - f) * f * p.mid.y + f * f * p.b.y;
        q.setFromAxisAngle(yAxis, -((p.a.dir + (p.b.dir - p.a.dir) * f) * Math.PI) / 180);
        mesh.setMatrixAt(i, m4.compose(v.set(x, p.z, y), q, PART));
        i += 1;
      }
    }
    mesh.count = i;
    mesh.instanceMatrix.needsUpdate = true;
  });
  if (!count || !pallet) return null;
  return <instancedMesh ref={ref} args={[pallet.geometry, pallet.material, count]} frustumCulled={false} castShadow />;
}

/** The route of one order: an arrowed line through the places of its operations, in order, a little above the machines. */
export function FlowPath({ points }) {
  const geo = useMemo(() => {
    if (!points || points.length < 2) return null;
    const curve = new THREE.CatmullRomCurve3(points.map((p) => new THREE.Vector3(p.x, 3.2, p.y)), false, "centripetal", 0.2);
    return new THREE.TubeGeometry(curve, Math.max(32, points.length * 24), 0.09, 8, false);
  }, [points]);
  const cones = useMemo(() => (points || []).slice(1).map((p, i) => {
    const a = points[i];
    const mid = { x: (a.x + p.x) / 2, y: (a.y + p.y) / 2 };
    return { key: i, at: mid, angle: Math.atan2(p.x - a.x, p.y - a.y) };
  }), [points]);
  if (!geo) return null;
  return (
    <group>
      <mesh geometry={geo}><meshBasicMaterial color={[0.4, 0.75, 2.2]} toneMapped={false} /></mesh>
      {cones.map((c) => (
        <mesh key={c.key} position={[c.at.x, 3.2, c.at.y]} rotation={[0, c.angle, 0]}>
          <coneGeometry args={[0.32, 0.8, 12]} />
          <meshBasicMaterial color={[0.4, 0.75, 2.2]} toneMapped={false} />
        </mesh>
      ))}
      {points.map((p, i) => (
        <Html key={`n${i}`} position={[p.x, 3.9, p.y]} center zIndexRange={[25, 0]} style={{ pointerEvents: "none" }}>
          <span className="f3-step">{i + 1}</span>
        </Html>
      ))}
    </group>
  );
}

/** How busy each work centre's area was over the last hour: a tinted pad under its machines (green quiet, red busy) and the count. Never per person. */
export function TrafficPads({ objects, traffic }) {
  const pads = useMemo(() => {
    const top = Math.max(1, ...traffic.map((t) => t.movements));
    return traffic.map((t) => {
      const mine = objects.filter((o) => o.work_centre_id === t.node_id);
      if (!mine.length) return null;
      const bs = mine.map(boundsOf);
      const x0 = Math.min(...bs.map((b) => b.x0)) - 1.2, x1 = Math.max(...bs.map((b) => b.x1)) + 1.2;
      const y0 = Math.min(...bs.map((b) => b.y0)) - 1.2, y1 = Math.max(...bs.map((b) => b.y1)) + 1.2;
      return { key: t.node_id, x: (x0 + x1) / 2, y: (y0 + y1) / 2, w: x1 - x0, d: y1 - y0, color: heatColor((t.movements / top) * 100), text: `${t.name}: ${t.movements} in the last hour` };
    }).filter(Boolean);
  }, [objects, traffic]);
  return pads.map((p) => (
    <group key={p.key}>
      <mesh rotation-x={-Math.PI / 2} position={[p.x, 0.02, p.y]}>
        <planeGeometry args={[p.w, p.d]} />
        <meshBasicMaterial color={p.color} transparent opacity={0.42} depthWrite={false} toneMapped={false} />
      </mesh>
      <Html position={[p.x, 0.1, p.y + p.d / 2]} center zIndexRange={[15, 0]} style={{ pointerEvents: "none" }}>
        <span className="f3-traffic">{p.text}</span>
      </Html>
    </group>
  ));
}

/** A wider ring round each machine with late orders (purple), drawn under the state ring. */
export function LateHalos({ objects, isLate }) {
  const ref = useRef();
  const late = useMemo(() => objects.filter((o) => (o.type === "machine" || o.type === "workstation") && isLate(o)), [objects, isLate]);
  const geo = useMemo(() => { const g = new THREE.RingGeometry(0.86, 1, 56); g.rotateX(-Math.PI / 2); return g; }, []);
  useLayoutEffect(() => {
    const mesh = ref.current;
    if (!mesh) return;
    late.forEach((o, i) => {
      q.setFromAxisAngle(yAxis, -(o.r * Math.PI) / 180);
      mesh.setMatrixAt(i, m4.compose(v.set(o.x, 0.012, o.y), q, new THREE.Vector3(o.w / 2 + 1.1, 1, o.d / 2 + 1.1)));
    });
    mesh.count = late.length;
    mesh.instanceMatrix.needsUpdate = true;
  }, [late]);
  if (!late.length) return null;
  return (
    <instancedMesh ref={ref} args={[geo, null, late.length]} frustumCulled={false}>
      <meshBasicMaterial color={[1.4, 0.35, 2.0]} toneMapped={false} transparent opacity={0.9} depthWrite={false} />
    </instancedMesh>
  );
}
