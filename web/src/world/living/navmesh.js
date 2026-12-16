// The walkable floor of the plant (D9): a navigation mesh built with Recast from the floor, with machines, racks and walls as obstacles.
// It depends only on the layout, so it is built once per layout version and kept; a new published layout has a new version and builds a new one.
import { init, NavMeshQuery } from "@recast-navigation/core";
import { generateSoloNavMesh } from "@recast-navigation/generators";

export const OBSTACLE_HEIGHT = 2.4;
const CONFIG = { cs: 0.25, ch: 0.2, walkableSlopeAngle: 40, walkableHeight: 9, walkableClimb: 2, walkableRadius: 2, maxEdgeLen: 24, maxSimplificationError: 1.3, minRegionArea: 4, mergeRegionArea: 20, detailSampleDist: 3, detailSampleMaxError: 1 };
const cache = new Map(); // layout version -> { navMesh, query, bounds }
let ready = null;

/** Loads the Recast WebAssembly once. */
export const ensureRecast = () => (ready ||= init());

/** A short stable text for a layout: the same floor and the same obstacles give the same version, any change gives another. */
export function layoutVersion(bounds, obstacles) {
  const parts = [bounds.x, bounds.y, bounds.w, bounds.d, ...obstacles.flatMap((o) => [o.x, o.y, o.w, o.d])].map((n) => Math.round(n * 100));
  let h = 2166136261;
  for (const n of parts) {
    h ^= n | 0;
    h = Math.imul(h, 16777619);
  }
  return `${obstacles.length}-${(h >>> 0).toString(36)}`;
}

/** The triangles of the floor (one quad) and of each obstacle as a box standing on it. */
export function floorTriangles(bounds, obstacles) {
  const positions = [];
  const indices = [];
  const box = (x, z, w, d, y0, y1) => {
    const base = positions.length / 3;
    for (const [px, py, pz] of [[x, y0, z], [x + w, y0, z], [x + w, y0, z + d], [x, y0, z + d], [x, y1, z], [x + w, y1, z], [x + w, y1, z + d], [x, y1, z + d]]) positions.push(px, py, pz);
    for (const f of [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]]) indices.push(base + f[0], base + f[1], base + f[2]);
  };
  const b = positions.length / 3;
  positions.push(bounds.x, 0, bounds.y, bounds.x + bounds.w, 0, bounds.y, bounds.x + bounds.w, 0, bounds.y + bounds.d, bounds.x, 0, bounds.y + bounds.d);
  indices.push(b, b + 2, b + 1, b, b + 3, b + 2);
  for (const o of obstacles) box(o.x, o.y, o.w, o.d, 0, OBSTACLE_HEIGHT);
  return { positions: new Float32Array(positions), indices: new Uint32Array(indices) };
}

/** Builds (or returns the kept) navigation mesh of a layout. */
export async function buildNavMesh(bounds, obstacles) {
  await ensureRecast();
  const version = layoutVersion(bounds, obstacles);
  const hit = cache.get(version);
  if (hit) return { ...hit, version, cached: true };
  const { positions, indices } = floorTriangles(bounds, obstacles);
  const made = generateSoloNavMesh(positions, indices, CONFIG);
  if (!made.success || !made.navMesh) throw new Error(`The walking floor could not be built: ${made.error ?? "unknown reason"}`);
  const entry = { navMesh: made.navMesh, query: new NavMeshQuery(made.navMesh), bounds };
  cache.set(version, entry);
  return { ...entry, version, cached: false };
}

/** Drops kept meshes (for tests and when memory matters). */
export const forgetNavMeshes = () => cache.clear();
export const keptNavMeshes = () => cache.size;

/** The nearest walkable point to a spot, or null when the floor has none near. */
export function nearestWalkable(query, point, extent = 3) {
  const r = query.findClosestPoint({ x: point.x, y: 0, z: point.z ?? point.y }, { halfExtents: { x: extent, y: 2, z: extent } });
  return r.success ? { x: r.point.x, z: r.point.z } : null;
}

/** Whether a walkable path joins two spots (both snapped to the floor first). */
export function pathExists(query, from, to) {
  const a = nearestWalkable(query, from);
  const b = nearestWalkable(query, to);
  if (!a || !b) return false;
  const r = query.computePath({ x: a.x, y: 0, z: a.z }, { x: b.x, y: 0, z: b.z }, { halfExtents: { x: 1, y: 2, z: 1 } });
  return Boolean(r.success && r.path.length > 0 && Math.hypot(r.path[r.path.length - 1].x - b.x, r.path[r.path.length - 1].z - b.z) < 1);
}
