// The first five AI operations use cases as helper suggestions (D23). Each helper has a trigger, the inputs it reads, what it computes here, what it says,
// and the one thing its Yes does. All five only recommend: a Yes opens a screen or fills a form for a person; nothing here changes a record, contacts a
// supplier, commits a plan, moves stock or awards a quote. A suggestion is derived from the current state, so the same thing is never suggested twice
// while it is open (its key is the state it is about), and it goes when the state does. Each run is limited per customer (helpers.every_minutes).
//
//   helper   place       trigger                                            Yes
//   Nova     buying      a supplier is late for an open plan alert          opens the event (D18)
//   Atlas    planning    a plan preview waits (and its moves were played)   opens the previews' comparison
//   Bolt     shop_floor  today's machine effectiveness is below the target  opens the analytics for the station
//   Sage     stores      a material request waits for a job already running opens the request in stock for the storekeeper
//   Nova     buying      two or more supplier bids for the same request     opens the bids' comparison
import { queryAllAsync, queryOneAsync } from "../../db-async.js";
import { resolveConfigAsync } from "../config.js";
import { hasAnyAccess } from "../access-control/engine.js";
import { productionAnalytics } from "../mes-core/analytics.js";
import { placeSettings } from "../game/places.ts";
import type { Quest } from "../quests/index.ts";

type Db = any;
const num = (x: unknown) => Number(x ?? 0);
const parse = (v: unknown, fallback: any) => { if (v == null) return fallback; if (typeof v !== "string") return v; try { return JSON.parse(v); } catch { return fallback; } };
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

async function setting(db: Db, tenant: number, key: string, fallback: number) {
  try { const v = Number((await resolveConfigAsync(db, key, { tenantId: tenant })).value); return Number.isFinite(v) ? v : fallback; } catch { return fallback; }
}
const may = (db: Db, actor: any, tenant: number, resource: string) => hasAnyAccess(db, actor, { tenantId: tenant, resource, action: "read" }).then(Boolean).catch(() => false);

export interface Suggestion extends Quest { helper: string; evidence: Record<string, unknown> }

const suggestion = (s: Omit<Suggestion, "kind" | "due_at" | "severity" | "reward" | "progress" | "thread_ref"> & Partial<Suggestion>): Suggestion => ({
  kind: "suggestion", due_at: null, severity: "look", reward: 1, progress: null, thread_ref: null, ...s,
});

/** 1. Supply disruption triage (Nova): the lines of a late supplier that run out before they arrive, and the customer orders they hit. */
export async function supplyTriage(db: Db, tenant: number): Promise<Suggestion[]> {
  const alerts = await queryAllAsync(db, "SELECT id, impacted_json FROM plan_alerts WHERE tenant_id = ? AND status = 'open' ORDER BY id", [tenant]);
  const out: Suggestion[] = [];
  for (const a of alerts) {
    const shortages = (parse(a.impacted_json, {}).shortages ?? []).filter((s: any) => /\bPO-[A-Z0-9-]+\b/.test(String(s.note ?? "")));
    if (!shortages.length) continue;
    const byOrder = new Map<string, any[]>();
    for (const s of shortages) { const po = /\b(PO-[A-Z0-9-]+)\b/.exec(String(s.note))![1]; byOrder.set(po, [...(byOrder.get(po) ?? []), s]); }
    for (const [po, lines] of byOrder) {
      const vendor = await queryOneAsync(db, "SELECT vd.name FROM proc_orders o JOIN mes_vendors vd ON vd.id = o.vendor_id WHERE o.tenant_id = ? AND o.number = ?", [tenant, po]);
      const orders = [...new Set<string>(lines.flatMap((s: any) => s.customer_orders ?? []))];
      // the stock-out date of each line is its need date (the customer order's due date in the note); they are ranked by it
      const ranked = [...lines].sort((x: any, y: any) => String(/due date (\d{4}-\d{2}-\d{2})/.exec(x.note)?.[1] ?? "").localeCompare(String(/due date (\d{4}-\d{2}-\d{2})/.exec(y.note)?.[1] ?? "")));
      out.push(suggestion({
        key: `helper:supply:${a.id}:${po}`, place: "buying", helper: "supply",
        title: `${plural(lines.length, "line")} from ${vendor?.name ?? "the supplier"} run out before they arrive; ${plural(orders.length, "customer order")} ${orders.length === 1 ? "is" : "are"} hit.`,
        impact: `${po} · ${orders.join(", ")}`,
        actions: [{ id: "yes", label: "Open the event", method: "GET", path: `/events/${a.id}` }],
        source: { module: "helpers", type: "supply_triage", id: `${a.id}:${po}`, link: `/events/${a.id}` },
        thread_ref: { type: "plan_alert", id: a.id, orders },
        evidence: { purchase_order: po, lines: ranked.map((s: any) => ({ item: s.item, quantity: num(s.quantity), need_by: /due date (\d{4}-\d{2}-\d{2})/.exec(s.note)?.[1] ?? null, arrives: /arrives (\d{4}-\d{2}-\d{2})/.exec(s.note)?.[1] ?? null })), customer_orders: orders, records: [{ type: "purchase_order", id: po }, ...orders.map((o) => ({ type: "customer_order", id: o }))] },
      }));
    }
  }
  return out;
}

/** 2. On-time odds (Atlas): a waiting plan preview's chance of keeping the orders on time, and the work centre that decides it. */
export async function onTimeOdds(db: Db, tenant: number): Promise<Suggestion[]> {
  const previews = await queryAllAsync(db, "SELECT id, name, scorecard_json FROM plan_previews WHERE tenant_id = ? AND status = 'Preview' AND build_state = 'ready' ORDER BY id DESC LIMIT 5", [tenant]);
  if (!previews.length) return [];
  const runs = await queryAllAsync(db, "SELECT results FROM event_runs WHERE tenant_id = ? AND state = 'done' ORDER BY id DESC LIMIT 20", [tenant]);
  const simulated = new Map<number, { runs: number; on_time_runs: number }>();
  for (const r of runs) for (const [id, v] of Object.entries<any>(parse(r.results, {}))) if (!simulated.has(Number(id))) simulated.set(Number(id), { runs: num(v.runs), on_time_runs: num(v.on_time_runs) });
  return previews.map((p: any) => {
    const sc = parse(p.scorecard_json, {});
    const sim = simulated.get(Number(p.id));
    const bottleneck = [...(sc.utilisation ?? [])].filter((u: any) => u.utilisation_percent != null).sort((a: any, b: any) => b.utilisation_percent - a.utilisation_percent)[0];
    const odds = sim && sim.runs ? `on time in ${sim.on_time_runs} of ${sim.runs} runs` : `keeps ${num(sc.orders_on_time)} of ${num(sc.orders_total)} orders on time`;
    const condition = bottleneck ? ` if ${bottleneck.code} keeps up (${Math.round(bottleneck.utilisation_percent)}% loaded)` : "";
    return suggestion({
      key: `helper:odds:${p.id}`, place: "planning", helper: "odds",
      title: `${p.name} is ${odds}${condition}.`,
      impact: bottleneck ? `Bottleneck: ${bottleneck.name || bottleneck.code}` : "",
      actions: [{ id: "yes", label: "Compare the previews", method: "GET", path: `/planning/previews?compare=${previews.map((x: any) => x.id).join(",")}` }],
      source: { module: "helpers", type: "on_time_odds", id: p.id, link: "/planning/previews" },
      evidence: { preview: Number(p.id), runs: sim?.runs ?? null, on_time_runs: sim?.on_time_runs ?? null, orders_total: num(sc.orders_total), orders_on_time: num(sc.orders_on_time), bottleneck: bottleneck ? { code: bottleneck.code, utilisation_percent: bottleneck.utilisation_percent } : null, records: [{ type: "plan_preview", id: p.id }] },
    });
  });
}

/** 3. Machine effectiveness loss (Bolt): today's loss, and the station and reason with the biggest share of it. */
export async function effectivenessLoss(db: Db, tenant: number, { now = new Date() }: { now?: Date } = {}): Promise<Suggestion[]> {
  const target = await setting(db, tenant, "helpers.oee_target", 0.65);
  const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
  let byMachine: any;
  try { byMachine = await productionAnalytics(db, tenant, { group_by: "machine", from, to: now.toISOString() }); } catch { return []; }
  return lossSuggestion(byMachine, target, from.slice(0, 10));
}

const LOSS_WORDS: Record<string, string> = { SETUP: "set-ups", WAITING_MATERIAL: "waiting for material", MAINTENANCE: "maintenance", BREAKDOWN: "breakdowns", SHORT_STOP: "short stops" };
/** The loss suggestion from the production analytics of a day (the analytics page's own numbers): none when effectiveness is at the target or better. */
export function lossSuggestion(byMachine: any, target: number, day: string): Suggestion[] {
  const oee = byMachine?.totals?.oee;
  if (oee == null || oee >= target || !(byMachine.downtime ?? []).length) return [];
  const worst = [...(byMachine.groups ?? [])].filter((g: any) => g.oee != null).sort((a: any, b: any) => a.oee - b.oee)[0];
  const reason = byMachine.downtime[0];
  const total = (byMachine.downtime as any[]).reduce((t, d) => t + num(d.minutes), 0);
  return [suggestion({
    key: `helper:oee:${day}:${worst?.key ?? "all"}:${reason.kind}`, place: "shop_floor", helper: "oee",
    title: `Most of today's loss is ${LOSS_WORDS[reason.kind] ?? String(reason.kind).toLowerCase().replace(/_/g, " ")}${worst ? ` at ${worst.key}` : ""} (${Math.round(reason.minutes)} of ${Math.round(total)} minutes).`,
    impact: `Effectiveness today ${Math.round(oee * 100)}% against a target of ${Math.round(target * 100)}%`,
    actions: [{ id: "yes", label: "Open the analytics", method: "GET", path: `/analytics${worst ? `?machine=${encodeURIComponent(worst.key)}` : ""}` }],
    source: { module: "helpers", type: "effectiveness_loss", id: day, link: "/analytics" },
    evidence: { oee, target, availability: byMachine.totals.availability, performance: byMachine.totals.performance, quality: byMachine.totals.quality, station: worst?.key ?? null, reason: reason.kind, reason_minutes: reason.minutes, loss_minutes: total },
  })];
}

/** 4. Line-side run-out (Sage): material asked for a job that is already running, still not issued: the station will run empty. */
export async function lineSideRunOut(db: Db, tenant: number, { now = new Date() }: { now?: Date } = {}): Promise<Suggestion[]> {
  const rows = await queryAllAsync(db, `SELECT r.id, r.number, r.created_at, w.number AS work_order, i.item_number, l.quantity_requested, l.quantity_issued
      FROM mes_material_requests r JOIN mes_work_orders w ON w.id = r.work_order_id JOIN mes_material_request_lines l ON l.request_id = r.id JOIN pdm_items i ON i.id = l.item_id
     WHERE r.tenant_id = ? AND r.status IN ('SUBMITTED', 'APPROVED') AND w.status = 'IN_PROGRESS' AND l.quantity_issued < l.quantity_requested ORDER BY r.created_at, r.id LIMIT 20`, [tenant]);
  return rows.map((r: any) => runOutSuggestion(r, now));
}

/** The run-out suggestion for one waiting request line (its work order is running; what is missing and how long it has waited). */
export function runOutSuggestion(r: any, now = new Date()): Suggestion {
  {
    const waited = Math.max(0, Math.round((now.getTime() - Date.parse(`${String(r.created_at).replace(" ", "T")}Z`)) / 60000));
    return suggestion({
      key: `helper:runout:${r.id}:${r.item_number}`, place: "stores", helper: "runout",
      title: `${r.work_order} is running and still waits for ${num(r.quantity_requested) - num(r.quantity_issued)} ${r.item_number} (asked ${waited} minutes ago).`,
      impact: `Material request ${r.number}`,
      actions: [{ id: "yes", label: "Open the request", method: "GET", path: `/stock?request=${encodeURIComponent(r.number)}` }],
      source: { module: "helpers", type: "line_side_run_out", id: r.number, link: "/stock" },
      evidence: { request: r.number, work_order: r.work_order, item: r.item_number, missing: num(r.quantity_requested) - num(r.quantity_issued), waited_minutes: waited, records: [{ type: "material_request", id: r.number }, { type: "work_order", id: r.work_order }] },
    });
  }
}

/**
 * 5. Total cost of the supplier bids (Nova): for a sourcing event with two or more bids, the cheapest in total (the bid's total, which carries its fixed
 * costs, over the unit prices times the quantities) and the quantity where the ranking of the two cheapest flips.
 */
export async function quoteTotalCost(db: Db, tenant: number): Promise<Suggestion[]> {
  const events = await queryAllAsync(db, "SELECT e.id, e.number, e.title FROM mes_sourcing_events e WHERE e.tenant_id = ? AND (SELECT count(*) FROM mes_sourcing_bids b WHERE b.event_id = e.id) >= 2 ORDER BY e.id DESC LIMIT 10", [tenant]).catch(() => []);
  const out: Suggestion[] = [];
  for (const e of events) {
    const bids = await queryAllAsync(db, `SELECT b.id, b.total, b.currency, vd.name, COALESCE(SUM(bl.unit_price * sl.quantity), 0) AS variable, COALESCE(SUM(bl.unit_price), 0) AS unit_sum, COALESCE(SUM(sl.quantity), 0) AS qty
        FROM mes_sourcing_bids b JOIN mes_vendors vd ON vd.id = b.vendor_id LEFT JOIN mes_sourcing_bid_lines bl ON bl.bid_id = b.id LEFT JOIN mes_sourcing_lines sl ON sl.id = bl.line_id
       WHERE b.event_id = ? GROUP BY b.id, b.total, b.currency, vd.name`, [e.id]);
    const made = tcoSuggestion(e, bids);
    if (made) out.push(made);
  }
  return out;
}

/** The total-cost suggestion for one sourcing event's bids: the cheapest in total, and the quantity where the two cheapest change places. */
export function tcoSuggestion(e: { id: number; number: string; title?: string }, bids: any[]): Suggestion | null {
  {
    if (bids.length < 2) return null;
    const ranked = bids.map((b: any) => {
      const variable = num(b.variable);
      const total = Math.max(num(b.total), variable);
      return { name: b.name, total, fixed: total - variable, unit: num(b.unit_sum), currency: b.currency, quantity: num(b.qty) };
    }).sort((a: any, b: any) => a.total - b.total);
    const [first, second] = ranked;
    // fixed + unit x q: the two cheapest change places at q = (fixed2 - fixed1) / (unit1 - unit2), when that is a positive quantity
    const flip = first.unit !== second.unit ? (second.fixed - first.fixed) / (first.unit - second.unit) : null;
    // the cheapest now (at the quantity asked for) stays cheapest on one side of the flip: the other side is where the ranking changes
    const side = flip != null && first.quantity && flip < first.quantity ? "below" : "above";
    const flipText = flip != null && Number.isFinite(flip) && flip > 0 ? `; the ranking flips ${side} ${Math.ceil(flip)} pieces` : "";
    return suggestion({
      key: `helper:tco:${e.id}:${first.name}`, place: "buying", helper: "tco",
      title: `${first.name} is cheapest in total${flipText}.`,
      impact: `${e.number}${e.title ? `: ${e.title}` : ""} · ${first.currency} ${Math.round(first.total)} against ${second.name} ${Math.round(second.total)}`,
      actions: [{ id: "yes", label: "Compare the bids", method: "GET", path: `/procurement?event=${encodeURIComponent(e.number)}` }],
      source: { module: "helpers", type: "quote_total_cost", id: e.number, link: "/procurement" },
      evidence: { event: e.number, bids: ranked, flip_quantity: flipText ? Math.ceil(flip!) : null, records: [{ type: "sourcing_event", id: e.number }] },
    });
  }
}

const HELPERS: Array<{ key: string; place: string; resource: string; run: (db: Db, tenant: number) => Promise<Suggestion[]> }> = [
  { key: "supply", place: "buying", resource: "iam.procurement.orders", run: supplyTriage },
  { key: "odds", place: "planning", resource: "iam.advanced-planning.previews", run: onTimeOdds },
  { key: "oee", place: "shop_floor", resource: "iam.mes-core.execution", run: (db, t) => effectivenessLoss(db, t) },
  { key: "runout", place: "stores", resource: "iam.mes-core.material-requests", run: (db, t) => lineSideRunOut(db, t) },
  { key: "tco", place: "buying", resource: "iam.procurement.sourcing", run: quoteTotalCost },
];

const cache = new Map<string, { at: number; items: Suggestion[] }>();
/** Forget what the helpers worked out (tests, and after a change an operator wants to see at once). */
export function forgetHelperRuns() { cache.clear(); }

/** The helpers' suggestions this person may see: each helper runs at most every helpers.every_minutes per customer, and only for people who may read its data. */
export async function helperSuggestions(db: Db, tenantId: number, actor: any, { now = Date.now() }: { now?: number } = {}): Promise<Suggestion[]> {
  const tenant = Number(tenantId);
  const every = (await setting(db, tenant, "helpers.every_minutes", 15)) * 60000;
  const named = await placeSettings(db, tenant);
  const out: Suggestion[] = [];
  for (const h of HELPERS) {
    if (!(await may(db, actor, tenant, h.resource))) continue;
    const key = `${tenant}:${h.key}`;
    let hit = cache.get(key);
    if (!hit || now - hit.at > every) { hit = { at: now, items: await h.run(db, tenant).catch(() => []) }; cache.set(key, hit); }
    for (const s of hit.items) out.push({ ...s, impact: s.impact, title: s.title, source: { ...s.source }, helper_name: named[h.place]?.helper_name } as any);
  }
  return out;
}
