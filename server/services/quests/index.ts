// The quest log (D15): one feed of everything waiting for a person, whatever module raised it, as quests. It decides nothing and stores nothing about the
// business records: each source is read through the module that owns it, with the person's own permissions, and every action is the one that module offers
// (the client calls that module's endpoint, which checks again and writes its own outbox event, audit entry and links).
//
//   source               module                     kind
//   plan_alert           advanced-planning alerts   event (critical) or info
//   my_work              My work (tasks, approvals) decision or task
//   requisition_approval procurement requisitions   decision
//   order_approval       procurement orders         decision
//   mission              missions (today's three)   task, with progress and the mission bonus
//   notification         the inbox (unread)         info
//
// AI agent approvals live in the AI service, which the browser calls directly (as My work does); the client adds them to the log as kind "suggestion".
// A source that fails is reported as "could not load" (sources[name].status = "error"), never as zero items.
import { readFileSync } from "node:fs";
import { queryAllAsync, runAsync } from "../../db-async.js";
import { HttpError } from "../../validation.js";
import { hasAnyAccess } from "../access-control/engine.js";
import { listAlerts } from "../advanced-planning/alerts.ts";
import { getMyWork } from "../mywork.js";
import * as requisitions from "../procurement/requisitions.js";
import * as orders from "../procurement/orders.js";
import { missionsFor } from "../missions/index.ts";
import { homeOf } from "../personas/index.ts";
import { listInboxAsync } from "../notifications/inbox.js";
import { placeOfAlert, placeOfHome, placeOfSource } from "../game/places.ts";
import { publishGameEvent } from "../game/events.ts";
import { gameSettings } from "../missions/rewards.ts";
import { helperSuggestions } from "../helpers/index.ts";

type Db = any;
const MISSIONS = JSON.parse(readFileSync(new URL("../missions/missions.json", import.meta.url), "utf8"));
const PER_ITEM: number = MISSIONS.points.per_item;
const BONUS: number = MISSIONS.points.bonus_when_cleared;
const PROC = "/api/v1/procurement";
const PLANNING = "/api/advanced-planning";

export type QuestKind = "event" | "decision" | "task" | "suggestion" | "info";
export type Severity = "act" | "look" | "ok";
export interface QuestAction { id: string; label: string; method: string; path: string; body?: Record<string, unknown>; comment?: "optional" | "required"; comment_field?: string; confirm?: boolean }
export interface Quest {
  key: string;
  kind: QuestKind;
  place: string;
  title: string;
  impact: string;
  due_at: string | null;
  severity: Severity;
  reward: number;
  progress: { cleared: number; remaining: number; share: number } | null;
  actions: QuestAction[];
  source: { module: string; type: string; id: string | number; link: string | null };
  thread_ref: { type: string; id: string | number; orders?: string[] } | null;
}
export interface SourceState { status: "ok" | "error" | "forbidden"; total?: number; label: string }

const SOURCE_LABELS: Record<string, string> = {
  plan_alert: "Plan alerts",
  my_work: "My work",
  requisition_approval: "Purchase requests to approve",
  order_approval: "Purchase orders to approve",
  mission: "Today's missions",
  notification: "Unread notifications",
  helper: "Helpers' suggestions",
};

// a person may hold a right in one part of the organization only (a role given at a department): any part counts, as for the control tower; each source
// then lists only what that person may see
const may = async (db: Db, tenant: number, actor: any, resource: string, action = "read") => Boolean(await hasAnyAccess(db, actor, { tenantId: tenant, resource, action }));
const today = () => new Date().toISOString().slice(0, 10);
const addDays = (day: string, n: number) => { const d = new Date(`${day}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

/** The order of the log: events first, then what is due soonest (undated last), then the bigger reward. */
export function questOrder(a: Quest, b: Quest): number {
  const ev = Number(b.kind === "event") - Number(a.kind === "event");
  if (ev) return ev;
  const rank = { act: 0, look: 1, ok: 2 } as Record<string, number>;
  if (a.kind === "event" && rank[a.severity] !== rank[b.severity]) return rank[a.severity] - rank[b.severity]; // a critical event before a warning one
  const da = a.due_at ? Date.parse(a.due_at) : Number.POSITIVE_INFINITY;
  const dbt = b.due_at ? Date.parse(b.due_at) : Number.POSITIVE_INFINITY;
  if (da !== dbt) return da < dbt ? -1 : 1;
  return b.reward - a.reward || a.title.localeCompare(b.title);
}

// ── The sources ───────────────────────────────────────────────────────────────

async function fromPlanAlerts(db: Db, tenant: number, actor: any): Promise<Quest[]> {
  const { items } = await listAlerts(db, tenant, Number(actor.id), { status: "open" });
  return items.map((a: any): Quest => {
    const critical = a.severity === "critical";
    const orders = [...new Set<string>([...(a.impacted?.work_orders ?? []).flatMap((w: any) => w.customer_orders ?? []), ...(a.impacted?.shortages ?? []).flatMap((s: any) => s.customer_orders ?? [])])];
    const workOrders = (a.impacted?.work_orders ?? []).map((w: any) => w.number).filter(Boolean);
    const impact = orders.length ? `Customer order${orders.length > 1 ? "s" : ""} ${orders.slice(0, 3).join(", ")}${orders.length > 3 ? ", …" : ""}` : workOrders.length ? `Work order${workOrders.length > 1 ? "s" : ""} ${workOrders.slice(0, 3).join(", ")}` : a.cause || "";
    const actions: QuestAction[] = [];
    // D18: an event is played as a guided event quest; its ready fix stays one tap away
    if (critical || orders.length) actions.push({ id: "play", label: "Play this event", method: "GET", path: `/events/${a.id}` });
    if (a.fix_preview_id) actions.push({ id: "see_fix", label: "See the fix", method: "GET", path: `/planning/previews?focus=${a.fix_preview_id}` });
    actions.push({ id: "dismiss", label: "Dismiss", method: "POST", path: `${PLANNING}/alerts/${a.id}/dismiss`, body: {}, confirm: true });
    // an event: a critical alert, or one that will make customer orders late (the game's reading; the alert's own severity is not changed)
    const event = critical || orders.length > 0;
    return {
      key: `plan_alert:${a.id}`,
      kind: event ? "event" : "info",
      place: placeOfAlert(a),
      title: a.title,
      impact,
      due_at: null,
      severity: critical ? "act" : "look",
      reward: event ? BONUS : PER_ITEM,
      progress: null,
      actions,
      source: { module: "advanced-planning", type: "plan_alert", id: a.id, link: "/planning/alerts" },
      thread_ref: { type: "plan_alert", id: a.id, orders },
    };
  });
}

async function fromMyWork(db: Db, tenant: number, actor: any, home: string): Promise<{ items: Quest[]; sources: Record<string, any> }> {
  const work = await getMyWork(db, { tenantId: tenant, actor, query: { pageSize: 100 } });
  const items = (work.items ?? []).map((i: any): Quest => {
    const decision = i.kind === "approval";
    const ref = i.reference ?? null;
    return {
      key: `my_work:${i.source}:${i.source_id}`,
      kind: decision ? "decision" : "task",
      place: placeOfSource(i.source, home),
      title: i.title,
      impact: [i.description, ref?.label].filter(Boolean).join(" · "),
      due_at: i.due_at ?? null,
      severity: i.overdue ? "act" : i.due_soon || i.attention ? "look" : "ok",
      reward: PER_ITEM,
      progress: null,
      // exactly what My work offers (the same ids, methods and paths); the history view is not a quest action
      actions: (i.actions ?? []).filter((x: any) => x.id !== "history"),
      source: { module: "my_work", type: i.source, id: i.source_id, link: i.link ?? "/my-work" },
      thread_ref: ref ? { type: ref.type, id: ref.id } : null,
    };
  });
  return { items, sources: work.sources ?? {} };
}

const decisionActions = (base: string): QuestAction[] => [
  { id: "approve", label: "Approve", method: "POST", path: `${base}/decide`, body: { decision: "approve" }, comment: "optional", comment_field: "reason", confirm: true },
  { id: "return", label: "Return for changes", method: "POST", path: `${base}/decide`, body: { decision: "return" }, comment: "required", comment_field: "reason", confirm: true },
  { id: "reject", label: "Reject", method: "POST", path: `${base}/decide`, body: { decision: "reject" }, comment: "required", comment_field: "reason", confirm: true },
];

async function fromRequisitionApprovals(db: Db, tenant: number, actor: any): Promise<Quest[]> {
  const { items } = await requisitions.approvalInbox(db, tenant, actor);
  return items.map((r: any): Quest => ({
    key: `requisition_approval:${r.number}`,
    kind: "decision",
    place: placeOfSource("procurement.requisition"),
    title: `Approve purchase request ${r.number}${r.title ? `: ${r.title}` : ""}`,
    impact: [r.stage?.label ? `Stage: ${r.stage.label}` : "", r.need_by ? `needed by ${String(r.need_by).slice(0, 10)}` : ""].filter(Boolean).join(" · "),
    due_at: r.need_by ? String(r.need_by).slice(0, 10) : null,
    severity: "look",
    reward: PER_ITEM,
    progress: null,
    actions: decisionActions(`${PROC}/requisitions/${encodeURIComponent(r.number)}`),
    source: { module: "procurement", type: "requisition", id: r.number, link: `/procurement/requisitions?view=waiting` },
    thread_ref: { type: "proc_requisition", id: r.number },
  }));
}

async function fromOrderApprovals(db: Db, tenant: number, actor: any): Promise<Quest[]> {
  const { items } = await orders.approvalInbox(db, tenant, actor);
  return items.map((o: any): Quest => ({
    key: `order_approval:${o.number}`,
    kind: "decision",
    place: placeOfSource("procurement.order"),
    title: `Approve purchase order ${o.number}${o.vendor_name ? ` for ${o.vendor_name}` : ""}`,
    impact: o.stage?.label ? `Stage: ${o.stage.label}` : "",
    due_at: null,
    severity: "look",
    reward: PER_ITEM,
    progress: null,
    actions: decisionActions(`${PROC}/orders/${encodeURIComponent(o.number)}`),
    source: { module: "procurement", type: "order", id: o.number, link: `/procurement/orders?view=waiting` },
    thread_ref: { type: "proc_order", id: o.number },
  }));
}

async function fromMissions(db: Db, tenant: number, actor: any): Promise<Quest[]> {
  const m = await missionsFor(db, tenant, actor);
  if (!m.enabled) return [];
  const place = placeOfHome(m.department);
  return m.items.filter((x: any) => x.state === "open").map((x: any): Quest => ({
    key: `mission:${x.key}`,
    kind: "task",
    place,
    title: x.title,
    impact: `${x.text}: ${x.remaining} left${x.cleared ? `, ${x.cleared} cleared today` : ""}`,
    due_at: `${m.day}T23:59:59.000Z`,
    severity: "ok",
    reward: x.remaining * PER_ITEM + BONUS,
    progress: { cleared: x.cleared, remaining: x.remaining, share: x.progress },
    actions: [{ id: "open", label: "Open", method: "GET", path: x.to }],
    source: { module: "missions", type: "mission", id: x.key, link: x.to },
    thread_ref: null,
  }));
}

async function fromNotifications(db: Db, tenant: number, actor: any, home: string): Promise<Quest[]> {
  const page: any = await listInboxAsync(db, Number(actor.id), tenant, { unread: "true", pageSize: 50 });
  return (page?.items ?? []).map((n: any): Quest => ({
    key: `notification:${n.id}`,
    kind: "info",
    place: n.object_type ? placeOfSource(String(n.object_type), home) : home,
    title: n.subject || "Notification",
    impact: n.object_name ? `${n.object_type ?? ""} ${n.object_name}`.trim() : "",
    due_at: null,
    severity: n.priority === "urgent" || n.priority === "high" ? "look" : "ok",
    reward: 0,
    progress: null,
    actions: [{ id: "mark_read", label: "Mark as read", method: "PUT", path: `/api/notifications/${n.id}/read`, body: {} }],
    source: { module: "notifications", type: "notification", id: n.id, link: n.deep_link || "/notifications" },
    thread_ref: n.object_type && n.object_id ? { type: String(n.object_type), id: String(n.object_id) } : null,
  }));
}

// ── The feed ──────────────────────────────────────────────────────────────────

/** The quest keys this person put aside ("Not now") until a day after today. */
async function snoozed(db: Db, tenant: number, userId: number, day: string): Promise<Set<string>> {
  const rows = await queryAllAsync(db, "SELECT quest_key FROM quest_snoozes WHERE tenant_id = ? AND user_id = ? AND until_date > ?::date", [tenant, userId, day]);
  return new Set(rows.map((r: any) => String(r.quest_key)));
}

/**
 * The person's quests. `overrides` replaces one source's loader (tests use it to make a source fail); the permission check in front of each source stays.
 */
export async function questsFor(db: Db, tenantId: number, actor: { id: number; [k: string]: any }, { day = today(), place, overrides = {} }: { day?: string; place?: string; overrides?: Record<string, () => Promise<Quest[]>> } = {}) {
  const tenant = Number(tenantId);
  if (!tenant) throw new HttpError(409, "Select a customer to see your quests");
  const home = placeOfHome((await homeOf(db, tenant, Number(actor.id))).home_key);
  const sources: Record<string, SourceState> = {};
  const all: Quest[] = [];
  const run = async (name: string, allowed: boolean, own: () => Promise<Quest[]>) => {
    const load = overrides[name] ?? own;
    if (!allowed) { sources[name] = { status: "forbidden", label: SOURCE_LABELS[name] }; return; }
    try {
      const items = await load();
      all.push(...items);
      sources[name] = { status: "ok", total: items.length, label: SOURCE_LABELS[name] };
    } catch (err) {
      console.error(`[quests] source ${name} failed`, err);
      sources[name] = { status: "error", label: SOURCE_LABELS[name] };
    }
  };
  // one source after another on the request's connection (a source run alongside others could fail under load and look like missing work)
  const steps: Array<() => Promise<void>> = [
    async () => run("plan_alert", await may(db, tenant, actor, "iam.advanced-planning.previews"), () => fromPlanAlerts(db, tenant, actor)),
    async () => run("my_work", true, async () => {
      const r = await fromMyWork(db, tenant, actor, home);
      // a My work source that failed is a failed quest source too: never a silent zero
      if (Object.values(r.sources).some((s: any) => s?.status === "error")) throw new Error("a My work source could not be read");
      return r.items;
    }),
    async () => run("requisition_approval", await may(db, tenant, actor, "iam.procurement.requisition-approval", "execute"), () => fromRequisitionApprovals(db, tenant, actor)),
    async () => run("order_approval", await may(db, tenant, actor, "iam.procurement.order-approval", "execute"), () => fromOrderApprovals(db, tenant, actor)),
    async () => run("mission", true, () => fromMissions(db, tenant, actor)),
    async () => run("notification", true, () => fromNotifications(db, tenant, actor, home)),
    // D23: the helpers' suggestions (each helper reads only what the person may read)
    async () => run("helper", true, () => helperSuggestions(db, tenant, actor) as Promise<Quest[]>),
  ];
  for (const step of steps) await step();
  // a quote sent back is one quest (My work's): the unread message about the same quote is not a second one
  const waitingQuotes = new Set(all.filter((q) => q.source.module !== "notifications" && q.thread_ref?.type === "sales_quote").map((q) => String(q.thread_ref!.id)));
  for (let i = all.length - 1; i >= 0; i--) { const q = all[i]; if (q.source.module === "notifications" && q.thread_ref?.type === "sales_quote" && waitingQuotes.has(String(q.thread_ref.id))) all.splice(i, 1); }
  const hidden = await snoozed(db, tenant, Number(actor.id), day);
  const byKey = new Map<string, Quest>();
  for (const q of all) if (!byKey.has(q.key) && !hidden.has(q.key)) byKey.set(q.key, q);
  let items = [...byKey.values()];
  if (place) items = items.filter((q) => q.place === place);
  items.sort(questOrder);
  const missions = all.filter((q) => q.kind === "task" && q.source.module === "missions");
  return {
    day,
    home_place: home,
    // D21: rewards are shown only while the customer has the game on
    rewards_shown: (await gameSettings(db, tenant).catch(() => ({ enabled: false }))).enabled,
    items,
    open: items.length,
    done_today: missions.reduce((t, m) => t + (m.progress?.cleared ?? 0), 0),
    snoozed: hidden.size,
    sources,
  };
}

/** "Not now": hide one quest for this person until the next day (or a later day). The business record is not touched. */
export async function snoozeQuest(db: Db, tenantId: number, actor: { id: number }, key: string, { until, day = today() }: { until?: string; day?: string } = {}) {
  const tenant = Number(tenantId);
  const questKey = String(key ?? "").trim();
  if (!questKey || questKey.length > 200 || !/^[a-z_]+:/.test(questKey)) throw new HttpError(400, "That is not a quest");
  const untilDate = until && /^\d{4}-\d{2}-\d{2}$/.test(until) && until > day ? until : addDays(day, 1);
  await runAsync(
    db,
    "INSERT INTO quest_snoozes (tenant_id, user_id, quest_key, until_date) VALUES (?, ?, ?, ?::date) ON CONFLICT (tenant_id, user_id, quest_key) DO UPDATE SET until_date = EXCLUDED.until_date, created_at = now()",
    [tenant, Number(actor.id), questKey, untilDate]
  );
  await publishGameEvent(db, { eventType: "GameQuestSnoozed", objectType: "quest_snooze", objectId: `${actor.id}:${questKey}`, tenantId: tenant, payload: { quest_key: questKey, until_date: untilDate, user_id: Number(actor.id) } }, actor);
  return { key: questKey, until_date: untilDate };
}
