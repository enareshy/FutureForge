// The plan watcher and the alerts (D5). When something the plan depends on changes (a delivery date, a rejected receipt, a machine going down, a new customer
// order, a stock adjustment, planning values), the committed plan is looked at again with the engines that already exist: the MRP run (is anything now short?) and
// the finite scheduler of the released work orders (does any now finish after its due date?). A break that was not already there when the plan was committed
// becomes one alert in plain words, naming the work orders and customer orders it touches, for the personas it concerns, with a fix preview made at once.
// The alert clears by itself when the committed plan no longer breaks that way.
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";
import { HttpError } from "../../validation.js";
import { writeAuditAsync } from "../audit.js";
import { resolveConfigAsync } from "../config.js";
import { acknowledge } from "../procurement/orders.js";
import { updateResource } from "../mes-core/resources.js";
import { receiveStock } from "../mes-core/inventory.js";
import { receiveLot } from "../mes-core/identities.js";
import { buildProblem } from "../mes-core/planner/problem.js";
import { solve } from "../mes-core/planner/index.js";
import { personaIdsWith } from "../personas/audience.ts";
import { publishApEvent } from "./events.js";
import { onLive } from "./live.ts";
import { computeMulti, computeSingle } from "./planned-orders.js";
import { createPreview, enqueue } from "./previews.ts";
import { getSettings } from "./settings.js";
import { ADVANCED_PLANNING_RESOURCES as R } from "./constants.js";

type Db = any;
const DAY = 86400000;
const num = (x: unknown) => Number(x ?? 0);
const json = (v: unknown, fallback: any = {}) => { if (v === null || v === undefined) return fallback; if (typeof v !== "string") return v; try { return JSON.parse(v); } catch { return fallback; } };
const stamp = (v: unknown) => (v instanceof Date ? v.toISOString() : v ? String(v) : null);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** What happened, in words a person understands, by the event that told us. */
const CAUSES: Record<string, string> = {
  ProcOrderChanged: "A supplier changed a delivery date.",
  ProcOrderAcknowledged: "A supplier confirmed a delivery date.",
  ProcReceiptInspected: "A delivery was rejected at inspection.",
  MesResourceStatusChanged: "A machine is not available.",
  MesResourceBooked: "A machine is booked out.",
  MesStockMoved: "Stock was adjusted.",
  ApDemandChanged: "A customer order changed.",
  ApItemParamsChanged: "Planning values of an item changed.",
};

/** Events that only matter in some of their forms (a stock receipt or a reminder to a supplier changes nothing the plan depends on). */
const MATTERS: Record<string, (p: Record<string, any>) => boolean> = {
  MesStockMoved: (p) => String(p.kind ?? "").toUpperCase() === "ADJUST",
  ProcReceiptInspected: (p) => /reject/i.test(String(p.decision ?? "")),
  ProcOrderChanged: (p) => !["remind", "create"].includes(String(p.action ?? "")),
};

// ── Who is concerned ──────────────────────────────────────────────────────────

/** Everyone who looks after the plan: whoever may see previews. */
export { personaIdsWith };
export const planningPersonaIds = (db: Db, tenant: number) => personaIdsWith(db, tenant, R.previews, "read");

// ── Finding the breaks ────────────────────────────────────────────────────────

interface Break { key: string; kind: "late" | "short"; item?: string; work_order?: string; customer_orders: string[]; due?: string | null; finish?: string | null; days_late?: number; note?: string; quantity?: number }

/** Everything the committed plan now fails at, by a key that stays the same for the same break. */
async function mrpRun(db: Db, tenant: number): Promise<{ found: Map<string, Break>; used: string[] }> {
  const found = new Map<string, Break>();
  // what the MRP engine now finds short (a new customer order, less stock, a delivery that comes later, changed parameters); a break is the same break while its date and quantity are
  const settings = await getSettings(db, tenant);
  const planned = settings.multi_level ? await computeMulti(db, tenant, {}, settings) : await computeSingle(db, tenant, {}, settings);
  for (const o of planned.orders) {
    for (const p of o.pegging) {
      if (p.kind && p.kind !== "DEMAND") continue;
      const key = `short|${o.item}|${p.number}|${String(o.due_date).slice(0, 10)}|${num(o.quantity)}`;
      const b = found.get(key) ?? { key, kind: "short" as const, item: o.item, customer_orders: [p.number], quantity: 0, due: o.due_date };
      b.quantity = num(b.quantity) + num(p.quantity);
      found.set(key, b);
    }
  }
  // what the plan counts on but that is now late or undated: a delivery that comes after the day the plan needs it
  for (const r of planned.at_risk ?? []) {
    const why = (r.reasons ?? []).filter((x: string) => /arrives|no date/.test(x)).join("; ");
    if (!why) continue;
    const key = `late-supply|${r.item}|${String(r.due_date).slice(0, 10)}|${why}`;
    if (!found.has(key)) found.set(key, { key, kind: "short" as const, item: r.item, customer_orders: [...new Set<string>(r.roots ?? [])], quantity: num(r.quantity), due: r.due_date, note: why });
  }
  return { found, used: planned.purchase_used ?? [] };
}
const mrpBreaks = async (db: Db, tenant: number) => (await mrpRun(db, tenant)).found;

/** Everything the committed plan now fails at, by a key that stays the same for the same break. */
async function detect(db: Db, tenant: number): Promise<Map<string, Break>> {
  const found = await mrpBreaks(db, tenant);
  // 2. what the scheduler now finds late among the released work orders (a delivery that comes later, a machine that is gone)
  const problem = await buildProblem(db, tenant, { profile: { rule: "EDD", direction: "FORWARD", mode: "REPLAN", material: "WAIT", horizon_days: 180 }, now: new Date() });
  if (problem.operations.length) {
    const solved = await solve(problem);
    const finish = new Map<string, string>();
    for (const p of solved.placements) {
      const op = problem.operations.find((x: any) => x.id === p.operationId);
      if (!op) continue;
      const cur = finish.get(op.workOrderNumber);
      if (!cur || p.end > cur) finish.set(op.workOrderNumber, p.end);
    }
    const unplaced = new Map<string, string>();
    for (const u of solved.unplaced) { const op = problem.operations.find((x: any) => x.id === u.operationId); if (op) unplaced.set(op.workOrderNumber, u.reason); }
    const due = new Map<string, string | null>();
    for (const op of problem.operations) due.set(op.workOrderNumber, op.dueDate ?? null);
    const numbers = [...due.keys()];
    const refs = new Map<string, string>();
    if (numbers.length) for (const r of await queryAllAsync(db, `SELECT number, reference FROM mes_work_orders WHERE tenant_id = ? AND number IN (${numbers.map(() => "?").join(",")})`, [tenant, ...numbers])) refs.set(r.number, r.reference || "");
    for (const wo of numbers) {
      const d = due.get(wo);
      const f = finish.get(wo) ?? null;
      const lateBy = d && f && Date.parse(f) > Date.parse(d) ? Math.ceil((Date.parse(f) - Date.parse(d)) / DAY) : 0;
      if (!lateBy && !unplaced.has(wo)) continue;
      const key = `late|${wo}`;
      found.set(key, { key, kind: "late", work_order: wo, customer_orders: (refs.get(wo) ?? "").split(",").map((x) => x.trim()).filter(Boolean), due: d ? d.slice(0, 10) : null, finish: f ? f.slice(0, 10) : null, days_late: lateBy, note: unplaced.get(wo) });
    }
  }
  return found;
}

async function baselineOf(db: Db, tenant: number): Promise<Set<string> | null> {
  const r = await queryOneAsync(db, "SELECT keys_json FROM plan_watch_state WHERE tenant_id = ?", [tenant]);
  return r ? new Set<string>(json(r.keys_json, [])) : null;
}
const saveBaseline = (db: Db, tenant: number, keys: Iterable<string>) =>
  runAsync(db, "INSERT INTO plan_watch_state (tenant_id, keys_json, updated_at) VALUES (?, ?::jsonb, now()) ON CONFLICT (tenant_id) DO UPDATE SET keys_json = EXCLUDED.keys_json, updated_at = now()", [tenant, JSON.stringify([...keys])]);

// ── Alerts ────────────────────────────────────────────────────────────────────

const publicAlert = (r: any) => ({
  id: Number(r.id), severity: r.severity, title: r.title, cause: r.cause, impacted: json(r.impacted_json, {}), persona_ids: json(r.personas_json, []).map(Number),
  fix_preview_id: r.fix_preview_id == null ? null : Number(r.fix_preview_id), status: r.status, created_at: stamp(r.created_at), closed_at: stamp(r.closed_at),
});

function wordsFor(breaks: Break[], cause: string) {
  const late = breaks.filter((b) => b.kind === "late");
  const short = breaks.filter((b) => b.kind === "short" && !b.note);
  const lateSupply = breaks.filter((b) => b.kind === "short" && b.note);
  const orders = [...new Set(breaks.flatMap((b) => b.customer_orders))];
  const parts: string[] = [];
  if (late.length === 1) parts.push(`Work order ${late[0].work_order} will finish ${late[0].days_late ? plural(late[0].days_late, "day") + " late" : "late"}`);
  else if (late.length) parts.push(`${plural(late.length, "work order")} will finish late (${late.slice(0, 3).map((b) => b.work_order).join(", ")}${late.length > 3 ? ", …" : ""})`);
  if (lateSupply.length) { const items = [...new Set(lateSupply.map((b) => b.item))]; parts.push(`${items.slice(0, 3).join(", ")}${items.length > 3 ? ", …" : ""} will arrive too late`); }
  if (short.length) parts.push(`${plural(short.length, "item")} short for customer orders`);
  const forOrders = orders.length ? ` — customer order${orders.length > 1 ? "s" : ""} ${orders.slice(0, 3).join(", ")}${orders.length > 3 ? ", …" : ""}` : "";
  return { title: `${parts.join("; ")}${forOrders}`.slice(0, 300), orders };
}

export async function listAlerts(db: Db, tenantId: number, userId: number, { status = "open" }: { status?: string } = {}) {
  const tenant = Number(tenantId);
  const mine = (await queryAllAsync(db, "SELECT p.id FROM personas p JOIN group_members gm ON gm.group_id = p.group_id WHERE p.tenant_id = ? AND gm.user_id = ?", [tenant, userId])).map((r: any) => Number(r.id));
  const rows = await queryAllAsync(db, `SELECT * FROM plan_alerts WHERE tenant_id = ?${status === "all" ? "" : " AND status = ?"} ORDER BY created_at DESC, id DESC LIMIT 100`, status === "all" ? [tenant] : [tenant, status]);
  const items = rows.map(publicAlert).filter((a: any) => a.persona_ids.some((id: number) => mine.includes(id)));
  return { items, total: items.length };
}

export async function dismissAlert(db: Db, tenantId: number, ref: unknown, actor: any = null, ip: string | null = null) {
  const tenant = Number(tenantId);
  const row = await queryOneAsync(db, "SELECT * FROM plan_alerts WHERE tenant_id = ? AND id = ?", [tenant, Number(ref)]);
  if (!row) throw new HttpError(404, "Alert not found");
  const done = await runAsync(db, "UPDATE plan_alerts SET status = 'dismissed', closed_at = now(), updated_at = now() WHERE id = ? AND status = 'open'", [row.id]);
  if (done.changes) await runAsync(db, "UPDATE notifications SET read_at = COALESCE(read_at, ?) WHERE object_type = 'plan_alert' AND object_id = ?", [new Date().toISOString(), String(row.id)]).catch(() => undefined); // its message in the bell is read with it
  if (done.changes) {
    // what was dismissed is accepted: it is not new the next time the plan is looked at
    const base = (await baselineOf(db, tenant)) ?? new Set<string>();
    for (const k of json(row.keys_json, [])) base.add(k);
    await saveBaseline(db, tenant, base);
    await writeAuditAsync(db, { actor, action: "advanced_planning.alert.dismiss", resourceType: "plan_alert", resourceId: row.id, ip, details: { title: row.title } });
    await publishApEvent(db, { eventType: "PlanAlertCleared", objectType: "plan_alert", objectId: row.id, tenantId: tenant, payload: { event: "plan.alert.cleared", alert_id: Number(row.id), reason: "dismissed", persona_ids: json(row.personas_json, []) } }, actor);
  }
  return publicAlert(await queryOneAsync(db, "SELECT * FROM plan_alerts WHERE id = ?", [row.id]));
}

/** Close one open alert: its message in the bell is read with it. True when this call closed it. */
async function clearAlert(db: Db, tenant: number, a: any, reason: "plan_ok" | "fixed") {
  const done = await runAsync(db, "UPDATE plan_alerts SET status = 'cleared', closed_at = now(), updated_at = now() WHERE id = ? AND status = 'open'", [a.id]);
  if (!done.changes) return false;
  await runAsync(db, "UPDATE notifications SET read_at = COALESCE(read_at, ?) WHERE object_type = 'plan_alert' AND object_id = ?", [new Date().toISOString(), String(a.id)]).catch(() => undefined);
  await publishApEvent(db, { eventType: "PlanAlertCleared", objectType: "plan_alert", objectId: a.id, tenantId: tenant, payload: { event: "plan.alert.cleared", alert_id: Number(a.id), reason, title: a.title, persona_ids: json(a.personas_json, []) } }, null);
  return true;
}

/** Look at the committed plan again. `rebaseline` (after a commit) takes what is broken now as the accepted state. */
export async function checkPlan(db: Db, tenantId: number, { causes = [] as string[], rebaseline = false }: { causes?: string[]; rebaseline?: boolean } = {}) {
  const tenant = Number(tenantId);
  if (!(await queryOneAsync(db, "SELECT id FROM plan_previews WHERE tenant_id = ? AND status = 'Committed'", [tenant]))) return { raised: null, cleared: 0 };
  const current = await detect(db, tenant);
  const base = rebaseline ? null : await baselineOf(db, tenant);
  if (base === null) await saveBaseline(db, tenant, current.keys());
  const accepted = base ?? new Set(current.keys());

  let cleared = 0;
  const open = await queryAllAsync(db, "SELECT * FROM plan_alerts WHERE tenant_id = ? AND status = 'open'", [tenant]);
  const covered = new Set<string>();
  for (const a of open) {
    const keys: string[] = json(a.keys_json, []);
    if (keys.some((k) => k.startsWith("floor|"))) continue; // a floor alert (a step not done) is closed when the step is done, not by the plan check
    if (keys.every((k) => !current.has(k))) {
      if (await clearAlert(db, tenant, a, "plan_ok")) cleared += 1;
    } else keys.forEach((k) => covered.add(k));
  }
  if (rebaseline) return { raised: null, cleared };

  const fresh = [...current.values()].filter((b) => !accepted.has(b.key) && !covered.has(b.key));
  if (!fresh.length) return { raised: null, cleared };
  const cause = [...new Set(causes.map((c) => CAUSES[c]).filter(Boolean))].join(" ") || "Something the plan depends on changed.";
  const { title, orders } = wordsFor(fresh, cause);
  const personas = [...new Set([...(await planningPersonaIds(db, tenant)), ...(causes.some((c) => c.startsWith("Proc")) ? await personaIdsWith(db, tenant, "iam.procurement.orders", "update") : [])])];
  // the work orders already made for those customer orders (their reference names the order)
  const made = orders.length ? await queryAllAsync(db, `SELECT number, reference, status FROM mes_work_orders WHERE tenant_id = ? AND status NOT IN ('COMPLETED', 'CLOSED', 'CANCELLED') ORDER BY number`, [tenant]) : [];
  const affectedWorkOrders = made.filter((w: any) => String(w.reference ?? "").split(",").some((r) => orders.includes(r.trim()))).slice(0, 50).map((w: any) => ({ number: w.number, reference: w.reference, status: w.status }));
  const impacted = {
    work_orders: fresh.filter((b) => b.kind === "late").map((b) => ({ number: b.work_order, due: b.due, finish: b.finish, days_late: b.days_late, customer_orders: b.customer_orders, note: b.note ?? "" })),
    shortages: fresh.filter((b) => b.kind === "short").map((b) => ({ item: b.item, quantity: b.quantity, customer_orders: b.customer_orders, note: b.note ?? "" })),
    affected_work_orders: affectedWorkOrders,
    customer_orders: orders,
  };
  const dedupe = fresh.map((b) => b.key).sort().join(",");
  let alertId: number;
  try {
    const made = await queryOneAsync(db, "INSERT INTO plan_alerts (tenant_id, severity, title, cause, impacted_json, personas_json, keys_json, dedupe_key) VALUES (?, ?, ?, ?, ?::jsonb, ?::jsonb, ?::jsonb, ?) RETURNING id",
      [tenant, impacted.work_orders.length ? "critical" : "warning", title, cause, JSON.stringify(impacted), JSON.stringify(personas), JSON.stringify(fresh.map((b) => b.key)), dedupe]);
    alertId = Number(made.id);
  } catch (error: any) {
    if (/plan_alerts_open_key|duplicate/i.test(String(error?.message))) return { raised: null, cleared };
    throw error;
  }
  // the fix: the plan worked out again with the change, ready to commit
  const fix = await createPreview(db, tenant, { name: `Fix: ${title}`.slice(0, 100), source: "alert", change_note: cause }, null, null, { wait: false });
  await runAsync(db, "UPDATE plan_alerts SET fix_preview_id = ?, updated_at = now() WHERE id = ?", [fix.id, alertId]);
  const alert = publicAlert(await queryOneAsync(db, "SELECT * FROM plan_alerts WHERE id = ?", [alertId]));
  // the bell: each person of the personas the alert is for gets it in their inbox, with a link to the alert (the alert list alone is not seen from every screen)
  try {
    const { deliverDirectAsync } = await import("../notifications/delivery.js");
    const people = personas.length ? await queryAllAsync(db, `SELECT DISTINCT u.id, u.username, u.email, u.tenant_id FROM personas p JOIN group_members gm ON gm.group_id = p.group_id JOIN users u ON u.id = gm.user_id WHERE p.tenant_id = ? AND p.id IN (${personas.map(() => "?").join(",")})`, [tenant, ...personas]) : [];
    // the managers and teams of the projects whose customer orders the alert hits get it too
    const { deliverPlanAlertToProjects } = await import("../projects/progress.js").catch(() => ({ deliverPlanAlertToProjects: async () => null }));
    await deliverPlanAlertToProjects(db, tenant, { alertId, title, cause, severity: alert.severity, orders }).catch(() => null);
    for (const u of people) await deliverDirectAsync(db, { user: u, tenantId: tenant, subject: title, body: cause, priority: alert.severity === "critical" ? "high" : "normal", objectType: "plan_alert", objectId: String(alertId), objectName: title, deepLink: `/events/${alertId}`, idempotencyKey: `plan-alert-${alertId}-${u.id}` });
  } catch { /* the alert stands even when the inbox cannot be written */ }
  await publishApEvent(db, { eventType: "PlanAlertRaised", objectType: "plan_alert", objectId: alertId, tenantId: tenant, payload: { event: "plan.alert.raised", alert_id: alertId, title, severity: alert.severity, cause, fix_preview_id: fix.id, customer_orders: orders, persona_ids: personas } }, null);
  return { raised: alert, cleared };
}

// ── The watcher ───────────────────────────────────────────────────────────────

const pending = new Map<number, { timer: NodeJS.Timeout; causes: Set<string> }>();

/** Start listening for the events that can break the plan (the list is the customer's setting). */
export function startPlanWatcher(db: Db): void {
  if (db.__watcher || process.env.LIVE_DISABLED === "1") return;
  const off = onLive((e) => {
    if (!e.tenant) return;
    void (async () => {
      try {
        const watched: string[] = json((await resolveConfigAsync(db, "planning.watched_events", { tenantId: e.tenant })).value, []);
        if (!watched.includes(e.type) || (MATTERS[e.type] && !MATTERS[e.type](e.payload))) return;
        const delay = Math.max(0, Number((await resolveConfigAsync(db, "planning.watch_delay_ms", { tenantId: e.tenant })).value) || 0);
        const slot = pending.get(e.tenant);
        if (slot) { slot.causes.add(e.type); return; } // one check for a burst of changes
        const causes = new Set<string>([e.type]);
        const timer = setTimeout(() => {
          pending.delete(e.tenant);
          void enqueue(e.tenant, () => checkPlan(db, e.tenant, { causes: [...causes] })).catch(() => undefined);
        }, delay);
        timer.unref?.();
        pending.set(e.tenant, { timer, causes });
      } catch {
        /* the watcher never takes the application down */
      }
    })();
  });
  db.__watcher = off;
  const close = db.close.bind(db);
  db.close = async () => { off(); for (const p of pending.values()) clearTimeout(p.timer); pending.clear(); db.__watcher = null; db.close = close; return close(); };
}

/**
 * After a commit: what is broken now is the plan's accepted state, and alerts the commit has settled clear.
 * An alert whose own fix was committed is closed too: the planner took that plan, and what is still late in it
 * (a supplier's date a re-plan cannot move) is now the accepted state, not news. A later change raises a new alert.
 */
export const settleAfterCommit = (db: Db, tenant: number, previewId: number | null = null) => enqueue(tenant, async () => {
  const result = await checkPlan(db, tenant, { rebaseline: true });
  if (previewId == null) return result;
  const fixed = await queryAllAsync(db, "SELECT * FROM plan_alerts WHERE tenant_id = ? AND status = 'open' AND fix_preview_id = ?", [Number(tenant), Number(previewId)]);
  for (const a of fixed) if (await clearAlert(db, Number(tenant), a, "fixed")) result.cleared += 1;
  return result;
});

// ── The test event ────────────────────────────────────────────────────────────

/**
 * "Supplier confirms late": the vendor of one open purchase order confirms a delivery `days` later (or earlier, when negative) than the date now held, through the
 * order's own acknowledge, so the same event and the same alert come as from a real supplier. Only for the customers the platform administrator has named, so tests
 * and presentations do not depend on timing. Without an order, the first open delivery of an item an open work order needs is used.
 */
export async function testEventsAllowed(db: Db, tenant: number): Promise<boolean> {
  const code = (await queryOneAsync(db, "SELECT code FROM organizations WHERE id = ?", [tenant]))?.code;
  const allowed: string[] = json((await resolveConfigAsync(db, "planning.test_event_tenants", { tenantId: tenant })).value, []);
  return Boolean(code && allowed.includes(code));
}

/** Which test events this customer may use (none outside the sample company). */
export async function listTestEvents(db: Db, tenantId: number) {
  const allowed = await testEventsAllowed(db, Number(tenantId));
  return { allowed, events: allowed ? [{ key: "supplier-late", label: "Supplier confirms late", path: "/test-events/supplier-late" }, { key: "machine-down", label: "Machine down", path: "/test-events/machine-down" }, { key: "machine-up", label: "Machine back up", path: "/test-events/machine-up" }, { key: "pallet-arrives", label: "Pallet arrives", path: "/test-events/pallet-arrives" }, { key: "new-enquiry", label: "New customer enquiry", path: "/test-events/new-enquiry" }, { key: "bad-pallet", label: "Truck arrives with a bad pallet", path: "/test-events/bad-pallet" }] : [] };
}

export async function supplierConfirmsLate(db: Db, tenantId: number, body: { order?: string; line_no?: number; days?: number } = {}, actor: any = null, ip: string | null = null) {
  const tenant = Number(tenantId);
  if (!(await testEventsAllowed(db, tenant))) throw new HttpError(403, "Test events are only available in the sample company");
  const days = Math.trunc(Number(body.days ?? (await resolveConfigAsync(db, "planning.test_delay_days", { tenantId: tenant })).value));
  if (!Number.isFinite(days) || days === 0 || Math.abs(days) > 365) throw new HttpError(422, "days must be a whole number of days, not zero");
  const base = ["o.tenant_id = ?", "o.sent_at IS NOT NULL", "s.received_quantity < s.quantity"];
  const params: unknown[] = [tenant];
  if (body.order) { base.push("o.number = ?"); params.push(String(body.order)); }
  if (body.line_no) { base.push("l.line_no = ?"); params.push(Number(body.line_no)); }
  const pick = (extra: string[], more: unknown[] = []) => queryOneAsync(db, `SELECT o.number, l.line_no, i.item_number, s.id AS schedule_id, s.due_date, COALESCE(s.confirmed_date, s.due_date) AS held
      FROM proc_orders o JOIN proc_order_lines l ON l.order_id = o.id JOIN pdm_items i ON i.id = l.item_id JOIN proc_order_schedules s ON s.order_line_id = l.id
     WHERE ${[...base, ...extra].join(" AND ")} ORDER BY COALESCE(s.confirmed_date, s.due_date), o.id, l.line_no LIMIT 1`, [...params, ...more]);
  // The delivery the plan really depends on: each open delivery is tried (inside a transaction that is rolled back) and the first whose move changes what the plan finds short is the one used;
  // failing that, the earliest open delivery of all.
  let row: any = null;
  if (!body.order && !body.line_no) {
    const run = await mrpRun(db, tenant);
    const before = new Set(run.found.keys());
    const used = run.used; // only the orders the plan counts on can break it, so only those are tried
    const candidates = await queryAllAsync(db, `SELECT o.number, l.line_no, i.item_number, s.id AS schedule_id, s.due_date, COALESCE(s.confirmed_date, s.due_date) AS held
        FROM proc_orders o JOIN proc_order_lines l ON l.order_id = o.id JOIN pdm_items i ON i.id = l.item_id JOIN proc_order_schedules s ON s.order_line_id = l.id
       WHERE ${[...base, ...(used.length ? [`o.number IN (${used.map(() => "?").join(",")})`] : [])].join(" AND ")} ORDER BY COALESCE(s.confirmed_date, s.due_date), o.id, l.line_no LIMIT 8`, [...params, ...used]);
    // all tried at once, each in its own transaction that is rolled back, so choosing costs one planning run, not one per delivery
    const tried = await Promise.all(candidates.map(async (c: any) => {
      const date = new Date(Date.parse(`${c.held}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);
      let changed = false;
      try {
        await transactionAsync(db, async () => {
          await runAsync(db, "UPDATE proc_order_schedules SET confirmed_date = ? WHERE id = ?", [date, c.schedule_id]);
          const after = await mrpBreaks(db, tenant);
          changed = [...after.keys()].some((k) => !before.has(k)) || [...before].some((k) => !after.has(k));
          throw new Error("try-only");
        });
      } catch (error: any) { if (!String(error?.message).includes("try-only")) throw error; }
      return changed;
    }));
    row = candidates.find((_: any, i: number) => tried[i]) ?? null;
  }
  row = row ?? (await pick([]));
  if (!row) throw new HttpError(409, "There is no open delivery on a sent purchase order to move");
  const date = new Date(Date.parse(`${row.held}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);
  await acknowledge(db, tenant, row.number, { confirmations: [{ line_no: Number(row.line_no), due_date: row.due_date, confirmed_date: date }], note: "Test event: supplier confirms late" }, actor, ip);
  await writeAuditAsync(db, { actor, action: "advanced_planning.test_event", resourceType: "proc_order", resourceId: row.number, ip, details: { event: "supplier_confirms_late", order: row.number, item: row.item_number, from: row.held, to: date } });
  return { order: row.number, line_no: Number(row.line_no), item: row.item_number, was: row.held, now: date, days };
}

/**
 * "Machine down" / "Machine back up": the status of one machine is changed through the machine's own update, so the same event, the same live message and the same plan check
 * come as from a real breakdown. Without a machine, the one with the most jobs waiting is taken. Only for the customers the platform administrator has named.
 */
async function pickMachine(db: Db, tenant: number, body: { machine?: string }, wanted: string) {
  if (body.machine) {
    const m = await queryOneAsync(db, "SELECT id, code, name, status FROM mes_resources WHERE tenant_id = ? AND resource_type = 'MACHINE' AND upper(code) = upper(?)", [tenant, String(body.machine)]);
    if (!m) throw new HttpError(404, `Machine ${body.machine} was not found`);
    return m;
  }
  const rows = await queryAllAsync(db, `SELECT r.id, r.code, r.name, r.status,
      (SELECT COUNT(*) FROM mes_resource_bookings b JOIN mes_work_order_operations o ON o.id = b.work_order_operation_id WHERE b.resource_id = r.id AND b.kind = 'JOB' AND o.status IN ('PENDING', 'IN_PROGRESS')) AS jobs
    FROM mes_resources r WHERE r.tenant_id = ? AND r.resource_type = 'MACHINE' AND r.status = ? ORDER BY jobs DESC, r.code LIMIT 1`, [tenant, wanted]);
  return rows[0] ?? null;
}

export async function machineDown(db: Db, tenantId: number, body: { machine?: string } = {}, actor: any = null, ip: string | null = null) {
  const tenant = Number(tenantId);
  if (!(await testEventsAllowed(db, tenant))) throw new HttpError(403, "Test events are only available in the sample company");
  const m = await pickMachine(db, tenant, body, "ACTIVE");
  if (!m) throw new HttpError(409, "There is no machine that is running to take down");
  if (m.status !== "ACTIVE") throw new HttpError(409, `${m.code} is already ${String(m.status).toLowerCase().replace("_", " ")}`);
  await updateResource(db, tenant, m.id, { status: "OUT_OF_SERVICE" }, actor, ip);
  await writeAuditAsync(db, { actor, action: "advanced_planning.test_event", resourceType: "mes_resource", resourceId: m.code, ip, details: { event: "machine_down", machine: m.code } });
  return { machine: m.code, name: m.name, was: m.status, now: "OUT_OF_SERVICE" };
}

export async function machineUp(db: Db, tenantId: number, body: { machine?: string } = {}, actor: any = null, ip: string | null = null) {
  const tenant = Number(tenantId);
  if (!(await testEventsAllowed(db, tenant))) throw new HttpError(403, "Test events are only available in the sample company");
  const m = await pickMachine(db, tenant, body, "OUT_OF_SERVICE");
  if (!m) throw new HttpError(409, "There is no machine that is down");
  if (m.status === "ACTIVE") throw new HttpError(409, `${m.code} is already running`);
  await updateResource(db, tenant, m.id, { status: "ACTIVE" }, actor, ip);
  await writeAuditAsync(db, { actor, action: "advanced_planning.test_event", resourceType: "mes_resource", resourceId: m.code, ip, details: { event: "machine_up", machine: m.code } });
  return { machine: m.code, name: m.name, was: m.status, now: "ACTIVE" };
}

/** Test event: a pallet is booked in at goods-in (a real stock receipt), so the living factory shows the forklift taking it to a rack. */
export async function palletArrives(db: Db, tenantId: number, body: { item?: string; quantity?: number } = {}, actor: any = null, ip: string | null = null) {
  const tenant = Number(tenantId);
  if (!(await testEventsAllowed(db, tenant))) throw new HttpError(403, "Test events are only available in the sample company");
  const place = await queryOneAsync(db, "SELECT code FROM mes_stock_locations WHERE tenant_id = ? AND status = 'ACTIVE' ORDER BY (CASE WHEN lower(code) LIKE '%goods%' OR lower(code) LIKE '%dock%' THEN 0 ELSE 1 END), code LIMIT 1", [tenant]);
  if (!place) throw new HttpError(409, "There is no stock location to book a pallet into");
  const items = body.item ? [{ item_number: body.item }] : await queryAllAsync(db, "SELECT item_number FROM pdm_items WHERE tenant_id = ? AND status = 'RELEASED' ORDER BY item_number LIMIT 25", [tenant]);
  const quantity = Number(body.quantity) > 0 ? Number(body.quantity) : 10;
  for (const it of items) {
    try {
      // an item tracked by lot arrives as a lot of its own (as a real delivery would), then that lot is booked in
      const tracked = await queryOneAsync(db, "SELECT t.mode FROM mes_item_tracking t JOIN pdm_items i ON i.id = t.item_id WHERE t.tenant_id = ? AND i.item_number = ?", [tenant, it.item_number]).catch(() => null);
      let lot_number: string | undefined;
      if (tracked?.mode === "SERIAL") continue;
      if (tracked?.mode === "LOT") {
        lot_number = `PAL-${new Date().toISOString().replace(/\D/g, "").slice(2, 14)}`;
        await receiveLot(db, tenant, { item: it.item_number, lot_number, quantity, supplier_ref: "Test event: pallet arrives" }, actor, ip);
      }
      const out: any = await receiveStock(db, tenant, { item: it.item_number, location: place.code, quantity, ...(lot_number ? { lot_number } : {}) }, actor, ip);
      await writeAuditAsync(db, { actor, action: "advanced_planning.test_event", resourceType: "mes_stock_location", resourceId: place.code, ip, details: { event: "pallet_arrives", item: it.item_number, quantity } });
      return { item: out.item_number ?? it.item_number, quantity, location: place.code };
    } catch { /* an item that needs a lot or serial cannot be received this way: try the next */ }
  }
  throw new HttpError(409, "No item could be received (every item is tracked by serial number, or none is released)");
}
