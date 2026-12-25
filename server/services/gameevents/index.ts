// Event quests (D18): an open plan alert played as a short guided event: the story, what it hits, the moves with their chance, then go. Everything here is
// read from the module that owns it (the alert and its impact from the plan watcher, the moves from the plan previews and their scorecards, the supplier's
// record from procurement analytics, the chances from the simulator); the only thing kept is the simulation of the moves (event_runs), so it is not run
// again when the event is reopened. "Go" commits through the plan previews, which check who may commit; a person who may not is offered to send the move
// to the planning head, never forced.
import { readFileSync } from "node:fs";
import { queryAllAsync, queryOneAsync, runAsync } from "../../db-async.js";
import { HttpError } from "../../validation.js";
import { resolveConfigAsync } from "../config.js";
import { listAlerts } from "../advanced-planning/alerts.ts";
import { commitPreview, getPreview } from "../advanced-planning/previews.ts";
import { isPlanOwner } from "../personas/index.ts";
import { scorecards } from "../procurement/analytics.js";
import { buildScenario } from "../simulation/snapshot.ts";
import { simulateNow, simulatorConfigured } from "../simulation/runs.ts";
import { placeOfAlert, placeSettings } from "../game/places.ts";
import { publishGameEvent } from "../game/events.ts";
import { deliverDirectAsync } from "../notifications/delivery.js";

type Db = any;
const NAMES: Array<{ match: string; name: string; verb: string }> = JSON.parse(readFileSync(new URL("./names.json", import.meta.url), "utf8")).rules;
const MISSIONS = JSON.parse(readFileSync(new URL("../missions/missions.json", import.meta.url), "utf8"));
const num = (x: unknown) => Number(x ?? 0);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const json = (v: unknown, fallback: any) => { if (v == null) return fallback; if (typeof v !== "string") return v; try { return JSON.parse(v); } catch { return fallback; } };

/** The plain name of an event, from what caused it ("Supplier storm", "Machine breakdown", ...). */
export function eventName(alert: { cause?: string; title?: string }): { name: string; verb: string } {
  const text = `${alert.cause ?? ""} ${alert.title ?? ""}`.toLowerCase();
  const hit = NAMES.find((r) => !r.match || new RegExp(r.match, "i").test(text)) ?? NAMES[NAMES.length - 1];
  return { name: hit.name, verb: hit.verb };
}

export interface Move {
  preview_id: number; name: string; line: string; status: string; ready: boolean;
  chance: number | null; chance_from: "scorecard" | "simulation" | null; orders_late: number | null; extra_cost: number | null; currency: string;
  must_agree: string[]; tags: string[]; simulated: { runs: number; on_time_runs: number } | null;
}

/**
 * The helper's pick: the move with the highest chance; a tie goes to the lower extra cost, then to the plan watcher's own fix. One rule, on the server, so
 * every screen agrees.
 */
export function pickMove(moves: Move[], fixId: number | null): Move | null {
  const ready = moves.filter((m) => m.ready && m.chance != null);
  if (!ready.length) return null;
  return [...ready].sort((a, b) => (b.chance! - a.chance!) || ((a.extra_cost ?? Infinity) - (b.extra_cost ?? Infinity)) || (Number(b.preview_id === fixId) - Number(a.preview_id === fixId)))[0];
}

async function setting(db: Db, tenant: number, key: string, fallback: number): Promise<number> {
  try { const v = Number((await resolveConfigAsync(db, key, { tenantId: tenant })).value); return Number.isFinite(v) && v > 0 ? v : fallback; } catch { return fallback; }
}

/** The alert, as this person sees it (only alerts for their personas), or 404. */
async function alertFor(db: Db, tenant: number, actor: any, id: unknown) {
  const all = (await listAlerts(db, tenant, Number(actor.id), { status: "all" })).items as any[];
  const alert = all.find((a) => a.id === Number(id));
  if (!alert) throw new HttpError(404, "Event not found");
  return alert;
}

/** The work orders the event hits (the late ones and those made for the hit customer orders). */
const hitWorkOrders = (alert: any): string[] => [...new Set<string>([...(alert.impacted?.work_orders ?? []).map((w: any) => w.number), ...(alert.impacted?.affected_work_orders ?? []).map((w: any) => w.number)].filter(Boolean))];

async function story(db: Db, tenant: number, alert: any) {
  const facts: Array<{ key: string; label: string; value: string; link: string | null }> = [];
  const shortages = alert.impacted?.shortages ?? [];
  const late = alert.impacted?.work_orders ?? [];
  const po = shortages.map((s: any) => /\b(PO-[A-Z0-9-]+)\b/.exec(String(s.note ?? ""))?.[1]).find(Boolean) ?? null;
  if (shortages.length) {
    const first = shortages[0];
    const when = /arrives (\d{4}-\d{2}-\d{2})/.exec(String(first.note ?? ""))?.[1];
    const due = /due date (\d{4}-\d{2}-\d{2})/.exec(String(first.note ?? ""))?.[1];
    const days = when && due ? Math.round((Date.parse(when) - Date.parse(due)) / 86400000) : null;
    facts.push({ key: "late", label: "What is late", value: `${first.item}${days != null && days > 0 ? `: ${plural(days, "day")} late` : ""}${po ? ` (${po})` : ""}`, link: po ? `/procurement/orders?order=${encodeURIComponent(po)}` : null });
  } else if (late.length) {
    facts.push({ key: "late", label: "What is late", value: `${late[0].number}${late[0].days_late ? `: ${plural(num(late[0].days_late), "day")} late` : ""}`, link: "/production" });
  }
  if (po) {
    const order = await queryOneAsync(db, "SELECT o.id, vd.code, vd.name, (SELECT l.item_id FROM proc_order_lines l WHERE l.order_id = o.id ORDER BY l.line_no LIMIT 1) AS item_id FROM proc_orders o JOIN mes_vendors vd ON vd.id = o.vendor_id WHERE o.tenant_id = ? AND o.number = ?", [tenant, po]);
    if (order) {
      try {
        const card = ((await scorecards(db, tenant, { vendor: order.code })) as any).items?.[0];
        const d = card?.delivery;
        facts.push({ key: "supplier", label: `${order.name}'s record`, value: d && (d.on_time + d.late) ? `${d.on_time} of ${d.on_time + d.late} recent deliveries on time` : "No deliveries to judge yet", link: `/procurement/analytics?vendor=${encodeURIComponent(order.code)}` });
      } catch { /* analytics not readable: no tile rather than a wrong one */ }
      if (order.item_id) {
        const alt = await queryOneAsync(db, "SELECT vd.code, vd.name, a.number FROM proc_agreement_lines l JOIN mes_purchase_agreements a ON a.id = l.agreement_id JOIN mes_vendors vd ON vd.id = a.vendor_id WHERE a.tenant_id = ? AND l.item_id = ? AND a.vendor_id <> (SELECT vendor_id FROM proc_orders WHERE id = ?) AND a.status IN ('SENT', 'EXECUTED') ORDER BY a.id LIMIT 1", [tenant, order.item_id, order.id]).catch(() => null);
        facts.push({ key: "alternate", label: "Approved alternate", value: alt ? `${alt.name} (${alt.number})` : "None on file", link: alt ? "/procurement/contracts" : null });
      }
    }
  }
  return facts;
}

async function hits(db: Db, tenant: number, alert: any) {
  const orders: string[] = alert.impacted?.customer_orders ?? [];
  const rows = orders.length ? await queryAllAsync(db, `SELECT d.external_ref, d.order_number, d.customer, d.quantity, d.due_date FROM ap_demand d WHERE d.tenant_id = ? AND (d.order_number IN (${orders.map(() => "?").join(",")}) OR d.external_ref IN (${orders.map(() => "?").join(",")}))`, [tenant, ...orders, ...orders]).catch(() => []) : [];
  const late = new Map<string, number>();
  for (const w of alert.impacted?.work_orders ?? []) for (const c of w.customer_orders ?? []) late.set(c, Math.max(late.get(c) ?? 0, num(w.days_late)));
  for (const s of alert.impacted?.shortages ?? []) {
    const when = /arrives (\d{4}-\d{2}-\d{2})/.exec(String(s.note ?? ""))?.[1];
    const due = /due date (\d{4}-\d{2}-\d{2})/.exec(String(s.note ?? ""))?.[1];
    const d = when && due ? Math.max(0, Math.round((Date.parse(when) - Date.parse(due)) / 86400000)) : 0;
    for (const c of s.customer_orders ?? []) late.set(c, Math.max(late.get(c) ?? 0, d));
  }
  const customer = orders.map((ref) => {
    const r: any = rows.find((x: any) => x.order_number === ref || x.external_ref === ref);
    return { kind: "customer_order", ref, customer: r?.customer ?? null, quantity: r ? num(r.quantity) : null, due: r?.due_date ? String(r.due_date).slice(0, 10) : null, days_late: late.get(ref) ?? null, link: `/orders/${encodeURIComponent(ref)}` };
  });
  const work = (alert.impacted?.work_orders ?? []).map((w: any) => ({ kind: "work_order", ref: w.number, days_late: num(w.days_late), due: w.due ?? null, link: "/production" }));
  return [...customer, ...work];
}

async function movesFor(db: Db, tenant: number, alert: any): Promise<Move[]> {
  const created = alert.created_at ? new Date(alert.created_at) : new Date(0);
  const rows = await queryAllAsync(db, "SELECT id FROM plan_previews WHERE tenant_id = ? AND (id = ? OR (status = 'Preview' AND created_at >= ?)) ORDER BY id", [tenant, alert.fix_preview_id ?? -1, created.toISOString()]);
  const committed = await queryOneAsync(db, "SELECT scorecard_json FROM plan_previews WHERE tenant_id = ? AND status = 'Committed' ORDER BY id DESC LIMIT 1", [tenant]);
  const base = json(committed?.scorecard_json, {});
  const owners = await queryAllAsync(db, "SELECT DISTINCT COALESCE(NULLIF(u.display_name, ''), u.username::text) AS name FROM personas p JOIN group_members gm ON gm.group_id = p.group_id JOIN users u ON u.id = gm.user_id WHERE p.tenant_id = ? AND p.plan_owner ORDER BY 1 LIMIT 3", [tenant]);
  const ownerNames = owners.map((o: any) => o.name);
  const moves: Move[] = [];
  for (const r of rows) {
    const p: any = await getPreview(db, tenant, r.id);
    const sc = p.scorecard ?? {};
    const ready = p.build_state === "ready" && Number.isFinite(Number(sc.orders_total));
    const total = num(sc.orders_total);
    const chance = ready && total ? num(sc.orders_on_time) / total : ready ? 1 : null;
    const extra = ready && base.order_value != null ? Math.round(num(sc.order_value) - num(base.order_value)) : ready ? num(sc.order_value) : null;
    const mustAgree = [`${ownerNames.length ? ownerNames.join(" or ") : "The planning head"} commits the plan`];
    if (num(sc.new_purchase_orders) > 0) mustAgree.push(`${plural(num(sc.new_purchase_orders), "new purchase request")} go through their approval`);
    moves.push({
      preview_id: p.id, name: p.id === alert.fix_preview_id ? "The ready fix" : p.name, line: p.change_note || p.name, status: p.status, ready,
      chance, chance_from: chance == null ? null : "scorecard", orders_late: ready ? num(sc.orders_late) : null, extra_cost: extra, currency: sc.currency || "",
      must_agree: mustAgree, tags: [], simulated: null,
    });
  }
  return moves;
}

/** A message to one known person through the notification service's own direct delivery (in the inbox, by the person's preferences). */
async function tell(db: Db, tenant: number, userId: number, m: { subject: string; body: string; alertId: number; name: string; priority: string }) {
  const user = await queryOneAsync(db, "SELECT id, username, display_name, email, organization_id, tenant_id FROM users WHERE id = ?", [userId]);
  if (!user) return null;
  return deliverDirectAsync(db, { user, tenantId: tenant, subject: m.subject, body: m.body, priority: m.priority, objectType: "plan_alert", objectId: String(m.alertId), objectName: m.name, deepLink: `/events/${m.alertId}` }).catch(() => null);
}

const keyOf = (ids: number[]) => [...ids].sort((a, b) => a - b).join(",");

/** The event: header, the four steps' data and the helper's pick. */
export async function eventFor(db: Db, tenantId: number, actor: any, alertId: unknown) {
  const tenant = Number(tenantId);
  const alert = await alertFor(db, tenant, actor, alertId);
  const place = placeOfAlert(alert);
  const named = (await placeSettings(db, tenant))[place];
  const { name, verb } = eventName(alert);
  const orders: string[] = alert.impacted?.customer_orders ?? [];
  const moves = await movesFor(db, tenant, alert);
  // the latest simulation of these moves, if one was played: its chances replace the scorecard's
  const seed = await setting(db, tenant, "planning.event_seed", 1);
  const runs = await setting(db, tenant, "planning.event_runs", 100);
  const saved = await queryOneAsync(db, "SELECT * FROM event_runs WHERE tenant_id = ? AND alert_id = ? AND preview_key = ? AND seed = ? AND runs = ?", [tenant, alert.id, keyOf(moves.map((m) => m.preview_id)), seed, runs]);
  const results = json(saved?.results, {});
  for (const m of moves) {
    const r = results[String(m.preview_id)];
    if (r && num(r.runs) > 0) { m.simulated = { runs: num(r.runs), on_time_runs: num(r.on_time_runs) }; if (saved.state === "done") { m.chance = num(r.on_time_runs) / num(r.runs); m.chance_from = "simulation"; } }
  }
  const pick = pickMove(moves, alert.fix_preview_id);
  const cheapest = [...moves].filter((m) => m.extra_cost != null).sort((a, b) => a.extra_cost! - b.extra_cost!)[0];
  for (const m of moves) {
    if (pick && m.preview_id === pick.preview_id) m.tags.push("Suggested");
    if (m.extra_cost != null && m.extra_cost <= 0) m.tags.push("Free");
    else if (cheapest && m.preview_id === cheapest.preview_id && moves.length > 1) m.tags.push("Cheaper");
  }
  const reason = pick ? `${pick.name} keeps ${pick.chance != null ? `${Math.round(pick.chance * 100)}%` : "most"} of the orders on time${pick.extra_cost != null ? (pick.extra_cost > 0 ? ` for ${pick.extra_cost} more` : " at no extra cost") : ""}${pick.chance_from === "simulation" ? ` (in ${pick.simulated!.on_time_runs} of ${pick.simulated!.runs} simulated runs every order was on time)` : ""}.` : "No move is ready yet.";
  return {
    id: alert.id,
    status: alert.status,
    name,
    title: `Event: ${name}`,
    goal: orders.length ? `${verb} ${plural(orders.length, "customer order")} on time` : "Keep the plan on time",
    due_at: null,
    reward: num(MISSIONS.points.bonus_when_cleared) * (alert.severity === "critical" ? 2 : 1),
    place, helper: { name: named.helper_name, color: named.helper_color, place_name: named.name },
    story: { says: alert.cause || alert.title, title: alert.title, facts: await story(db, tenant, alert) },
    hits: await hits(db, tenant, alert),
    moves,
    pick: pick ? { preview_id: pick.preview_id, reason } : null,
    simulation: { configured: simulatorConfigured(), seed, runs, state: saved?.state ?? null, message: saved?.message ?? "", run_id: saved ? Number(saved.id) : null },
    may_commit: await isPlanOwner(db, tenant, Number(actor.id)),
    plan_owners: (await queryAllAsync(db, "SELECT DISTINCT u.id, COALESCE(NULLIF(u.display_name, ''), u.username::text) AS name FROM personas p JOIN group_members gm ON gm.group_id = p.group_id JOIN users u ON u.id = gm.user_id WHERE p.tenant_id = ? AND p.plan_owner ORDER BY 2 LIMIT 5", [tenant])).map((u: any) => ({ id: Number(u.id), name: u.name })),
  };
}

/** One run counts as on time when none of the event's work orders finished after its due date, or was unfinished after it. */
export function runOnTime(result: { meta: any; kpis: any }, workOrders: string[]): boolean {
  const orders: Array<{ number: string; due_min: number; release_min?: number }> = result.meta?.orders ?? [];
  const lead: Record<string, number> = result.kpis?.lead_time_by_order ?? {};
  const horizon = num(result.meta?.days) * 1440;
  const watched = orders.filter((o) => workOrders.includes(o.number));
  if (!watched.length) return num(result.kpis?.late_orders) === 0;
  return watched.every((o) => {
    const hours = lead[o.number];
    if (hours == null) return num(o.due_min) > horizon; // unfinished: on time only if it was not due yet
    return num(o.release_min) + hours * 60 <= num(o.due_min);
  });
}

/**
 * "Play 30 days forward": every move's plan is simulated with the same seeds and number of runs (the planning setting), once per (alert, moves, seed,
 * runs); a repeat returns what was kept. The runs go on in the background; the event shows progress, then the chances.
 */
export async function playForward(db: Db, tenantId: number, actor: any, alertId: unknown, { simulate = simulateNow, build = buildScenario, wait = false }: { simulate?: typeof simulateNow; build?: (db: Db, tenant: number, input: any) => Promise<{ snapshot: unknown }>; wait?: boolean } = {}) {
  const tenant = Number(tenantId);
  const alert = await alertFor(db, tenant, actor, alertId);
  const moves = (await movesFor(db, tenant, alert)).filter((m) => m.ready);
  if (!moves.length) throw new HttpError(409, "No move is ready to play forward yet");
  if (simulate === simulateNow && !simulatorConfigured()) throw new HttpError(503, "The simulator is not switched on for this installation. The chances shown are the plan previews' own.");
  const seed = await setting(db, tenant, "planning.event_seed", 1);
  const runs = Math.min(1000, await setting(db, tenant, "planning.event_runs", 100));
  const days = Math.min(60, await setting(db, tenant, "planning.event_days", 30));
  const key = keyOf(moves.map((m) => m.preview_id));
  const existing = await queryOneAsync(db, "SELECT * FROM event_runs WHERE tenant_id = ? AND alert_id = ? AND preview_key = ? AND seed = ? AND runs = ?", [tenant, alert.id, key, seed, runs]);
  if (existing && existing.state !== "failed") return { run_id: Number(existing.id), state: existing.state, reused: true };
  const made = existing
    ? (await runAsync(db, "UPDATE event_runs SET state = 'running', results = '{}'::jsonb, message = '', updated_at = now() WHERE id = ?", [existing.id]), { id: existing.id })
    : await queryOneAsync(db, "INSERT INTO event_runs (tenant_id, alert_id, preview_ids, preview_key, seed, runs, created_by) VALUES (?, ?, ?::jsonb, ?, ?, ?, ?) RETURNING id", [tenant, alert.id, JSON.stringify(moves.map((m) => m.preview_id)), key, seed, runs, actor?.id ?? null]);
  const id = Number(made.id);
  const watched = hitWorkOrders(alert);
  const work = (async () => {
    const results: Record<string, { runs: number; on_time_runs: number }> = {};
    try {
      for (const m of moves) {
        const p: any = await getPreview(db, tenant, m.preview_id);
        results[String(m.preview_id)] = { runs: 0, on_time_runs: 0 };
        for (let i = 0; i < runs; i += 1) {
          const built = await build(db, tenant, { days, seed: seed + i, name: `Event ${alert.id}: ${m.name}`, runId: p.run_id });
          const out = await simulate(built.snapshot);
          results[String(m.preview_id)].runs += 1;
          if (runOnTime(out, watched)) results[String(m.preview_id)].on_time_runs += 1;
          if (i % 10 === 9) await runAsync(db, "UPDATE event_runs SET results = ?::jsonb, updated_at = now() WHERE id = ?", [JSON.stringify(results), id]);
        }
      }
      await runAsync(db, "UPDATE event_runs SET state = 'done', results = ?::jsonb, updated_at = now() WHERE id = ?", [JSON.stringify(results), id]);
      await publishGameEvent(db, { eventType: "GameEventRunSaved", objectType: "event_run", objectId: id, tenantId: tenant, payload: { alert_id: alert.id, preview_ids: moves.map((m) => m.preview_id), seed, runs, results } }, actor);
    } catch (error: any) {
      await runAsync(db, "UPDATE event_runs SET state = 'failed', results = ?::jsonb, message = ?, updated_at = now() WHERE id = ?", [JSON.stringify(results), String(error?.message ?? error).slice(0, 300), id]);
    }
  })();
  if (wait) await work;
  return { run_id: id, state: wait ? (await queryOneAsync(db, "SELECT state FROM event_runs WHERE id = ?", [id])).state : "running", reused: false };
}

/**
 * "Go": the chosen move. A person who may commit commits the preview through the plan previews (which raise the purchase requests and release the orders
 * as they always do); the person's other ticked calls (tell sales) go through the notifications. A person who may not commit gets an approval sent to
 * the planning head instead: a notification with the move, never a commit.
 */
export async function goMove(db: Db, tenantId: number, actor: any, alertId: unknown, body: { preview_id?: number; tell_sales?: boolean; send_to?: number; reason?: string } = {}, ip: string | null = null) {
  const tenant = Number(tenantId);
  const alert = await alertFor(db, tenant, actor, alertId);
  const moves = await movesFor(db, tenant, alert);
  const move = moves.find((m) => m.preview_id === Number(body.preview_id));
  if (!move) throw new HttpError(422, "Pick one of this event's moves");
  const { name } = eventName(alert);
  if (!(await isPlanOwner(db, tenant, Number(actor.id)))) {
    const owners = await queryAllAsync(db, "SELECT DISTINCT u.id FROM personas p JOIN group_members gm ON gm.group_id = p.group_id JOIN users u ON u.id = gm.user_id WHERE p.tenant_id = ? AND p.plan_owner", [tenant]);
    const to = body.send_to ? owners.find((o: any) => Number(o.id) === Number(body.send_to)) : owners[0];
    if (!to) throw new HttpError(409, "Only the planning head can commit, and no planning head is named yet");
    await tell(db, tenant, Number(to.id), { subject: `${name}: please commit "${move.name}"`, body: `${actor.display_name ?? actor.username ?? "A planner"} asks you to commit the move "${move.name}" for the event "${alert.title}". Open the event to see the moves and commit.`, alertId: alert.id, name, priority: "high" });
    return { committed: false, sent_to: Number(to.id), message: "Only the planning head can commit. The move was sent to them for approval." };
  }
  const result: any = await commitPreview(db, tenant, move.preview_id, { reason: body.reason || `${name}: ${move.name}` }, actor, ip);
  if (body.tell_sales !== false) {
    const sales = await queryAllAsync(db, "SELECT DISTINCT gm.user_id AS id FROM personas p JOIN group_members gm ON gm.group_id = p.group_id WHERE p.tenant_id = ? AND p.home_key IN ('demand') LIMIT 10", [tenant]);
    for (const s of sales) await tell(db, tenant, Number(s.id), { subject: `${name} cleared: the plan was updated`, body: `The move "${move.name}" was committed for "${alert.title}". Check the promised dates of the customer orders it touched.`, alertId: alert.id, name, priority: "normal" });
  }
  return { committed: true, preview: result?.preview ?? null, message: `${name}: "${move.name}" is committed. The alert closes when the plan watcher next looks.` };
}
