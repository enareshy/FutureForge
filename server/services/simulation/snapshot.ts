// The snapshot the simulator is given: what the factory holds today, read-only, then the what-if changes applied to the copy. Nothing in this file writes.
//   layout     D8: machines and fixtures with absolute places; walking distances come from the D9 walking floor (geometry.ts)
//   calendars  the shift calendars of the work centres, as windows in minutes from the start of the run
//   people     operators with their skills and shifts; a forklift driver per role "forklift"
//   orders     released and in-progress work orders, their open operations (set-up and run times from the process plan), due dates
//   material   the date each order's missing material is due (open purchase schedules of the items on its open material requests)
//   history    breakdown rate and repair time from the machine's fault events, scrap rate from its counts, with defaults from the settings
import { queryAllAsync, queryOneAsync } from "../../db-async.js";
import { resolveConfigAsync } from "../config.js";
import { effectiveCalendar } from "../mes-core/calendar.js";
import { windowsBetween } from "../mes-core/time.js";
import { HttpError } from "../../validation.js";
import { buildPlan, distancesBetween, itemsOf, stationPoint, type Item } from "./geometry.ts";
import { draftPlan, publishedPlan } from "../mes-core/layouts.ts";
import { apply, check, describe, type Change } from "./scenario.ts";

type Db = any;
type Any = any;
const DAY = 1440;
const MIN_MS = 60_000;
const num = (x: unknown) => Number(x ?? 0);
const parse = (v: unknown, fallback: any) => { if (v == null) return fallback; if (typeof v !== "string") return v; try { return JSON.parse(v); } catch { return fallback; } };
const stamp = (v: unknown) => (v ? new Date(`${String(v).replace(" ", "T")}${/Z|[+-]\d\d:?\d\d$/.test(String(v)) ? "" : "Z"}`) : null);
const bad = (m: string) => new HttpError(400, m);

async function setting(db: Db, tenant: number, key: string, fallback: number) {
  try { const v = Number((await resolveConfigAsync(db, key, { tenantId: tenant })).value); return Number.isFinite(v) ? v : fallback; } catch { return fallback; }
}

const mergeWindows = (w: number[][]) => {
  const out: number[][] = [];
  for (const [s, e] of [...w].sort((a, b) => a[0] - b[0])) { if (out.length && s <= out[out.length - 1][1]) out[out.length - 1][1] = Math.max(out[out.length - 1][1], e); else out.push([s, e]); }
  return out;
};

/** The shift calendar of a node as windows (minutes from `start`) and the break inside each window (centred, as long as the shift's break). */
function windowsOf(cal: Any, start: Date, end: Date, shifts = cal.shifts) {
  const windows: number[][] = [], breaks: number[][] = [];
  const list = shifts.length ? windowsBetween(start, end, shifts, cal.zone, cal.closed) : [{ start, end, shift: "" }];
  for (const w of list) {
    const s = (w.start.getTime() - start.getTime()) / MIN_MS, e = (w.end.getTime() - start.getTime()) / MIN_MS;
    windows.push([s, e]);
    const brk = num(shifts.find((x: Any) => x.code === w.shift)?.break_minutes);
    if (brk > 0 && e - s > brk * 2) { const mid = (s + e) / 2; breaks.push([mid - brk / 2, mid + brk / 2]); }
  }
  return { windows, breaks };
}

/** `runId` (D18): plan with this planning run's orders instead of the committed plan's (a plan preview's run, to play a move forward). */
export async function buildScenario(db: Db, tenantId: number, input: { days: number; seed: number; name?: string; changes?: Change[]; start?: Date; layout?: "published" | "draft"; runId?: number | null }) {
  const tenant = Number(tenantId);
  const maxDays = await setting(db, tenant, "simulation.max_days", 60);
  const days = Math.round(Number(input.days));
  if (!Number.isFinite(days) || days < 1 || days > maxDays) throw bad(`Simulate between 1 and ${maxDays} days`);
  const now = new Date();
  const start = input.start ?? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const end = new Date(start.getTime() + (days + 1) * DAY * MIN_MS);
  const warnings: string[] = [];
  const notes0: string[] = [];

  // ── the plant
  const nodeRows = await queryAllAsync(db, "SELECT id, parent_id, node_type, code, name, status, sort_order, metadata_json FROM mes_factory_nodes WHERE tenant_id = ? AND status <> 'RETIRED' ORDER BY sort_order, code", [tenant]);
  const nodes = new Map<number, Any>(nodeRows.map((n: Any) => [num(n.id), { id: num(n.id), parent_id: n.parent_id == null ? null : num(n.parent_id), node_type: n.node_type, code: n.code, name: n.name, status: n.status, metadata: { layout: parse(n.metadata_json, {}).layout }, children: [] as Any[] }]));
  const roots: Any[] = [];
  for (const n of nodes.values()) (n.parent_id != null && nodes.has(n.parent_id) ? nodes.get(n.parent_id).children : roots).push(n);
  if (!roots.length) throw bad("There is no factory yet: build the plant first");
  const resRows = await queryAllAsync(db, "SELECT id, code, name, resource_type, status, node_id, skills_json, metadata_json FROM mes_resources WHERE tenant_id = ? AND status <> 'RETIRED' ORDER BY code", [tenant]);
  const resources = resRows.map((r: Any) => { const meta = parse(r.metadata_json, {}); return { id: num(r.id), code: r.code, name: r.name, resource_type: r.resource_type, status: r.status, node_id: r.node_id == null ? null : num(r.node_id), skills: parse(r.skills_json, []), role: meta.role, metadata: { layout: meta.layout } }; });
  const root = roots[0];
  // the layout: the site's draft when asked for (a layout tried before it is published), else its published one (D8); with neither, the places saved on the
  // factory records, laid out automatically where there are none
  const which = input.layout === "draft" ? "draft" : "published";
  const published = which === "draft" ? await draftPlan(db, tenant, num(root.id)) : await publishedPlan(db, tenant, num(root.id));
  if (which === "draft" && !published) throw bad("There is no draft layout to simulate: open the factory in Edit first, change it, and save the draft");
  if (published?.unlinked.length) throw bad(`${published.unlinked.length === 1 ? "Machine" : "Machines"} ${published.unlinked.slice(0, 5).join(", ")} on the ${which} layout ${published.unlinked.length === 1 ? "is" : "are"} not linked to a work centre, so no work can reach ${published.unlinked.length === 1 ? "it" : "them"}. Link ${published.unlinked.length === 1 ? "it" : "them"} in Edit first.`);
  const boxes = published ? [] : buildPlan(root, resources.filter((r: Any) => r.resource_type !== "OPERATOR"));
  const bounds = published ? published.bounds : { x: boxes[0].x, y: boxes[0].y, w: boxes[0].w, d: boxes[0].d };
  const items: Item[] = published
    ? published.items.map((i: Any) => ({ key: i.key, code: i.code, name: i.name, id: i.id, kind: i.kind, model: i.model, zone: i.zone, x: i.x, y: i.y, z: 0, w: i.w, d: i.d, h: i.h, r: i.r, nodeId: i.nodeId, solid: i.solid }))
    : itemsOf(boxes);
  if (published) notes0.push(`The ${which} layout (version ${published.version}) is simulated.`);
  if (published?.unplaced.length) warnings.push(`${published.unplaced.length === 1 ? "Machine" : "Machines"} ${published.unplaced.slice(0, 5).join(", ")} ${published.unplaced.length === 1 ? "is" : "are"} not on the published layout; ${published.unplaced.length === 1 ? "it stands" : "they stand"} at the first place of the work centre, or at goods in.`);
  const machineRows = resources.filter((r: Any) => r.resource_type === "MACHINE");
  const down = machineRows.filter((r: Any) => r.status !== "ACTIVE");
  if (down.length) warnings.push(`${down.length} machine${down.length === 1 ? " is" : "s are"} out of service or in maintenance and ${down.length === 1 ? "is" : "are"} left out: ${down.slice(0, 5).map((r: Any) => r.code).join(", ")}.`);
  const active = machineRows.filter((r: Any) => r.status === "ACTIVE");
  const unlinked = active.filter((r: Any) => r.node_id == null);
  if (unlinked.length) throw bad(`${unlinked.length === 1 ? "Machine" : "Machines"} ${unlinked.slice(0, 5).map((r: Any) => r.code).join(", ")} ${unlinked.length === 1 ? "is" : "are"} not linked to a work centre, so no work can reach ${unlinked.length === 1 ? "it" : "them"}. Put ${unlinked.length === 1 ? "it" : "them"} in a work centre first.`);

  // ── orders and their operations
  const woRows = await queryAllAsync(db, `SELECT w.id, w.number, w.quantity, w.priority, w.due_date, p.code AS plan_code FROM mes_work_orders w JOIN mes_process_plans p ON p.id = w.plan_id WHERE w.tenant_id = ? AND w.status IN ('RELEASED', 'IN_PROGRESS') ORDER BY w.due_date, w.number LIMIT 3000`, [tenant]);
  const opRows = woRows.length ? await queryAllAsync(db, `SELECT o.work_order_id, o.sequence, o.code, o.node_id, o.planned_minutes, po.setup_minutes, po.run_minutes_per_unit FROM mes_work_order_operations o JOIN mes_operations po ON po.id = o.plan_operation_id WHERE o.tenant_id = ? AND o.work_order_id IN (${woRows.map(() => "?").join(",")}) AND o.status IN ('PENDING', 'IN_PROGRESS') ORDER BY o.work_order_id, o.sequence`, [tenant, ...woRows.map((w: Any) => num(w.id))]) : [];
  const opsBy = new Map<number, Any[]>();
  for (const o of opRows) { const k = num(o.work_order_id); if (!opsBy.has(k)) opsBy.set(k, []); opsBy.get(k)!.push(o); }
  const opNodes = new Set<number>(opRows.filter((o: Any) => o.node_id != null).map((o: Any) => num(o.node_id)));

  // a machine's work centre: the nearest node above it that operations are planned at, else the node it stands at
  const wcNodeOf = (nodeId: number) => { for (let n = nodes.get(nodeId); n; n = n.parent_id != null ? nodes.get(n.parent_id) : undefined) if (opNodes.has(n.id)) return n; return nodes.get(nodeId); };
  const model: Any = { items, bounds, days, wcs: new Map<string, Any>(), machines: [] as Any[], operators: [] as Any[], orders: [] as Any[], forklifts: [] as Any[] };

  // ── calendars
  const wcCal = new Map<string, Any>();
  const wcSetup = async (node: Any) => {
    if (model.wcs.has(node.code)) return;
    const cal = await effectiveCalendar(db, tenant, node.id);
    const { windows, breaks } = windowsOf(cal, start, end);
    wcCal.set(node.code, cal);
    model.wcs.set(node.code, { code: node.code, name: node.name, nodeId: node.id, windows: mergeWindows(windows), breaks });
  };

  // ── history: breakdowns and scrap
  const historyDays = await setting(db, tenant, "simulation.history_days", 90);
  const since = new Date(now.getTime() - historyDays * DAY * MIN_MS).toISOString();
  const events = await queryAllAsync(db, "SELECT resource_id, kind, at, state, good, bad FROM mes_machine_events WHERE tenant_id = ? AND at >= ? ORDER BY resource_id, at, id", [tenant, since]);
  const hist = new Map<number, { faults: number; repairMin: number; good: number; bad: number }>();
  const lastOf = new Map<number, { state: string; at: Date }>();
  for (const e of events) {
    const id = num(e.resource_id);
    const h = hist.get(id) ?? { faults: 0, repairMin: 0, good: 0, bad: 0 };
    hist.set(id, h);
    if (e.kind === "COUNT") { h.good += num(e.good); h.bad += num(e.bad); continue; }
    const at = stamp(e.at)!;
    const prev = lastOf.get(id);
    if (e.state === "FAULT" && prev?.state !== "FAULT") h.faults += 1;
    if (prev?.state === "FAULT" && e.state !== "FAULT" && e.state) h.repairMin += (at.getTime() - prev.at.getTime()) / MIN_MS;
    if (e.state) lastOf.set(id, { state: e.state, at });
  }
  const dMtbf = (await setting(db, tenant, "simulation.default_mtbf_hours", 80)) * 60;
  const dMttr = (await setting(db, tenant, "simulation.default_mttr_hours", 1.5)) * 60;
  const dScrap = (await setting(db, tenant, "simulation.default_scrap_percent", 1)) / 100;
  const historyMinutes = DAY * historyDays * (5 / 7) * (8 / 24); // an ordinary working week, when a calendar says nothing better

  for (const r of active) {
    const node = wcNodeOf(r.node_id);
    await wcSetup(node);
    const h = hist.get(r.id);
    const repaired = h && h.faults > 0 ? h.repairMin / h.faults : 0;
    const counted = h ? h.good + h.bad : 0;
    model.machines.push({
      code: r.code, wc: node.code, nodeId: r.node_id,
      mtbf_min: h && h.faults >= 2 ? Math.max(60, Math.round(historyMinutes / h.faults)) : dMtbf,
      mttr_min: repaired > 0 ? Math.round(repaired) : dMttr,
      scrap_rate: counted >= 50 ? Math.round((h!.bad / counted) * 10000) / 10000 : dScrap,
      speed: 1, buffer: 4,
    });
  }
  // a machine or station drawn on the layout with no record of its own yet (added on a draft) works for its work centre like the others
  let added = 0;
  for (const it of items) {
    if (it.kind !== "machine" || it.id != null || it.nodeId == null || model.machines.some((m: Any) => m.code === it.code)) continue;
    const node = nodes.get(num(it.nodeId));
    if (!node) continue;
    const wc = wcNodeOf(node.id);
    await wcSetup(wc);
    model.machines.push({ code: it.code, wc: wc.code, nodeId: node.id, mtbf_min: dMtbf, mttr_min: dMttr, scrap_rate: dScrap, speed: 1, buffer: 4 });
    added += 1;
  }
  if (added) notes0.push(`${added} machine${added === 1 ? "" : "s"} drawn on the layout without a machine record yet ${added === 1 ? "works" : "work"} like the others of ${added === 1 ? "its" : "their"} work centre (default breakdowns and scrap).`);

  // ── orders
  const wcCodeOfOp = (nodeId: number) => wcNodeOf(nodeId)?.code;
  const orderNumbers = new Set<string>();
  for (const w of woRows) {
    const route = (opsBy.get(num(w.id)) ?? []).map((o: Any) => {
      const code = o.node_id == null ? undefined : wcCodeOfOp(num(o.node_id));
      const qty = num(w.quantity);
      const setup = num(o.setup_minutes);
      const run = num(o.planned_minutes) > setup ? (num(o.planned_minutes) - setup) / Math.max(qty, 1e-9) : num(o.run_minutes_per_unit);
      return { code: o.code, wc: code, setup_min: setup, run_min_per_unit: Math.round(run * 10000) / 10000 };
    });
    if (!route.length || route.some((s: Any) => !s.wc || !model.machines.some((m: Any) => m.wc === s.wc))) {
      warnings.push(`Order ${w.number} is left out: ${!route.length ? "it has no open operations" : "an operation has no work centre with a machine"}.`);
      continue;
    }
    const due = w.due_date ? (new Date(`${String(w.due_date).slice(0, 10)}T23:59:00Z`).getTime() - start.getTime()) / MIN_MS : days * DAY;
    orderNumbers.add(w.number);
    model.orders.push({ number: w.number, item: w.plan_code, qty: num(w.quantity), due_min: Math.round(due), release_min: 0, priority: num(w.priority) || 3, batch_size: num(w.quantity), material_min: 0, pallets: Math.max(1, Math.ceil(num(w.quantity) / 200)), route, _id: num(w.id) });
  }
  // planned orders: what the committed plan (D4) means to make and the floor has not got yet: orders still planned, and orders the commit turned into
  // work orders that are still drafts. Each starts on its planned start date and is routed by the released revision of its process plan.
  const committed = input.runId ? { run_id: Number(input.runId) } : await queryOneAsync(db, "SELECT run_id FROM plan_previews WHERE tenant_id = ? AND status = 'Committed' AND run_id IS NOT NULL ORDER BY id DESC LIMIT 1", [tenant]);
  if (committed) {
    const planned = await queryAllAsync(db, `SELECT COALESCE(w.number, p.number) AS number, p.quantity, p.start_date, COALESCE(w.due_date, p.due_date) AS due_date, p.priority, p.plan_code FROM ap_planned_orders p
      LEFT JOIN mes_work_orders w ON w.tenant_id = p.tenant_id AND w.number = p.released_ref
      WHERE p.tenant_id = ? AND p.run_id = ? AND p.kind = 'MAKE' AND p.plan_code <> '' AND (p.status IN ('PROPOSED', 'FIRM') OR (p.status = 'RELEASED' AND w.status = 'DRAFT'))
      ORDER BY due_date, number LIMIT 2000`, [tenant, num(committed.run_id)]);
    const routes = new Map<string, Any[]>();
    let skipped = 0;
    for (const p of planned) {
      if (!routes.has(p.plan_code)) {
        routes.set(p.plan_code, await queryAllAsync(db, `SELECT o.sequence, o.code, o.node_id, o.setup_minutes, o.run_minutes_per_unit FROM mes_operations o JOIN mes_process_plans pp ON pp.id = o.plan_id
          WHERE pp.tenant_id = ? AND pp.code = ? AND pp.status = 'RELEASED' ORDER BY pp.revision DESC, o.sequence`, [tenant, p.plan_code]).then((ops: Any[]) => ops.filter((o, i, all) => all.findIndex((x) => x.sequence === o.sequence) === i)));
      }
      const route = routes.get(p.plan_code)!.map((o: Any) => ({ code: o.code, wc: o.node_id == null ? undefined : wcCodeOfOp(num(o.node_id)), setup_min: num(o.setup_minutes), run_min_per_unit: num(o.run_minutes_per_unit) }));
      if (!route.length || route.some((r: Any) => !r.wc || !model.machines.some((m: Any) => m.wc === r.wc))) { skipped += 1; continue; }
      const at = (d: unknown, end = false) => (d ? (new Date(`${String(d).slice(0, 10)}T${end ? "23:59" : "06:00"}:00Z`).getTime() - start.getTime()) / MIN_MS : null);
      const release = Math.max(0, at(p.start_date) ?? 0);
      if (release >= days * DAY || orderNumbers.has(p.number)) continue; // starts after the simulated days, or is already on the floor
      orderNumbers.add(p.number);
      model.orders.push({ number: p.number, item: p.plan_code, qty: num(p.quantity), due_min: Math.round(at(p.due_date, true) ?? days * DAY), release_min: Math.round(release), priority: num(p.priority) || 3, batch_size: num(p.quantity), material_min: 0, pallets: Math.max(1, Math.ceil(num(p.quantity) / 200)), route, planned: true });
    }
    const n = model.orders.filter((o: Any) => o.planned).length;
    if (n) notes0.push(`${n} order${n === 1 ? "" : "s"} of the committed plan not yet released to the floor ${n === 1 ? "is" : "are"} simulated from ${n === 1 ? "its" : "their"} planned start, with the released work orders.`);
    if (skipped) warnings.push(`${skipped} planned order${skipped === 1 ? " is" : "s are"} left out: no released process plan, or an operation with no work centre that has a machine.`);
  }
  // material: an order waiting for items on an open request is held until the earliest open purchase schedule of its items
  if (model.orders.length) {
    const ids = model.orders.filter((o: Any) => o._id).map((o: Any) => o._id);
    const need = await queryAllAsync(db, `SELECT r.work_order_id, l.item_id FROM mes_material_requests r JOIN mes_material_request_lines l ON l.request_id = r.id WHERE r.tenant_id = ? AND r.status IN ('SUBMITTED', 'APPROVED') AND l.quantity_issued < l.quantity_requested AND r.work_order_id IN (${ids.map(() => "?").join(",")})`, [tenant, ...ids]);
    const supply = need.length ? await queryAllAsync(db, `SELECT ol.item_id, MIN(COALESCE(s.confirmed_date, s.due_date)) AS arrives FROM proc_order_schedules s JOIN proc_order_lines ol ON ol.id = s.order_line_id JOIN proc_orders o ON o.id = ol.order_id WHERE s.tenant_id = ? AND s.quantity > s.received_quantity AND o.status NOT IN ('CANCELLED', 'CLOSED', 'DRAFT', 'REJECTED') GROUP BY ol.item_id`, [tenant]) : [];
    const arrives = new Map<number, string>(supply.map((s: Any) => [num(s.item_id), String(s.arrives).slice(0, 10)]));
    const byId = new Map<number, Any>(model.orders.map((o: Any) => [o._id, o]));
    for (const n of need) {
      const o = byId.get(num(n.work_order_id));
      const when = arrives.get(num(n.item_id));
      if (!o) continue;
      if (when) o.material_min = Math.max(o.material_min, Math.max(1, Math.round((new Date(`${when}T08:00:00Z`).getTime() - start.getTime()) / MIN_MS)));
      else warnings.push(`Order ${o.number} waits for material that no purchase order covers; it is treated as in stock.`);
    }
  }
  for (const o of model.orders) delete o._id;

  // ── people
  const wcNodes = [...model.wcs.values()];
  const ancestors = (nodeId: number) => { const out = new Set<number>(); for (let n = nodes.get(nodeId); n; n = n.parent_id != null ? nodes.get(n.parent_id) : undefined) out.add(n.id); return out; };
  const unionOf = (codes: string[], key: "windows" | "breaks") => mergeWindows((codes.length ? codes : [...model.wcs.keys()]).flatMap((c) => model.wcs.get(c)?.[key] ?? []));
  model.unionWindows = (codes: string[]) => unionOf(codes, "windows");
  model.unionBreaks = (codes: string[]) => unionOf(codes, "breaks");
  model.shiftWindows = (code: string, shift: Any) => {
    const cal = wcCal.get(code);
    return mergeWindows(windowsOf(cal, start, end, [shift]).windows);
  };
  for (const r of resources.filter((x: Any) => x.resource_type === "OPERATOR" && x.status === "ACTIVE")) {
    if (r.role === "forklift") { model.forklifts.push({ code: r.code, speed_mps: await setting(db, tenant, "simulation.forklift_speed_mps", 1.5) }); continue; }
    if (r.role && r.role !== "operator") continue;
    const up = r.node_id != null ? ancestors(r.node_id) : new Set<number>();
    const typed = new Set<string>((Array.isArray(r.skills) ? r.skills : []).map((s: unknown) => String(s).toLowerCase()));
    let skills = wcNodes.filter((w: Any) => up.has(w.nodeId) || typed.has(String(w.code).toLowerCase()) || typed.has(String(w.name).toLowerCase())).map((w: Any) => w.code);
    if (skills.length === wcNodes.length) skills = [];
    model.operators.push({ code: r.code, skills, windows: unionOf(skills, "windows"), breaks: unionOf(skills, "breaks") });
  }
  if (!model.operators.length) warnings.push("There are no operators on the roster, so nothing can run. Add operators first, or add one in this scenario.");
  if (!model.forklifts.length) model.forklifts.push({ code: "FORKLIFT-1", speed_mps: await setting(db, tenant, "simulation.forklift_speed_mps", 1.5) });

  // ── the what-if
  const changes = (input.changes ?? []).map((c) => check(c, model));
  const notes = apply(model, changes);
  if (changes.length > 12) throw bad("A scenario takes at most 12 changes");

  // ── stations and distances from the (changed) layout
  const dock = model.items.find((i: Item) => i.zone === "goods_in");
  const brk = model.items.find((i: Item) => i.zone === "break");
  const racks = model.items.filter((i: Item) => i.kind === "fixture" && (i.zone === "storage" || i.model === "rack"));
  if (!dock) warnings.push("The layout has no goods-in place, so material is taken to be at the machines.");
  if (!racks.length) warnings.push("The layout has no rack, so material is taken to be at the first machine.");
  const stationItems: Array<{ item: Item; kind: string }> = [
    ...model.items.filter((i: Item) => i.kind === "machine" && model.machines.some((m: Any) => m.code === i.code)).map((item: Item) => ({ item, kind: "machine" })),
    ...racks.map((item: Item) => ({ item, kind: "rack" })),
    ...(dock ? [{ item: dock, kind: "dock" }] : []),
    ...(brk ? [{ item: brk, kind: "break" }] : []),
  ];
  const stations: Record<string, Any> = {};
  const points: Array<{ code: string; at: { x: number; z: number } }> = stationItems.map(({ item }) => ({ code: item.code, at: stationPoint(item) }));
  for (const { item, kind } of stationItems) {
    const at = stationPoint(item);
    stations[item.code] = { kind, x: Math.round(at.x * 100) / 100, y: Math.round(at.z * 100) / 100, ...(kind === "machine" ? { wc: model.machines.find((m: Any) => m.code === item.code)?.wc } : {}), ...(kind === "rack" ? { capacity: 20 } : {}) };
  }
  // a machine the published layout does not show stands where its work centre's first machine stands, else at goods in, else in the middle of the floor
  for (const m of model.machines) {
    if (stations[m.code]) continue;
    const mate = points.find((p) => stations[p.code]?.kind === "machine" && stations[p.code].wc === m.wc);
    const at = mate?.at ?? (dock ? stationPoint(dock) : { x: bounds.x + bounds.w / 2, z: bounds.y + bounds.d / 2 });
    stations[m.code] = { kind: "machine", x: Math.round(at.x * 100) / 100, y: Math.round(at.z * 100) / 100, wc: m.wc };
    points.push({ code: m.code, at });
  }
  const distances = await distancesBetween(bounds, model.items, points);
  const blocked: string[] = [];
  for (const [a, row] of Object.entries(distances)) for (const [b, d] of Object.entries(row)) if (d === null && a < b) blocked.push(`${a} and ${b}`);
  if (blocked.length) throw bad(`There is no walking path between ${blocked.slice(0, 3).join("; ")}${blocked.length > 3 ? ` and ${blocked.length - 3} more pairs` : ""}. Check that no machine, rack or wall closes the aisle.`);

  const horizon = days * DAY;
  const clip = (w: number[][]) => w.filter((x) => x[0] < horizon).map(([s, e]) => [Math.max(0, s), Math.min(horizon, e)]);
  const snapshot = {
    name: input.name || "Baseline", days, seed: Math.round(Number(input.seed)) || 1, start: start.toISOString(),
    stations, distances,
    work_centres: [...model.wcs.values()].map((w: Any) => ({ code: w.code, name: w.name, windows: clip(mergeWindows(w.windows)) })),
    machines: model.machines.map((m: Any) => ({ code: m.code, wc: m.wc, mtbf_min: m.mtbf_min, mttr_min: m.mttr_min, scrap_rate: m.scrap_rate, speed: m.speed, buffer: m.buffer })),
    operators: model.operators.map((o: Any) => ({ code: o.code, skills: o.skills, windows: clip(o.windows), breaks: clip(o.breaks ?? []) })),
    forklifts: model.forklifts,
    // conveyor lines of the layout that join two stations: material between them rides the conveyor instead of a forklift
    conveyors: (published?.conveyors ?? []).filter((c: Any) => stations[c.from] && stations[c.to]).map((c: Any) => ({ from: c.from, to: c.to, speed_mps: c.speed_mps, capacity: c.capacity, metres: c.metres })),
    walk_speed_mps: await setting(db, tenant, "simulation.walk_speed_mps", 1.2),
    orders: model.orders,
  };
  const layout = {
    bounds,
    nodes: boxes.filter((b: Any) => b.kind === "node"),
    ...(published ? { layout_id: published.layout_id, layout_version: published.version, walkable: published.walkable } : {}),
    items: model.items.map((i: Item) => ({ ...i, isMachine: i.kind === "machine", nodeId: i.nodeId, z: i.z ?? 0 })),
    stations,
  };
  return { snapshot, layout, warnings: [...notes0, ...warnings, ...notes], changes: changes.map((c) => ({ ...c, text: describe(c) })), counts: { machines: model.machines.length, operators: model.operators.length, orders: model.orders.length } };
}
