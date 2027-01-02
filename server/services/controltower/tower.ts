// The control tower (D11): one answer for management. The company's headline numbers and one tile per department, each with its one key number and a red,
// amber or green light. A tile's number is the number the department's own card shows (personas/cards.ts reads it from the module that owns the data), so the
// tower and the department screen cannot disagree; the light says how long something has waited, by the customer's own limits (controltower.*).
import { queryAllAsync, queryOneAsync } from "../../db-async.js";
import { hasAnyAccess } from "../access-control/engine.js";
import { resolveConfigAsync } from "../config.js";
import { capacityView } from "../advanced-planning/capacity.js";
import { CARDS } from "../personas/cards.ts";
import { dockList, planRequisitions } from "../procurement/path.ts";
import { lateOrders } from "./late.ts";
import { getTowerSettings, type TowerSettings } from "./settings.ts";

type Db = any;
const DAY = 86400000;
const num = (x: unknown) => Number(x ?? 0);
const round = (x: number, d = 1) => Math.round(x * 10 ** d) / 10 ** d;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const daysSince = (stamp: unknown, now: number) => (stamp ? Math.max(0, (now - new Date(stamp as any).getTime()) / DAY) : 0);

export type Light = "green" | "amber" | "red";
export interface Tile {
  key: string; label: string; value: number | null; unit: string; light: Light; why: string; route: string; feature: string | null; restricted: boolean;
}

/** The light by how long the oldest thing has waited. Nothing waiting is always green. */
export function agedLight(count: number, oldestDays: number, s: Pick<TowerSettings, "amber_days" | "red_days">): Light {
  if (count <= 0) return "green";
  if (oldestDays >= s.red_days) return "red";
  if (oldestDays >= s.amber_days) return "amber";
  return "green";
}
const worst = (...l: Light[]): Light => (l.includes("red") ? "red" : l.includes("amber") ? "amber" : "green");
const waited = (days: number) => (days < 1 ? "less than a day" : `${Math.floor(days)} day${Math.floor(days) === 1 ? "" : "s"}`);

interface Ctx { db: Db; tenant: number; actor: any; today: string; now: number; s: TowerSettings }
interface Dept {
  key: string; label: string; card: string; route: string;
  /** Only where the department screen lists something other than the card counts: the number of what that screen lists. */
  value?: (c: Ctx) => Promise<number>; unit?: string;
  /** The light and the line that explains it. `value` is the number the card shows. */
  light: (c: Ctx, value: number) => Promise<{ light: Light; why: string }>;
}

const oldestOf = async (c: Ctx, sql: string, params: unknown[] = []) => (await queryOneAsync(c.db, sql, [c.tenant, ...params]))?.oldest ?? null;

export const DEPARTMENTS: Dept[] = [
  { key: "sales", label: "Sales", card: "quotes_open", route: "/quotes", light: async (c, v) => {
      const age = daysSince(await oldestOf(c, "SELECT MIN(COALESCE(submitted_at, created_at)) AS oldest FROM sales_quotes WHERE tenant_id = ? AND status IN ('DRAFT','SENT')"), c.now);
      const light = agedLight(v, age, c.s);
      return { light, why: v ? `${plural(v, "quote")} in progress; the oldest has waited ${waited(age)}.` : "No quote is in progress." };
    } },
  { key: "planning", label: "Planning", card: "planned_orders_proposed", route: "/planning/workbench", light: async (c, v) => {
      const age = daysSince(await oldestOf(c, "SELECT MIN(created_at) AS oldest FROM ap_planned_orders WHERE tenant_id = ? AND status IN ('PROPOSED','FIRM')"), c.now);
      const critical = num((await queryOneAsync(c.db, "SELECT count(*) AS n FROM plan_alerts WHERE tenant_id = ? AND status = 'open' AND severity = 'critical'", [c.tenant]))?.n);
      const light = worst(agedLight(v, age, c.s), critical ? "red" : "green");
      return { light, why: critical ? `${plural(critical, "critical plan alert")} open; ${plural(v, "planned order")} to review.` : v ? `${plural(v, "planned order")} to review; the oldest has waited ${waited(age)}.` : "The plan has nothing waiting." };
    } },
  { key: "buying", label: "Buying", card: "requisitions_open", route: "/procurement/buying-list", unit: "lines to buy",
    value: async (c) => ((await planRequisitions(c.db, c.tenant, c.actor)).suppliers as any[]).reduce((t, g) => t + g.needs.reduce((n: number, need: any) => n + need.lines.length, 0), 0),
    light: async (c, v) => {
      const age = daysSince(await oldestOf(c, "SELECT MIN(COALESCE(submitted_at, created_at)) AS oldest FROM proc_requisitions WHERE tenant_id = ? AND is_template = false AND status IN ('SUBMITTED','APPROVED','IN_REVIEW','PENDING')"), c.now);
      const light = agedLight(v, age, c.s);
      return { light, why: v ? `${plural(v, "line")} on the buying list; the oldest request has waited ${waited(age)}.` : "Nothing is waiting on the buying list." };
    } },
  { key: "receiving", label: "Receiving", card: "deliveries_expected", route: "/procurement/dock", unit: "orders to receive",
    value: async (c) => (await dockList(c.db, c.tenant)).items.length,
    light: async (c, v) => {
      const late = (await queryOneAsync(c.db, "SELECT count(*) AS n, MIN(COALESCE(s.confirmed_date, s.due_date)) AS oldest FROM proc_order_schedules s WHERE s.tenant_id = ? AND s.received_quantity < s.quantity AND COALESCE(s.confirmed_date, s.due_date) < ?", [c.tenant, c.today])) ?? {};
      const lateN = num(late.n);
      const age = late.oldest ? Math.max(0, (Date.parse(c.today) - Date.parse(String(late.oldest).slice(0, 10))) / DAY) : 0;
      return { light: agedLight(lateN, age, c.s), why: lateN ? `${plural(lateN, "delivery", "deliveries")} past the date; the oldest is ${waited(age)} late. ${plural(v, "order")} to receive.` : v ? `${plural(v, "order")} to receive, none late.` : "No order is waiting to be received." };
    } },
  { key: "shop_floor", label: "Shop floor", card: "work_orders_open", route: "/production", light: async (c, v) => {
      const late = (await queryOneAsync(c.db, "SELECT count(*) AS n, MIN(due_date) AS oldest FROM mes_work_orders WHERE tenant_id = ? AND status IN ('RELEASED','IN_PROGRESS') AND due_date IS NOT NULL AND due_date <> '' AND due_date < ?", [c.tenant, c.today])) ?? {};
      const lateN = num(late.n);
      const age = late.oldest ? Math.max(0, (Date.parse(c.today) - Date.parse(String(late.oldest).slice(0, 10))) / DAY) : 0;
      return { light: agedLight(lateN, age, c.s), why: lateN ? `${plural(lateN, "work order")} past the due date; the oldest by ${waited(age)}. ${plural(v, "work order")} in progress.` : v ? `${plural(v, "work order")} in progress, none past the due date.` : "No work order is in progress." };
    } },
  { key: "quality", label: "Quality", card: "quality_issues_open", route: "/manufacturing-quality", light: async (c, v) => {
      const age = daysSince(await oldestOf(c, "SELECT MIN(created_at) AS oldest FROM quality_issues WHERE tenant_id = ? AND status NOT IN ('CLOSED','CANCELLED','RESOLVED')"), c.now);
      const critical = num((await queryOneAsync(c.db, "SELECT count(*) AS n FROM quality_issues WHERE tenant_id = ? AND status NOT IN ('CLOSED','CANCELLED','RESOLVED') AND lower(severity) IN ('critical','high')", [c.tenant]))?.n);
      const light = worst(agedLight(v, age, c.s), critical ? "red" : "green");
      return { light, why: critical ? `${plural(critical, "serious issue")} open of ${plural(v, "issue")}.` : v ? `${plural(v, "quality issue")} open; the oldest has waited ${waited(age)}.` : "No quality issue is open." };
    } },
  { key: "dispatch", label: "Dispatch", card: "dispatch_open", route: "/dispatch", light: async (c, v) => {
      const late = (await queryOneAsync(c.db, "SELECT count(*) AS n, MIN(planned_date) AS oldest FROM mes_dispatch_lists WHERE tenant_id = ? AND status IN ('DRAFT','RELEASED','OPEN','READY') AND planned_date IS NOT NULL AND planned_date <> '' AND planned_date < ?", [c.tenant, c.today])) ?? {};
      const lateN = num(late.n);
      const age = late.oldest ? Math.max(0, (Date.parse(c.today) - Date.parse(String(late.oldest).slice(0, 10))) / DAY) : 0;
      return { light: agedLight(lateN, age, c.s), why: lateN ? `${plural(lateN, "shipment")} past the planned date; the oldest by ${waited(age)}. ${plural(v, "shipment")} to send.` : v ? `${plural(v, "shipment")} to send, none past the planned date.` : "No shipment is waiting." };
    } },
];

// ── The headline ──────────────────────────────────────────────────────────────

async function onTime(c: Ctx) {
  const since = new Date(c.now - c.s.window_days * DAY).toISOString();
  const r = (await queryOneAsync(
    c.db,
    `SELECT count(*) AS total, count(*) FILTER (WHERE to_char(dispatched_at, 'YYYY-MM-DD') <= planned_date) AS on_time
       FROM mes_dispatch_lists WHERE tenant_id = ? AND dispatched_at IS NOT NULL AND dispatched_at >= ? AND planned_date IS NOT NULL AND planned_date <> ''`,
    [c.tenant, since]
  )) ?? {};
  const total = num(r.total);
  return total
    ? { value: round((100 * num(r.on_time)) / total, 1), total, on_time: num(r.on_time), why: `${num(r.on_time)} of ${plural(total, "shipment")} sent on or before the planned date, last ${c.s.window_days} days.` }
    : { value: null, total: 0, on_time: 0, why: `No shipment with a planned date was sent in the last ${c.s.window_days} days.` };
}

async function stockValue(c: Ctx) {
  const rows = await queryAllAsync(
    c.db,
    `SELECT m.item_id, SUM(m.quantity) AS qty, c.standard_cost AS cost FROM mes_stock_movements m LEFT JOIN sales_item_costs c ON c.item_id = m.item_id AND c.tenant_id = m.tenant_id
      WHERE m.tenant_id = ? GROUP BY m.item_id, c.standard_cost HAVING SUM(m.quantity) > 0`,
    [c.tenant]
  );
  let value = 0, uncosted = 0;
  for (const r of rows) { if (r.cost == null) uncosted += 1; else value += num(r.qty) * num(r.cost); }
  let currency = "";
  try { currency = String((await resolveConfigAsync(c.db, "sales.currency", { tenantId: c.tenant })).value ?? ""); } catch { /* the setting belongs to sales; a customer without it shows the bare number */ }
  return { value: round(value, 2), currency, items: rows.length, uncosted, why: `${plural(rows.length, "item")} on the shelf at standard cost${uncosted ? `; ${plural(uncosted, "item")} without a cost are not valued` : ""}.` };
}

// The busiest work centre is the one with the fullest week over the planning horizon: the same weeks the planner's workbench shows, so both name the same
// work centre. A short look-ahead would name whatever happens to be busy this week (a weld at 2%) while the real crunch is a month out.
async function bottleneck(c: Ctx) {
  try {
    const view = await capacityView(c.db, c.tenant, { from: c.today, bucket: "week" });
    let best: any = null;
    for (const centre of view.centres ?? []) {
      for (const b of centre.buckets ?? []) {
        const available = num(b.available_minutes);
        if (available <= 0) continue;
        const util = (100 * num(b.load_minutes)) / available;
        if (!best || util > best.utilisation_percent) best = { code: centre.code, name: centre.name, utilisation_percent: round(util, 1), overloaded: num(b.load_minutes) > available, week: view.buckets?.[centre.buckets.indexOf(b)]?.start ?? null };
      }
    }
    if (!best || best.utilisation_percent <= 0) return null;
    return { ...best, route: "/planning/workbench", why: `${best.name} is ${best.utilisation_percent}% loaded in its busiest week${best.week ? `, the week of ${best.week}` : ""}${best.overloaded ? ", more than it can do" : ""}: the busiest work centre in the plan.` };
  } catch { return null; }
}

export async function controlTower(db: Db, tenant: number, actor: any, { today = isoDay(Date.now()), now = Date.now() }: { today?: string; now?: number } = {}) {
  const s = await getTowerSettings(db, tenant);
  const c: Ctx = { db, tenant, actor, today, now, s };
  const can = (resource: string | null) => (resource ? hasAnyAccess(db, actor, { tenantId: tenant, resource, action: "read" }) : Promise.resolve(true));

  const departments: Tile[] = [];
  for (const d of DEPARTMENTS) {
    const card = CARDS.find((x) => x.key === d.card)!;
    if (!(await can(card.resource))) { departments.push({ key: d.key, label: d.label, value: null, unit: d.unit ?? card.unit, light: "green", why: "Not shared with you.", route: d.route, feature: card.feature, restricted: true }); continue; }
    const v = d.value ? await d.value(c) : num((await card.value({ db, tenantId: tenant, actor, today })).value);
    const { light, why } = await d.light(c, v);
    departments.push({ key: d.key, label: d.label, value: v, unit: d.unit ?? card.unit, light, why, route: d.route, feature: card.feature, restricted: false });
  }

  const late = await lateOrders(db, tenant, today);
  const alertRows = await queryAllAsync(db, "SELECT severity FROM plan_alerts WHERE tenant_id = ? AND status = 'open'", [tenant]);
  const lateNow = late.filter((o) => o.state === "late").length;
  const stock = await stockValue(c);
  const ot = await onTime(c);
  return {
    as_of: new Date(now).toISOString(),
    today,
    limits: { amber_days: s.amber_days, red_days: s.red_days, window_days: s.window_days, look_ahead_days: s.look_ahead_days },
    headline: {
      on_time_delivery: { ...ot, unit: "%", route: "/dispatch" },
      late_orders: { value: late.length, already_late: lateNow, will_be_late: late.length - lateNow, why: late.length ? `${lateNow} already late, ${late.length - lateNow} the plan says will be late.` : "No order is late or forecast to be late.", route: "/control-tower#late" },
      bottleneck: await bottleneck(c),
      stock_value: { ...stock, route: "/stock" },
      open_alerts: { value: alertRows.length, critical: alertRows.filter((r: any) => r.severity === "critical").length, why: alertRows.length ? `${plural(alertRows.length, "plan alert")} open.` : "No plan alert is open.", route: "/planning/alerts" },
    },
    departments,
    late_orders: { items: late, total: late.length },
  };
}

export async function lateOrderDetail(db: Db, tenant: number, key: string, today = isoDay(Date.now())) {
  return (await lateOrders(db, tenant, today)).find((o) => o.key === key) ?? null;
}
