// The layout of the plant as the simulation needs it: absolute places of machines and fixtures (a port of web/src/factory/model.js buildPlan, so the server sees
// the same plant the 3D view draws), the walkable floor (Recast, the same settings as the D9 scene) and the walking distances between stations.
// A test keeps this port and the web version in step.
import { init, NavMeshQuery } from "@recast-navigation/core";
import { generateSoloNavMesh } from "@recast-navigation/generators";

type Any = any;
export type Item = { z?: number; key: string; code: string; name: string; id: number | null; kind: "machine" | "fixture"; model: string; zone: string | null; x: number; y: number; w: number; d: number; h: number; r: number; nodeId: number | null; isNew?: boolean };

const MACHINE = { w: 3, d: 2, h: 2.4 };
const RESOURCE_SIZE: Record<string, { w: number; d: number; h: number }> = { MACHINE, ROBOT: { w: 2, d: 2, h: 2.6 }, TOOL: { w: 1, d: 1, h: 0.8 }, FIXTURE: { w: 1.5, d: 1.5, h: 0.8 }, GAUGE: { w: 1, d: 1, h: 0.8 }, OPERATOR: { w: 1, d: 1, h: 1.7 } };
const PAD = 2;
const ROW_WIDTH = 60;
const MIN_NODE = { w: 12, d: 8 };
const STAND_OFF = 0.9;
const SLAB: Record<string, number> = { SITE: 0.4, AREA: 0.8, FLOOR: 1.2, LINE: 1.6, CELL: 2 };

const layoutOf = (item: Any) => {
  const l = item?.metadata?.layout;
  return l && Number.isFinite(l.w) && Number.isFinite(l.d) ? l : null;
};
const sizeOfResource = (r: Any) => {
  const l = layoutOf(r);
  const base = RESOURCE_SIZE[r.resource_type] || MACHINE;
  return { w: l?.w ?? base.w, d: l?.d ?? base.d, h: l?.h ?? base.h };
};

function measure(node: Any, byNode: Map<number, Any[]>, memo: Map<number, Any>): { w: number; d: number } {
  if (memo.has(node.id)) return memo.get(node.id);
  const own = layoutOf(node);
  let size: { w: number; d: number };
  if (own) size = { w: own.w, d: own.d };
  else {
    const items = [
      ...(node.children || []).map((c: Any) => measure(c, byNode, memo)),
      ...(byNode.get(node.id) || []).map((r: Any) => ({ w: sizeOfResource(r).w + 1, d: sizeOfResource(r).d + 1 })),
    ];
    if (!items.length) size = { ...MIN_NODE };
    else {
      let x = 0, rowDepth = 0, width = 0, depth = 0;
      for (const it of items) {
        if (x > 0 && x + it.w > ROW_WIDTH) { depth += rowDepth + PAD; width = Math.max(width, x - PAD); x = 0; rowDepth = 0; }
        x += it.w + PAD;
        rowDepth = Math.max(rowDepth, it.d);
      }
      width = Math.max(width, x - PAD);
      depth += rowDepth;
      size = { w: Math.max(MIN_NODE.w, width + 2 * PAD), d: Math.max(MIN_NODE.d, depth + 2 * PAD) };
    }
  }
  memo.set(node.id, size);
  return size;
}

/** Boxes of the plan of a node and everything below it: x, y absolute in metres (the same placement rules as the Factory page). */
export function buildPlan(root: Any, resources: Any[]) {
  if (!root) return [] as Any[];
  const byNode = new Map<number, Any[]>();
  for (const r of resources || []) { if (r.node_id == null) continue; if (!byNode.has(r.node_id)) byNode.set(r.node_id, []); byNode.get(r.node_id)!.push(r); }
  const memo = new Map<number, Any>();
  const boxes: Any[] = [];
  const place = (node: Any, ox: number, oy: number, z: number, depth: number, size: { w: number; d: number }) => {
    const slab = SLAB[node.node_type] ?? 1;
    boxes.push({ key: `node:${node.id}`, kind: "node", id: node.id, code: node.code, label: node.name || node.code, type: node.node_type, status: node.status, x: ox, y: oy, z, w: size.w, d: size.d, h: slab, depth });
    const top = z + slab;
    let x = PAD, y = PAD, rowDepth = 0;
    const flow = (w: number, d: number) => {
      if (x > PAD && x + w > size.w - PAD && x + w > ROW_WIDTH) { x = PAD; y += rowDepth + PAD; rowDepth = 0; }
      const at = { x, y };
      x += w + PAD;
      rowDepth = Math.max(rowDepth, d);
      return at;
    };
    for (const child of node.children || []) {
      const own = layoutOf(child);
      const s = measure(child, byNode, memo);
      const at = own ? { x: own.x, y: own.y } : flow(s.w, s.d);
      place(child, ox + at.x, oy + at.y, top, depth + 1, s);
    }
    for (const r of byNode.get(node.id) || []) {
      const own = layoutOf(r);
      const s = sizeOfResource(r);
      const at = own ? { x: own.x, y: own.y } : flow(s.w + 1, s.d + 1);
      boxes.push({ key: `resource:${r.id}`, kind: "resource", id: r.id, code: r.code, name: r.name, type: r.resource_type, x: ox + at.x, y: oy + at.y, z: top, w: s.w, d: s.d, h: s.h, depth: depth + 1, nodeId: node.id, status: r.status, r: own?.r || 0, model: own?.model || null, zone: own?.zone || null, placed: Boolean(own) });
    }
  };
  place(root, 0, 0, 0, 0, measure(root, byNode, memo));
  return boxes;
}

const guessModel = (name: string) => {
  const n = String(name || "").toLowerCase();
  for (const [word, model] of [["lathe", "lathe"], ["saw", "saw"], ["weld", "weld"], ["paint", "paint"], ["conveyor", "conveyor"], ["assembl", "assembly"], ["test", "test"], ["rack", "rack"]]) if (n.includes(word)) return model;
  return "mill";
};

/** Machines, and fixtures that were given a place (racks, goods-in, break area), as items with absolute places. */
export function itemsOf(boxes: Any[]): Item[] {
  return boxes
    .filter((b) => b.kind === "resource" && (b.type === "MACHINE" || b.placed))
    .map((b) => ({ key: b.key, code: b.code, name: b.name || b.code, id: b.id, kind: b.type === "MACHINE" ? "machine" as const : "fixture" as const, model: b.model || guessModel(b.name || b.code), zone: b.zone, x: b.x, y: b.y, z: b.z ?? 0, w: b.w, d: b.d, h: b.h, r: b.r || 0, nodeId: b.nodeId }));
}

export const footprint = (i: { w: number; d: number; r?: number }) => (i.r === 90 || i.r === 270 ? { w: i.d, d: i.w } : { w: i.w, d: i.d });

/** The point in front of an item where a person stands (turned with the item). */
export function stationPoint(i: Item) {
  const f = footprint(i);
  const cx = i.x + f.w / 2, cz = i.y + f.d / 2;
  switch (i.r || 0) {
    case 90: return { x: cx - f.w / 2 - STAND_OFF, z: cz };
    case 180: return { x: cx, z: cz - f.d / 2 - STAND_OFF };
    case 270: return { x: cx + f.w / 2 + STAND_OFF, z: cz };
    default: return { x: cx, z: cz + f.d / 2 + STAND_OFF };
  }
}

const CONFIG = { cs: 0.25, ch: 0.2, walkableSlopeAngle: 40, walkableHeight: 9, walkableClimb: 2, walkableRadius: 2, maxEdgeLen: 24, maxSimplificationError: 1.3, minRegionArea: 4, mergeRegionArea: 20, detailSampleDist: 3, detailSampleMaxError: 1 };
const OBSTACLE_HEIGHT = 2.4;
const cache = new Map<string, Any>();
let ready: Promise<void> | null = null;

function layoutKey(bounds: Any, items: Item[]) {
  return JSON.stringify([bounds.x, bounds.y, bounds.w, bounds.d, items.filter((i) => (i as Any).solid !== false).map((i) => { const f = footprint(i); return [i.x, i.y, f.w, f.d].map((n) => Math.round(n * 100)); })]);
}

function triangles(bounds: Any, items: Item[]) {
  const positions: number[] = [], indices: number[] = [];
  const b0 = positions.length / 3;
  positions.push(bounds.x, 0, bounds.y, bounds.x + bounds.w, 0, bounds.y, bounds.x + bounds.w, 0, bounds.y + bounds.d, bounds.x, 0, bounds.y + bounds.d);
  indices.push(b0, b0 + 2, b0 + 1, b0, b0 + 3, b0 + 2);
  for (const it of items) {
    if ((it as Any).solid === false) continue; // painted areas and docks are floor people walk on
    const f = footprint(it);
    const base = positions.length / 3;
    const [x, z, w, d] = [it.x, it.y, f.w, f.d];
    for (const [px, py, pz] of [[x, 0, z], [x + w, 0, z], [x + w, 0, z + d], [x, 0, z + d], [x, OBSTACLE_HEIGHT, z], [x + w, OBSTACLE_HEIGHT, z], [x + w, OBSTACLE_HEIGHT, z + d], [x, OBSTACLE_HEIGHT, z + d]]) positions.push(px, py, pz);
    for (const f3 of [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]]) indices.push(base + f3[0], base + f3[1], base + f3[2]);
  }
  return { positions: new Float32Array(positions), indices: new Uint32Array(indices) };
}

/** The walking floor of a layout, built once per layout and kept. */
export async function navMeshOf(bounds: Any, items: Item[]) {
  await (ready ||= init());
  const key = layoutKey(bounds, items);
  const hit = cache.get(key);
  if (hit) return hit;
  const { positions, indices } = triangles(bounds, items);
  const made = generateSoloNavMesh(positions, indices, CONFIG);
  if (!made.success || !made.navMesh) throw new Error(`The walking floor could not be built: ${made.error ?? "unknown reason"}`);
  const entry = { navMesh: made.navMesh, query: new NavMeshQuery(made.navMesh) };
  if (cache.size > 8) cache.clear();
  cache.set(key, entry);
  return entry;
}

const snapTo = (query: Any, p: { x: number; z: number }) => {
  const r = query.findClosestPoint({ x: p.x, y: 0, z: p.z }, { halfExtents: { x: 3, y: 2, z: 3 } });
  return r.success ? { x: r.point.x, z: r.point.z } : null;
};

/**
 * Walking distances (metres along the floor, around machines and racks) between the stations of a layout, as { a: { b: metres | null } }: null when
 * there is no way through. The same distance serves forklifts, which follow the same aisles.
 */
export async function distancesBetween(bounds: Any, items: Item[], stations: Array<{ code: string; at: { x: number; z: number } }>) {
  const { query } = await navMeshOf(bounds, items);
  const snapped = stations.map((s) => ({ code: s.code, p: snapTo(query, s.at) }));
  const out: Record<string, Record<string, number | null>> = {};
  for (const s of snapped) out[s.code] = {};
  for (let i = 0; i < snapped.length; i += 1) {
    for (let j = i + 1; j < snapped.length; j += 1) {
      const a = snapped[i], b = snapped[j];
      let metres: number | null = null;
      if (a.p && b.p) {
        const r = query.computePath({ x: a.p.x, y: 0, z: a.p.z }, { x: b.p.x, y: 0, z: b.p.z }, { halfExtents: { x: 1, y: 2, z: 1 } });
        const path = r.success ? r.path : [];
        const last = path[path.length - 1];
        if (path.length && last && Math.hypot(last.x - b.p.x, last.z - b.p.z) < 1) {
          metres = 0;
          for (let k = 1; k < path.length; k += 1) metres += Math.hypot(path[k].x - path[k - 1].x, path[k].z - path[k - 1].z);
          metres = Math.round(metres * 100) / 100;
        }
      }
      out[a.code][b.code] = metres;
      out[b.code][a.code] = metres;
    }
  }
  return out;
}
