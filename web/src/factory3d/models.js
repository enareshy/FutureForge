// The 3D models of the parts library, made ready to draw thousands of times cheaply: every GLB is merged into one geometry (one group per material), turned
// as the part asks, and scaled into a 1 m box standing on the floor, so an instance is scaled to the part's true size in metres. All copies of a model are
// one instanced mesh: one draw call (plus its shadow) however many stand on the floor.
import { useMemo } from "react";
import { useGLTF } from "@react-three/drei";
import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { getToken } from "../api.js";

/** Where a model is served: the built-in ones from /models, a customer's own part from the API (signed in). */
export const modelUrl = (key, part) => (part?.custom ? part.model_url : `/models/${key}.glb`);
const withAuth = (loader) => { const t = getToken?.(); if (t) loader.setRequestHeader?.({ Authorization: `Bearer ${t}` }); };

const ATTRS = [["position", 3], ["normal", 3], ["uv", 2]];
const getters = ["getX", "getY", "getZ", "getW"];

/** A plain float copy of a mesh's geometry (meshopt files keep positions as quantised integers), placed where the mesh stands in its file. */
function floatCopy(mesh) {
  const src = mesh.geometry;
  const g = new THREE.BufferGeometry();
  const count = src.attributes.position.count;
  for (const [name, size] of ATTRS) {
    const a = src.attributes[name];
    const out = new Float32Array(count * size);
    if (a) for (let i = 0; i < count; i += 1) for (let k = 0; k < size; k += 1) out[i * size + k] = a[getters[k]](i);
    g.setAttribute(name, new THREE.BufferAttribute(out, size));
  }
  if (src.index) g.setIndex(Array.from(src.index.array));
  g.applyMatrix4(mesh.matrixWorld);
  return g;
}

const materialKey = (m) => (m.map ? `map:${m.map.uuid}` : `col:${m.color?.getHexString?.() ?? "x"}`);

/** One geometry and its material(s) for a whole GLB: turned `quarter` degrees, centred, standing on y = 0 and 1 m each way. */
export function prepareModel(scene, quarter = 0) {
  scene.updateMatrixWorld(true);
  const byMaterial = new Map();
  scene.traverse((o) => {
    if (!o.isMesh || !o.geometry?.attributes?.position) return;
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    const m = mats[0];
    const k = materialKey(m);
    if (!byMaterial.has(k)) byMaterial.set(k, { material: m, parts: [] });
    byMaterial.get(k).parts.push(floatCopy(o));
  });
  const groups = [...byMaterial.values()];
  if (!groups.length) return null;
  const indexedAll = groups.every((g) => g.parts.every((p) => p.index));
  const merged = groups.map((g) => mergeGeometries(indexedAll ? g.parts : g.parts.map((p) => (p.index ? p.toNonIndexed() : p)), false));
  const geometry = merged.length === 1 ? merged[0] : mergeGeometries(merged, true);
  if (quarter) geometry.rotateY(-(quarter * Math.PI) / 180);
  geometry.computeBoundingBox();
  const b = geometry.boundingBox;
  const size = new THREE.Vector3();
  b.getSize(size);
  geometry.translate(-(b.min.x + b.max.x) / 2, -b.min.y, -(b.min.z + b.max.z) / 2);
  geometry.scale(1 / Math.max(size.x, 1e-3), 1 / Math.max(size.y, 1e-3), 1 / Math.max(size.z, 1e-3));
  geometry.computeBoundingSphere();
  const materials = groups.map(({ material }) => {
    const m = new THREE.MeshStandardMaterial({ map: material.map ?? null, color: material.map ? 0xffffff : material.color?.clone?.() ?? new THREE.Color("#9aa5b1"), roughness: 0.62, metalness: 0.08, envMapIntensity: 0.9 });
    if (m.map) { m.map.colorSpace = THREE.SRGBColorSpace; m.map.anisotropy = 4; }
    return m;
  });
  return { geometry, material: materials.length === 1 ? materials[0] : materials };
}

/** The ready-to-instance model of a part's model key (suspends while it loads; throws to the nearest error boundary when it cannot load). */
export function useModel(key, part = null, quarter = 0) {
  const url = modelUrl(key, part);
  const gltf = useGLTF(url, false, true, part?.custom ? withAuth : undefined);
  return useMemo(() => prepareModel(gltf.scene, quarter), [gltf, quarter]);
}

/** Load the built-in models early (the library panel shows them before they are dropped). */
export function preloadModels(keys) {
  for (const k of keys) useGLTF.preload(`/models/${k}.glb`, false, true);
}

// ── instance placement ──────────────────────────────────────────────────────

const m4 = new THREE.Matrix4();
const q = new THREE.Quaternion();
const yAxis = new THREE.Vector3(0, 1, 0);
const v = new THREE.Vector3();
const s = new THREE.Vector3();

/** The matrix of an object on the floor: at its centre, turned r degrees (plan y is three.js z). */
export function objectMatrix(o, target = new THREE.Matrix4()) {
  q.setFromAxisAngle(yAxis, -(o.r * Math.PI) / 180);
  return target.compose(v.set(o.x, o.z ?? 0, o.y), q, s.set(1, 1, 1));
}

/**
 * Every model to draw for the objects of a layout: model key -> [{ key (the object), part, matrix }]. A part keeps its place and size inside the object and
 * is stretched with it (a conveyor made longer stays one conveyor). Parts of a missing library part are left out (the page lists them as placeholders).
 */
export function instancesOf(objects, lookup) {
  const out = new Map();
  const missing = [];
  for (const o of objects) {
    const def = lookup(o.item);
    if (!def) { missing.push(o); continue; }
    const S = def.size;
    const sx = o.w / S.w, sd = o.d / S.d, sh = S.h ? o.h / S.h : 1;
    const base = objectMatrix(o);
    for (const p of def.parts || []) {
      const w = (p.w ?? S.w) * sx, d = (p.d ?? S.d) * sd, h = (p.h ?? S.h) * sh;
      if (!(h > 0)) continue;
      const local = new THREE.Matrix4().compose(v.set((p.x ?? 0) * sx, (p.z ?? 0) * sh, (p.y ?? 0) * sd), q.identity(), s.set(w, h, d));
      const matrix = new THREE.Matrix4().multiplyMatrices(base, local);
      const id = `${p.model}@${p.r || 0}`;
      if (!out.has(id)) out.set(id, { model: p.model, quarter: p.r || 0, part: def.custom ? def : null, list: [] });
      out.get(id).list.push({ key: o.key, matrix });
    }
  }
  return { groups: out, missing };
}

export { m4 };
