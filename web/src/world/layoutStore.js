// The layout of the plant as the builder holds it, and how it is saved. The factory already stores a place for every node and resource
// (`metadata.layout` = { x, y, w, d, h? } in metres from the corner of its parent); the plant world adds `r` (a quarter turn) and `model` (a key of the kit).
// Nothing here talks to the server or to three.js, so it is all tested without a browser.
import { kitItem } from "./kit.js";

export const GRID = 1; // metres per grid cell
export const ROTATIONS = [0, 90, 180, 270];

export const snap = (v, grid = GRID) => Math.round(v / grid) * grid;
export const rotateQuarter = (r = 0) => ROTATIONS[(ROTATIONS.indexOf(r) + 1) % ROTATIONS.length];

/** Width and depth on the floor once the item is turned. */
export function footprint(item) {
  const turned = item.r === 90 || item.r === 270;
  return turned ? { w: item.d, d: item.w } : { w: item.w, d: item.d };
}

/** The grid cells an item covers: "cx:cy" keys, so two items on the same cell can be told. */
export function cellsOf(item, grid = GRID) {
  const f = footprint(item);
  const out = [];
  const x0 = Math.floor(item.x / grid + 1e-9);
  const y0 = Math.floor(item.y / grid + 1e-9);
  const x1 = Math.ceil((item.x + f.w) / grid - 1e-9);
  const y1 = Math.ceil((item.y + f.d) / grid - 1e-9);
  for (let cx = x0; cx < x1; cx += 1) for (let cy = y0; cy < y1; cy += 1) out.push(`${cx}:${cy}`);
  return out;
}

/**
 * Can this item stand here? Not on the cell of another machine, and inside the floor it is placed on (`bounds` = { x, y, w, d } of the work centre or hall).
 * Returns { ok, reason, clash } so the screen can say why.
 */
export function canPlace(items, candidate, { grid = GRID, bounds = null, ignoreId = null } = {}) {
  const f = footprint(candidate);
  if (bounds && (candidate.x < bounds.x - 1e-9 || candidate.y < bounds.y - 1e-9 || candidate.x + f.w > bounds.x + bounds.w + 1e-9 || candidate.y + f.d > bounds.y + bounds.d + 1e-9)) {
    return { ok: false, reason: "It does not fit inside that area. Move it, or make the area bigger first.", clash: null };
  }
  const mine = new Set(cellsOf(candidate, grid));
  for (const other of items) {
    if (other.id === ignoreId || other.key === ignoreId) continue;
    if (other.key != null && other.key === candidate.key) continue;
    if (cellsOf(other, grid).some((c) => mine.has(c))) return { ok: false, reason: `That cell is taken by ${other.name || other.code}. Two machines cannot share a cell.`, clash: other };
  }
  return { ok: true, reason: "", clash: null };
}

/** A new item from the kit at a point, snapped to the grid. */
export function newItem(kitKey, at, { grid = GRID, index = 1 } = {}) {
  const kit = kitItem(kitKey);
  if (!kit) throw new Error(`Unknown model ${kitKey}`);
  const x = snap(at.x - kit.size.w / 2, grid);
  const y = snap(at.y - kit.size.d / 2, grid);
  return { key: `new:${kitKey}:${index}`, id: null, isNew: true, model: kitKey, code: "", name: `${kit.label} ${index}`, x, y, w: kit.size.w, d: kit.size.d, h: kit.size.h, r: 0, nodeId: null };
}

/** The saved form of an item's place, in metres from the corner of the node it stands at (`origin` = the absolute corner of that node). */
export function layoutPatch(item, origin = { x: 0, y: 0 }) {
  return { x: round(item.x - origin.x), y: round(item.y - origin.y), w: round(item.w), d: round(item.d), h: round(item.h), r: item.r || 0, model: item.model };
}
const round = (n) => Math.round(n * 1000) / 1000;

/** The machines of a plan (from buildPlan) as items the builder can move. With `all`, fixtures that were given a place (racks, goods-in, break area) come too. */
export function itemsFromBoxes(boxes, modelFor, { all = false } = {}) {
  return (boxes || [])
    .filter((b) => b.kind === "resource" && (b.type === "MACHINE" || (all && b.placed)))
    .map((b) => ({ key: b.key, id: b.id, isNew: false, isMachine: b.type === "MACHINE", model: modelFor ? modelFor(b) : b.saved || "mill", zone: b.zone || null, code: b.code, name: b.label, x: b.x, y: b.y, w: b.w, d: b.d, h: b.h, r: b.r || 0, nodeId: b.nodeId, status: b.status, z: b.z, origin: { x: b.ox, y: b.oy } }));
}

// ── JSON: the layout as a file you can keep, send, or load into another plant ─────────────────────────────

export const LAYOUT_VERSION = 1;

/** The whole layout as plain JSON (positions are absolute, in metres; machines are named by code). */
export function toLayoutJson(items, { nodes = [] } = {}) {
  return {
    version: LAYOUT_VERSION,
    unit: "m",
    nodes: nodes.map((n) => ({ code: n.code, name: n.name, type: n.type, x: round(n.x), y: round(n.y), w: round(n.w), d: round(n.d) })),
    machines: items.map((i) => ({ code: i.code || null, name: i.name, model: i.model, x: round(i.x), y: round(i.y), w: round(i.w), d: round(i.d), h: round(i.h), r: i.r || 0, node: i.nodeCode ?? null })),
  };
}

/** The reverse. Anything that is not a valid layout throws an Error with a plain reason. */
export function fromLayoutJson(json) {
  const data = typeof json === "string" ? JSON.parse(json) : json;
  if (!data || typeof data !== "object") throw new Error("This is not a plant layout.");
  if (data.version !== LAYOUT_VERSION) throw new Error(`This layout is version ${data.version}; this screen reads version ${LAYOUT_VERSION}.`);
  if (!Array.isArray(data.machines)) throw new Error("The layout has no list of machines.");
  const num = (v, label) => {
    if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`${label} must be a number.`);
    return v;
  };
  const machines = data.machines.map((m, i) => {
    if (!kitItem(m.model)) throw new Error(`Machine ${i + 1}: unknown model ${m.model}.`);
    const r = m.r || 0;
    if (!ROTATIONS.includes(r)) throw new Error(`Machine ${i + 1}: the turn must be 0, 90, 180 or 270.`);
    return { code: m.code ?? null, name: String(m.name ?? ""), model: m.model, x: num(m.x, `Machine ${i + 1} x`), y: num(m.y, `Machine ${i + 1} y`), w: num(m.w, `Machine ${i + 1} width`), d: num(m.d, `Machine ${i + 1} depth`), h: num(m.h, `Machine ${i + 1} height`), r, nodeCode: m.node ?? null };
  });
  return { nodes: Array.isArray(data.nodes) ? data.nodes : [], machines };
}

/** Whether a file looks like a picture the ground can use, and how big it may be before it is made smaller. */
export const GROUND_IMAGE = { types: ["image/png", "image/jpeg", "image/webp"], maxPixels: 1600 };
