import React, { Component, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Canvas, useFrame, useThree } from "@react-three/fiber";
import { CameraControls, Environment, Grid, Html, Lightformer, PerformanceMonitor, PivotControls } from "@react-three/drei";
import { Bloom, EffectComposer, N8AO, ToneMapping } from "@react-three/postprocessing";
import { ToneMappingMode } from "postprocessing";
import * as THREE from "three";
import { bounds as boundsOf, corners, worldPorts } from "../../../shared/layout/geometry.ts";
import { instancesOf, objectMatrix, useModel } from "./models.js";
import { concreteTexture, stripesTexture } from "./textures.js";
import { STATE_COLORS } from "../world/living/liveModel.js";
import { qualityTier } from "./quality.js";

// The factory in 3D (D8 edit, D9 live, D10 simulate): one scene for the three modes. Plan x/y in metres become three.js x/z, height is y.
// Looks: a lit hall (an environment of soft light panels for reflections, one sun with soft shadows, filmic tone mapping, sRGB output), a concrete floor
// with painted aisles, real models at true size. Cost: every model is one instanced mesh, paint is three meshes, so 200 objects stay far under 150 draw calls.
// On a laptop it adds ambient occlusion and a glow on the status lights; on a tablet or phone (quality "low") those and the large shadow map are off.

const BG = "#cfd5dc";
const SELECT = "#2f7bf6";
const HOVER = "#8fb8ff";
const CLASH = "#e5484d";
const m4 = new THREE.Matrix4();
const v3 = new THREE.Vector3();
const q4 = new THREE.Quaternion();
const sc = new THREE.Vector3();
const col = new THREE.Color();
const yAxis = new THREE.Vector3(0, 1, 0);

// ── floor ───────────────────────────────────────────────────────────────────

function Floor({ floor, image, onFloor, onFloorMove }) {
  const tex = useMemo(() => {
    const t = concreteTexture(6)?.clone();
    if (t) { t.needsUpdate = true; t.repeat.set(floor.w / 6, floor.d / 6); }
    return t;
  }, [floor.w, floor.d]);
  return (
    <group>
      {/* the slab of the hall, and the darker ground around it */}
      <mesh rotation-x={-Math.PI / 2} position={[floor.w / 2, -0.02, floor.d / 2]} receiveShadow>
        <planeGeometry args={[floor.w + 36, floor.d + 36]} />
        <meshStandardMaterial color="#a3a8ae" roughness={1} />
      </mesh>
      <mesh rotation-x={-Math.PI / 2} position={[floor.w / 2, 0, floor.d / 2]} receiveShadow name="floor"
        onClick={(e) => { if (e.delta > 4) return; e.stopPropagation(); onFloor?.({ x: e.point.x, y: e.point.z }, e); }}
        onPointerMove={(e) => onFloorMove?.({ x: e.point.x, y: e.point.z })}>
        <planeGeometry args={[floor.w, floor.d]} />
        <meshStandardMaterial map={tex} color="#e9e6e1" roughness={0.68} metalness={0} envMapIntensity={0.5} />
      </mesh>
      {image ? <Suspense fallback={null}><FloorImage image={image} floor={floor} /></Suspense> : null}
    </group>
  );
}

function FloorImage({ image, floor }) {
  const [tex, setTex] = useState(null);
  useEffect(() => {
    let live = true;
    new THREE.TextureLoader().load(image.url, (t) => { if (!live) return; t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 8; setTex(t); });
    return () => { live = false; };
  }, [image.url]);
  if (!tex) return null;
  const w = image.width_m || floor.w, d = image.depth_m || floor.d;
  return (
    <mesh rotation-x={-Math.PI / 2} position={[w / 2, 0.004, d / 2]} receiveShadow>
      <planeGeometry args={[w, d]} />
      <meshStandardMaterial map={tex} transparent opacity={image.opacity ?? 0.85} roughness={0.9} depthWrite={false} polygonOffset polygonOffsetFactor={-1} />
    </mesh>
  );
}

// ── paint on the floor: aisles, walkways, areas, docks, pallet places ─────────────────

/** The painted shapes of a layout: lines (thin rectangles), fills and striped areas, all lying on the floor. */
export function paintOf(objects, lookup) {
  const lines = [], fills = [], stripes = [];
  const line = (a, b, width, color) => {
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len > 1e-3) lines.push({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, len, width, angle: Math.atan2(b.y - a.y, b.x - a.x), color });
  };
  for (const o of objects) {
    const paint = lookup(o.item)?.paint;
    if (!paint) continue;
    const c = corners(o);
    if (paint.style === "aisle") {
      fills.push({ o, color: "#9a9a96", opacity: 0.35 });
      line(c[0], c[1], 0.12, paint.color);
      line(c[3], c[2], 0.12, paint.color);
    } else if (paint.style === "walkway") {
      fills.push({ o, color: paint.color, opacity: 0.55 });
      line(c[0], c[1], 0.08, "#ffffff");
      line(c[3], c[2], 0.08, "#ffffff");
    } else if (paint.style === "hatch") {
      stripes.push({ o, color: paint.color });
      for (let k = 0; k < 4; k += 1) line(c[k], c[(k + 1) % 4], 0.1, paint.color);
    } else if (paint.style === "outline") {
      for (let k = 0; k < 4; k += 1) line(c[k], c[(k + 1) % 4], 0.08, paint.color);
    } else {
      fills.push({ o, color: paint.color, opacity: 0.3 });
      for (let k = 0; k < 4; k += 1) line(c[k], c[(k + 1) % 4], 0.08, paint.color);
    }
  }
  return { lines, fills, stripes };
}

function Paint({ objects, lookup }) {
  const { lines, fills, stripes } = useMemo(() => paintOf(objects, lookup), [objects, lookup]);
  const lineRef = useRef();
  const fillRef = useRef();
  const { invalidate } = useThree();
  useLayoutEffect(() => {
    const L = lineRef.current, F = fillRef.current;
    lines.forEach((l, i) => {
      q4.setFromAxisAngle(yAxis, -l.angle);
      L.setMatrixAt(i, m4.compose(v3.set(l.x, 0.012, l.y), q4, sc.set(l.len, 1, l.width)));
      L.setColorAt(i, col.set(l.color));
    });
    L.count = lines.length;
    fills.forEach((f, i) => {
      objectMatrix(f.o, m4);
      F.setMatrixAt(i, m4.multiply(new THREE.Matrix4().compose(v3.set(0, 0.008, 0), q4.identity(), sc.set(f.o.w, 1, f.o.d))));
      F.setColorAt(i, col.set(f.color).multiplyScalar(f.opacity * 1.4));
    });
    F.count = fills.length;
    for (const M of [L, F]) { M.instanceMatrix.needsUpdate = true; if (M.instanceColor) M.instanceColor.needsUpdate = true; }
    invalidate();
  }, [lines, fills, invalidate]);
  return (
    <group>
      <instancedMesh ref={fillRef} args={[null, null, Math.max(fills.length, 1)]} frustumCulled={false} receiveShadow>
        <boxGeometry args={[1, 0.002, 1]} />
        <meshStandardMaterial transparent opacity={0.6} roughness={0.85} depthWrite={false} polygonOffset polygonOffsetFactor={-2} />
      </instancedMesh>
      <instancedMesh ref={lineRef} args={[null, null, Math.max(lines.length, 1)]} frustumCulled={false} receiveShadow>
        <boxGeometry args={[1, 0.004, 1]} />
        <meshStandardMaterial roughness={0.55} polygonOffset polygonOffsetFactor={-3} />
      </instancedMesh>
      {stripes.map((s) => <Stripes key={s.o.key} o={s.o} color={s.color} />)}
    </group>
  );
}

function Stripes({ o, color }) {
  const tex = useMemo(() => { const t = stripesTexture(color)?.clone(); if (t) { t.needsUpdate = true; t.repeat.set(o.w / 1.2, o.d / 1.2); } return t; }, [color, o.w, o.d]);
  const matrix = useMemo(() => objectMatrix(o, new THREE.Matrix4()), [o]);
  return (
    <group matrix={matrix} matrixAutoUpdate={false}>
      <mesh rotation-x={-Math.PI / 2} position={[0, 0.01, 0]} receiveShadow>
        <planeGeometry args={[o.w, o.d]} />
        <meshStandardMaterial map={tex} transparent opacity={0.85} roughness={0.6} depthWrite={false} polygonOffset polygonOffsetFactor={-2} />
      </mesh>
    </group>
  );
}

// ── models ──────────────────────────────────────────────────────────────────

class ModelBoundary extends Component {
  constructor(props) { super(props); this.state = { failed: false }; }
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(err) { this.props.onFail?.(this.props.name, err); }
  render() { return this.state.failed ? this.props.fallback : this.props.children; }
}

function ModelGroup({ group, events, hidden }) {
  const model = useModel(group.model, group.part, group.quarter);
  const ref = useRef();
  const { invalidate } = useThree();
  const list = useMemo(() => group.list.filter((x) => !hidden?.has(x.key)), [group.list, hidden]);
  useLayoutEffect(() => {
    const mesh = ref.current;
    if (!mesh) return;
    list.forEach((x, i) => mesh.setMatrixAt(i, x.matrix));
    mesh.count = list.length;
    mesh.instanceMatrix.needsUpdate = true;
    mesh.computeBoundingSphere();
    invalidate();
  }, [list, invalidate]);
  if (!model) return null;
  // room for more copies than there are, so adding a part does not rebuild the mesh each time
  const capacity = Math.max(8, 2 ** Math.ceil(Math.log2(Math.max(list.length, 1))));
  return (
    <instancedMesh ref={ref} args={[model.geometry, model.material, capacity]} castShadow receiveShadow
      onClick={(e) => { if (e.delta > 4) return; e.stopPropagation(); events.onPick?.(list[e.instanceId]?.key, e); }}
      onPointerDown={(e) => { if (e.button === 0) events.onDown?.(list[e.instanceId]?.key, e, floorUnder(e.ray)); }}
      onPointerOver={(e) => { e.stopPropagation(); events.onHover?.(list[e.instanceId]?.key); }}
      onPointerOut={() => events.onHover?.(null)} />
  );
}

/** A model that is missing or cannot load: a plain box with warning stripes, so nobody mistakes it for the real thing. */
function Placeholder({ list, events }) {
  const ref = useRef();
  const tex = useMemo(() => stripesTexture("#ff3db4"), []);
  useLayoutEffect(() => {
    list.forEach((x, i) => ref.current.setMatrixAt(i, m4.copy(x.matrix).multiply(new THREE.Matrix4().makeTranslation(0, 0.5, 0))));
    ref.current.count = list.length;
    ref.current.instanceMatrix.needsUpdate = true;
  }, [list]);
  return (
    <instancedMesh ref={ref} args={[null, null, Math.max(list.length, 1)]} castShadow onClick={(e) => { e.stopPropagation(); events.onPick?.(list[e.instanceId]?.key, e); }}>
      <boxGeometry args={[1, 1, 1]} />
      <meshStandardMaterial color="#f5d0e6" map={tex} roughness={0.8} />
    </instancedMesh>
  );
}

function Models({ objects, lookup, events, hidden, onMissing }) {
  const { groups } = useMemo(() => instancesOf(objects, lookup), [objects, lookup]);
  return [...groups.entries()].map(([id, g]) => (
    <ModelBoundary key={id} name={g.model} onFail={onMissing} fallback={<Placeholder list={g.list} events={events} />}>
      <Suspense fallback={null}>
        <ModelGroup group={g} events={events} hidden={hidden} />
      </Suspense>
    </ModelBoundary>
  ));
}

// ── selection: outlines and footprints ─────────────────────────────────────────

function OutlinedParts({ objects, lookup, color }) {
  const { groups } = useMemo(() => instancesOf(objects, lookup), [objects, lookup]);
  return [...groups.entries()].map(([id, g]) => (
    <ModelBoundary key={id} name={g.model} fallback={null}>
      <Suspense fallback={null}>
        <OutlinedGroup group={g} color={color} />
      </Suspense>
    </ModelBoundary>
  ));
}

const floorPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
/** Where a pointer ray meets the floor (a drag measures moves on the floor, not on top of the machine that was grabbed). */
const floorUnder = (ray) => { const hit = new THREE.Vector3(); return ray?.intersectPlane(floorPlane, hit) ? { x: hit.x, y: hit.z } : null; };
const shellPos = new THREE.Vector3();
const shellQuat = new THREE.Quaternion();
const shellScale = new THREE.Vector3();

/**
 * The outline of a selected (blue), hovered (light blue) or clashing (red) part: a slightly larger shell of the same model seen from inside (only its rim
 * shows around the part) and a light tint over the part itself. Works without the post effects, so tablets get it too.
 */
function OutlinedGroup({ group, color, thickness = 0.09 }) {
  const model = useModel(group.model, group.part, group.quarter);
  const shells = useMemo(() => group.list.map((x) => {
    x.matrix.decompose(shellPos, shellQuat, shellScale);
    const t = thickness;
    const grown = new THREE.Vector3(shellScale.x + 2 * t, shellScale.y + 2 * t, shellScale.z + 2 * t);
    const lowered = shellPos.clone().add(new THREE.Vector3(0, -t, 0));
    return { key: x.key, shell: new THREE.Matrix4().compose(lowered, shellQuat.clone(), grown), tint: x.matrix };
  }), [group.list, thickness]);
  if (!model) return null;
  return shells.map((x, i) => (
    <group key={`${x.key}:${i}`}>
      <mesh geometry={model.geometry} matrix={x.shell} matrixAutoUpdate={false} renderOrder={1}>
        <meshBasicMaterial color={color} side={THREE.BackSide} toneMapped={false} />
      </mesh>
      <mesh geometry={model.geometry} matrix={x.tint} matrixAutoUpdate={false} renderOrder={2}>
        <meshBasicMaterial color={color} transparent opacity={0.22} depthWrite={false} toneMapped={false} polygonOffset polygonOffsetFactor={-1} />
      </mesh>
    </group>
  ));
}

function Footprints({ objects, color, lift = 0.02 }) {
  const ref = useRef();
  const segs = useMemo(() => objects.flatMap((o) => { const c = corners(o); return c.map((p, k) => [p, c[(k + 1) % 4]]); }), [objects]);
  useLayoutEffect(() => {
    segs.forEach(([a, b], i) => {
      const len = Math.hypot(b.x - a.x, b.y - a.y);
      q4.setFromAxisAngle(yAxis, -Math.atan2(b.y - a.y, b.x - a.x));
      ref.current.setMatrixAt(i, m4.compose(v3.set((a.x + b.x) / 2, lift, (a.y + b.y) / 2), q4, sc.set(len + 0.08, 1, 0.08)));
    });
    ref.current.count = segs.length;
    ref.current.instanceMatrix.needsUpdate = true;
  }, [segs, lift]);
  return (
    <instancedMesh ref={ref} args={[null, null, Math.max(segs.length, 4)]} frustumCulled={false} renderOrder={3}>
      <boxGeometry args={[1, 0.01, 1]} />
      <meshBasicMaterial color={color} toneMapped={false} depthTest={false} transparent opacity={0.95} />
    </instancedMesh>
  );
}

// ── conveyors: which way they carry, and their free ends ──────────────────────

function FlowArrows({ objects, lookup, moving }) {
  const ref = useRef();
  const arrows = useMemo(() => {
    const out = [];
    for (const o of objects) {
      if (o.type !== "conveyor") continue;
      const ports = worldPorts(o, lookup(o.item));
      const inn = ports.find((p) => p.kind === "in");
      const outs = ports.filter((p) => p.kind === "out");
      for (const p of outs) {
        if (!inn) continue;
        const len = Math.hypot(p.x - inn.x, p.y - inn.y);
        const n = Math.max(1, Math.round(len / 0.9));
        for (let k = 0; k < n; k += 1) {
          const t = (k + 0.5) / n;
          // along a curve, bend the path through the centre
          const mx = o.x, my = o.y;
          const straight = Math.abs(p.dir - inn.dir) < 1;
          const x = straight ? inn.x + (p.x - inn.x) * t : (1 - t) * (1 - t) * inn.x + 2 * (1 - t) * t * mx + t * t * p.x;
          const y = straight ? inn.y + (p.y - inn.y) * t : (1 - t) * (1 - t) * inn.y + 2 * (1 - t) * t * my + t * t * p.y;
          const dir = straight ? p.dir : inn.dir + (p.dir - inn.dir) * t;
          out.push({ x, y, z: (o.z ?? 0) + o.h + 0.02, dir, len: len / n });
        }
      }
    }
    return out;
  }, [objects, lookup]);
  const t = useRef(0);
  const place = (shift) => {
    const mesh = ref.current;
    if (!mesh) return;
    arrows.forEach((a, i) => {
      const r = (a.dir * Math.PI) / 180;
      q4.setFromAxisAngle(yAxis, -r);
      const off = (shift % 1) * a.len - a.len / 2 + a.len / 2;
      mesh.setMatrixAt(i, m4.compose(v3.set(a.x + Math.cos(r) * (off - a.len / 2), a.z, a.y + Math.sin(r) * (off - a.len / 2)), q4, sc.set(0.32, 1, 0.42)));
    });
    mesh.count = arrows.length;
    mesh.instanceMatrix.needsUpdate = true;
  };
  useLayoutEffect(() => place(0.5), [arrows]); // eslint-disable-line react-hooks/exhaustive-deps
  useFrame((_, dt) => { if (moving) { t.current += dt * 0.6; place(t.current); } });
  const shape = useMemo(() => {
    const s = new THREE.Shape();
    s.moveTo(0.5, 0); s.lineTo(-0.5, 0.5); s.lineTo(-0.2, 0); s.lineTo(-0.5, -0.5); s.closePath();
    const g = new THREE.ShapeGeometry(s);
    g.rotateX(-Math.PI / 2);
    return g;
  }, []);
  return (
    <instancedMesh ref={ref} args={[shape, null, Math.max(arrows.length, 1)]} frustumCulled={false}>
      <meshBasicMaterial color="#ffd23f" toneMapped={false} side={THREE.DoubleSide} />
    </instancedMesh>
  );
}

function FreePorts({ objects, lookup }) {
  const ref = useRef();
  const ports = useMemo(() => objects.filter((o) => o.type === "conveyor" || o.type === "machine" || o.type === "workstation").flatMap((o) => worldPorts(o, lookup(o.item)).filter((p) => !p.link).map((p) => ({ ...p, z: (o.z ?? 0) + Math.min(o.h, 1) }))), [objects, lookup]);
  useLayoutEffect(() => {
    ports.forEach((p, i) => {
      ref.current.setMatrixAt(i, m4.compose(v3.set(p.x, p.z, p.y), q4.identity(), sc.set(1, 1, 1)));
      ref.current.setColorAt(i, col.set(p.kind === "in" ? "#22c55e" : "#f97316"));
    });
    ref.current.count = ports.length;
    ref.current.instanceMatrix.needsUpdate = true;
    if (ref.current.instanceColor) ref.current.instanceColor.needsUpdate = true;
  }, [ports]);
  return (
    <instancedMesh ref={ref} args={[null, null, Math.max(ports.length, 1)]} frustumCulled={false}>
      <sphereGeometry args={[0.13, 12, 8]} />
      <meshBasicMaterial toneMapped={false} />
    </instancedMesh>
  );
}

// ── live state: a coloured light and ring per machine, and short labels ──────────────

function StatusLights({ objects, stateOf, glow, ringColorOf }) {
  const ring = useRef();
  const lamp = useRef();
  const pole = useRef();
  const machines = useMemo(() => objects.filter((o) => o.type === "machine" || o.type === "workstation"), [objects]);
  const { invalidate } = useThree();
  useLayoutEffect(() => {
    machines.forEach((o, i) => {
      const st = stateOf(o);
      const c = STATE_COLORS[st] || STATE_COLORS.idle;
      q4.setFromAxisAngle(yAxis, -(o.r * Math.PI) / 180);
      ring.current.setMatrixAt(i, m4.compose(v3.set(o.x, 0.015, o.y), q4, sc.set(o.w / 2 + 0.45, 1, o.d / 2 + 0.45)));
      ring.current.setColorAt(i, col.set(ringColorOf?.(o) ?? c)); // the ring shows the heat map when it is on; the light keeps the state
      // a stack light on the machine's back corner
      const corner = { x: o.x + Math.cos((o.r * Math.PI) / 180) * (o.w / 2 - 0.15) - Math.sin((o.r * Math.PI) / 180) * (-o.d / 2 + 0.15), y: o.y + Math.sin((o.r * Math.PI) / 180) * (o.w / 2 - 0.15) + Math.cos((o.r * Math.PI) / 180) * (-o.d / 2 + 0.15) };
      pole.current.setMatrixAt(i, m4.compose(v3.set(corner.x, (o.z ?? 0) + o.h + 0.2, corner.y), q4.identity(), sc.set(1, 1, 1)));
      lamp.current.setMatrixAt(i, m4.compose(v3.set(corner.x, (o.z ?? 0) + o.h + 0.5, corner.y), q4.identity(), sc.set(1, 1, 1)));
      lamp.current.setColorAt(i, col.set(c).multiplyScalar(glow ? 3.2 : 1.15));
    });
    for (const r of [ring, lamp, pole]) { r.current.count = machines.length; r.current.instanceMatrix.needsUpdate = true; if (r.current.instanceColor) r.current.instanceColor.needsUpdate = true; }
    invalidate();
  }, [machines, stateOf, glow, ringColorOf, invalidate]);
  const ringGeo = useMemo(() => { const g = new THREE.RingGeometry(0.9, 1, 56); g.rotateX(-Math.PI / 2); return g; }, []);
  const n = Math.max(machines.length, 1);
  return (
    <group>
      <instancedMesh ref={ring} args={[ringGeo, null, n]} frustumCulled={false}>
        <meshBasicMaterial toneMapped={false} transparent opacity={0.9} depthWrite={false} />
      </instancedMesh>
      <instancedMesh ref={pole} args={[null, null, n]} frustumCulled={false} castShadow>
        <cylinderGeometry args={[0.03, 0.03, 0.4, 8]} />
        <meshStandardMaterial color="#3a3f47" metalness={0.6} roughness={0.4} />
      </instancedMesh>
      <instancedMesh ref={lamp} args={[null, null, n]} frustumCulled={false}>
        <cylinderGeometry args={[0.11, 0.11, 0.22, 16]} />
        <meshBasicMaterial toneMapped={false} />
      </instancedMesh>
    </group>
  );
}

/**
 * Short labels (name, and in Live the job) for the machines nearest the middle of the view, never on top of each other: a label is only shown where it has
 * room on screen, nearest first, so they stay readable on a laptop and a tablet.
 */
function Labels({ objects: all, labelOf, max = 16, className = "f3-label" }) {
  const { camera, controls, size } = useThree();
  const objects = useMemo(() => all.filter((o) => labelOf(o)), [all, labelOf]);
  const [shown, setShown] = useState([]);
  const tick = useRef(1);
  const p = useMemo(() => new THREE.Vector3(), []);
  useFrame((_, dt) => {
    tick.current += dt;
    if (tick.current < 0.3) return;
    tick.current = 0;
    const target = controls?.getTarget?.(new THREE.Vector3()) ?? new THREE.Vector3();
    const order = objects.map((o) => ({ o, d: Math.hypot(o.x - target.x, o.y - target.z) })).sort((a, b) => a.d - b.d);
    const placed = [];
    const keys = [];
    const W = 150, H = 46;
    for (const { o } of order) {
      if (keys.length >= max) break;
      p.set(o.x, (o.z ?? 0) + o.h + 0.95, o.y).project(camera);
      if (p.z > 1) continue;
      const x = ((p.x + 1) / 2) * size.width, y = ((1 - p.y) / 2) * size.height;
      if (x < 40 || x > size.width - 40 || y < 50 || y > size.height - 10) continue;
      if (placed.some((r) => Math.abs(r.x - x) < W && Math.abs(r.y - y) < H)) continue;
      placed.push({ x, y });
      keys.push(o.key);
    }
    setShown((old) => (old.length === keys.length && old.every((k, i) => k === keys[i]) ? old : keys));
  });
  const byKey = useMemo(() => new Map(objects.map((o) => [o.key, o])), [objects]);
  return shown.map((k) => {
    const o = byKey.get(k);
    const l = o && labelOf(o);
    if (!l) return null;
    return (
      <Html key={k} position={[o.x, (o.z ?? 0) + o.h + 0.95, o.y]} center zIndexRange={[20, 0]} style={{ pointerEvents: "none" }}>
        <div className={`${className} ${l.tone || ""}`} data-testid="f3-label">
          <b>{l.dot ? <span className="dot" style={{ background: l.dot }} /> : null}{l.title}</b>
          {l.sub ? <span>{l.sub}</span> : null}
        </div>
      </Html>
    );
  });
}

// ── moving and turning ───────────────────────────────────────────────────────

/**
 * The move and turn handles of the selection, standing on the floor at its centre (drei PivotControls, in the 3D view's own events, so a press on a handle
 * never also drags the part or turns the camera): two arrows and a square to slide it along the floor, an arc to turn it about the vertical. Moves snap
 * to the grid and turns to 90° (15° with Shift) through the editor's own rules.
 */
function Gizmo({ objects, onMove, onMoveEnd, onTurn, onTurnEnd }) {
  const kind = useRef(null);
  const fine = useRef(false);
  useEffect(() => {
    const k = (e) => { fine.current = e.shiftKey; };
    window.addEventListener("keydown", k);
    window.addEventListener("keyup", k);
    return () => { window.removeEventListener("keydown", k); window.removeEventListener("keyup", k); };
  }, []);
  const centre = useMemo(() => {
    const xs = objects.map((o) => o.x), ys = objects.map((o) => o.y);
    return { x: (Math.min(...xs) + Math.max(...xs)) / 2, y: (Math.min(...ys) + Math.max(...ys)) / 2, r: objects.length === 1 ? objects[0].r : 0 };
  }, [objects]);
  const matrix = useMemo(() => new THREE.Matrix4().makeTranslation(centre.x, 0.06, centre.y), [centre.x, centre.y]);
  return (
    <PivotControls matrix={matrix} autoTransform={false} activeAxes={[true, false, true]} disableScaling depthTest={false} fixed scale={88} lineWidth={3}
      axisColors={["#ff5a5f", "#2fb26b", "#3d8bff"]} hoveredColor="#ffd23f"
      onDragStart={(p) => { kind.current = p.component; }}
      onDrag={(_l, _dl, _w, dw) => {
        if (kind.current === "Rotator") onTurn?.(centre.r - THREE.MathUtils.radToDeg(Math.atan2(dw.elements[8], dw.elements[0])), fine.current);
        else onMove?.(dw.elements[12], dw.elements[14]);
      }}
      onDragEnd={() => { const k = kind.current; kind.current = null; (k === "Rotator" ? onTurnEnd : onMoveEnd)?.(); }} />
  );
}

/** Dragging an object by its body across the floor (the camera holds still meanwhile; the page ends the drag when the pointer is let go). */
function BodyDrag({ drag, onMove }) {
  const { camera, gl, controls } = useThree();
  const ray = useMemo(() => new THREE.Raycaster(), []);
  const plane = useMemo(() => new THREE.Plane(new THREE.Vector3(0, 1, 0), 0), []);
  useEffect(() => {
    if (!drag) return undefined;
    if (controls) controls.enabled = false;
    const at = (e) => {
      const r = gl.domElement.getBoundingClientRect();
      ray.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -(((e.clientY - r.top) / r.height) * 2 - 1)), camera);
      const hit = new THREE.Vector3();
      return ray.ray.intersectPlane(plane, hit) ? hit : null;
    };
    const move = (e) => { const p = at(e); if (p) onMove(p.x - drag.from.x, p.z - drag.from.y, e); };
    window.addEventListener("pointermove", move);
    return () => { window.removeEventListener("pointermove", move); if (controls) controls.enabled = true; };
  }, [drag, camera, gl, controls, ray, plane, onMove]);
  return null;
}

// ── camera, picking and measuring for the page ──────────────────────────────────

function Rig({ floor, apiRef, initial }) {
  const ref = useRef();
  const { camera, gl, invalidate } = useThree();
  const span = Math.max(floor.w, floor.d, 20);
  useEffect(() => {
    const c = ref.current;
    if (!c) return undefined;
    const cx = floor.w / 2, cz = floor.d / 2;
    const ray = new THREE.Raycaster();
    const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
    const floorBox = new THREE.Box3(new THREE.Vector3(0, 0, 0), new THREE.Vector3(floor.w, 3, floor.d));
    const pad = { paddingTop: 0.5, paddingBottom: 0.5, paddingLeft: 0.5, paddingRight: 0.5 };
    const api = {
      plan: (smooth = true) => { c.setLookAt(cx, span * 1.15, cz + 0.01, cx, 0, cz, false); c.fitToBox(floorBox, smooth, pad); },
      // the hall from its front-left corner, high enough to see over the machines, far enough to see the whole floor (fitToBox would snap to an axis)
      // the hall from its front-left corner, at the distance where the whole floor just fits the view across and down (any stage shape)
      view3d: (smooth = true) => {
        const aspect = gl.domElement.clientWidth / Math.max(gl.domElement.clientHeight, 1);
        const v = THREE.MathUtils.degToRad(camera.fov) / 2;
        const h = Math.atan(Math.tan(v) * aspect);
        const dist = Math.max((floor.w * 0.6) / Math.tan(h), (floor.d * 0.5 * 0.9 + 2) / Math.tan(v)) + 4;
        const dir = new THREE.Vector3(-0.2, 0.62, 0.8).normalize();
        c.setLookAt(cx + dir.x * dist, dir.y * dist, cz + dir.z * dist, cx, 0, cz, smooth);
      },
      fit: (objects) => {
        if (!objects?.length) return api.view3d();
        const box = new THREE.Box3();
        for (const o of objects) { const b = boundsOf(o); box.expandByPoint(new THREE.Vector3(b.x0, 0, b.y0)); box.expandByPoint(new THREE.Vector3(b.x1, Math.max(o.h, 1), b.y1)); }
        const sphere = box.getBoundingSphere(new THREE.Sphere());
        sphere.radius = Math.max(sphere.radius * 1.15, 3);
        c.fitToSphere(sphere, true);
      },
      /** Where on the floor a screen point is (for dropping a part from the library). */
      floorAt: (clientX, clientY) => {
        const r = gl.domElement.getBoundingClientRect();
        ray.setFromCamera(new THREE.Vector2(((clientX - r.left) / r.width) * 2 - 1, -(((clientY - r.top) / r.height) * 2 - 1)), camera);
        const hit = new THREE.Vector3();
        return ray.ray.intersectPlane(plane, hit) ? { x: hit.x, y: hit.z } : null;
      },
      /** The screen point (in the canvas) of a floor point, or of a point `height` m above it (for selecting with a box). */
      project: (x, y, height = 0) => {
        const r = gl.domElement.getBoundingClientRect();
        const p = new THREE.Vector3(x, height, y).project(camera);
        return p.z > 1 ? null : { x: ((p.x + 1) / 2) * r.width, y: ((1 - p.y) / 2) * r.height };
      },
      setEnabled: (on) => { c.enabled = on; },
      distance: () => c.distance,
      enabled: () => c.enabled,
      invalidate,
    };
    apiRef.current = api;
    if (import.meta.env?.DEV) window.__factoryView = api; // development builds only: lets the browser checks find things on screen
    if (initial === "plan") api.plan(false); else api.view3d(false);
    return () => { if (apiRef.current === api) apiRef.current = null; };
  }, [floor.w, floor.d]); // eslint-disable-line react-hooks/exhaustive-deps
  return <CameraControls ref={ref} makeDefault smoothTime={0.35} minDistance={3} maxDistance={span * 3} maxPolarAngle={Math.PI / 2.15} dollyToCursor />;
}

/** Draw calls of the last frame, for the performance check (window.__factoryStats). */
function Stats({ quality }) {
  const { gl } = useThree();
  // counted over the whole frame (every pass of the effects too): read what the last frame drew, then start again
  useEffect(() => { gl.info.autoReset = false; return () => { gl.info.autoReset = true; }; }, [gl]);
  useFrame(() => {
    const info = gl.info.render;
    window.__factoryStats = { calls: info.calls, triangles: info.triangles, quality, at: Date.now() };
    gl.info.reset();
  }, -1);
  return null;
}

function Lights({ floor, quality }) {
  const span = Math.max(floor.w, floor.d);
  const ref = useRef();
  useLayoutEffect(() => {
    const l = ref.current;
    if (!l) return;
    l.target.position.set(floor.w / 2, 0, floor.d / 2);
    l.target.updateMatrixWorld();
    const cam = l.shadow.camera;
    const half = span * 0.75;
    cam.left = -half; cam.right = half; cam.top = half; cam.bottom = -half; cam.near = 1; cam.far = span * 4;
    cam.updateProjectionMatrix();
  }, [floor.w, floor.d, span]);
  const size = quality === "high" ? 2048 : 1024;
  return (
    <>
      <hemisphereLight args={["#eef3fb", "#5d5850", 0.3]} />
      <directionalLight ref={ref} position={[floor.w / 2 - span * 0.5, span * 0.95, floor.d / 2 - span * 0.35]} intensity={3.1} color="#fff3e2" castShadow
        shadow-mapSize={[size, size]} shadow-bias={-0.0002} shadow-normalBias={0.025} shadow-radius={quality === "high" ? 5 : 3} />
      <Environment resolution={quality === "high" ? 256 : 64} frames={1} environmentIntensity={0.6}>
        <color attach="background" args={["#7d838b"]} />
        {/* a hall roof of long light panels, and the bright gap of the open doors */}
        {[-3, -1, 1, 3].map((k) => <Lightformer key={k} form="rect" intensity={2.2} position={[k * 4, 9, 0]} rotation-x={Math.PI / 2} scale={[1.6, 30, 1]} />)}
        <Lightformer form="rect" intensity={1.2} color="#ffe9cf" position={[0, 3, -14]} scale={[22, 5, 1]} />
        <Lightformer form="rect" intensity={0.6} color="#d6e4ff" position={[14, 3, 6]} rotation-y={-Math.PI / 2} scale={[18, 4, 1]} />
      </Environment>
    </>
  );
}

function Effects({ quality }) {
  if (quality !== "high") return null;
  return (
    <EffectComposer multisampling={2} enableNormalPass={false}>
      <N8AO aoRadius={1.4} distanceFalloff={0.6} intensity={2} halfRes quality="performance" />
      <Bloom mipmapBlur luminanceThreshold={1} luminanceSmoothing={0.2} intensity={0.9} />
      <ToneMapping mode={ToneMappingMode.ACES_FILMIC} />
    </EffectComposer>
  );
}

/**
 * The scene. `layout` = { floor, grid, objects }. Edit adds the grid, ports, handles and outlines; Live adds the status lights, labels and `children`
 * (the people of the living factory); Simulate draws `children` (the replay) on the layout as it was simulated.
 */
export default function FactoryScene({
  layout, lookup, mode = "edit", quality = qualityTier(), selection = [], hover = null, clash = null, stateOf = null, labelOf = null, ringColorOf = null, floorImage = null,
  events = {}, gizmo = null, drag = null, onDragMove, apiRef, initialView = "3d", hidden = null, onMissing, children, moving = false,
}) {
  const objects = layout.objects;
  const byKey = useMemo(() => new Map(objects.map((o) => [o.key, o])), [objects]);
  const selected = useMemo(() => selection.map((k) => byKey.get(k)).filter(Boolean), [selection, byKey]);
  const hovered = hover && !selection.includes(hover) ? byKey.get(hover) : null;
  const clashing = useMemo(() => (clash ? objects.filter((o) => clash.has(o.key)) : []), [clash, objects]);
  const edit = mode === "edit";
  const span = Math.max(layout.floor.w, layout.floor.d, 20);
  const ownApi = useRef(null);
  const api = apiRef ?? ownApi; // the camera helpers (plan, 3D, fit, picking); a view that does not need them still gets them
  // ambient occlusion and glow are dropped by themselves when a running view (Live, Simulate) cannot keep its frame rate
  const [fx, setFx] = useState(quality);
  useEffect(() => setFx(quality), [quality]);
  return (
    <Canvas shadows="soft" frameloop={edit ? "demand" : "always"} dpr={quality === "high" ? [1, 2] : [1, 1.25]}
      gl={{ antialias: quality !== "high", powerPreference: "high-performance", stencil: false }}
      camera={{ fov: 42, near: 0.3, far: span * 10, position: [layout.floor.w / 2 + span * 0.4, span * 0.5, layout.floor.d / 2 + span * 0.7] }}
      onPointerMissed={(e) => events.onMiss?.(e)} aria-label="Factory in 3D" data-testid="factory-canvas">
      <color attach="background" args={[BG]} />
      <fog attach="fog" args={[BG, span * 1.6, span * 4.5]} />
      <Lights floor={layout.floor} quality={quality} />
      <Rig floor={layout.floor} apiRef={api} initial={initialView} />
      <Floor floor={layout.floor} image={floorImage} onFloor={events.onFloor} onFloorMove={events.onFloorMove} />
      {edit ? <Grid position={[layout.floor.w / 2, 0.006, layout.floor.d / 2]} args={[layout.floor.w, layout.floor.d]} cellSize={layout.grid || 0.5} cellThickness={0.5} cellColor="#8a8d91" sectionSize={5} sectionThickness={1} sectionColor="#5d6670" fadeDistance={span * 3} fadeStrength={1} /> : null}
      <Paint objects={objects} lookup={lookup} />
      <Models objects={objects} lookup={lookup} events={events} hidden={hidden} onMissing={onMissing} />
      <FlowArrows objects={objects} lookup={lookup} moving={moving} />
      {edit ? <FreePorts objects={objects} lookup={lookup} /> : null}
      {stateOf ? <StatusLights objects={objects} stateOf={stateOf} glow={quality === "high"} ringColorOf={ringColorOf} /> : null}
      {labelOf ? <Labels objects={objects} labelOf={labelOf} /> : null}
      {clashing.length ? <><Footprints objects={clashing} color={CLASH} /><OutlinedParts objects={clashing} lookup={lookup} color={CLASH} /></> : null}
      {selected.length ? <><Footprints objects={selected} color={SELECT} lift={0.03} /><OutlinedParts objects={selected} lookup={lookup} color={SELECT} /></> : null}
      {hovered ? <OutlinedParts objects={[hovered]} lookup={lookup} color={HOVER} /> : null}
      {edit && gizmo && selected.length && !drag ? <Gizmo objects={selected} onMove={gizmo.onMove} onMoveEnd={gizmo.onMoveEnd} onTurn={gizmo.onTurn} onTurnEnd={gizmo.onTurnEnd} /> : null}
      {drag ? <BodyDrag drag={drag} onMove={onDragMove} /> : null}
      {children}
      {!edit && fx === "high" ? <PerformanceMonitor ms={500} iterations={6} threshold={0.6} bounds={() => [50, 120]} onDecline={() => setFx("low")} /> : null}
      <Effects quality={fx} />
      <Stats quality={fx} />
    </Canvas>
  );
}
