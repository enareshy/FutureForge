// Missions (D12): a light game layer. Each persona has three daily missions, each one a count of real work that the home screen already shows (a card), with a
// verb that says what clearing it means ("Clear the dock"). Nothing is assigned or planned here: the mission is the work that is waiting. What the day adds up to is
// remembered in mission_days, so a team earns points for what it cleared.
//
// Points: 1 for every item cleared (the count went down between two looks), 5 more when a mission is cleared to zero. They only ever grow: nothing is taken away, so there is
// no penalty and no way to fall behind. Work a department shares (the buying list) is counted once for the department; work that is a person's own (their tasks) for that
// person. The board adds both up per department. Nobody is ranked by default; the customer can choose to list people's own points (missions.individual_board).
import { readFileSync } from "node:fs";
import { queryAllAsync, queryOneAsync } from "../../db-async.js";
import { resolveConfigAsync } from "../config.js";
import * as execution from "../mes-core/execution.js";
import { CARDS, mayRead, type CardContext } from "../personas/cards.ts";
import { homeOf, homes } from "../personas/index.ts";
import { departmentRewards, gameSettings, processRewards } from "./rewards.ts";

type Db = any;
const DEF = JSON.parse(readFileSync(new URL("./missions.json", import.meta.url), "utf8"));
const POINTS: { per_item: number; bonus_when_cleared: number } = DEF.points;
const PERSONAL = new Set<string>(DEF.personal);
const SHOP_FLOOR = new Set(["shop_floor", "production"]);
const num = (x: unknown) => Number(x ?? 0);

export interface MissionSettings { enabled: boolean; team_board: boolean; individual_board: "off" | "office" | "all" }
export async function missionSettings(db: Db, tenant: number): Promise<MissionSettings> {
  const get = async (key: string, fallback: string) => { try { return String((await resolveConfigAsync(db, key, { tenantId: tenant })).value ?? fallback); } catch { return fallback; } };
  const on = (v: string) => !["0", "false", "off", "no", ""].includes(v.trim().toLowerCase());
  const individual = (await get("missions.individual_board", "off")).trim().toLowerCase();
  return {
    enabled: on(await get("missions.enabled", "1")),
    team_board: on(await get("missions.team_board", "1")),
    individual_board: individual === "all" ? "all" : individual === "office" ? "office" : "off",
  };
}

/** What a mission counts, as one number: a card's own value, or one of the two counters that are not cards. Null when it cannot be read. */
async function remainingOf(c: CardContext, source: string): Promise<number | null> {
  try {
    if (source === "plan_alerts_open") return num((await queryOneAsync(c.db, "SELECT count(*) AS n FROM plan_alerts WHERE tenant_id = ? AND status = 'open'", [c.tenantId]))?.n);
    if (source === "my_jobs") return ((await execution.myWork(c.db, c.tenantId, c.actor as any)) as any)?.items?.length ?? 0;
    const card = CARDS.find((x) => x.key === source);
    if (!card) return null;
    const v = Number((await card.value(c)).value);
    return Number.isFinite(v) ? v : null;
  } catch {
    return null; // a count that cannot be read gives no mission rather than a wrong one
  }
}

export interface Mission {
  key: string; title: string; text: string; to: string;
  remaining: number; cleared: number; state: "open" | "cleared" | "clear"; progress: number; points: number; shared: boolean;
}

/** Look at one mission now and remember what it adds to the day. The count going down is work cleared; going up is new work arriving (nothing is lost). */
async function observe(db: Db, tenant: number, scope: string, department: string, key: string, day: string, remaining: number) {
  const r = Math.max(0, Math.trunc(remaining));
  const drop = "GREATEST(mission_days.last_seen - EXCLUDED.last_seen, 0)";
  const cleared = `(mission_days.cleared + ${drop})`;
  const bonus = `(mission_days.bonus OR (EXCLUDED.last_seen = 0 AND ${cleared} > 0))`;
  return queryOneAsync(
    db,
    `INSERT INTO mission_days (tenant_id, scope_key, department, mission_key, day, start_count, last_seen, cleared, bonus, points)
     VALUES (?, ?, ?, ?, ?::date, ?, ?, 0, false, 0)
     ON CONFLICT (tenant_id, scope_key, mission_key, day) DO UPDATE SET
       cleared = ${cleared},
       start_count = GREATEST(mission_days.start_count, EXCLUDED.last_seen),
       bonus = ${bonus},
       points = ${cleared} * ${POINTS.per_item} + (CASE WHEN ${bonus} THEN ${POINTS.bonus_when_cleared} ELSE 0 END),
       last_seen = EXCLUDED.last_seen,
       updated_at = now()
     RETURNING cleared, last_seen, points`,
    [tenant, scope, department, key, day, r, r]
  );
}

/** The signed-in person's three missions for today, and the points they have earned so far. */
export async function missionsFor(db: Db, tenantId: number, actor: { id: number; [k: string]: any }, today = new Date().toISOString().slice(0, 10)) {
  const tenant = Number(tenantId);
  const settings = await missionSettings(db, tenant);
  const home = await homeOf(db, tenant, Number(actor.id));
  const base = { enabled: settings.enabled, day: today, persona: home.persona ? { code: home.persona.code, name: home.persona.name } : null, department: home.home_key, items: [] as Mission[], points_today: 0 };
  if (!settings.enabled || !home.persona) return base;
  const defs: any[] = DEF.personas[home.persona.code] ?? [];
  const ctx: CardContext = { db, tenantId: tenant, actor: actor as any, today };
  const items: Mission[] = [];
  for (const d of defs) {
    const card = CARDS.find((x) => x.key === d.source);
    if (card && !(await mayRead(db, actor as any, d.resource ?? card.resource))) continue; // a mission about something the person may not see is not offered
    const remaining = await remainingOf(ctx, d.source);
    if (remaining === null) continue;
    const shared = !PERSONAL.has(d.source);
    const row = await observe(db, tenant, shared ? `dept:${home.home_key}` : `user:${actor.id}`, home.home_key, d.key, today, remaining);
    const cleared = num(row?.cleared);
    const state = remaining === 0 ? (cleared > 0 ? "cleared" : "clear") : "open";
    items.push({ key: d.key, title: d.title, text: d.text, to: d.to, remaining, cleared, state, progress: state === "open" ? (cleared + remaining ? cleared / (cleared + remaining) : 0) : 1, points: num(row?.points), shared });
  }
  return { ...base, items, points_today: items.reduce((t, m) => t + m.points, 0) };
}

const DEPARTMENT_LABELS = (): Map<string, string> => new Map(homes().map((h: any) => [h.key, h.label]));

/**
 * The small team board: points per department, today and over the last seven days. The departments' own shared missions are looked at first (for every persona the customer
 * has), so the board does not depend on who happened to open their home screen. People are only listed when the customer chose to (missions.individual_board).
 */
export async function teamBoard(db: Db, tenantId: number, today = new Date().toISOString().slice(0, 10)) {
  const tenant = Number(tenantId);
  const settings = await missionSettings(db, tenant);
  if (!settings.enabled || !settings.team_board) return { enabled: false, day: today, departments: [], people: null as null | any[] };
  const personas = await queryAllAsync(db, "SELECT code, home_key FROM personas WHERE tenant_id = ?", [tenant]);
  const ctx: CardContext = { db, tenantId: tenant, actor: { id: 0 } as any, today };
  const seen = new Set<string>();
  const known = new Set<string>();
  for (const p of personas) {
    for (const d of DEF.personas[p.code] ?? []) {
      known.add(p.home_key);
      if (PERSONAL.has(d.source) || seen.has(`${p.home_key}|${d.key}`)) continue;
      seen.add(`${p.home_key}|${d.key}`);
      const remaining = await remainingOf(ctx, d.source);
      if (remaining !== null) await observe(db, tenant, `dept:${p.home_key}`, p.home_key, d.key, today, remaining);
    }
  }
  const rows = await queryAllAsync(
    db,
    `SELECT department, COALESCE(SUM(points) FILTER (WHERE day = ?::date), 0) AS today_points, COALESCE(SUM(points), 0) AS week_points,
            COUNT(*) FILTER (WHERE day = ?::date AND bonus) AS cleared_today, COUNT(*) FILTER (WHERE day = ?::date) AS missions_today
       FROM mission_days WHERE tenant_id = ? AND day > (?::date - 7) AND day <= ?::date GROUP BY department`,
    [today, today, today, tenant, today, today]
  );
  const byDept = new Map(rows.map((r: any) => [r.department, r]));
  const labels = DEPARTMENT_LABELS();
  // D21: with the game on, the departments' rewards (events cleared, deliveries received, the on-time bonus) are added, and the bonus has its own line
  const game = await gameSettings(db, tenant).catch(() => null);
  if (game?.enabled) await processRewards(db, tenant).catch(() => 0);
  const rewards = game?.enabled ? await departmentRewards(db, tenant) : new Map();
  for (const key of rewards.keys()) known.add(key);
  const departments = [...known].map((key) => {
    const r: any = byDept.get(key);
    const g: any = rewards.get(key) ?? { today: 0, week: 0, bonus: 0 };
    return { key, label: labels.get(key) ?? key, points_today: num(r?.today_points) + g.today, points_week: num(r?.week_points) + g.week, missions_cleared: num(r?.cleared_today), missions_today: num(r?.missions_today), ...(game?.enabled ? { on_time_bonus: g.bonus } : {}) };
  }).sort((a, b) => b.points_week - a.points_week || a.label.localeCompare(b.label));

  let people: any[] | null = null;
  if (settings.individual_board !== "off") {
    const list = await queryAllAsync(
      db,
      `SELECT u.display_name AS name, m.department, SUM(m.points) AS points
         FROM mission_days m JOIN users u ON u.id = CAST(substr(m.scope_key, 6) AS bigint)
        WHERE m.tenant_id = ? AND m.scope_key LIKE 'user:%' AND m.day = ?::date GROUP BY u.display_name, m.department ORDER BY SUM(m.points) DESC, u.display_name LIMIT 50`,
      [tenant, today]
    );
    people = list.filter((p: any) => settings.individual_board === "all" || !SHOP_FLOOR.has(p.department)).map((p: any) => ({ name: p.name, department: labels.get(p.department) ?? p.department, points: num(p.points) }));
  }
  return { enabled: true, day: today, departments, people };
}
