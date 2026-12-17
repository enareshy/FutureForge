import React, { Suspense, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { Canvas, useThree } from "@react-three/fiber";
import { Html, OrbitControls, useGLTF, useTexture } from "@react-three/drei";
import * as THREE from "three";
import { stateOf, heatColor, badgeOf } from "./worldModel.js";
import { People, Pallets, MachineFX, FpsMeter } from "./living/Living3D.jsx";
import { placesOf } from "./living/stations.js";
import { ReplayLayer } from "../simulation/ReplayLayer.jsx";

// The 3D plant. Plan x/y (metres) become three.js x/z, height is y. Draw calls stay low because everything of one kind is one instanced mesh:
// one for all hall/line/cell slabs, one per kit model in use, one for the state plates, one for late halos, one for the ground.
// frameloop="demand": it only draws when something changed (a live event, a drag, the camera).

const NODE_COLOR = { SITE: "#cfd6de", AREA: "#dde3ea", FLOOR: "#e7ebf0", LINE: "#d5dde6", CELL: "#c9d3de" };
const MAX_BADGES = 40;
const tmp = new THREE.Object3D();
const color = new THREE.Color();

function Slabs({ nodes, heatByNode }) {
  const ref = useRef();
  const { invalidate } = useThree();
  useLayoutEffect(() => {
    const mesh = ref.current;
    nodes.forEach((n, i) => {
      tmp.position.set(n.x + n.w / 2, n.z + n.h / 2, n.y + n.d / 2);
      tmp.rotation.set(0, 0, 0);
      tmp.scale.set(n.w, n.h, n.d);
      tmp.updateMatrix();
      mesh.setMatrixAt(i, tmp.matrix);
      mesh.setColorAt(i, color.set(heatByNode?.has(n.id) ? heatColor(heatByNode.get(n.id)) : NODE_COLOR[n.type] || "#dde3ea"));
    });
    mesh.count = nodes.length;
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    invalidate();
  }, [nodes, heatByNode, invalidate]);
  return (
    <instancedMesh ref={ref} args={[null, null, Math.max(nodes.length, 1)]} frustumCulled={false} receiveShadow={false}>
      <boxGeometry args={[1, 1, 1]} />
      <meshStandardMaterial roughness={0.9} />
    </instancedMesh>
  );
}

function Ground({ bounds, image }) {
  const w = image?.width_m || bounds.w;
  const d = image?.depth_m || bounds.d;
  return (
    <mesh rotation={[-Math.PI / 2, 0, 0]} position={[bounds.x + bounds.w / 2, -0.02, bounds.y + bounds.d / 2]}>
      <planeGeometry args={[Math.max(w, bounds.w) + 20, Math.max(d, bounds.d) + 20]} />
      <meshStandardMaterial color="#f4f6f8" />
    </mesh>
  );
}

function GroundImage({ url, info, bounds }) {
  const texture = useTexture(url);
  texture.colorSpace = THREE.SRGBColorSpace;
  return (
    <mesh rotation={[-Math.PI / 2, 0, 0]} position={[bounds.x + (info.width_m || bounds.w) / 2, -0.01, bounds.y + (info.depth_m || bounds.d) / 2]}>
      <planeGeometry args={[info.width_m || bounds.w, info.depth_m || bounds.d]} />
      <meshBasicMaterial map={texture} toneMapped={false} />
    </mesh>
  );
}

/** All machines of one kit model as a single instanced mesh. */
function ModelInstances({ model, items, onPick, onDown }) {
  const gltf = useGLTF(`/kit/${model}.glb`);
  const geometry = useMemo(() => {
    let g = null;
    gltf.scene.traverse((o) => { if (!g && o.isMesh) g = o.geometry; });
    return g;
  }, [gltf]);
  const ref = useRef();
  const { invalidate } = useThree();
  useLayoutEffect(() => {
    const mesh = ref.current;
    if (!mesh) return;
    items.forEach((it, i) => {
      tmp.position.set(it.x + footW(it) / 2, it.z, it.y + footD(it) / 2);
      tmp.rotation.set(0, -((it.r || 0) * Math.PI) / 180, 0);
      tmp.scale.set(it.w, it.h, it.d);
      tmp.updateMatrix();
      mesh.setMatrixAt(i, tmp.matrix);
    });
    mesh.count = items.length;
    mesh.instanceMatrix.needsUpdate = true;
    invalidate();
  }, [items, invalidate]);
  if (!geometry) return null;
  return (
    <instancedMesh ref={ref} args={[geometry, null, Math.max(items.length, 1)]} frustumCulled={false} onClick={(e) => { e.stopPropagation(); onPick?.(items[e.instanceId]); }} onPointerDown={(e) => onDown?.(items[e.instanceId], e)}>
      <meshStandardMaterial vertexColors side={THREE.DoubleSide} roughness={0.7} metalness={0.1} />
    </instancedMesh>
  );
}
const footW = (it) => (it.r === 90 || it.r === 270 ? it.d : it.w);
const footD = (it) => (it.r === 90 || it.r === 270 ? it.w : it.d);

/** A thin coloured plate under each machine (state or heat), and a larger halo under the late ones. */
function Plates({ items, live, heat, selectedKey, clash }) {
  const plate = useRef();
  const halo = useRef();
  const { invalidate } = useThree();
  useLayoutEffect(() => {
    const p = plate.current;
    const h = halo.current;
    let late = 0;
    items.forEach((it, i) => {
      const m = live.get(it.id);
      const fw = footW(it);
      const fd = footD(it);
      tmp.rotation.set(0, 0, 0);
      tmp.position.set(it.x + fw / 2, it.z + 0.04, it.y + fd / 2);
      tmp.scale.set(fw + 0.3, 0.08, fd + 0.3);
      tmp.updateMatrix();
      p.setMatrixAt(i, tmp.matrix);
      const clashing = clash && clash.has(it.key);
      p.setColorAt(i, color.set(clashing ? "#d64545" : it.isNew ? "#4a7bd6" : heat && m ? heatColor(m.load_percent) : m ? stateOf(m).color : "#b8c0c9"));
      if (m?.late || it.key === selectedKey) {
        tmp.position.set(it.x + fw / 2, it.z + 0.02, it.y + fd / 2);
        tmp.scale.set(fw + 0.9, 0.05, fd + 0.9);
        tmp.updateMatrix();
        h.setMatrixAt(late, tmp.matrix);
        h.setColorAt(late, color.set(it.key === selectedKey ? "#1f6feb" : "#a03bd6"));
        late += 1;
      }
    });
    p.count = items.length;
    h.count = late;
    for (const mesh of [p, h]) {
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    }
    invalidate();
  }, [items, live, heat, selectedKey, clash, invalidate]);
  return (
    <>
      <instancedMesh ref={plate} args={[null, null, Math.max(items.length, 1)]} frustumCulled={false}>
        <boxGeometry args={[1, 1, 1]} />
        <meshBasicMaterial />
      </instancedMesh>
      <instancedMesh ref={halo} args={[null, null, Math.max(items.length, 1)]} frustumCulled={false}>
        <boxGeometry args={[1, 1, 1]} />
        <meshBasicMaterial transparent opacity={0.55} />
      </instancedMesh>
    </>
  );
}

function Badges({ items, live, cameraTarget }) {
  const near = useMemo(() => {
    const [cx, cz] = cameraTarget;
    return [...items].sort((a, b) => dist(a, cx, cz) - dist(b, cx, cz)).slice(0, MAX_BADGES);
  }, [items, cameraTarget]);
  return near.filter((it) => live.get(it.id)).map((it) => {
    const b = badgeOf(live.get(it.id));
    return (
      <Html key={it.key} position={[it.x + footW(it) / 2, it.z + it.h + 0.6, it.y + footD(it) / 2]} center distanceFactor={36} zIndexRange={[10, 0]} style={{ pointerEvents: "none" }}>
        <div className={`world-badge ${b.state} ${b.late ? "late" : ""}`} style={{ borderColor: b.color }} data-testid="badge">
          <b>{it.name || it.code}</b>
          <span className="dot" style={{ background: b.color }} /> {b.label}
          <div>{b.job}</div>
          <div>Queue {b.queue} · Load {b.load}%</div>
        </div>
      </Html>
    );
  });
}
const dist = (it, cx, cz) => (it.x - cx) ** 2 + (it.y - cz) ** 2;

function Flow({ points }) {
  const line = useMemo(() => {
    if (!points || points.length < 2) return null;
    const g = new THREE.BufferGeometry().setFromPoints(points.map(([x, y, z]) => new THREE.Vector3(x, y, z)));
    return new THREE.Line(g, new THREE.LineDashedMaterial({ color: "#1f6feb", dashSize: 0.8, gapSize: 0.4 }));
  }, [points]);
  useEffect(() => { line?.computeLineDistances(); }, [line]);
  const cones = useMemo(() => (points || []).slice(1).map((p, i) => {
    const a = points[i];
    return { p, angle: Math.atan2(p[0] - a[0], p[2] - a[2]), key: i };
  }), [points]);
  if (!line) return null;
  return (
    <group>
      <primitive object={line} />
      {cones.map((c) => (
        <mesh key={c.key} position={[c.p[0], c.p[1], c.p[2]]} rotation={[Math.PI / 2, 0, -c.angle]}>
          <coneGeometry args={[0.45, 1.1, 8]} />
          <meshBasicMaterial color="#1f6feb" />
        </mesh>
      ))}
    </group>
  );
}

/** Lets the page ask "where on the ground is this screen point?" (for dropping from the kit) and draws the placement ghost. */
function GroundTools({ pickRef, builder, bounds }) {
  const { camera, gl, scene } = useThree();
  const ray = useMemo(() => new THREE.Raycaster(), []);
  const plane = useMemo(() => new THREE.Plane(new THREE.Vector3(0, 1, 0), 0), []);
  useEffect(() => {
    if (!pickRef) return;
    pickRef.current = (clientX, clientY) => {
      const rect = gl.domElement.getBoundingClientRect();
      ray.setFromCamera(new THREE.Vector2(((clientX - rect.left) / rect.width) * 2 - 1, -(((clientY - rect.top) / rect.height) * 2 - 1)), camera);
      const hit = new THREE.Vector3();
      return ray.ray.intersectPlane(plane, hit) ? { x: hit.x, y: hit.z } : null;
    };
    return () => { pickRef.current = null; };
  }, [pickRef, camera, gl, ray, plane, scene]);
  if (!builder?.active) return null;
  return (
    <mesh rotation={[-Math.PI / 2, 0, 0]} position={[bounds.x + bounds.w / 2, 0.001, bounds.y + bounds.d / 2]} visible={false}
      onPointerMove={(e) => builder.onMove?.({ x: e.point.x, y: e.point.z })}
      onClick={(e) => builder.onGround?.({ x: e.point.x, y: e.point.z })}>
      <planeGeometry args={[bounds.w + 60, bounds.d + 60]} />
      <meshBasicMaterial />
    </mesh>
  );
}

export default function Scene3D({ nodes, items, live, selectedKey, onPick, heat, flow, groundImage, builder, pickRef, bounds, clash, dragging, onDown, living, replay }) {
  const byModel = useMemo(() => {
    const m = new Map();
    for (const it of items) { if (!m.has(it.model)) m.set(it.model, []); m.get(it.model).push(it); }
    return m;
  }, [items]);
  const heatByNode = useMemo(() => {
    if (living?.traffic) return living.traffic;
    if (!heat) return null;
    const map = new Map();
    for (const c of live.centres || []) map.set(c.node_id, c.load_percent);
    return map;
  }, [heat, live, living?.traffic]);
  const places = useMemo(() => placesOf(items), [items]);
  const liveMap = live.machines;
  const centre = [bounds.x + bounds.w / 2, bounds.y + bounds.d / 2];
  const span = Math.max(bounds.w, bounds.d, 20);
  const coarse = typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)")?.matches;
  return (
    <Canvas frameloop={living?.active || replay ? "always" : "demand"} dpr={coarse ? [1, 1.25] : [1, 1.5]} camera={{ position: [centre[0] + span * 0.7, span * 0.8, centre[1] + span * 0.9], fov: 45, near: 0.5, far: span * 12 }} gl={{ antialias: !coarse, powerPreference: "high-performance" }} aria-label="Plant in 3D">
      <color attach="background" args={["#eef1f5"]} />
      <hemisphereLight args={["#ffffff", "#9aa5b1", 1.1]} />
      <directionalLight position={[span, span * 1.5, span * 0.5]} intensity={1.2} />
      <OrbitControls makeDefault enabled={!dragging} target={[centre[0], 0, centre[1]]} maxPolarAngle={Math.PI / 2.1} minDistance={4} maxDistance={span * 4} enableDamping={false} />
      <Ground bounds={bounds} image={groundImage?.info} />
      <Suspense fallback={null}>
        {groundImage?.url ? <GroundImage url={groundImage.url} info={groundImage.info} bounds={bounds} /> : null}
      </Suspense>
      <Slabs nodes={nodes} heatByNode={heatByNode} />
      <Suspense fallback={null}>
        {[...byModel.entries()].map(([model, list]) => (
          <ModelInstances key={model} model={model} items={list} onPick={onPick} onDown={onDown} />
        ))}
      </Suspense>
      <Plates items={items} live={liveMap} heat={heat} selectedKey={selectedKey} clash={clash} />
      <Badges items={items} live={liveMap} cameraTarget={centre} />
      <Flow points={flow} />
      {living?.active ? (
        <>
          <MachineFX items={items} live={liveMap} />
          <People items={items} bounds={bounds} people={living.people} pallets={living.pallets} stored={living.stored} selectedId={living.selectedId} onPickPerson={living.onPickPerson} onStored={living.onStored} />
          <Pallets pallets={living.pallets} places={places} stored={living.stored} />
          <FpsMeter />
        </>
      ) : null}
      {replay ? <ReplayLayer timeline={replay.timeline} clock={replay.clock} pathOf={replay.pathOf} items={items} showLabels={replay.showLabels !== false} /> : null}
      <GroundTools pickRef={pickRef} builder={builder} bounds={bounds} />
    </Canvas>
  );
}
