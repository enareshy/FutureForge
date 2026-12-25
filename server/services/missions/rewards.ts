// Rewards and levels (D21), part of the missions service so points have one source of truth. Points are earned only from real state changes the server
// already records: this reads the outbox (event_outbox with its event_records, in order, from where it last stopped) and turns the events named in
// missions.json `rewards` into reward_events (a person's or a department's), once per event and recipient. Nothing a client sends can add points: there is
// no endpoint that writes here. A person's level grows from their own points over the level curve and never goes down. While the customer has the game
// switched off (game.enabled), events are passed over and earn nothing, then or later.
import { readFileSync } from "node:fs";
import { queryAllAsync, queryOneAsync, runAsync } from "../../db-async.js";
import { resolveConfigAsync } from "../config.js";
import { homeOf } from "../personas/index.ts";
import { publishGameEvent } from "../game/events.ts";

type Db = any;
const DEF = JSON.parse(readFileSync(new URL("./missions.json", import.meta.url), "utf8"));
const num = (x: unknown) => Number(x ?? 0);
const parse = (v: unknown, fallback: any) => { if (v == null) return fallback; if (typeof v !== "string") return v; try { return JSON.parse(v); } catch { return fallback; } };
const on = (v: string) => !["0", "false", "off", "no", ""].includes(String(v).trim().toLowerCase());

async function setting(db: Db, tenant: number, key: string, fallback: string) {
  try { return String((await resolveConfigAsync(db, key, { tenantId: tenant })).value ?? fallback); } catch { return fallback; }
}

export interface GameSettings { enabled: boolean; levels: boolean; individual_board: "off" | "office" | "all"; curve: number[]; rewards: any }

/** The game settings of a customer: on or off, levels on or off, and the level curve and reward table (the customer's own when valid, else missions.json). */
/** A JSON setting as its value (the settings service has parsed it already; text that is JSON is parsed here). */
async function jsonSetting(db: Db, tenant: number, key: string): Promise<any> {
  try { const v = (await resolveConfigAsync(db, key, { tenantId: tenant })).value; return typeof v === "string" ? parse(v, null) : v ?? null; } catch { return null; }
}

export async function gameSettings(db: Db, tenant: number): Promise<GameSettings> {
  const curve = await jsonSetting(db, tenant, "game.level_curve");
  const rewards = await jsonSetting(db, tenant, "game.rewards");
  const individual = (await setting(db, tenant, "missions.individual_board", "off")).trim().toLowerCase();
  return {
    enabled: on(await setting(db, tenant, "game.enabled", "0")),
    levels: on(await setting(db, tenant, "game.levels", "1")),
    individual_board: individual === "all" ? "all" : individual === "office" ? "office" : "off",
    curve: validCurve(curve) ? curve : DEF.levels.curve,
    rewards: rewards && typeof rewards === "object" ? { ...DEF.rewards, ...rewards } : DEF.rewards,
  };
}

/** A level curve is a list of growing positive point counts. */
export function validCurve(curve: unknown): curve is number[] {
  return Array.isArray(curve) && curve.length > 0 && curve.every((n, i) => Number.isFinite(n) && n > 0 && (i === 0 || n > (curve as number[])[i - 1]));
}

/** The level for a number of points on a curve: level 1 from 0, level n from curve[n-2]. With the points to the next level. */
export function levelOf(points: number, curve: number[]): { level: number; floor: number; next: number | null } {
  let level = 1;
  for (const step of curve) if (points >= step) level += 1;
  return { level, floor: level === 1 ? 0 : curve[level - 2], next: curve[level - 1] ?? null };
}

/** The department (home key) of the personas an event names, for department rewards. */
async function departmentsOfPersonas(db: Db, tenant: number, ids: number[]): Promise<string[]> {
  if (!ids.length) return [];
  const rows = await queryAllAsync(db, `SELECT DISTINCT home_key FROM personas WHERE tenant_id = ? AND id IN (${ids.map(() => "?").join(",")})`, [tenant, ...ids]);
  return rows.map((r: any) => String(r.home_key)).filter((k: string) => k && k !== "home" && k !== "my_work");
}

/**
 * The departments that cleared work on a shipped order's road: planning (it was planned), production (its work orders), dispatch (it shipped), and buying
 * and receiving when purchase orders were received for it (receipts against the items its work orders consumed are not followed; purchase orders the plan
 * named for its customer orders are).
 */
async function roadDepartments(db: Db, tenant: number, workOrderIds: number[], customerOrders: string[]): Promise<string[]> {
  const out = new Set<string>(["planning", "production", "dispatch"]);
  if (customerOrders.length) {
    const alerts = await queryAllAsync(db, "SELECT impacted_json FROM plan_alerts WHERE tenant_id = ?", [tenant]);
    const bought = alerts.some((a: any) => (parse(a.impacted_json, {}).shortages ?? []).some((s: any) => (s.customer_orders ?? []).some((c: string) => customerOrders.includes(c)) && /PO-/.test(String(s.note ?? ""))));
    if (bought) { out.add("buying"); out.add("receiving"); }
  }
  void workOrderIds;
  return [...out];
}

/** The customer orders shipped on or before their promised date. */
export function onTimeOrders(due: Array<{ number: string; due_date: string }>, shipped: string): string[] {
  return due.filter((d) => String(d.due_date).slice(0, 10) >= shipped.slice(0, 10)).map((d) => d.number);
}

interface Grant { user_id?: number | null; department?: string | null; kind: string; points: number; source_type: string; source_id: string }

/** The rewards one outbox event earns, by the reward table. */
async function grantsFor(db: Db, tenant: number, e: any, table: any): Promise<Grant[]> {
  const type = String(e.event_type_code);
  const payload = parse(e.payload_json, {});
  const actor = e.actor_id == null ? null : Number(e.actor_id);
  const src = { source_type: String(e.source_object_type ?? ""), source_id: String(e.source_object_id ?? "") };
  const grants: Grant[] = [];
  for (const [kind, rule] of Object.entries<any>(table)) {
    if (kind === "note" || !Array.isArray(rule?.events) || !rule.events.includes(type)) continue;
    if (kind === "decision" || kind === "job_ended") {
      if (actor) grants.push({ user_id: actor, kind, points: num(rule.points), ...src });
    } else if (kind === "delivery_received") {
      grants.push({ department: rule.department ?? "receiving", kind, points: num(rule.points), ...src });
    } else if (kind === "event_cleared") {
      if (payload.reason && payload.reason !== "plan_ok") continue; // a dismissed alert was not cleared by the work
      const alert = await queryOneAsync(db, "SELECT severity, personas_json FROM plan_alerts WHERE tenant_id = ? AND id = ?", [tenant, Number(payload.alert_id ?? e.source_object_id)]);
      const pts = num((rule.points ?? {})[alert?.severity ?? "warning"] ?? (rule.points ?? {}).warning);
      for (const d of await departmentsOfPersonas(db, tenant, parse(alert?.personas_json, payload.persona_ids ?? []).map(Number))) grants.push({ department: d, kind, points: pts, ...src });
    } else if (kind === "on_time_bonus") {
      if (!["DISPATCHED", "DELIVERED"].includes(String(payload.to ?? payload.status ?? "").toUpperCase())) continue;
      const list = await queryOneAsync(db, "SELECT id, updated_at FROM mes_dispatch_lists WHERE tenant_id = ? AND id = ?", [tenant, Number(e.source_object_id)]).catch(() => null);
      if (!list) continue;
      const wos = await queryAllAsync(db, "SELECT DISTINCT w.id, w.reference FROM mes_dispatch_lines l JOIN mes_work_orders w ON w.id = l.work_order_id WHERE l.dispatch_list_id = ?", [list.id]);
      const orders = [...new Set<string>(wos.flatMap((w: any) => String(w.reference ?? "").split(",").map((r: string) => r.trim()).filter(Boolean)))];
      const due = orders.length ? await queryAllAsync(db, `SELECT number, due_date FROM ap_demand WHERE tenant_id = ? AND number IN (${orders.map(() => "?").join(",")})`, [tenant, ...orders]) : [];
      const onTime = onTimeOrders(due, String(e.created_at ?? new Date().toISOString()).slice(0, 10));
      if (!onTime.length) continue;
      for (const d of await roadDepartments(db, tenant, wos.map((w: any) => Number(w.id)), onTime)) grants.push({ department: d, kind, points: num(rule.points), source_type: "customer_order", source_id: onTime.join(",") });
    }
  }
  return grants.filter((g) => g.points > 0);
}

/**
 * Read the outbox from where this customer's rewards last stopped and give what it earns. Safe to call often and from many places: each event gives its
 * rewards once (a unique index), and the cursor only moves forward. Returns how many rewards were written.
 */
export async function processRewards(db: Db, tenantId: number, { limit = 500 }: { limit?: number } = {}): Promise<number> {
  const tenant = Number(tenantId);
  const settings = await gameSettings(db, tenant);
  await runAsync(db, "INSERT INTO reward_cursors (tenant_id, last_event_id) VALUES (?, 0) ON CONFLICT (tenant_id) DO NOTHING", [tenant]);
  const cursor = num((await queryOneAsync(db, "SELECT last_event_id FROM reward_cursors WHERE tenant_id = ?", [tenant]))?.last_event_id);
  const types = Object.values<any>(settings.rewards).flatMap((r) => (Array.isArray(r?.events) ? r.events : []));
  const rows = await queryAllAsync(
    db,
    `SELECT o.id, o.event_type_code, o.payload_json AS outbox_payload, o.created_at, r.actor_id, r.source_object_type, r.source_object_id, r.payload_json
       FROM event_outbox o LEFT JOIN event_records r ON r.event_ref = o.event_ref
      WHERE o.tenant_id = ? AND o.id > ? ORDER BY o.id LIMIT ?`,
    [tenant, cursor, limit]
  );
  if (!rows.length) return 0;
  let written = 0;
  if (settings.enabled) {
    for (const e of rows) {
      if (!types.includes(e.event_type_code)) continue;
      if (!e.payload_json) e.payload_json = e.outbox_payload;
      for (const g of await grantsFor(db, tenant, e, settings.rewards)) {
        const made = await queryOneAsync(db, "INSERT INTO reward_events (tenant_id, user_id, department, kind, points, source_type, source_id, source_event_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING id", [tenant, g.user_id ?? null, g.department ?? null, g.kind, g.points, g.source_type, g.source_id, Number(e.id)]);
        if (!made) continue;
        written += 1;
        await publishGameEvent(db, { eventType: "GameRewardEarned", objectType: "reward_event", objectId: made.id, tenantId: tenant, payload: { kind: g.kind, points: g.points, user_id: g.user_id ?? null, department: g.department ?? null, source_type: g.source_type, source_id: g.source_id } });
        if (g.user_id) await addPoints(db, tenant, g.user_id, g.points, settings.curve);
      }
    }
  }
  await runAsync(db, "UPDATE reward_cursors SET last_event_id = ?, updated_at = now() WHERE tenant_id = ? AND last_event_id < ?", [Number(rows[rows.length - 1].id), tenant, Number(rows[rows.length - 1].id)]);
  return written;
}

/** A person's points grow, and their level with them (never down). A new level writes GameLevelChanged. */
async function addPoints(db: Db, tenant: number, userId: number, points: number, curve: number[]) {
  const row = await queryOneAsync(db, "INSERT INTO person_levels (tenant_id, user_id, points_total, level) VALUES (?, ?, ?, 1) ON CONFLICT (tenant_id, user_id) DO UPDATE SET points_total = person_levels.points_total + EXCLUDED.points_total, updated_at = now() RETURNING points_total, level", [tenant, userId, points]);
  const level = levelOf(num(row.points_total), curve).level;
  if (level > num(row.level)) {
    await runAsync(db, "UPDATE person_levels SET level = ?, updated_at = now() WHERE tenant_id = ? AND user_id = ? AND level < ?", [level, tenant, userId, level]);
    await publishGameEvent(db, { eventType: "GameLevelChanged", objectType: "person_level", objectId: `${tenant}:${userId}`, tenantId: tenant, payload: { user_id: userId, level } });
  }
}

/** The signed-in person's own game: level and XP (when levels are on), points this week (missions and rewards), and the last rewards with what earned them. */
export async function myGame(db: Db, tenantId: number, actor: { id: number }) {
  const tenant = Number(tenantId);
  await processRewards(db, tenant).catch(() => 0);
  const settings = await gameSettings(db, tenant);
  if (!settings.enabled) return { enabled: false, levels: false, level: null, rewards: [], points_week: null, role: null };
  const home = await homeOf(db, tenant, Number(actor.id));
  const lv = await queryOneAsync(db, "SELECT points_total, level FROM person_levels WHERE tenant_id = ? AND user_id = ?", [tenant, Number(actor.id)]);
  const total = num(lv?.points_total);
  const shape = levelOf(total, settings.curve);
  const level = Math.max(num(lv?.level) || 1, shape.level);
  const week = await queryOneAsync(db, "SELECT COALESCE(SUM(points), 0) AS n FROM reward_events WHERE tenant_id = ? AND user_id = ? AND created_at > now() - interval '7 days'", [tenant, Number(actor.id)]);
  const missionWeek = await queryOneAsync(db, "SELECT COALESCE(SUM(points), 0) AS n FROM mission_days WHERE tenant_id = ? AND scope_key = ? AND day > (current_date - 7)", [tenant, `user:${actor.id}`]);
  const rewards = await queryAllAsync(db, "SELECT kind, points, source_type, source_id, created_at, department FROM reward_events WHERE tenant_id = ? AND (user_id = ? OR department = ?) ORDER BY created_at DESC, id DESC LIMIT 10", [tenant, Number(actor.id), home.home_key]);
  const role = home.persona?.name ?? "Your role";
  return {
    enabled: true,
    levels: settings.levels,
    role,
    level: settings.levels ? { level, name: `${role} level ${level}`, points_total: total, floor: shape.floor, next: shape.next, share: shape.next ? Math.min(1, (total - shape.floor) / (shape.next - shape.floor)) : 1 } : null,
    points_week: num(week?.n) + num(missionWeek?.n),
    rewards: rewards.map((r: any) => ({ kind: r.kind, points: num(r.points), source_type: r.source_type, source_id: r.source_id, at: r.created_at, team: r.department != null, link: linkOf(r.source_type, r.source_id) })),
  };
}

function linkOf(type: string, id: string): string | null {
  if (type === "plan_alert") return `/events/${encodeURIComponent(id)}`;
  if (type === "customer_order") return `/orders/${encodeURIComponent(id.split(",")[0])}`;
  if (type === "proc_order") return "/procurement/orders";
  if (type === "plan_preview") return "/planning/previews";
  if (type === "proc_requisition") return "/procurement/requisitions";
  return null;
}

/** Reward points per department today and this week, and the on-time bonus this week: for the team board. */
export async function departmentRewards(db: Db, tenantId: number) {
  const rows = await queryAllAsync(db, `SELECT department, COALESCE(SUM(points) FILTER (WHERE created_at::date = current_date), 0) AS today, COALESCE(SUM(points), 0) AS week,
      COALESCE(SUM(points) FILTER (WHERE kind = 'on_time_bonus'), 0) AS bonus FROM reward_events WHERE tenant_id = ? AND department IS NOT NULL AND created_at > now() - interval '7 days' GROUP BY department`, [Number(tenantId)]);
  return new Map(rows.map((r: any) => [String(r.department), { today: num(r.today), week: num(r.week), bonus: num(r.bonus) }]));
}
