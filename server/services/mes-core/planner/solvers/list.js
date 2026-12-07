// The rule-based finite-capacity list solver (docs/superpowers/specs/2026-12-06-mes-detailed-planning-design.md). Pure: it reads a problem and returns a proposal.
// Forward: operations are placed one at a time, always the most urgent of the next operations of each work order (by the profile's rule), at the earliest time all
// its needs can be met through the work centre's shift calendar. Backward: a work order is placed as a whole from its due date back. Nothing here touches a database.
import { windowsBetween } from "../../time.js";

const MIN = 60000;
const DAY = 86400000;
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const hhmm = (ms) => iso(ms).slice(11, 16);
const ALWAYS = Object.freeze({ shifts: [], zone: "UTC", closed: new Set(), windows: null });

// A calendar's working windows over the whole planning span, computed once and searched by bisection: placing 500 operations asks "when is the next working time" and
// "when are N minutes used up" tens of thousands of times, so each question must not rebuild the shifts.
function calendarOf(problem, nodeId) {
  const c = nodeId == null ? null : problem.calendars[nodeId];
  if (!c) return ALWAYS;
  if (c.__built) return c.__built;
  const cal = { shifts: c.shifts || [], zone: c.zone || "UTC", closed: new Set(c.closed || []), windows: null };
  if (cal.shifts.length) {
    const from = Date.parse(problem.now) - 2 * DAY;
    const to = Date.parse(problem.horizon.to) + 120 * DAY;
    cal.windows = windowsBetween(new Date(from), new Date(to), cal.shifts, cal.zone, cal.closed).map((w) => [w.start.getTime(), w.end.getTime()]).sort((a, b) => a[0] - b[0]);
  }
  Object.defineProperty(c, "__built", { value: cal, enumerable: false });
  return cal;
}

/** Index of the first window that ends after t (windows are sorted and do not overlap). */
function firstEndingAfter(windows, t) {
  let lo = 0; let hi = windows.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (windows[mid][1] > t) hi = mid; else lo = mid + 1; }
  return lo;
}

/** The first working instant at or after t (t itself when it is inside a window); null when the calendar has none left. */
function alignStart(t, cal) {
  if (!cal.windows) return t;
  const i = firstEndingAfter(cal.windows, t);
  return i < cal.windows.length ? Math.max(cal.windows[i][0], t) : null;
}

/** The instant at which `minutes` of working time, started at s, are used up; null when the calendar runs out. */
function endOf(s, minutes, cal) {
  const need = Math.max(minutes, 1);
  if (!cal.windows) return s + need * MIN;
  let remaining = need;
  for (let i = firstEndingAfter(cal.windows, s); i < cal.windows.length; i += 1) {
    const from = Math.max(cal.windows[i][0], s);
    const avail = (cal.windows[i][1] - from) / MIN;
    if (avail >= remaining) return from + remaining * MIN;
    remaining -= avail;
  }
  return null;
}

/** The latest start at which `minutes` of working time still end by `deadline`; null when there is not enough working time before it. */
function latestStart(deadline, minutes, cal) {
  const need = Math.max(minutes, 1);
  if (!cal.windows) return deadline - need * MIN;
  let remaining = need;
  let i = firstEndingAfter(cal.windows, deadline) ; // the window containing the deadline, or the one after it
  if (i >= cal.windows.length || cal.windows[i][0] >= deadline) i -= 1;
  for (; i >= 0; i -= 1) {
    const to = Math.min(cal.windows[i][1], deadline);
    const avail = (to - cal.windows[i][0]) / MIN;
    if (avail <= 0) continue;
    if (avail >= remaining) return to - remaining * MIN;
    remaining -= avail;
  }
  return null;
}

export function listSolver(problem, profile = problem.profile) {
  const prof = { rule: "EDD", direction: "FORWARD", mode: "KEEP", material: "WARN", allowOverlap: false, ...profile };
  const now = Date.parse(problem.now);
  const horizonEnd = Date.parse(problem.horizon.to);
  const resourceById = new Map(problem.resources.map((r) => [r.id, r]));
  const ops = problem.operations;
  const movable = ops.filter((o) => !o.frozen && (prof.mode === "REPLAN" || o.plannedStart == null));
  const movableIds = new Set(movable.map((o) => o.id));
  const kept = ops.filter((o) => !o.frozen && !movableIds.has(o.id)).map((o) => o.id);

  // Busy intervals per resource: every booking except those of operations being (re)placed.
  const busy = new Map();
  const addBusy = (rid, start, end, opId) => {
    if (!busy.has(rid)) busy.set(rid, []);
    busy.get(rid).push({ start, end, opId });
  };
  for (const b of problem.bookings) if (b.operationId == null || !movableIds.has(b.operationId)) addBusy(b.resourceId, Date.parse(b.start), Date.parse(b.end), b.operationId);
  const isFree = (rid, s, e) => !(busy.get(rid) || []).some((i) => i.start < e && s < i.end);
  const load = new Map();
  let changeoverTotal = 0;

  // Changeover (sequence-dependent setup): moving a machine from one setup group to another takes the time of the work centre's matrix, else of the default one.
  const groupByOp = new Map([...Object.entries(problem.bookedGroups || {}).map(([id, g]) => [Number(id), g || ""]), ...ops.map((o) => [o.id, o.setupGroup || ""])]); // operations booked on the machines but outside this problem are known too
  const same = (a, b) => String(a || "").trim().toLowerCase() === String(b || "").trim().toLowerCase();
  const matrix = problem.changeovers || [];
  const pairMinutes = (nodeId, from, to) => {
    const find = (n) => matrix.find((c) => (c.nodeId ?? null) === n && same(c.from, from) && same(c.to, to));
    return Number((find(nodeId ?? null) ?? find(null))?.minutes ?? 0);
  };
  const previousGroup = (rid, s) => { // the setup group of the latest operation booked on the machine before s (maintenance and the like have none)
    let best = null;
    for (const i of busy.get(rid) || []) if (i.end <= s && i.opId != null) { const g = groupByOp.get(i.opId) || ""; if (g && (best == null || i.end > best.end)) best = { end: i.end, group: g }; }
    return best ? best.group : "";
  };
  // The latest end at which o may finish on these machines and still leave the changeover into the next operation already booked on them; null when nothing is in the way.
  const roomLimit = (o, ids, e) => {
    if (!o.setupGroup || !matrix.length) return null;
    let limit = null;
    for (const id of ids) {
      if (resourceById.get(id)?.type !== "MACHINE") continue;
      let next = null;
      for (const i of busy.get(id) || []) if (i.start >= e && i.opId != null && (next == null || i.start < next.start)) next = i;
      if (!next) continue;
      const g = groupByOp.get(next.opId) || "";
      const need = g && !same(g, o.setupGroup) ? pairMinutes(o.nodeId, o.setupGroup, g) : 0;
      if (need > 0 && next.start - e < need * MIN) limit = Math.min(limit ?? Infinity, next.start - need * MIN);
    }
    return limit;
  };
  const changeoverFor = (o, ids, s) => {
    if (!o.setupGroup || !matrix.length) return 0;
    // only the machines change over: an operator or a tool does not carry a setup group
    return ids.reduce((m, id) => (resourceById.get(id)?.type === "MACHINE" ? Math.max(m, same(previousGroup(id, s), o.setupGroup) ? 0 : pairMinutes(o.nodeId, previousGroup(id, s), o.setupGroup)) : m), 0);
  };

  // What ends when, per work order, for operations that stay.
  const endsByOp = new Map();
  const startsByOp = new Map();
  for (const o of ops) if (!movableIds.has(o.id) && o.plannedEnd) { endsByOp.set(o.id, Date.parse(o.plannedEnd)); startsByOp.set(o.id, Date.parse(o.plannedStart)); }
  const byWo = new Map();
  for (const o of ops) { if (!byWo.has(o.workOrderId)) byWo.set(o.workOrderId, []); byWo.get(o.workOrderId).push(o); }
  for (const list of byWo.values()) list.sort((a, b) => a.sequence - b.sequence);

  const placements = [];
  const unplaced = [];
  const placedById = new Map();
  const cause = new Map();

  const predecessorEnd = (o) => {
    let t = 0;
    if (prof.allowOverlap) return t;
    for (const p of byWo.get(o.workOrderId)) {
      if (p.sequence >= o.sequence) break;
      const e = endsByOp.get(p.id);
      if (e != null) t = Math.max(t, e);
    }
    return t;
  };
  const lockedBehind = (o) => !prof.allowOverlap && byWo.get(o.workOrderId).some((p) => p.sequence < o.sequence && p.frozen && p.status === "PENDING" && p.plannedEnd == null);
  const blockedBy = (o) => lockedBehind(o) || byWo.get(o.workOrderId).some((p) => p.sequence < o.sequence && movableIds.has(p.id) && !endsByOp.has(p.id));
  const blockReason = (o) => (lockedBehind(o) ? "an earlier operation of this work order is locked and not scheduled" : "an earlier operation of this work order could not be placed");

  const tryAssign = (o, s, e) => {
    const used = new Set();
    const chosen = [];
    const conflicts = [];
    const sorted = [...o.needs].sort((a, b) => a.eligibleIds.length - b.eligibleIds.length);
    for (const n of sorted) {
      const free = n.eligibleIds.filter((id) => !used.has(id) && isFree(id, s, e)).sort((a, b) => (load.get(a) || 0) - (load.get(b) || 0) || a - b);
      if (free.length < n.quantity) {
        for (const id of n.eligibleIds) for (const i of busy.get(id) || []) if (i.start < e && s < i.end) conflicts.push(i);
        return { ids: null, conflicts };
      }
      for (const id of free.slice(0, n.quantity)) { used.add(id); chosen.push(id); }
    }
    return { ids: chosen, conflicts: [] };
  };

  const commit = (o, s, e, ids, reasons, changeover = 0) => {
    changeoverTotal += changeover;
    for (const id of ids) { addBusy(id, s, e, o.id); load.set(id, (load.get(id) || 0) + o.plannedMinutes + changeover); }
    endsByOp.set(o.id, e); startsByOp.set(o.id, s);
    const late = o.dueDate ? e > Date.parse(o.dueDate) : false;
    const p = { operationId: o.id, workOrder: o.workOrderNumber, operation: o.code, start: iso(s), end: iso(e), resourceIds: ids, reasons, late, changeoverMinutes: changeover };
    placements.push(p);
    placedById.set(o.id, p);
  };

  const needsProblem = (o) => {
    for (const n of o.needs) {
      if (n.eligibleIds.length < n.quantity) return `no eligible ${n.type.toLowerCase()}${n.skill ? ` (${n.skill})` : ""} resource`;
    }
    return null;
  };

  const materialReasons = (o, waited = false) => {
    if (!o.materialNote || !["short", "at_risk", "expected"].includes(o.materialStatus)) return [];
    if (prof.material === "WARN") return [o.materialNote];
    // WAIT can only wait for a date: with none (short, or undated supply) the operation is placed, and the planner is told.
    if (prof.material === "WAIT" && !waited) return [`${o.materialNote}; placed without waiting (no date to wait for)`];
    return [];
  };
  const successorStart = (o) => {
    if (prof.allowOverlap) return null;
    let s = null;
    for (const x of byWo.get(o.workOrderId)) if (x.sequence > o.sequence && !movableIds.has(x.id) && startsByOp.has(x.id)) s = s == null ? { t: startsByOp.get(x.id), code: x.code } : s.t <= startsByOp.get(x.id) ? s : { t: startsByOp.get(x.id), code: x.code };
    return s;
  };

  // Forward: the earliest time all needs are met.
  function placeForward(o, extraReasons = []) {
    const cal = calendarOf(problem, o.nodeId);
    const reasons = [...extraReasons];
    if (o.nodeId == null) reasons.push("no work centre: scheduled round the clock");
    const bad = needsProblem(o);
    if (bad) return { ok: false, reason: bad };
    let earliest = Math.max(now, predecessorEnd(o));
    let materialWait = false;
    if (prof.material === "WAIT" && o.materialReadyAt && Date.parse(o.materialReadyAt) > earliest) { earliest = Date.parse(o.materialReadyAt); materialWait = true; }
    const candidates = new Set([earliest]);
    for (const n of o.needs) for (const id of n.eligibleIds) for (const i of busy.get(id) || []) if (i.end > earliest) candidates.add(i.end);
    for (const t of [...candidates].sort((a, b) => a - b)) {
      if (t >= horizonEnd) break;
      const s = alignStart(t, cal);
      if (s == null || s >= horizonEnd) break;
      const e = endOf(s, o.plannedMinutes, cal);
      if (e == null) break;
      const { ids } = tryAssign(o, s, e);
      if (!ids) continue;
      let end = e;
      const co = changeoverFor(o, ids, s);
      if (co > 0) {
        end = endOf(s, o.plannedMinutes + co, cal);
        if (end == null) break;
        if (!ids.every((id) => isFree(id, s, end))) continue; // the changeover pushes it into the next booking: try a later start
        reasons.push(`includes a changeover of ${co} minutes to setup group ${o.setupGroup}`);
      }
      if (roomLimit(o, ids, end) != null) continue; // no room before the operation booked after it for the changeover into that one: try a later start
      const next = successorStart(o);
      if (next && end > next.t) return { ok: false, reason: `it would end after the already scheduled ${next.code} starts` };
      if (materialWait) reasons.push(`waited for material until ${o.materialReadyAt.slice(0, 10)}${o.materialNote ? ` (${o.materialNote})` : ""}`);
      if (t > earliest) {
        for (const id of ids) {
          const hit = (busy.get(id) || []).find((i) => i.end === t);
          if (hit) { const r = resourceById.get(id); reasons.push(`waited for ${r.type} ${r.code} until ${hhmm(t)}`); break; }
        }
      }
      reasons.push(...materialReasons(o, materialWait));
      return { ok: true, s, e: end, ids, reasons, changeover: co };
    }
    return { ok: false, reason: "no capacity inside the horizon" };
  }

  const lockedBehindAny = (x) => lockedBehind(x);
  // Backward: the work order as a whole, from its due date; returns the placements to commit or null when it cannot be done.
  function planBackward(list) {
    const due = list[0].dueDate ? Date.parse(list[0].dueDate) : null;
    if (due == null) return { fail: "no due date" };
    if (due > horizonEnd) return { fail: "the due date is beyond the horizon" };
    if (list.some((x) => lockedBehindAny(x))) return { fail: "an earlier operation of this work order is locked and not scheduled" };
    const plan = [];
    let limit = due;
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const o = list[i];
      const cal = calendarOf(problem, o.nodeId);
      const bad = needsProblem(o);
      if (bad) return { fail: bad };
      const after = list.slice(i + 1).find((x) => !x.frozen && plan.find((p) => p.o.id === x.id)) || null;
      let end = prof.allowOverlap ? due : after ? plan.find((p) => p.o.id === after.id).s : (list.slice(i + 1).map((x) => startsByOp.get(x.id)).filter((v) => v != null)[0] ?? due);
      end = Math.min(end, limit);
      const floor = Math.max(now, predecessorEnd(o), prof.material === "WAIT" && o.materialReadyAt ? Date.parse(o.materialReadyAt) : 0);
      let placed = null;
      for (let attempt = 0; attempt < 80 && !placed; attempt += 1) {
        const s = latestStart(end, o.plannedMinutes, cal);
        if (s == null || s < floor) return { fail: "the due date cannot be met going backward from it" };
        const e = endOf(s, o.plannedMinutes, cal);
        const { ids, conflicts } = tryAssign(o, s, e);
        if (ids) {
          let co = changeoverFor(o, ids, s);
          if (co === 0) placed = { o, s, e, ids, co: 0 };
          else {
            // leave room for the changeover before the operation; the changeover depends on where it starts and on which machines, so settle it in a few rounds
            for (let round = 0; round < 3 && !placed; round += 1) {
              const s2 = latestStart(end, o.plannedMinutes + co, cal);
              if (s2 == null || s2 < floor) return { fail: "the due date cannot be met going backward from it" };
              const e2 = endOf(s2, o.plannedMinutes + co, cal);
              const again = tryAssign(o, s2, e2);
              if (!again.ids) {
                if (again.conflicts.length) { end = Math.min(end, Math.max(...again.conflicts.map((c) => c.start).filter((v) => v < e2))); break; }
                return { fail: "the due date cannot be met going backward from it" };
              }
              const settled = changeoverFor(o, again.ids, s2);
              if (settled === co || round === 2) placed = { o, s: s2, e: e2, ids: again.ids, co: settled === co ? co : Math.min(co, settled) };
              else co = settled;
            }
          }
        } else if (conflicts.length) end = Math.min(end, Math.max(...conflicts.map((c) => c.start).filter((v) => v < e)));
        else return { fail: "the due date cannot be met going backward from it" };
        if (placed) { const limit = roomLimit(o, placed.ids, placed.e); if (limit != null) { end = Math.min(end, limit); placed = null; } } // leave room before the operation booked after it
      }
      if (!placed) return { fail: "the due date cannot be met going backward from it" };
      plan.push(placed);
    }
    return { plan: plan.reverse() };
  }

  const woKey = (list) => {
    const heads = list.filter((o) => movableIds.has(o.id) && !endsByOp.has(o.id));
    const head = heads[0];
    const remaining = heads.reduce((t, o) => t + Math.max(o.plannedMinutes, 1), 0);
    return { head, remaining };
  };
  const dueMs = (o) => (o.dueDate ? Date.parse(o.dueDate) : Infinity);
  const seqIndex = new Map((prof.sequence || []).map((wo, i) => [wo, i]));
  const compare = (a, b) => {
    const ka = woKey(a); const kb = woKey(b);
    const A = ka.head; const B = kb.head;
    let c = 0;
    switch (prof.rule) {
      case "PRIORITY": c = A.priority - B.priority || dueMs(A) - dueMs(B); break;
      case "CRITICAL_RATIO": {
        const ra = A.dueDate ? (dueMs(A) - now) / (ka.remaining * MIN) : Infinity;
        const rb = B.dueDate ? (dueMs(B) - now) / (kb.remaining * MIN) : Infinity;
        c = ra === rb ? 0 : ra < rb ? -1 : 1; break;
      }
      case "SEQUENCE": c = (seqIndex.get(A.workOrderNumber) ?? 1e9) - (seqIndex.get(B.workOrderNumber) ?? 1e9); break; // an explicit dispatch order (the optimiser)
      case "SPT": c = A.plannedMinutes - B.plannedMinutes; break;
      case "LPT": c = B.plannedMinutes - A.plannedMinutes; break;
      case "FIFO": c = (A.releaseAt ? Date.parse(A.releaseAt) : now) - (B.releaseAt ? Date.parse(B.releaseAt) : now); break;
      default: c = dueMs(A) === dueMs(B) ? A.priority - B.priority : dueMs(A) < dueMs(B) ? -1 : 1;
    }
    return c || A.workOrderNumber.localeCompare(B.workOrderNumber) || A.sequence - B.sequence;
  };

  const failOp = (o, reason) => unplaced.push({ operationId: o.id, workOrder: o.workOrderNumber, operation: o.code, reason });
  const failRest = (list, from) => { for (const o of list) if (o.sequence > from.sequence && movableIds.has(o.id) && !endsByOp.has(o.id) && !unplaced.some((u) => u.operationId === o.id)) failOp(o, "an earlier operation of this work order could not be placed"); };

  const woLists = [...byWo.values()].filter((l) => l.some((o) => movableIds.has(o.id)));
  const pending = new Set(woLists);
  const backward = prof.direction === "BACKWARD" || prof.direction === "BACKWARD_THEN_FORWARD";

  if (backward) {
    // Whole work orders, most urgent first by the rule's head operation.
    while (pending.size) {
      const lists = [...pending];
      lists.sort(compare);
      const list = lists[0];
      pending.delete(list);
      const mine = list.filter((o) => movableIds.has(o.id) && !endsByOp.has(o.id));
      const result = planBackward(list);
      if (result.plan) {
        for (const p of result.plan) if (movableIds.has(p.o.id)) commit(p.o, p.s, p.e, p.ids, [`placed backward from the due date ${list[0].dueDate.slice(0, 10)}`, ...(p.co > 0 ? [`includes a changeover of ${p.co} minutes to setup group ${p.o.setupGroup}`] : []), ...materialReasons(p.o, prof.material === "WAIT" && Boolean(p.o.materialReadyAt))], p.co || 0);
      } else {
        // Backward could not be done (due date passed or beyond the horizon, no room, ...): the work order is pulled forward and placed as early as it can go.
        const why = result.fail === "no due date" ? "no due date: placed forward" : prof.direction === "BACKWARD" ? `${result.fail}: pulled forward and placed as early as possible` : `backward plan was not possible (${result.fail}); placed forward`;
        for (const o of mine) {
          if (blockedBy(o)) { failOp(o, blockReason(o)); continue; }
          const r = placeForward(o, [why]);
          if (r.ok) commit(o, r.s, r.e, r.ids, r.reasons, r.changeover || 0); else { failOp(o, r.reason); failRest(list, o); break; }
        }
      }
    }
  } else {
    while (pending.size) {
      const lists = [...pending].filter((l) => woKey(l).head);
      if (!lists.length) break;
      lists.sort(compare);
      const list = lists[0];
      const o = woKey(list).head;
      if (blockedBy(o)) { failOp(o, blockReason(o)); endsByOp.set(o.id, Infinity); continue; }
      const r = placeForward(o);
      if (r.ok) commit(o, r.s, r.e, r.ids, r.reasons, r.changeover || 0);
      else { failOp(o, r.reason); endsByOp.set(o.id, Infinity); failRest(list, o); for (const x of list) if (x.sequence > o.sequence && movableIds.has(x.id)) endsByOp.set(x.id, Infinity); }
      if (!woKey(list).head) pending.delete(list);
    }
  }
  for (const [id, e] of [...endsByOp]) if (e === Infinity) endsByOp.delete(id);

  // Work orders: where they end against their due dates.
  const workOrders = [];
  let onTime = 0; let late = 0; let total = 0; let max = 0;
  for (const list of byWo.values()) {
    if (!list.some((o) => movableIds.has(o.id) || kept.includes(o.id))) continue;
    const ends = list.map((o) => endsByOp.get(o.id)).filter((e) => e != null);
    const complete = list.every((o) => o.status === "COMPLETED" || o.status === "SKIPPED" || endsByOp.has(o.id));
    const plannedEnd = complete && ends.length ? Math.max(...ends) : null;
    const due = list[0].dueDate ? Date.parse(list[0].dueDate) : null;
    const lateness = plannedEnd != null && due != null ? Math.max(0, Math.round((plannedEnd - due) / MIN)) : 0;
    if (plannedEnd != null && due != null) { if (lateness > 0) { late += 1; total += lateness; max = Math.max(max, lateness); } else onTime += 1; }
    workOrders.push({ number: list[0].workOrderNumber, plannedEnd: plannedEnd == null ? null : iso(plannedEnd), dueDate: list[0].dueDate, latenessMinutes: lateness });
  }

  // Utilisation: minutes this proposal books on a resource against its work centre's working time between now and the last placement.
  const last = placements.length ? Math.max(...placements.map((p) => Date.parse(p.end))) : now;
  const utilisation = [];
  for (const [rid, minutes] of [...load].sort((a, b) => a[0] - b[0])) {
    const r = resourceById.get(rid);
    const node = placements.find((p) => p.resourceIds.includes(rid));
    const cal = calendarOf(problem, ops.find((o) => o.id === node.operationId)?.nodeId ?? null);
    const capacity = cal.shifts.length ? windowsBetween(new Date(now), new Date(Math.max(last, now + MIN)), cal.shifts, cal.zone, cal.closed).reduce((t, w) => t + (w.end - w.start) / MIN, 0) : Math.max(1, (last - now) / MIN);
    utilisation.push({ resource: r.code, percent: capacity > 0 ? Math.min(100, Math.round((minutes / capacity) * 1000) / 10) : 0 });
  }
  const moved = placements.filter((p) => { const o = ops.find((x) => x.id === p.operationId); return o.plannedStart != null && (o.plannedStart !== p.start || o.plannedEnd !== p.end); }).length;
  return { placements, unplaced, kept, workOrders, kpis: { changeoverMinutes: changeoverTotal, ordersOnTime: onTime, ordersLate: late, totalLatenessMinutes: total, maxLatenessMinutes: max, moved, utilisation } };
}
