// What-ifs, in plain words. A scenario is a list of changes applied to a COPY of what the simulation reads; nothing here reads or writes the database, so a what-if
// can never change live data. Each change has a sentence (`describe`) and is checked for what it needs (`check`).
import { HttpError } from "../../validation.js";
import { footprint, type Item } from "./geometry.ts";

type Any = any;
const DAY = 1440;
const bad = (m: string) => new HttpError(400, m);
const KITS: Record<string, { w: number; d: number; h: number }> = { lathe: { w: 3, d: 1.4, h: 1.8 }, mill: { w: 2.2, d: 2, h: 2.4 }, saw: { w: 2.6, d: 1.2, h: 1.6 }, weld: { w: 2.5, d: 2.5, h: 2.4 }, paint: { w: 3.5, d: 3, h: 3 }, rack: { w: 2.4, d: 1.2, h: 3 }, conveyor: { w: 6, d: 1, h: 1 }, assembly: { w: 2.4, d: 1.4, h: 1.5 }, test: { w: 2, d: 1.4, h: 1.8 } };

export const KINDS = ["move_item", "add_machine", "add_shift", "add_operator", "batch_size", "do_first", "delay_supplier"] as const;
export type Change = { kind: (typeof KINDS)[number]; [k: string]: any };

const num = (v: unknown, label: string, { min = -1e9, max = 1e9 } = {}) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw bad(`${label} must be a number from ${min} to ${max}`);
  return n;
};
const clock = (v: unknown, label: string) => { const t = String(v ?? "").trim(); if (!/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(t)) throw bad(`${label} must be a time like 14:00`); return t; };

/** The sentence for a change, for the scenario list and the plan note. */
export function describe(c: Change): string {
  switch (c.kind) {
    case "move_item": return `Move ${c.code} to ${c.x}, ${c.y}${c.r != null ? ` (turned ${c.r}°)` : ""}`;
    case "add_machine": return `Add a ${c.model || "machine"} at ${c.work_centre} (${c.x}, ${c.y})`;
    case "add_shift": return `Add a shift ${c.start}–${c.end} at ${c.work_centre}${c.crew ? ` with ${c.crew} operator${Number(c.crew) === 1 ? "" : "s"}` : ""}`;
    case "add_operator": return `Add ${c.count || 1} operator${Number(c.count || 1) === 1 ? "" : "s"}${c.work_centre ? ` for ${c.work_centre}` : ""}`;
    case "batch_size": return `Make batches of ${c.size}${c.item ? ` for ${c.item}` : ""}`;
    case "do_first": return `Do order ${c.order} first${c.days ? `, released ${c.days} day${Number(c.days) === 1 ? "" : "s"} earlier` : ""}`;
    case "delay_supplier": return `Delay ${c.order ? `the material for ${c.order}` : "every delivery"} by ${c.days} day${Number(c.days) === 1 ? "" : "s"}`;
    default: return String(c.kind);
  }
}

/** Does the change name things that exist, with values that make sense? Throws a plain message when not. */
export function check(c: Change, m: Any): Change {
  if (!c || !KINDS.includes(c.kind)) throw bad(`Unknown change "${c?.kind}"`);
  const wcCodes = new Set(m.wcs.keys());
  const needWc = (code: string) => { if (!wcCodes.has(code)) throw bad(`There is no work centre ${code}`); };
  switch (c.kind) {
    case "move_item":
      if (!m.items.some((i: Item) => i.code === c.code)) throw bad(`There is no machine or rack ${c.code} on the layout`);
      return { kind: c.kind, code: String(c.code), x: num(c.x, "x"), y: num(c.y, "y"), ...(c.r != null ? { r: [0, 90, 180, 270].includes(Number(c.r)) ? Number(c.r) : (() => { throw bad("r must be 0, 90, 180 or 270"); })() } : {}) };
    case "add_machine": {
      needWc(String(c.work_centre));
      const model = KITS[String(c.model)] ? String(c.model) : "mill";
      const k = KITS[model];
      return { kind: c.kind, work_centre: String(c.work_centre), model, x: num(c.x, "x"), y: num(c.y, "y"), r: [0, 90, 180, 270].includes(Number(c.r)) ? Number(c.r) : 0, w: num(c.w ?? k.w, "w", { min: 0.5, max: 30 }), d: num(c.d ?? k.d, "d", { min: 0.5, max: 30 }), h: num(c.h ?? k.h, "h", { min: 0.3, max: 12 }), ...(c.name ? { name: String(c.name).slice(0, 60) } : {}) };
    }
    case "add_shift":
      needWc(String(c.work_centre));
      return { kind: c.kind, work_centre: String(c.work_centre), start: clock(c.start ?? "14:00", "start"), end: clock(c.end ?? "22:00", "end"), weekdays: (Array.isArray(c.weekdays) && c.weekdays.length ? c.weekdays : [1, 2, 3, 4, 5]).map((d: unknown) => num(d, "weekday", { min: 1, max: 7 })), crew: Math.round(num(c.crew ?? 1, "crew", { min: 0, max: 50 })) };
    case "add_operator":
      if (c.work_centre) needWc(String(c.work_centre));
      return { kind: c.kind, count: Math.round(num(c.count ?? 1, "count", { min: 1, max: 20 })), ...(c.work_centre ? { work_centre: String(c.work_centre) } : {}) };
    case "batch_size":
      return { kind: c.kind, size: num(c.size, "size", { min: 1, max: 1e6 }), ...(c.item ? { item: String(c.item) } : {}) };
    case "do_first":
      if (!m.orders.some((o: Any) => o.number === c.order)) throw bad(`There is no open order ${c.order}`);
      return { kind: c.kind, order: String(c.order), days: Math.round(num(c.days ?? 0, "days", { min: 0, max: 60 })) };
    default:
      return { kind: "delay_supplier", days: num(c.days, "days", { min: 0, max: 60 }), ...(c.order ? { order: String(c.order) } : {}) };
  }
}

const overlaps = (a: Item, b: Item) => {
  const fa = footprint(a), fb = footprint(b);
  return a.x < b.x + fb.w - 1e-6 && b.x < a.x + fa.w - 1e-6 && a.y < b.y + fb.d - 1e-6 && b.y < a.y + fa.d - 1e-6;
};

/**
 * Apply the changes to the model (a deep copy made by the caller). `m` has: items, machines, wcs (code -> { windows, break windows... }), operators, orders, forklifts, plus
 * `shiftWindows(wcCode, shift)` which turns a shift into windows on that work centre's calendar and `bounds` of the floor.
 */
export function apply(m: Any, changes: Change[]): string[] {
  const notes: string[] = [];
  for (const c of changes) {
    switch (c.kind) {
      case "move_item": {
        const it: Item = m.items.find((i: Item) => i.code === c.code);
        const moved = { ...it, x: c.x, y: c.y, ...(c.r != null ? { r: c.r } : {}) };
        const f = footprint(moved);
        const b = m.bounds;
        if (moved.x < b.x || moved.y < b.y || moved.x + f.w > b.x + b.w || moved.y + f.d > b.y + b.d) throw bad(`${it.code} does not fit on the floor there. Choose a spot inside the plant.`);
        const clash = m.items.find((o: Item) => o.code !== it.code && overlaps(moved, o));
        if (clash) throw bad(`${it.code} cannot go there: ${clash.name || clash.code} stands on that spot.`);
        Object.assign(it, { x: moved.x, y: moved.y, r: moved.r });
        break;
      }
      case "add_machine": {
        const peers = m.machines.filter((x: Any) => x.wc === c.work_centre);
        const n = m.machines.filter((x: Any) => String(x.code).startsWith(`NEW-${c.work_centre}-`)).length + 1;
        const code = `NEW-${c.work_centre}-${n}`;
        const item: Item = { key: `new:${code}`, code, name: c.name || `New ${c.model} at ${c.work_centre}`, id: null, kind: "machine", model: c.model, zone: null, x: c.x, y: c.y, w: c.w, d: c.d, h: c.h, r: c.r, nodeId: m.wcs.get(c.work_centre).nodeId, isNew: true };
        const f = footprint(item), b = m.bounds;
        if (item.x < b.x || item.y < b.y || item.x + f.w > b.x + b.w || item.y + f.d > b.y + b.d) throw bad(`The new machine does not fit on the floor there. Choose a spot inside the plant.`);
        const clash = m.items.find((o: Item) => overlaps(item, o));
        if (clash) throw bad(`The new machine cannot go there: ${clash.name || clash.code} stands on that spot.`);
        m.items.push(item);
        const base = peers[0] || {};
        m.machines.push({ code, wc: c.work_centre, mtbf_min: base.mtbf_min ?? null, mttr_min: base.mttr_min ?? 90, scrap_rate: base.scrap_rate ?? 0, speed: base.speed ?? 1, buffer: base.buffer ?? 4, nodeId: item.nodeId, isNew: true });
        break;
      }
      case "add_shift": {
        const windows = m.shiftWindows(c.work_centre, { code: "WHATIF", weekdays: c.weekdays.join(","), start_time: c.start, end_time: c.end, break_minutes: 0 });
        const wc = m.wcs.get(c.work_centre);
        wc.windows.push(...windows);
        for (let i = 0; i < c.crew; i += 1) m.operators.push({ code: `NEW-CREW-${c.work_centre}-${m.operators.length + 1}`, skills: [c.work_centre], windows, breaks: [], isNew: true });
        break;
      }
      case "add_operator": {
        const skills = c.work_centre ? [c.work_centre] : [];
        const windows = m.unionWindows(skills);
        for (let i = 0; i < c.count; i += 1) m.operators.push({ code: `NEW-OP-${m.operators.length + 1}`, skills, windows, breaks: m.unionBreaks(skills), isNew: true });
        break;
      }
      case "batch_size":
        for (const o of m.orders) if (!c.item || o.item === c.item) o.batch_size = Math.min(o.qty, c.size);
        if (c.item && !m.orders.some((o: Any) => o.item === c.item)) notes.push(`No open order is for ${c.item}, so the batch size changes nothing.`);
        break;
      case "do_first": {
        const o = m.orders.find((x: Any) => x.number === c.order);
        o.release_min = Math.max(0, o.release_min - c.days * DAY);
        o.first = true;
        break;
      }
      case "delay_supplier": {
        let moved = 0;
        for (const o of m.orders) if ((!c.order || o.number === c.order) && o.material_min > 0) { o.material_min += c.days * DAY; moved += 1; }
        if (!moved) notes.push("No order waits for a delivery, so delaying the supplier changes nothing.");
        break;
      }
    }
  }
  return notes;
}
