// What the layout editor (D8) does to a layout, apart from drawing it: add from the library, move, turn, snap to the grid and to conveyor ports, duplicate,
// delete, align, distribute, select with a box, undo and redo. A plain reducer with no React and no three.js, so all of it is tested without a browser.
// The rules that decide what is allowed (clashes, aisles, ports) are the server's own (shared/layout/geometry.ts); the editor only draws them.
import { align, connect, disconnect, distribute, normAngle, rotateStep, snap, snapCentre, snapPorts } from "../../../shared/layout/geometry.ts";

export const HISTORY_LIMIT = 100;
const round = (n) => Math.round(n * 1000) / 1000;

/** A key no other object of the layout has: the part's key and the next free number. */
export function newKey(objects, item) {
  const taken = new Set(objects.map((o) => o.key));
  const base = String(item).replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 52);
  for (let n = 1; ; n += 1) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
}

/** A new object of a library part, standing at a floor point (snapped so its edges sit on the grid). */
export function objectFromPart(part, at, objects, grid) {
  const count = objects.filter((o) => o.item === part.key).length + 1;
  const o = { key: newKey(objects, part.key), type: part.type, item: part.key, name: `${part.label} ${count}`, x: at.x, y: at.y, r: 0, w: part.size.w, d: part.size.d, h: part.size.h };
  const c = snapCentre(o, grid);
  return { ...o, x: c.x, y: c.y };
}

/** Snap a conveyor to a free port nearby (and link the two), or just leave it where it is. Links of the moved conveyor that no longer meet are dropped first. */
export function settleConveyor(objects, key, lookup) {
  const me = objects.find((o) => o.key === key);
  if (!me || me.type !== "conveyor") return objects;
  let list = disconnect(objects, [key]);
  const snapped = snapPorts(list.find((o) => o.key === key), list, lookup);
  if (!snapped) return list;
  list = list.map((o) => (o.key === key ? snapped.object : o));
  return connect(list, { key, port: snapped.link.port }, snapped.link.to);
}

// ── history ─────────────────────────────────────────────────────────────────

export function initialState(layout = null) {
  return { layout, selection: [], past: [], future: [], dirty: false, dragBase: null };
}

const snapshot = (layout) => ({ objects: layout.objects, floor: layout.floor, grid: layout.grid, name: layout.name });

/** Apply a change to the layout and remember what it was before, so it can be undone. */
function change(state, nextLayout, extra = {}) {
  if (nextLayout === state.layout) return { ...state, ...extra };
  const past = [...state.past, snapshot(state.layout)].slice(-HISTORY_LIMIT);
  return { ...state, ...extra, layout: nextLayout, past, future: [], dirty: true };
}
const withObjects = (layout, objects) => ({ ...layout, objects });

/**
 * The editor's reducer. `action.lookup` (part key -> library part) is given with every action that may snap conveyors. A drag sends `move` with
 * `transient: true` while the pointer moves (nothing is remembered) and `commit` when it lets go (the whole drag is one step to undo).
 */
export function editorReducer(state, action) {
  const L = state.layout;
  switch (action.type) {
    case "load":
      return initialState(action.layout);
    case "saved":
      return { ...state, layout: { ...L, id: action.layout.id, version: action.layout.version, status: action.layout.status, issues: action.layout.issues }, dirty: false };
    case "select": {
      const keys = action.keys ?? [];
      if (!action.additive) return { ...state, selection: keys };
      const set = new Set(state.selection);
      for (const k of keys) (set.has(k) ? set.delete(k) : set.add(k));
      return { ...state, selection: [...set] };
    }
    case "add": {
      const o = objectFromPart(action.part, action.at, L.objects, L.grid);
      let objects = [...L.objects, o];
      if (o.type === "conveyor") objects = settleConveyor(objects, o.key, action.lookup);
      return change(state, withObjects(L, objects), { selection: [o.key] });
    }
    case "move": {
      // keys move together by (dx, dy) from where they were when the drag began; the first one is snapped to the grid and the others follow it
      const base = action.transient ? state.dragBase ?? L : L;
      const keys = new Set(action.keys);
      const lead = base.objects.find((o) => o.key === action.keys[0]);
      if (!lead) return state;
      const wanted = { ...lead, x: lead.x + action.dx, y: lead.y + action.dy };
      const at = action.free ? { x: round(wanted.x), y: round(wanted.y) } : snapCentre(wanted, L.grid);
      const dx = at.x - lead.x, dy = at.y - lead.y;
      let objects = base.objects.map((o) => (keys.has(o.key) ? { ...o, x: round(o.x + dx), y: round(o.y + dy) } : o));
      if (keys.size === 1 && lead.type === "conveyor") objects = settleConveyor(objects, lead.key, action.lookup);
      else if (dx || dy) objects = disconnectOutside(objects, keys);
      const next = withObjects(L, objects);
      if (action.transient) return { ...state, layout: next, dragBase: state.dragBase ?? L };
      return change(state, next);
    }
    case "commit": {
      if (!state.dragBase) return state;
      const past = [...state.past, snapshot(state.dragBase)].slice(-HISTORY_LIMIT);
      return { ...state, past, future: [], dragBase: null, dirty: true };
    }
    case "cancelDrag":
      return state.dragBase ? { ...state, layout: state.dragBase, dragBase: null } : state;
    case "rotate": {
      const keys = new Set(action.keys ?? state.selection);
      if (!keys.size) return state;
      const base = action.transient ? state.dragBase ?? L : L; // a turn with the handle is one step to undo, like a drag
      let objects = base.objects.map((o) => {
        if (!keys.has(o.key)) return o;
        const turned = { ...o, r: action.to != null ? normAngle(action.to) : rotateStep(o.r, action.dir ?? 1, Boolean(action.fine)) };
        const c = snapCentre(turned, L.grid);
        return { ...turned, x: c.x, y: c.y };
      });
      objects = disconnect(objects, keys);
      for (const k of keys) objects = settleConveyor(objects, k, action.lookup);
      if (action.transient) return { ...state, layout: withObjects(L, objects), dragBase: state.dragBase ?? L };
      return change(state, withObjects(L, objects));
    }
    case "update": {
      const objects = L.objects.map((o) => (o.key === action.key ? clean({ ...o, ...action.patch }) : o));
      return change(state, withObjects(L, objects));
    }
    case "duplicate": {
      const keys = new Set(action.keys ?? state.selection);
      if (!keys.size) return state;
      const copies = [];
      const all = [...L.objects];
      for (const o of L.objects.filter((x) => keys.has(x.key))) {
        const key = newKey(all, o.item);
        const copy = { ...o, key, name: `${o.name} copy`, x: round(o.x + Math.max(L.grid, 0.5) * 2), y: round(o.y + Math.max(L.grid, 0.5) * 2) };
        delete copy.ports;
        delete copy.resource_id;
        copies.push(copy);
        all.push(copy);
      }
      return change(state, withObjects(L, all), { selection: copies.map((c) => c.key) });
    }
    case "remove": {
      const keys = new Set(action.keys ?? state.selection);
      if (!keys.size) return state;
      const objects = disconnect(L.objects.filter((o) => !keys.has(o.key)), keys);
      return change(state, withObjects(L, objects), { selection: [] });
    }
    case "align":
      return change(state, withObjects(L, align(L.objects, new Set(state.selection), action.how)));
    case "distribute":
      return change(state, withObjects(L, distribute(L.objects, new Set(state.selection), action.axis)));
    case "replace":
      return change(state, { ...L, ...action.layout, objects: action.layout.objects }, { selection: [] });
    case "floor":
      return change(state, { ...L, floor: { w: Number(action.floor.w), d: Number(action.floor.d) }, ...(action.grid != null ? { grid: Number(action.grid) } : {}) });
    case "rename":
      return change(state, { ...L, name: action.name });
    case "undo": {
      if (!state.past.length) return state;
      const prev = state.past[state.past.length - 1];
      return { ...state, layout: { ...L, ...prev }, past: state.past.slice(0, -1), future: [snapshot(L), ...state.future], dirty: true, selection: state.selection.filter((k) => prev.objects.some((o) => o.key === k)) };
    }
    case "redo": {
      if (!state.future.length) return state;
      const next = state.future[0];
      return { ...state, layout: { ...L, ...next }, past: [...state.past, snapshot(L)], future: state.future.slice(1), dirty: true, selection: state.selection.filter((k) => next.objects.some((o) => o.key === k)) };
    }
    default:
      return state;
  }
}

/** Drop the links between a moved group and what stayed behind (links inside the group still meet). */
function disconnectOutside(objects, keys) {
  return objects.map((o) => {
    if (!o.ports) return o;
    const ports = o.ports.map((l) => (l.to && keys.has(o.key) !== keys.has(l.to.key) ? { ...l, to: null } : l));
    return { ...o, ports };
  });
}

/** Remove empty links and fields (a cleared work centre is null, not 0). */
function clean(o) {
  const out = { ...o };
  for (const k of ["work_centre_id", "resource_id", "storage_location_id"]) if (out[k] == null || out[k] === "" || Number.isNaN(out[k])) delete out[k];
  if (out.props && !Object.keys(out.props).length) delete out.props;
  return out;
}

// ── selection by box ─────────────────────────────────────────────────────────

/** The keys of the objects whose centre, on screen, is inside the box. `project(x, y)` gives the screen point of a floor point. */
export function keysInBox(objects, box, project) {
  const x0 = Math.min(box.x0, box.x1), x1 = Math.max(box.x0, box.x1), y0 = Math.min(box.y0, box.y1), y1 = Math.max(box.y0, box.y1);
  return objects.filter((o) => { const p = project(o.x, o.y); return p && p.x >= x0 && p.x <= x1 && p.y >= y0 && p.y <= y1; }).map((o) => o.key);
}

// ── the library panel ───────────────────────────────────────────────────────

/** Parts matching a search (label, key and keywords), in a category or all. */
export function filterParts(items, { q = "", category = "" } = {}) {
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return items.filter((i) => (!category || i.category === category) && words.every((w) => `${i.label} ${i.key} ${i.keywords || ""}`.toLowerCase().includes(w)));
}

export { snap };
