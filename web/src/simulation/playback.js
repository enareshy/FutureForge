// Playing a simulation back (D10): the event log the simulator returned is turned into a timeline that can be asked "what is the plant doing at minute t?",
// so the slider can jump anywhere and the 3D view, the badges and the KPI strip all read the same answer. Nothing here talks to the server or to three.js.
//
// Times are minutes from the start of the run. A person's place is worked out from the walks and drives in the log; it is not stored anywhere.

export const SPEEDS = [
  { key: "1x", label: "1×", perSecond: 1 / 60 }, // real time: one simulated second per second
  { key: "10x", label: "10×", perSecond: 10 / 60 },
  { key: "60x", label: "60×", perSecond: 1 }, // one simulated minute per second
  { key: "600x", label: "600×", perSecond: 10 },
];

/** The index of the last entry of a time-sorted list that is at or before t, or -1. */
export function lastAt(list, t, key = (e) => e[0]) {
  let lo = 0;
  let hi = list.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (key(list[mid]) <= t) { found = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return found;
}

const BUSY = new Set(["run", "setup"]);
/** What the screen calls each simulated state (the plant world's states: running, idle, setup, down, waiting). */
export const VIEW_STATE = { run: "running", setup: "setup", down: "down", unmanned: "waiting", starved: "waiting", idle: "idle", blocked: "idle", off: "idle" };
export const STATE_WORDS = { run: "Running", setup: "Set-up", down: "Broken down", unmanned: "Waiting for an operator", starved: "Waiting for material", idle: "Idle", blocked: "Blocked: no room for finished work", off: "Off shift" };

export function buildTimeline(log) {
  const meta = log.meta;
  const end = meta.end_min;
  const events = log.events;
  const stations = log.layout?.stations || {};
  const machines = new Map();
  for (const m of meta.machines) machines.set(m.code, { code: m.code, wc: m.wc, states: [[0, "off"]], queue: [[0, 0]], cum: [[0, 0, 0]], jobs: [[0, ""]], q: 0, busy: 0, off: 0, last: 0, state: "off" });
  const people = new Map();
  for (const code of meta.operators) people.set(code, { code, role: "operator", segs: [], states: [[0, "off"]], at: meta.start_station });
  for (const code of meta.forklifts || []) people.set(code, { code, role: "forklift", segs: [], states: [[0, "idle"]], at: meta.start_station });
  const orders = new Map(meta.orders.map((o) => [o.number, { ...o, released: null, done: null, good: 0 }]));
  const releases = [];
  const dones = [];
  const travel = [[0, 0]];
  const stock = [];
  let metres = 0;

  for (const [t, kind, obj, person, order, detail] of events) {
    if (kind === "machine_state") {
      const m = machines.get(obj);
      if (!m) continue;
      if (BUSY.has(m.state)) m.busy += t - m.last;
      if (m.state === "off") m.off += t - m.last;
      m.last = t;
      m.state = detail;
      m.states.push([t, detail]);
      m.cum.push([t, m.busy, m.off]);
    } else if (kind === "queue_join" || kind === "queue_leave") {
      const m = machines.get(kind === "queue_join" ? obj : obj);
      if (!m) continue;
      m.q += kind === "queue_join" ? 1 : -1;
      m.queue.push([t, m.q]);
    } else if (kind === "op_start") {
      machines.get(obj)?.jobs.push([t, order]);
    } else if (kind === "op_end") {
      machines.get(obj)?.jobs.push([t, ""]);
    } else if (kind === "operator_state") {
      people.get(person)?.states.push([t, detail]);
    } else if (kind === "walk" || kind === "haul") {
      const p = people.get(person);
      metres += Number(detail.m) || 0;
      travel.push([t, metres]);
      if (p) p.segs.push({ t0: t, t1: t + detail.dur, from: detail.from, to: detail.to, m: detail.m, loaded: Boolean(detail.loaded), order });
      else if (detail.conveyor) stock.push([t, "conveyor", detail]);
    } else if (kind === "order_released") {
      const o = orders.get(order);
      if (o) o.released = t;
      releases.push([t, order]);
    } else if (kind === "order_done") {
      const o = orders.get(order);
      if (o) { o.done = t; o.good = detail.good; o.late = t > o.due_min + 1e-9; o.lead = t - (o.released ?? t); }
      dones.push([t, order, detail.good, t > (o?.due_min ?? Infinity) + 1e-9, t - (o?.released ?? t)]);
    } else if (kind === "material_arrived") stock.push([t, "dock", { delta: Number(detail?.pallets || 1), place: obj }]);
    else if (kind === "pallet_stored") stock.push([t, "stored", { place: obj, delta: Number(detail?.pallets || 1), finished: Boolean(detail?.finished) }]);
    else if (kind === "shipped") stock.push([t, "shipped", { place: obj, delta: 1 }]);
  }
  // running totals for the KPI strip
  let good = 0;
  let late = 0;
  let lead = 0;
  const doneCum = dones.map(([t, , g, isLate, l]) => { good += g; late += isLate ? 1 : 0; lead += l; return [t, good, late, lead]; });
  let wip = 0;
  const wipSteps = [...releases.map(([t]) => [t, 1]), ...dones.map(([t]) => [t, -1])].sort((a, b) => a[0] - b[0]).map(([t, d]) => [t, (wip += d)]);
  return { end, meta, stations, machines, people, orders, doneCum, wipSteps, travel, stock, due: new Map(meta.orders.map((o) => [o.number, o.due_min])), releases };
}

/** A machine at time t: its state, queue, job, and how busy it has been so far. */
export function machineAt(tl, code, t) {
  const m = tl.machines.get(code);
  if (!m) return null;
  const si = lastAt(m.states, t);
  const state = m.states[si]?.[1] ?? "off";
  const ci = lastAt(m.cum, t);
  const [t0, busy0, off0] = m.cum[Math.max(ci, 0)];
  const busy = busy0 + (BUSY.has(state) ? t - t0 : 0);
  const off = off0 + (state === "off" ? t - t0 : 0);
  const scheduled = t - off;
  return {
    state,
    view: VIEW_STATE[state] || "idle",
    queue: m.queue[Math.max(lastAt(m.queue, t), 0)][1],
    job: m.jobs[Math.max(lastAt(m.jobs, t), 0)][1],
    utilisation: scheduled > 1 ? Math.round((100 * busy) / scheduled) : 0,
  };
}

const lerp = (a, b, f) => a + (b - a) * f;
const point = (tl, code) => {
  const s = tl.stations[code];
  return s ? { x: s.x, z: s.y } : { x: 0, z: 0 };
};

/** Where a place is along a polyline `path` (array of {x,z} with `len` and `cum`) at fraction f. */
export function alongPath(path, f) {
  if (!path || !path.points || path.points.length < 2 || !(path.len > 0)) return null;
  const d = Math.max(0, Math.min(1, f)) * path.len;
  let i = 1;
  while (i < path.cum.length - 1 && path.cum[i] < d) i += 1;
  const seg = path.cum[i] - path.cum[i - 1] || 1;
  const k = (d - path.cum[i - 1]) / seg;
  return { x: lerp(path.points[i - 1].x, path.points[i].x, k), z: lerp(path.points[i - 1].z, path.points[i].z, k) };
}

/** A person at time t: where, what they are doing, and whether they carry something. `pathOf(from, to)` may give the walkable route; a straight line is used without it. */
export function personAt(tl, code, t, pathOf = null) {
  const p = tl.people.get(code);
  if (!p) return null;
  const state = p.states[Math.max(lastAt(p.states, t), 0)][1];
  const i = lastAt(p.segs, t, (s) => s.t0);
  let at = point(tl, p.at);
  let moving = false;
  let carrying = false;
  let heading = 0;
  if (i >= 0) {
    const s = p.segs[i];
    if (t < s.t1) {
      const f = s.t1 > s.t0 ? (t - s.t0) / (s.t1 - s.t0) : 1;
      const a = point(tl, s.from);
      const b = point(tl, s.to);
      at = (pathOf && alongPath(pathOf(s.from, s.to), f)) || { x: lerp(a.x, b.x, f), z: lerp(a.z, b.z, f) };
      moving = true;
      carrying = s.loaded;
      heading = Math.atan2(b.x - a.x, b.z - a.z);
    } else at = point(tl, s.to);
  }
  return { code, role: p.role, state: p.role === "forklift" ? (moving ? "driving" : "idle") : moving ? "walking" : state, x: at.x, z: at.z, moving, carrying, heading, visible: p.role === "forklift" || state !== "off" };
}

/** How many pallets lie at each place at time t (goods in, racks). */
export function placeCounts(tl, t) {
  const out = new Map();
  const add = (place, n) => out.set(place, Math.max(0, (out.get(place) || 0) + n));
  const dock = tl.meta.start_station;
  for (const [at, kind, d] of tl.stock) {
    if (at > t) break;
    if (kind === "dock") add(d.place || dock, d.delta);
    else if (kind === "stored") { if (!d.finished) add(dock, -d.delta); add(d.place, d.finished ? 1 : d.delta); } else if (kind === "shipped") add(d.place, -1);
  }
  return out;
}

/** The KPI strip at time t: what the plant has done up to then. */
export function kpisAt(tl, t) {
  const di = lastAt(tl.doneCum, t);
  const [, units = 0, late = 0, lead = 0] = di >= 0 ? tl.doneCum[di] : [];
  const finished = di + 1;
  const wi = lastAt(tl.wipSteps, t);
  const ti = lastAt(tl.travel, t);
  const days = Math.max(t / 1440, 1e-9);
  let overdue = 0;
  for (const [number, due] of tl.due) { const o = tl.orders.get(number); if (o.released != null && o.released <= t && due < t && !(o.done != null && o.done <= t)) overdue += 1; }
  return {
    units,
    throughput_per_day: Math.round((units / days) * 100) / 100,
    wip: wi >= 0 ? tl.wipSteps[wi][1] : 0,
    finished,
    late_orders: late + overdue,
    on_time_percent: finished ? Math.round((1000 * (finished - late)) / finished) / 10 : 0,
    lead_time_hours: finished ? Math.round((lead / finished / 60) * 100) / 100 : 0,
    travel_metres: Math.round((ti >= 0 ? tl.travel[ti][1] : 0) * 10) / 10,
  };
}

/** The clock of a day for the title of the slider: "Day 3, 08:15". */
export function clockText(t) {
  const day = Math.floor(t / 1440) + 1;
  const m = Math.floor(t % 1440);
  return `Day ${day}, ${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
}

/** A walkable route between two stations as a polyline with lengths, for smooth walking; `query` is a Recast NavMeshQuery or null. */
export function makePathOf(query, stations) {
  const cache = new Map();
  return (from, to) => {
    if (!query) return null;
    const key = `${from}>${to}`;
    if (cache.has(key)) return cache.get(key);
    const a = stations[from];
    const b = stations[to];
    let out = null;
    if (a && b) {
      const r = query.computePath({ x: a.x, y: 0, z: a.y }, { x: b.x, y: 0, z: b.y }, { halfExtents: { x: 1, y: 2, z: 1 } });
      if (r.success && r.path.length > 1) {
        const points = [{ x: a.x, z: a.y }, ...r.path.slice(1, -1).map((p) => ({ x: p.x, z: p.z })), { x: b.x, z: b.y }];
        const cum = [0];
        for (let i = 1; i < points.length; i += 1) cum.push(cum[i - 1] + Math.hypot(points[i].x - points[i - 1].x, points[i].z - points[i - 1].z));
        out = { points, cum, len: cum[cum.length - 1] };
      }
    }
    cache.set(key, out);
    return out;
  };
}
