// The geometry of a factory layout (D8), shared by the server (every save and publish is checked here) and the web editor (the same checks draw the red
// outlines while you work), so the browser and the server can never disagree. Pure functions only: no I/O, no three.js.
//
// Frame: the floor plan in metres, x to the right and y down the screen (three.js z). An object stands at its centre (x, y) and is turned r degrees; its own
// frame has x along its width w and y along its depth d. A point (lx, ly) of the object is at (x + lx·cos r − ly·sin r, y + lx·sin r + ly·cos r).
// Only syntax Node can strip (no enums, no parameter properties), so the server runs this file as it is.

export type PortDef = { id: string; kind: "in" | "out"; x: number; y: number; dir: number };
export type PartDef = { model: string; w?: number; d?: number; h?: number; x?: number; y?: number; z?: number; r?: number };
export type LibraryItem = {
  key: string; label: string; category: string; type: string; keywords?: string;
  size: { w: number; d: number; h: number }; parts: PartDef[]; ports?: PortDef[]; paint?: { color: string; style: string };
  link?: "work_centre" | "storage"; zone?: string; stretch?: "w"; defaults?: Record<string, unknown>; custom?: boolean;
};
export type PortLink = { id: string; to: { key: string; port: string } | null };
export type LayoutObject = {
  key: string; type: string; item: string; name: string;
  x: number; y: number; z?: number; r: number; w: number; d: number; h: number;
  work_centre_id?: number | null; resource_id?: number | null; storage_location_id?: number | null;
  ports?: PortLink[]; props?: Record<string, unknown>;
};
export type Layout = { units: string; grid: number; floor: { w: number; d: number }; objects: LayoutObject[] };
export type Issue = { kind: "overlap" | "blocks_aisle" | "outside" | "port" | "unlinked" | "place"; keys: string[]; message: string; blocking: boolean };

/**
 * The ten places of the factory view (D16), one per department. A place is a painted "area" with props.place set to one of these keys; each key is used at
 * most once per layout. The same list is server/services/game/places.json (a test keeps them equal).
 */
export const PLACE_KEYS = ["sales", "engineering", "planning", "buying", "receiving", "stores", "shop_floor", "quality", "maintenance", "shipping"] as const;
export type PlaceKey = (typeof PLACE_KEYS)[number];
export const placeOf = (o: { type: string; props?: Record<string, unknown> }): string | null => (o.type === "area" && typeof o.props?.place === "string" && o.props.place ? String(o.props.place) : null);

export const OBJECT_TYPES = ["machine", "workstation", "conveyor", "storage", "area", "dock", "aisle", "wall", "door", "column"] as const;
/** Types that stand on the floor and cannot share it. Areas, docks and aisles are paint on the floor. */
export const SOLID = new Set(["machine", "workstation", "conveyor", "storage", "wall", "door", "column"]);
/** Types that do work and are linked to a work centre (an "unlinked" badge shows until they are). */
export const LINKABLE = new Set(["machine", "workstation"]);
export const DEFAULT_GRID = 0.5;
export const LIMITS = { objects: 2000, floor: 2000, size: 200, name: 120 };
const TOUCH = 0.01; // metres two objects may overlap and still count as touching (conveyors end to end, a machine against a wall)
const PORT_TOLERANCE = 0.05; // metres apart two connected ports may be
export const PORT_SNAP = 0.8; // metres within which a conveyor port snaps to another

const rad = (deg: number) => (deg * Math.PI) / 180;
const round = (n: number, places = 3) => { const f = 10 ** places; return Math.round(n * f) / f; };

// ── grid and turns ──────────────────────────────────────────────────────────

/** The nearest grid line (0.5 m by default). */
export const snap = (v: number, grid = DEFAULT_GRID) => (grid > 0 ? round(Math.round(v / grid) * grid) : round(v));
/** An angle in [0, 360). */
export const normAngle = (r: number) => { const a = round(((r % 360) + 360) % 360, 4); return a === 360 ? 0 : a; };
/** One turn step: 90 degrees, or 15 with `fine` (Shift). `dir` is +1 or -1. */
export const rotateStep = (r: number, dir = 1, fine = false) => { const step = fine ? 15 : 90; return normAngle(Math.round((r + dir * step) / step) * step); };
/** The angle snapped to its step (90, or 15 when fine). */
export const snapAngle = (r: number, fine = false) => { const step = fine ? 15 : 90; return normAngle(Math.round(r / step) * step); };

/**
 * Where an object of this size may stand so its edges sit on the grid: a centre is snapped so that the corner (not the centre) lands on a grid line.
 * For a turned object (not a quarter turn) the centre itself is snapped.
 */
export function snapCentre(o: { x: number; y: number; w: number; d: number; r: number }, grid = DEFAULT_GRID) {
  const quarter = Math.abs(normAngle(o.r) % 90) < 1e-6;
  if (!quarter || grid <= 0) return { x: snap(o.x, grid), y: snap(o.y, grid) };
  const turned = Math.abs(normAngle(o.r) % 180 - 90) < 1e-6;
  const fw = turned ? o.d : o.w, fd = turned ? o.w : o.d;
  return { x: round(snap(o.x - fw / 2, grid) + fw / 2), y: round(snap(o.y - fd / 2, grid) + fd / 2) };
}

// ── points and shapes ───────────────────────────────────────────────────────

export function toWorld(o: { x: number; y: number; r: number }, lx: number, ly: number) {
  const c = Math.cos(rad(o.r)), s = Math.sin(rad(o.r));
  return { x: o.x + lx * c - ly * s, y: o.y + lx * s + ly * c };
}
export function toLocal(o: { x: number; y: number; r: number }, px: number, py: number) {
  const c = Math.cos(rad(o.r)), s = Math.sin(rad(o.r));
  const dx = px - o.x, dy = py - o.y;
  return { x: dx * c + dy * s, y: -dx * s + dy * c };
}
/** The four corners of an object's footprint on the floor. */
export function corners(o: { x: number; y: number; r: number; w: number; d: number }) {
  const hw = o.w / 2, hd = o.d / 2;
  return [toWorld(o, -hw, -hd), toWorld(o, hw, -hd), toWorld(o, hw, hd), toWorld(o, -hw, hd)];
}
/** The axis-aligned box around the footprint. */
export function bounds(o: { x: number; y: number; r: number; w: number; d: number }) {
  const cs = corners(o);
  const xs = cs.map((p) => p.x), ys = cs.map((p) => p.y);
  return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
}

/** How far two footprints overlap along the axis that separates them least (0 or less: apart). Separating axis test on two rectangles. */
export function overlapDepth(a: LayoutObject | any, b: LayoutObject | any) {
  const ca = corners(a), cb = corners(b);
  let least = Infinity;
  for (const o of [a, b]) {
    for (const ang of [o.r, o.r + 90]) {
      const ax = Math.cos(rad(ang)), ay = Math.sin(rad(ang));
      const pa = ca.map((p) => p.x * ax + p.y * ay), pb = cb.map((p) => p.x * ax + p.y * ay);
      const depth = Math.min(Math.max(...pa), Math.max(...pb)) - Math.max(Math.min(...pa), Math.min(...pb));
      if (depth < least) least = depth;
    }
  }
  return least;
}
export const overlaps = (a: any, b: any, tolerance = TOUCH) => overlapDepth(a, b) > tolerance;

// ── ports ───────────────────────────────────────────────────────────────────

/** An object's ports where they are on the floor, with the direction the material moves there. */
export function worldPorts(o: LayoutObject, def: LibraryItem | null | undefined) {
  const defs = def?.ports ?? [];
  const sx = def ? o.w / def.size.w : 1, sy = def ? o.d / def.size.d : 1; // a stretched conveyor keeps its ports at its ends
  return defs.map((p) => ({ ...p, ...toWorld(o, p.x * sx, p.y * sy), dir: normAngle(o.r + p.dir), link: (o.ports ?? []).find((l) => l.id === p.id)?.to ?? null }));
}

const angleGap = (a: number, b: number) => { const g = Math.abs(normAngle(a) - normAngle(b)); return Math.min(g, 360 - g); };

/**
 * Snap a conveyor that is being moved so one of its ports meets a free port of another conveyor end to end: an "in" meets an "out" (and the other way
 * round), the moving conveyor is turned so the material keeps going the same way, and the two ports are placed on the same point.
 * Returns the moved object and the link to make, or null when no port is near enough.
 */
export function snapPorts(moving: LayoutObject, others: LayoutObject[], lib: (key: string) => LibraryItem | null | undefined, radius = PORT_SNAP) {
  const def = lib(moving.item);
  if (!def?.ports?.length || moving.type !== "conveyor") return null;
  let best: { d: number; object: LayoutObject; link: { port: string; to: { key: string; port: string } } } | null = null;
  for (const other of others) {
    if (other.key === moving.key || other.type !== "conveyor") continue;
    const odef = lib(other.item);
    for (const op of worldPorts(other, odef)) {
      if (op.link) continue; // that port is taken
      for (const mp of def.ports) {
        if (mp.kind === op.kind) continue;
        if ((moving.ports ?? []).find((l) => l.id === mp.id)?.to) continue;
        // turn the moving conveyor so its port carries the material in the same direction as the other's
        const r = snapAngle(normAngle(op.dir - mp.dir), true);
        const sx = moving.w / def.size.w, sy = moving.d / def.size.d;
        const turned = { ...moving, r };
        const here = toWorld(turned, mp.x * sx, mp.y * sy);
        const now = toWorld(moving, mp.x * sx, mp.y * sy);
        // near enough where the port is now, or where it will be once the conveyor is turned (you drop a part where its end will go)
        const dist = Math.min(Math.hypot(now.x - op.x, now.y - op.y), Math.hypot(here.x - op.x, here.y - op.y));
        if (dist > radius || (best && dist >= best.d)) continue;
        const object = { ...turned, x: round(moving.x + (op.x - here.x)), y: round(moving.y + (op.y - here.y)) };
        best = { d: dist, object, link: { port: mp.id, to: { key: other.key, port: op.id } } };
      }
    }
  }
  return best;
}

/** Record a link both ways (and undo any old link of those two ports). */
export function connect(objects: LayoutObject[], a: { key: string; port: string }, b: { key: string; port: string }) {
  const setLink = (o: LayoutObject, port: string, to: { key: string; port: string } | null) => ({ ...o, ports: [...(o.ports ?? []).filter((l) => l.id !== port), { id: port, to }] });
  return objects.map((o) => {
    let out = o;
    for (const l of o.ports ?? []) if (l.to && ((l.to.key === a.key && l.to.port === a.port) || (l.to.key === b.key && l.to.port === b.port))) out = setLink(out, l.id, null);
    if (o.key === a.key) out = setLink(out, a.port, b);
    if (o.key === b.key) out = setLink(out, b.port, a);
    return out;
  });
}

/** Drop every link to or from these objects (they moved away, or were deleted). */
export function disconnect(objects: LayoutObject[], keys: Set<string> | string[]) {
  const gone = keys instanceof Set ? keys : new Set(keys);
  return objects.map((o) => {
    const ports = (o.ports ?? []).map((l) => (gone.has(o.key) || (l.to && gone.has(l.to.key)) ? { ...l, to: null } : l));
    return o.ports ? { ...o, ports } : o;
  });
}

// ── checks ──────────────────────────────────────────────────────────────────

const label = (o: LayoutObject) => o.name || o.item;

/**
 * What is wrong with a layout: two solid things on the same floor, something standing in an aisle, something off the floor, a broken conveyor link (these
 * block publishing), and machines or workstations not linked to a work centre (a warning).
 */
export function findIssues(layout: Layout, lib: (key: string) => LibraryItem | null | undefined): Issue[] {
  const out: Issue[] = [];
  const objs = layout.objects;
  const solid = objs.filter((o) => SOLID.has(o.type));
  const aisles = objs.filter((o) => o.type === "aisle");
  const wallOrDoor = (a: LayoutObject, b: LayoutObject) => (a.type === "door" && b.type === "wall") || (a.type === "wall" && b.type === "door") || (a.type === "wall" && b.type === "wall") || (a.type === "column" && b.type === "wall") || (a.type === "wall" && b.type === "column");
  // a broad phase on a coarse grid keeps 2000 objects cheap
  const cell = 5;
  const grid = new Map<string, LayoutObject[]>();
  for (const o of solid) {
    const b = bounds(o);
    for (let cx = Math.floor(b.x0 / cell); cx <= Math.floor(b.x1 / cell); cx += 1) for (let cy = Math.floor(b.y0 / cell); cy <= Math.floor(b.y1 / cell); cy += 1) {
      const k = `${cx}:${cy}`;
      if (!grid.has(k)) grid.set(k, []);
      grid.get(k)!.push(o);
    }
  }
  const seen = new Set<string>();
  for (const list of grid.values()) {
    for (let i = 0; i < list.length; i += 1) for (let j = i + 1; j < list.length; j += 1) {
      const a = list[i], b = list[j];
      const pair = a.key < b.key ? `${a.key}|${b.key}` : `${b.key}|${a.key}`;
      if (seen.has(pair)) continue;
      seen.add(pair);
      if (wallOrDoor(a, b)) continue;
      if (overlaps(a, b)) out.push({ kind: "overlap", keys: [a.key, b.key], message: `${label(a)} and ${label(b)} stand on the same floor. Move one of them.`, blocking: true });
    }
  }
  for (const a of aisles) for (const o of solid) {
    if (o.type === "door") continue;
    if (overlaps(a, o, 0.05)) out.push({ kind: "blocks_aisle", keys: [o.key, a.key], message: `${label(o)} stands in ${label(a)}. Keep aisles and walkways clear.`, blocking: true });
  }
  const fw = layout.floor.w, fd = layout.floor.d;
  for (const o of objs) {
    const b = bounds(o);
    if (b.x0 < -TOUCH || b.y0 < -TOUCH || b.x1 > fw + TOUCH || b.y1 > fd + TOUCH) out.push({ kind: "outside", keys: [o.key], message: `${label(o)} is off the floor (${fw} × ${fd} m). Move it inside, or make the floor bigger.`, blocking: true });
  }
  const byKey = new Map(objs.map((o) => [o.key, o]));
  for (const o of objs) {
    const mine = worldPorts(o, lib(o.item));
    for (const p of mine) {
      if (!p.link) continue;
      const other = byKey.get(p.link.key);
      const theirs = other ? worldPorts(other, lib(other.item)).find((q) => q.id === p.link!.port) : null;
      const back = theirs?.link;
      if (!other || !theirs || !back || back.key !== o.key || back.port !== p.id) {
        out.push({ kind: "port", keys: [o.key], message: `${label(o)}: the ${p.id} end is linked to something that is not linked back. Move it to snap it again.`, blocking: true });
      } else if (o.key < other.key && (Math.hypot(p.x - theirs.x, p.y - theirs.y) > PORT_TOLERANCE || theirs.kind === p.kind || angleGap(p.dir, theirs.dir) > 1)) {
        out.push({ kind: "port", keys: [o.key, other.key], message: `${label(o)} and ${label(other)} are linked but their ends do not meet. Move one to snap it again.`, blocking: true });
      }
    }
  }
  // a department is one place: its key at most once per layout, and only one of the ten keys
  const placed = new Map<string, LayoutObject[]>();
  for (const o of objs) {
    const key = placeOf(o);
    if (!key) continue;
    if (!(PLACE_KEYS as readonly string[]).includes(key)) { out.push({ kind: "place", keys: [o.key], message: `${label(o)} is marked as the place "${key}", which is not one of the ten departments.`, blocking: true }); continue; }
    placed.set(key, [...(placed.get(key) ?? []), o]);
  }
  for (const [key, list] of placed) if (list.length > 1) out.push({ kind: "place", keys: list.map((o) => o.key), message: `${list.map(label).join(" and ")} are both marked as the same department (${key}). A department is one place: keep one.`, blocking: true });
  for (const o of objs) {
    if (LINKABLE.has(o.type) && !o.work_centre_id) out.push({ kind: "unlinked", keys: [o.key], message: `${label(o)} is not linked to a work centre yet, so no work reaches it in Live and Simulate.`, blocking: false });
  }
  return out;
}

/** The keys in a blocking issue: what is drawn with a red outline. */
export const clashKeys = (issues: Issue[]) => new Set(issues.filter((i) => i.blocking && i.kind !== "port").flatMap((i) => i.keys));

// ── shape of a layout (what the server accepts) ───────────────────────────────

const finite = (v: unknown) => typeof v === "number" && Number.isFinite(v);

/** Every reason a layout cannot even be saved (wrong units, unknown parts, numbers that are not numbers, duplicate keys). Empty when it can. */
export function shapeErrors(layout: any, lib: (key: string) => LibraryItem | null | undefined): string[] {
  const errs: string[] = [];
  if (!layout || typeof layout !== "object") return ["The layout is missing."];
  if (layout.units !== "m") errs.push("Units must be metres (\"m\").");
  if (!finite(layout.grid) || layout.grid < 0 || layout.grid > 10) errs.push("The grid must be between 0 and 10 metres.");
  const f = layout.floor;
  if (!f || !finite(f.w) || !finite(f.d) || f.w <= 0 || f.d <= 0 || f.w > LIMITS.floor || f.d > LIMITS.floor) errs.push(`The floor must be between 0 and ${LIMITS.floor} metres each way.`);
  if (!Array.isArray(layout.objects)) return [...errs, "The layout has no list of objects."];
  if (layout.objects.length > LIMITS.objects) errs.push(`A layout holds at most ${LIMITS.objects} objects.`);
  const keys = new Set<string>();
  layout.objects.forEach((o: any, i: number) => {
    const at = `Object ${i + 1}${o?.name ? ` (${String(o.name).slice(0, 40)})` : ""}`;
    if (!o || typeof o !== "object") { errs.push(`${at} is not an object.`); return; }
    if (typeof o.key !== "string" || !/^[A-Za-z0-9_.:-]{1,64}$/.test(o.key)) errs.push(`${at}: the key must be 1 to 64 letters, digits or _ . : -`);
    else if (keys.has(o.key)) errs.push(`${at}: the key ${o.key} is used twice.`);
    else keys.add(o.key);
    const def = lib(o.item);
    if (!def) errs.push(`${at}: unknown part ${String(o.item)}.`);
    else if (o.type !== def.type) errs.push(`${at}: a ${def.label} is a ${def.type}, not a ${String(o.type)}.`);
    for (const k of ["x", "y", "r", "w", "d", "h"]) if (!finite(o[k])) errs.push(`${at}: ${k} must be a number.`);
    if (o.z != null && !finite(o.z)) errs.push(`${at}: z must be a number.`);
    if (finite(o.w) && (o.w <= 0 || o.w > LIMITS.size)) errs.push(`${at}: the width must be above 0 and at most ${LIMITS.size} m.`);
    if (finite(o.d) && (o.d <= 0 || o.d > LIMITS.size)) errs.push(`${at}: the depth must be above 0 and at most ${LIMITS.size} m.`);
    if (finite(o.h) && (o.h < 0 || o.h > 50)) errs.push(`${at}: the height must be between 0 and 50 m.`);
    if (typeof o.name !== "string" || o.name.length > LIMITS.name) errs.push(`${at}: the name must be text of at most ${LIMITS.name} characters.`);
    for (const k of ["work_centre_id", "resource_id", "storage_location_id"]) if (o[k] != null && !(Number.isInteger(o[k]) && o[k] > 0)) errs.push(`${at}: ${k} must be an id.`);
    if (o.ports != null) {
      if (!Array.isArray(o.ports)) errs.push(`${at}: ports must be a list.`);
      else for (const p of o.ports) {
        if (!p || typeof p.id !== "string" || !(def?.ports ?? []).some((d) => d.id === p.id)) errs.push(`${at}: it has no port ${String(p?.id)}.`);
        if (p?.to != null && (typeof p.to.key !== "string" || typeof p.to.port !== "string")) errs.push(`${at}: a port link needs a key and a port.`);
      }
    }
    if (o.props != null && (typeof o.props !== "object" || Array.isArray(o.props))) errs.push(`${at}: props must be an object.`);
  });
  return errs;
}

// ── Places (D16) ─────────────────────────────────────────────────────────────

export type Outline = { x0: number; y0: number; x1: number; y1: number };
export type PlaceOutline = { key: string; outline: Outline | null; from: "area" | "derived" | null; area_key: string | null };

/**
 * Where each department is on the floor. A place drawn as an area is that area. A place not drawn is found from what is linked to the department: the
 * bounding box (plus a metre around) of the machines, storage and docks whose work centre or stock location belongs to it (`departmentOf` answers that from
 * the factory records). A place with nothing linked is off the map (outline null): the places menu still lists it.
 */
export function placeOutlines(layout: Layout, departmentOf: (o: LayoutObject) => string | null, margin = 1): PlaceOutline[] {
  const fw = layout.floor.w, fd = layout.floor.d;
  const clamp = (b: Outline): Outline => ({ x0: round(Math.max(0, b.x0)), y0: round(Math.max(0, b.y0)), x1: round(Math.min(fw, b.x1)), y1: round(Math.min(fd, b.y1)) });
  const areas = new Map<string, LayoutObject>();
  for (const o of layout.objects) { const k = placeOf(o); if (k && !areas.has(k)) areas.set(k, o); }
  const linked = new Map<string, Outline>();
  for (const o of layout.objects) {
    if (!["machine", "workstation", "storage", "dock"].includes(o.type)) continue;
    const k = departmentOf(o);
    if (!k) continue;
    const b = bounds(o);
    const was = linked.get(k);
    linked.set(k, was ? { x0: Math.min(was.x0, b.x0), y0: Math.min(was.y0, b.y0), x1: Math.max(was.x1, b.x1), y1: Math.max(was.y1, b.y1) } : { x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1 });
  }
  return PLACE_KEYS.map((key) => {
    const area = areas.get(key);
    if (area) { const b = bounds(area); return { key, outline: clamp({ x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1 }), from: "area" as const, area_key: area.key }; }
    const box = linked.get(key);
    if (box) return { key, outline: clamp({ x0: box.x0 - margin, y0: box.y0 - margin, x1: box.x1 + margin, y1: box.y1 + margin }), from: "derived" as const, area_key: null };
    return { key, outline: null, from: null, area_key: null };
  });
}

// ── JSON files ──────────────────────────────────────────────────────────────

export const FILE_FORMAT = "futureforge.layout";
export const FILE_VERSION = 1;
const UNIT_TO_M: Record<string, number> = { m: 1, cm: 0.01, mm: 0.001 };

/** A layout as a file you can keep or load into another site. Links to work centres and machines travel by code, not by id. */
export function exportLayout(layout: Layout & { name?: string }, codes: { workCentres?: Map<number, string>; resources?: Map<number, string> } = {}) {
  return {
    format: FILE_FORMAT, version: FILE_VERSION, name: layout.name ?? "", units: "m", grid: layout.grid, floor: { w: layout.floor.w, d: layout.floor.d },
    objects: layout.objects.map((o) => ({
      key: o.key, type: o.type, item: o.item, name: o.name, x: round(o.x), y: round(o.y), ...(o.z ? { z: round(o.z) } : {}), r: normAngle(o.r), w: round(o.w), d: round(o.d), h: round(o.h),
      ...(o.work_centre_id && codes.workCentres?.get(o.work_centre_id) ? { work_centre: codes.workCentres.get(o.work_centre_id) } : {}),
      ...(o.resource_id && codes.resources?.get(o.resource_id) ? { machine: codes.resources.get(o.resource_id) } : {}),
      ...(o.ports?.some((p) => p.to) ? { ports: o.ports.filter((p) => p.to) } : {}),
      ...(o.props && Object.keys(o.props).length ? { props: o.props } : {}),
    })),
  };
}

/**
 * Read a layout file. Sizes in cm or mm are turned into metres. Codes of work centres and machines are turned back into ids where `ids` knows them (the
 * ones it does not know are dropped and reported). Anything that is not a layout file throws an Error with a plain reason.
 */
export function importLayout(text: string | any, ids: { workCentres?: Map<string, number>; resources?: Map<string, number> } = {}) {
  let data: any;
  try { data = typeof text === "string" ? JSON.parse(text) : text; } catch { throw new Error("This file is not JSON."); }
  if (!data || data.format !== FILE_FORMAT) throw new Error("This is not a FutureForge layout file.");
  if (data.version !== FILE_VERSION) throw new Error(`This layout file is version ${data.version}; this screen reads version ${FILE_VERSION}.`);
  const k = UNIT_TO_M[data.units];
  if (!k) throw new Error(`Unknown units ${String(data.units)}: use m, cm or mm.`);
  if (!Array.isArray(data.objects)) throw new Error("The file has no list of objects.");
  const notes: string[] = [];
  const len = (v: any) => (typeof v === "number" ? round(v * k) : v);
  const objects: LayoutObject[] = data.objects.map((o: any) => {
    const out: LayoutObject = { key: o.key, type: o.type, item: o.item, name: String(o.name ?? ""), x: len(o.x), y: len(o.y), ...(o.z != null ? { z: len(o.z) } : {}), r: typeof o.r === "number" ? normAngle(o.r) : o.r, w: len(o.w), d: len(o.d), h: len(o.h) };
    if (o.work_centre) { const id = ids.workCentres?.get(o.work_centre); if (id) out.work_centre_id = id; else notes.push(`${out.name || out.key}: work centre ${o.work_centre} is not in this factory; link it again.`); }
    if (o.machine) { const id = ids.resources?.get(o.machine); if (id) out.resource_id = id; else notes.push(`${out.name || out.key}: machine ${o.machine} is not in this factory.`); }
    if (Array.isArray(o.ports)) out.ports = o.ports;
    if (o.props) out.props = o.props;
    return out;
  });
  return { layout: { name: String(data.name ?? ""), units: "m", grid: typeof data.grid === "number" ? len(data.grid) : DEFAULT_GRID, floor: { w: len(data.floor?.w), d: len(data.floor?.d) }, objects }, notes };
}

// ── arrange ─────────────────────────────────────────────────────────────────

export type AlignHow = "left" | "right" | "top" | "bottom" | "centre-x" | "centre-y";
/** Line the selected objects up on one edge or centre line of the group. */
export function align(objects: LayoutObject[], keys: Set<string>, how: AlignHow) {
  const sel = objects.filter((o) => keys.has(o.key));
  if (sel.length < 2) return objects;
  const bs = new Map(sel.map((o) => [o.key, bounds(o)]));
  const all = [...bs.values()];
  const x0 = Math.min(...all.map((b) => b.x0)), x1 = Math.max(...all.map((b) => b.x1)), y0 = Math.min(...all.map((b) => b.y0)), y1 = Math.max(...all.map((b) => b.y1));
  return objects.map((o) => {
    const b = bs.get(o.key);
    if (!b) return o;
    switch (how) {
      case "left": return { ...o, x: round(o.x + x0 - b.x0) };
      case "right": return { ...o, x: round(o.x + x1 - b.x1) };
      case "top": return { ...o, y: round(o.y + y0 - b.y0) };
      case "bottom": return { ...o, y: round(o.y + y1 - b.y1) };
      case "centre-x": return { ...o, x: round((x0 + x1) / 2) };
      default: return { ...o, y: round((y0 + y1) / 2) };
    }
  });
}

/** Space the selected objects evenly between the first and the last, across (x) or down (y). */
export function distribute(objects: LayoutObject[], keys: Set<string>, axis: "x" | "y") {
  const sel = objects.filter((o) => keys.has(o.key)).sort((a, b) => a[axis] - b[axis]);
  if (sel.length < 3) return objects;
  const first = sel[0][axis], last = sel[sel.length - 1][axis];
  const step = (last - first) / (sel.length - 1);
  const at = new Map(sel.map((o, i) => [o.key, round(first + step * i)]));
  return objects.map((o) => (at.has(o.key) ? { ...o, [axis]: at.get(o.key)! } : o));
}

// ── for the living factory and the simulation ─────────────────────────────────

/**
 * The layout in the shape the living factory (D9) and the simulation (D10) read: corner-placed boxes turned in quarter turns, machines and fixtures with
 * the record they stand for, and the walkable aisles. `codeOf` gives a linked resource's code (machines are matched to their records by code).
 */
export function legacyItems(layout: Layout, lib: (key: string) => LibraryItem | null | undefined, codeOf: (resourceId: number) => string | null = () => null) {
  const items: any[] = [];
  for (const o of layout.objects) {
    if (o.type === "aisle") continue;
    const def = lib(o.item);
    const quarter = snapAngle(o.r);
    const turned = quarter === 90 || quarter === 270;
    const b = bounds(o);
    const fw = turned ? o.d : o.w, fd = turned ? o.w : o.d;
    const code = (o.resource_id && codeOf(o.resource_id)) || o.key;
    const machine = o.type === "machine" || o.type === "workstation";
    items.push({
      key: `layout:${o.key}`, layoutKey: o.key, id: o.resource_id ?? null, code, name: o.name || def?.label || o.item, kind: machine ? "machine" : "fixture", isMachine: machine,
      model: o.item, zone: def?.zone ?? null, x: round((b.x0 + b.x1) / 2 - fw / 2), y: round((b.y0 + b.y1) / 2 - fd / 2), z: o.z ?? 0, w: o.w, d: o.d, h: o.h, r: quarter, nodeId: o.work_centre_id ?? null, type: o.type,
      solid: SOLID.has(o.type), // painted areas and docks are floor people walk on; only solid things are in the way
    });
  }
  const walkable = layout.objects.filter((o) => o.type === "aisle").map((o) => ({ key: o.key, name: o.name, corners: corners(o), forklifts: o.item !== "walkway" }));
  return { bounds: { x: 0, y: 0, w: layout.floor.w, d: layout.floor.d }, items, walkable };
}
