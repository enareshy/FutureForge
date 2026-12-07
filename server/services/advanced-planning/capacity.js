// The capacity view: for each work centre and time bucket, the machine minutes available (shift calendar working time times the active machines, less maintenance and
// unavailable bookings) against the load: operations of released work orders already scheduled in the bucket, those not yet scheduled (placed by their work order's due
// date), and the route minutes the demand still short would need (placed by the demand's due date). Buckets are UTC dates. Nothing here refuses: an overloaded or empty
// bucket is shown and flagged.
import { queryAllAsync } from "../../db-async.js";
import { HttpError } from "../../validation.js";
import { effectiveCalendar } from "../mes-core/calendar.js";
import { subtreeIds } from "../mes-core/factory.js";
import { windowsBetween } from "../mes-core/time.js";
import { runCoverage } from "./coverage-data.js";
import { getSettings } from "./settings.js";

const bad = (message) => new HttpError(422, message);
const DAY = 86400000;
import { validDate } from "./dates.js";
const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
const ms = (date) => Date.parse(`${date}T00:00:00Z`);

function bucketsFor(from, to, bucket) {
  const out = [];
  let start = ms(from);
  if (bucket === "week") start -= ((new Date(start).getUTCDay() + 6) % 7) * DAY; // back to Monday
  const end = ms(to);
  const step = bucket === "week" ? 7 * DAY : DAY;
  for (let t = start; t < end; t += step) out.push({ start: iso(t), end: iso(t + step), label: bucket === "week" ? `Week of ${iso(t)}` : iso(t) });
  return out;
}

const indexOf = (buckets, date) => {
  const d = String(date).slice(0, 10);
  if (d < buckets[0].start) return 0;
  return buckets.findIndex((b) => b.start <= d && d < b.end);
};

export async function capacityView(db, tenantId, { from, to, bucket, nodeId, includeDemand = true } = {}) {
  const tenant = Number(tenantId);
  const settings = await getSettings(db, tenant);
  const kind = bucket ?? settings.bucket;
  if (!["day", "week"].includes(kind)) throw bad("bucket must be day or week");
  const start = from ?? new Date().toISOString().slice(0, 10);
  if (!validDate(start)) throw bad("from must be a date like 2027-03-15");
  const end = to ?? iso(ms(start) + settings.horizon_days * DAY);
  if (!validDate(end)) throw bad("to must be a date like 2027-06-15");
  if (ms(end) <= ms(start)) throw bad("to must be after from");
  if (ms(end) - ms(start) > 400 * DAY) throw bad("The range may be at most 400 days");
  if (nodeId != null && !Number.isInteger(Number(nodeId))) throw bad("node_id must be a number");
  const buckets = bucketsFor(start, end, kind);
  const rangeFrom = new Date(ms(buckets[0].start));
  const rangeTo = new Date(ms(buckets.at(-1).end));

  const machines = await queryAllAsync(db, "SELECT id, node_id FROM mes_resources WHERE tenant_id = ? AND resource_type = 'MACHINE' AND status = 'ACTIVE' AND node_id IS NOT NULL", [tenant]);
  const ops = await queryAllAsync(db, `SELECT o.node_id, o.planned_minutes, o.planned_start, w.due_date FROM mes_work_order_operations o JOIN mes_work_orders w ON w.id = o.work_order_id WHERE o.tenant_id = ? AND w.status IN ('RELEASED', 'IN_PROGRESS') AND o.status = 'PENDING' AND o.node_id IS NOT NULL`, [tenant]);
  const nodeIds = new Set([...machines.map((m) => Number(m.node_id)), ...ops.map((o) => Number(o.node_id))]);
  if (nodeId != null) { const sub = new Set(await subtreeIds(db, tenant, Number(nodeId))); for (const n of [...nodeIds]) if (!sub.has(n)) nodeIds.delete(n); }
  const nodes = nodeIds.size ? await queryAllAsync(db, `SELECT id, code, name FROM mes_factory_nodes WHERE tenant_id = ? AND id IN (${[...nodeIds].map(() => "?").join(",")}) ORDER BY code`, [tenant, ...nodeIds]) : [];
  const blocks = await queryAllAsync(db, "SELECT resource_id, start_at, end_at FROM mes_resource_bookings WHERE tenant_id = ? AND kind IN ('MAINTENANCE', 'UNAVAILABLE') AND start_at < ? AND end_at > ?", [tenant, `${buckets.at(-1).end} 00:00:00`, `${buckets[0].start} 00:00:00`]);

  // Route minutes for the demand still short, by work centre and bucket of the due date.
  const result = includeDemand === false ? { lines: [] } : await runCoverage(db, tenant, {});
  const demandMinutes = new Map();
  const short = result.lines.filter((l) => l.status === "SHORT" && l.shortfall > 0);
  if (short.length) {
    // Only the make items that are short, and their routes, in three reads.
    const shortItems = [...new Set(short.map((l) => String(l.item).toLowerCase()))];
    const params = await queryAllAsync(db, `SELECT i.item_number, upper(p.make_plan_code) AS code FROM ap_item_params p JOIN pdm_items i ON i.id = p.item_id WHERE p.tenant_id = ? AND p.supply = 'MAKE' AND p.make_plan_code <> '' AND lower(i.item_number) IN (${shortItems.map(() => "?").join(",")})`, [tenant, ...shortItems]);
    const codes = [...new Set(params.map((p) => p.code))];
    const plans = codes.length ? await queryAllAsync(db, `SELECT DISTINCT ON (upper(code)) id, upper(code) AS code FROM mes_process_plans WHERE tenant_id = ? AND upper(code) IN (${codes.map(() => "?").join(",")}) AND status = 'RELEASED' ORDER BY upper(code), revision DESC`, [tenant, ...codes]) : [];
    const ops = plans.length ? await queryAllAsync(db, `SELECT plan_id, node_id, setup_minutes, run_minutes_per_unit FROM mes_operations WHERE plan_id IN (${plans.map(() => "?").join(",")}) AND node_id IS NOT NULL`, plans.map((p) => p.id)) : [];
    const planOf = new Map(plans.map((p) => [p.code, Number(p.id)]));
    const route = new Map(params.map((p) => [p.item_number, ops.filter((o) => Number(o.plan_id) === planOf.get(p.code))]));
    for (const l of short) for (const r of route.get(l.item) || []) {
      const i = indexOf(buckets, l.due_date);
      if (i < 0) continue;
      const key = `${r.node_id}:${i}`;
      demandMinutes.set(key, (demandMinutes.get(key) || 0) + Number(r.setup_minutes) + Number(r.run_minutes_per_unit) * l.shortfall);
    }
  }

  // Bucket the operations once, rather than scanning all of them for every centre and bucket.
  const scheduledBy = new Map();
  const unscheduledBy = new Map();
  for (const o of ops) {
    const placed = o.planned_start ? [scheduledBy, o.planned_start] : o.due_date ? [unscheduledBy, o.due_date] : null;
    if (!placed) continue;
    const i = indexOf(buckets, placed[1]);
    if (i < 0) continue;
    const key = `${Number(o.node_id)}:${i}`;
    placed[0].set(key, (placed[0].get(key) || 0) + Number(o.planned_minutes));
  }

  // A machine belongs to the deepest listed work centre above it (a line and a cell on it are both listed, the cell's machine counts once).
  const subtrees = new Map();
  for (const node of nodes) subtrees.set(Number(node.id), new Set(await subtreeIds(db, tenant, node.id)));
  const owner = new Map();
  for (const m of machines) {
    let best = null;
    for (const [nodeId, set] of subtrees) if (set.has(Number(m.node_id)) && (best == null || set.size < subtrees.get(best).size)) best = nodeId;
    if (best != null) owner.set(Number(m.id), best);
  }
  const centres = [];
  for (const node of nodes) {
    const mine = machines.filter((m) => owner.get(Number(m.id)) === Number(node.id)).map((m) => Number(m.id));
    const cal = await effectiveCalendar(db, tenant, node.id);
    const always = cal.shifts.length === 0;
    const down = blocks.filter((b) => mine.includes(Number(b.resource_id))).map((b) => [Date.parse(`${b.start_at.replace(" ", "T")}Z`), Date.parse(`${b.end_at.replace(" ", "T")}Z`)]);
    const cells = buckets.map((b, i) => {
      const bs = new Date(ms(b.start)); const be = new Date(ms(b.end));
      const windows = always ? [{ start: bs, end: be }] : windowsBetween(bs, be, cal.shifts, cal.zone, cal.closed);
      const working = windows.reduce((t, w) => t + (w.end - w.start) / 60000, 0);
      let blocked = 0;
      for (const w of windows) for (const [s, e] of down) blocked += Math.max(0, Math.min(w.end.getTime(), e) - Math.max(w.start.getTime(), s)) / 60000;
      const available = Math.max(0, working * mine.length - blocked);
      const scheduled = scheduledBy.get(`${Number(node.id)}:${i}`) || 0;
      const unscheduled = unscheduledBy.get(`${Number(node.id)}:${i}`) || 0;
      const demand = Math.round((demandMinutes.get(`${node.id}:${i}`) || 0) * 100) / 100;
      const load = Math.round((scheduled + unscheduled + demand) * 100) / 100;
      const notes = [];
      if (!mine.length) notes.push("no machines");
      if (!working) notes.push("no working time");
      return { available_minutes: Math.round(available * 100) / 100, load_minutes: load, scheduled_minutes: scheduled, unscheduled_minutes: unscheduled, demand_minutes: demand, utilisation_percent: available > 0 ? Math.round((load / available) * 1000) / 10 : null, overloaded: load > available + 1e-9, notes };
    });
    centres.push({ node_id: Number(node.id), code: node.code, name: node.name, machines: mine.length, buckets: cells });
  }
  return { bucket: kind, from: buckets[0].start, to: buckets.at(-1).end, buckets, centres };
}
