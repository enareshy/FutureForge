// The promised date (D3), capable to promise: the earliest date this line can be delivered, given what is in stock, what is already on order, what the
// existing customer orders have already taken, how long each part takes to buy or make, and what the machines can still do.
//
// It runs the planning engine (the same mrp() that plans the company) as a DRY RUN: the existing open customer orders plus this line as one more demand, nothing
// saved. A configured model whose choices change its bill is planned as its own item (so a stainless casing is bought, not taken from cast-iron stock), the
// others as the real items. Then a rough-cut check on capacity (the capacity view): the make orders this line needs are laid into the machine time still free.
// If anything would have to start in the past, or finish after its due date for lack of machine time, the date moves later by exactly that, and the run is
// repeated until nothing is late. The one that pushed the date furthest is reported in plain words.
import { queryAllAsync } from "../../db-async.js";
import { mrp } from "../advanced-planning/mrp.js";
import { loadModel } from "../advanced-planning/bom.js";
import { buildCoverageProblem } from "../advanced-planning/coverage-data.js";
import { capacityView } from "../advanced-planning/capacity.js";
import { getSettings as getPlanningConfig } from "../advanced-planning/settings.js";
import { getPlanningSettings } from "../mes-core/planner/settings.js";
import type { MadeNode } from "./configurator.ts";
import type { SalesSettings } from "./settings.ts";

type Db = any;
const DAY = 86400000;
const ms = (d: string) => Date.parse(`${d}T00:00:00Z`);
const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
const addDays = (d: string, n: number) => iso(ms(d) + n * DAY);
const daysBetween = (from: string, to: string) => Math.round((ms(to) - ms(from)) / DAY);
const HYPOTHETICAL = -1;
const SUFFIX = "#quote";

export interface Constraint { kind: "material" | "capacity" | "stock"; item: string; days: number; text: string }
export interface PromiseResult {
  promise_date: string | null;
  ready_date: string | null; // before the safety margin
  constraint: Constraint | null;
  orders: Array<{ item: string; kind: string; quantity: number; start_date: string; due_date: string; vendor: string }>;
  warnings: string[];
  runs: number;
}

/** Machine time still free, per work centre and day: `spare[node][i]` minutes on `days[i]`. */
export type Spare = Map<number, number[]>;

/**
 * Lays `minutes` of work at a work centre into the free time from `start`, a day at a time, and returns the day the last of it falls on, or null when the free
 * time within the window is not enough. Used up time is taken off `spare`, so the next operation sees what is left.
 */
export function layIn(spare: Spare, days: string[], node: number, minutes: number, start: string): string | null {
  const row = spare.get(node);
  if (!row) return start; // no machines are counted for this centre: it does not hold anything up
  let left = minutes;
  let last: string | null = null;
  for (let i = Math.max(0, days.findIndex((d) => d >= start)); i < days.length && left > 1e-9; i += 1) {
    if (days[i] < start) continue;
    const take = Math.min(row[i], left);
    if (take <= 0) continue;
    row[i] -= take;
    left -= take;
    last = days[i];
  }
  if (minutes <= 1e-9) return start;
  return left > 1e-9 ? null : last;
}

async function vendorNames(db: Db, tenant: number, codes: string[]) {
  const out = new Map<string, string>();
  if (!codes.length) return out;
  for (const r of await queryAllAsync(db, `SELECT code, name FROM mes_vendors WHERE tenant_id = ? AND code IN (${codes.map(() => "?").join(",")})`, [tenant, ...codes])) out.set(r.code, r.name);
  return out;
}

export async function promiseFor(db: Db, tenantId: number, input: { item: string; quantity: number; made: Map<string, MadeNode>; ids: Map<string, number>; names: Map<string, string> }, settings: SalesSettings, now = new Date()): Promise<PromiseResult> {
  const tenant = Number(tenantId);
  const today = now.toISOString().slice(0, 10);
  const planning = await getPlanningConfig(db, tenant);
  const { problem, purchasing } = await buildCoverageProblem(db, tenant, {}, { now });
  const buffer = (await getPlanningSettings(db, tenant)).no_date_buffer_days;

  // Everything the engine needs for the open demand and for every item this line uses.
  const seed = new Map<string, number>();
  for (const d of problem.demand) seed.set(d.item, 0);
  const have = await queryAllAsync(db, `SELECT id, item_number FROM pdm_items WHERE tenant_id = ? AND item_number IN (${[...seed.keys(), input.item].map(() => "?").join(",")})`, [tenant, ...seed.keys(), input.item]);
  for (const r of have) seed.set(r.item_number, Number(r.id));
  for (const [item, id] of input.ids) seed.set(item, id);
  const model = await loadModel(db, tenant, seed, { today, purchasing, settings: planning, buffer });

  // The line's own planning items: a made item the choice changed is planned apart, with its bill as chosen.
  const key = (item: string) => (input.made.get(item)?.configured ? `${item}${SUFFIX}` : item);
  const params: Record<string, any> = { ...model.params };
  const bom: Record<string, any[]> = { ...model.bom };
  const supply: Record<string, any> = { ...model.supply };
  const display = (k: string) => k.replace(SUFFIX, "");
  for (const m of input.made.values()) {
    if (!m.configured) continue;
    const k = `${m.item}${SUFFIX}`;
    params[k] = { ...(model.params[m.item] ?? { supply: "MAKE", lead_time_days: 0, min_lot: 0, lot_multiple: 0, safety_stock: 0, yield_percent: 100, make_plan_code: m.plan_code, vendor: "" }), supply: "MAKE", phantom: m.phantom };
    bom[k] = m.lines.map((l) => ({ child: key(l.child), quantity: l.quantity, from: null, to: null, variant: "" }));
    supply[k] = { stock: 0, workOrders: [], purchase: [], notes: [] };
  }
  const rootKey = key(input.item);
  const open = problem.demand.map((d: any) => ({ ...d, plan: true }));
  const plans = new Map<string, any[]>();
  const planOps = async (code: string) => {
    const c = code.toUpperCase();
    if (!c) return [];
    if (!plans.has(c)) {
      const p = await queryAllAsync(db, "SELECT id FROM mes_process_plans WHERE tenant_id = ? AND upper(code) = ? AND status = 'RELEASED' ORDER BY revision DESC LIMIT 1", [tenant, c]);
      plans.set(c, p.length ? await queryAllAsync(db, "SELECT node_id, setup_minutes, run_minutes_per_unit FROM mes_operations WHERE plan_id = ? AND node_id IS NOT NULL", [Number(p[0].id)]) : []);
    }
    return plans.get(c)!;
  };

  // The free machine time of the coming period, by work centre and day.
  const horizon = Math.min(400, Math.max(14, settings.promise_horizon_days));
  const view = await capacityView(db, tenant, { from: today, to: addDays(today, horizon), bucket: "day", includeDemand: true });
  const days: string[] = view.buckets.map((b: any) => b.start);
  const freshSpare = (): Spare => new Map(view.centres.map((c: any) => [Number(c.node_id), c.buckets.map((b: any) => Math.max(0, b.available_minutes - b.load_minutes))]));

  // What the plan already asks for without this line: an order that is the same with and without it, or that only grew, was timed by other demand, so a late
  // start there is not this line's doing (and is not charged to it).
  const orderKey = (o: any) => `${o.item}|${o.variant ?? ""}|${o.start_date}|${o.due_date}`;
  const baseline = new Set(mrp({ today, bucket: planning.bucket, demand: open, supply, params, bom, coproducts: model.coproducts, firm: [] }).orders.map(orderKey));

  const warnings: string[] = [];
  let due = today;
  let binding: Constraint | null = null;
  let runs = 0;
  let last: any = null;
  let fits = false;
  for (; runs < 14; runs += 1) {
    const demand = [...open, { id: HYPOTHETICAL, number: "QUOTE", item: rootKey, quantity: input.quantity, due_date: due, priority: 3, variant: "" }];
    const result = mrp({ today, bucket: planning.bucket, demand, supply, params, bom, coproducts: model.coproducts, firm: [] });
    const mine = result.orders.filter((o: any) => o.pegging.some((p: any) => p.demandId === HYPOTHETICAL));
    last = { result, mine };
    // material and time: nothing may start before today
    let worst: Constraint | null = null;
    for (const o of mine.filter((x: any) => !baseline.has(orderKey(x)))) {
      const late = daysBetween(o.start_date, today);
      if (late > 0 && (!worst || late > worst.days)) {
        const lead = daysBetween(o.start_date, o.due_date);
        worst = { kind: "material", item: display(o.item), days: late, text: `${o.kind === "BUY" ? "buying" : "making"} ${display(o.item)}${o.vendor ? ` from ${o.vendor}` : ""} takes ${lead} days` };
      }
    }
    // machine time: the make orders laid into the free time from their start
    const spare = freshSpare();
    let capacity: Constraint | null = null;
    let unplaced: string | null = null;
    for (const o of mine.filter((x: any) => x.kind === "MAKE").sort((a: any, b: any) => (a.start_date < b.start_date ? -1 : 1))) {
      const mine_qty = o.pegging.filter((p: any) => p.demandId === HYPOTHETICAL).reduce((t: number, p: any) => t + Number(p.quantity), 0);
      const fresh = !baseline.has(orderKey(o)); // an order that exists anyway has its set-up done already
      for (const op of await planOps(o.plan_code)) {
        const minutes = (fresh ? Number(op.setup_minutes) : 0) + Number(op.run_minutes_per_unit) * mine_qty;
        const from = o.start_date < today ? today : o.start_date;
        const node = Number(op.node_id);
        const finish = layIn(spare, days, node, minutes, from);
        if (finish === null) { unplaced = String(node); continue; }
        const lateBy = daysBetween(o.due_date, finish);
        if (lateBy > 0 && (!capacity || lateBy > capacity.days)) capacity = { kind: "capacity", item: display(o.item), days: lateBy, text: `${display(o.item)} waits for machine time: its work centre is booked until ${finish}` };
      }
    }
    if (unplaced) { warnings.push(`the machines have no free time within ${horizon} days for ${display(rootKey)}`); break; }
    const delay = Math.max(worst?.days ?? 0, capacity?.days ?? 0);
    if (delay <= 0) { fits = true; break; }
    binding = (capacity?.days ?? 0) > (worst?.days ?? 0) ? capacity : worst; // the last one still pushing the date
    due = addDays(due, delay);
  }
  if (!fits) {
    return { promise_date: null, ready_date: null, constraint: binding, orders: [], warnings: warnings.length ? warnings : ["no date could be found"], runs };
  }
  const buyOrMake = last.mine.map((o: any) => ({ item: display(o.item), kind: o.kind, quantity: o.quantity, start_date: o.start_date, due_date: o.due_date, vendor: o.vendor || "" }));
  const names = await vendorNames(db, tenant, [...new Set<string>(buyOrMake.map((o: any) => o.vendor).filter(Boolean))]);
  const named = buyOrMake.map((o: any) => ({ ...o, vendor: names.get(o.vendor) ?? o.vendor }));
  // The text names the supplier, not its code; the item by its name.
  let constraint = binding;
  if (constraint?.kind === "material") {
    const o = buyOrMake.find((x: any) => x.item === constraint!.item);
    const itemName = input.names.get(constraint.item) ?? constraint.item;
    const lead = o ? daysBetween(o.start_date, o.due_date) : constraint.days;
    const vendor = o?.vendor ? names.get(o.vendor) ?? o.vendor : "";
    constraint = { ...constraint, text: o?.kind === "BUY" ? `${itemName}${vendor ? ` from ${vendor}` : ""}, ${lead} days` : `making ${itemName}, ${lead} days` };
  }
  if (!constraint) constraint = { kind: "stock", item: "", days: 0, text: "everything needed is in stock" };
  const ready = due;
  for (const w of model.warnings[input.item] ?? []) warnings.push(w);
  return { promise_date: addDays(ready, settings.promise_buffer_days), ready_date: ready, constraint, orders: named, warnings, runs: runs + 1 };
}
