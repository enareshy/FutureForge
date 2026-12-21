// The walking floor of a published layout (D9): a Recast navigation mesh of the floor with every machine, station, rack, wall and column standing on it as
// an obstacle (aisles and walkways are floor), the same one the people of the living factory walk in the browser and the simulation measures distances on.
// It is built when a layout is published and kept per layout version; a published layout is never changed, so the version is enough.
// The check that matters to people: from where each operator stands at a machine or station, is there a way on foot to the nearest rack?
import { navMeshOf, stationPoint, type Item } from "../simulation/geometry.ts";

type Plan = { layout_id: number; version: number; bounds: { x: number; y: number; w: number; d: number }; items: Item[] & any[] };
const kept = new Map<string, { stations: number; racks: number; unreachable: Array<{ station: string; rack: string | null }> }>();

const isRack = (i: any) => i.zone === "storage" || i.model === "rack";
const snap = (query: any, p: { x: number; z: number }) => {
  const r = query.findClosestPoint({ x: p.x, y: 0, z: p.z }, { halfExtents: { x: 3, y: 2, z: 3 } });
  return r.success ? { x: r.point.x, z: r.point.z } : null;
};

/** Whether someone can walk from one spot to another (both moved onto the nearest walkable floor first). */
export function walkable(query: any, from: { x: number; z: number }, to: { x: number; z: number }) {
  const a = snap(query, from), b = snap(query, to);
  if (!a || !b) return false;
  const r = query.computePath({ x: a.x, y: 0, z: a.z }, { x: b.x, y: 0, z: b.z }, { halfExtents: { x: 1, y: 2, z: 1 } });
  const last = r.success ? r.path[r.path.length - 1] : null;
  return Boolean(last && Math.hypot(last.x - b.x, last.z - b.z) < 1);
}

/**
 * Build (or reuse) the walking floor of a published layout and check that every machine and station can be reached on foot from its nearest rack.
 * Returns the counts and the stations that cannot (with the rack tried).
 */
export async function checkWalkways(plan: Plan) {
  const key = `${plan.layout_id}@${plan.version}`;
  const hit = kept.get(key);
  if (hit) return { ...hit, cached: true };
  const { query } = await navMeshOf(plan.bounds, plan.items);
  const racks = plan.items.filter(isRack);
  const stations = plan.items.filter((i: any) => i.kind === "machine");
  const unreachable: Array<{ station: string; rack: string | null }> = [];
  for (const s of stations) {
    const at = stationPoint(s);
    const rack = racks.map((r: any) => ({ r, d: Math.hypot(stationPoint(r).x - at.x, stationPoint(r).z - at.z) })).sort((a: any, b: any) => a.d - b.d)[0]?.r ?? null;
    if (!rack || !walkable(query, at, stationPoint(rack))) unreachable.push({ station: s.name || s.code, rack: rack ? rack.name || rack.code : null });
  }
  const result = { stations: stations.length, racks: racks.length, unreachable };
  if (kept.size > 32) kept.clear();
  kept.set(key, result);
  return { ...result, cached: false };
}
