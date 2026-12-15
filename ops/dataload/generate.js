// Deterministic synthetic data (no database here, so it can be tested alone). Same seed, same rows.
import { ASSEMBLY_EVERY, CHILDREN_PER_ASSEMBLY, RELATIONS_PER_ITEM } from "./profiles.js";

export function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ADJ = ["Steel", "Brass", "Hex", "Round", "Flat", "Heavy", "Light", "Sealed", "Coated", "Threaded", "Ground", "Forged"];
const NOUN = ["Bracket", "Shaft", "Bearing", "Gasket", "Housing", "Flange", "Bolt", "Washer", "Gear", "Bushing", "Cap", "Valve"];
export const nameOf = (i) => `${ADJ[i % ADJ.length]} ${NOUN[Math.floor(i / ADJ.length) % NOUN.length]} ${i}`;

export const pad = (n, w) => String(n).padStart(w, "0");
/** Display number of the i-th item of a customer (1-based). */
export const itemNumber = (code, i) => `${code.toUpperCase()}-${pad(i, 7)}`;
export const chainNumber = (code, level, k) => `${code.toUpperCase()}-CH${pad(level, 2)}-${k}`;
export const BIG_ASSEMBLY = (code) => `${code.toUpperCase()}-BIG-ASSY`;
export const BIG_BOM = (code) => `${code.toUpperCase()}-BIG-BOM`;
export const COMMON_PART = (code) => `${code.toUpperCase()}-COMMON`;

/** ext of an item of a customer's bundle; heavy fields have many distinct values, the others few. */
export function extOf(bundle, i, rnd) {
  const ext = { unit: "each" };
  if (rnd() < 0.3) ext.description = `Synthetic item ${i}`;
  if (bundle === "customer-a") {
    ext.a_material_grade = i % 2 ? "s235" : "s355";
    ext.a_tolerance_class = `IT${6 + (i % 5)}`;
  } else if (bundle === "customer-b") {
    ext.b_cost_centre = i % 2 ? "cc100" : "cc200";
    ext.b_brand = `Brand-${i % 2000}`;
  }
  return ext;
}

/** Pick a lifecycle state for an item: most are in work, some in review, a good share released. */
export function pickState(states, rnd) {
  const byCategory = (c) => states.filter((s) => s.category === c);
  const r = rnd();
  const cat = r < 0.3 ? "in_work" : r < 0.4 ? "in_review" : r < 0.85 ? "released" : r < 0.95 ? "superseded" : "obsolete";
  const list = byCategory(cat);
  return list.length ? list[Math.floor(rnd() * list.length)] : states[0];
}

/** The children of assembly number `i` (1-based): later items, distinct, so the structure is acyclic. */
export function childrenOf(i, items, rnd) {
  const out = new Set();
  const room = items - i;
  if (room <= 0) return [];
  const want = Math.min(CHILDREN_PER_ASSEMBLY, room);
  while (out.size < want) out.add(i + 1 + Math.floor(rnd() * room));
  return [...out];
}

/** Pairs (source, target) of related items; source < target so there is never a duplicate or a self link. */
export function relationTargets(i, items, rnd) {
  const out = new Set();
  const room = items - i;
  if (room <= 0) return [];
  const want = Math.min(RELATIONS_PER_ITEM, room);
  while (out.size < want) out.add(i + 1 + Math.floor(rnd() * room));
  return [...out];
}

export const isAssembly = (i) => i % ASSEMBLY_EVERY === 0;
