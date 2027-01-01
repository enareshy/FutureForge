// Plan previews and commit (D4). A planning run is a preview of the plan: anyone who may see planning sees the previews and their scorecards; only the plan owner
// (a person in a persona flagged plan_owner) turns one preview into the plan. Committing firms the preview's planned orders and releases them through release.js
// (work orders and requisitions), once, however often the button is pressed; the previously committed preview is superseded.
// Changing a planning input (lead time, lot size, safety stock, shifts of a work centre) saves it and builds a new preview in the background.
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";
import { HttpError } from "../../validation.js";
import { writeAuditAsync } from "../audit.js";
import { resolveConfigAsync } from "../config.js";
import { isPlanOwner } from "../personas/index.ts";
import { getSalesSettings } from "../sales/settings.ts";
import { updateShift, listShifts } from "../mes-core/calendar.js";
import { capacityView } from "./capacity.js";
import { stockByItem } from "./coverage-data.js";
import { publishApEvent } from "./events.js";
import { compareRuns } from "./runs.js";
import { getParams, saveParams } from "./params.js";
import { createPlanRun, listPlannedOrders, updatePlannedOrder } from "./planned-orders.js";
import { releasePlannedOrder } from "./release.js";
import { cancelWorkOrder } from "../mes-core/work-orders.js";
import { runWithRequestContext } from "../../request-context.js";
import { takeStep as requisitionStep } from "../procurement/requisitions.js";
import { abcClassify, economicOrderQuantity, meanAndDeviation, reorderPoint, safetyStock, type AbcClass } from "./science.ts";

type Db = any;
const bad = (message: string) => new HttpError(422, message);
const num = (x: unknown) => Number(x ?? 0);
const round = (x: number, d = 2) => { const f = 10 ** d; return Math.round(x * f) / f; };
const json = (v: unknown, fallback: any = {}) => { if (v === null || v === undefined) return fallback; if (typeof v !== "string") return v; try { return JSON.parse(v); } catch { return fallback; } };
const stamp = (v: unknown) => (v instanceof Date ? v.toISOString() : v ? String(v) : null);
const DAY = 86400000;
const today = () => new Date().toISOString().slice(0, 10);
const ms = (date: string) => Date.parse(`${date}T00:00:00Z`);
const chunks = <T>(list: T[], size = 400): T[][] => { const out: T[][] = []; for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size)); return out; };

// ── Scorecard ─────────────────────────────────────────────────────────────────

export interface Scorecard {
  as_of: string;
  currency: string;
  orders_total: number;
  orders_on_time: number;
  orders_late: number;
  late_days_total: number;
  utilisation: Array<{ code: string; name: string; utilisation_percent: number | null; load_minutes: number; available_minutes: number; overloaded: boolean }>;
  stock_value: number; // stock on hand now, at standard cost
  order_value: number; // what the planned orders add, at standard cost
  new_purchase_orders: number; // requisitions committing would create
  new_work_orders: number;
  missing_costs: number; // items with stock or orders but no standard cost
}

/** The numbers a person judges a preview by, worked out from the orders of its run. Late means the order has to start before the run's date. */
export async function scorecardOf(db: Db, tenant: number, runId: number): Promise<Scorecard> {
  const run = await queryOneAsync(db, "SELECT results_json FROM ap_runs WHERE id = ? AND tenant_id = ?", [runId, tenant]);
  const asOf: string = json(run?.results_json, {}).as_of || today();
  const orders = await queryAllAsync(db, "SELECT id, kind, item_id, quantity, start_date, due_date, plan_code FROM ap_planned_orders WHERE tenant_id = ? AND run_id = ? AND status <> 'CANCELLED'", [tenant, runId]);
  let late = 0;
  let lateDays = 0;
  for (const o of orders) {
    if (o.start_date && o.start_date < asOf) { late += 1; lateDays += Math.round((ms(asOf) - ms(o.start_date)) / DAY); }
  }

  const costs = new Map<number, number>();
  for (const r of await queryAllAsync(db, "SELECT item_id, standard_cost FROM sales_item_costs WHERE tenant_id = ?", [tenant])) costs.set(Number(r.item_id), num(r.standard_cost));
  const ordered = new Set<number>();
  let orderValue = 0;
  for (const o of orders) { const c = costs.get(Number(o.item_id)); if (c === undefined) ordered.add(Number(o.item_id)); else orderValue += num(o.quantity) * c; }
  const stockIds = [...costs.keys()];
  const stock = stockIds.length ? await stockByItem(db, tenant, stockIds) : new Map<number, number>();
  let stockValue = 0;
  for (const [id, q] of stock) stockValue += q * (costs.get(id) ?? 0);

  // Work centres: the load already there (released work orders) plus the route minutes of this preview's make orders, against the shifts, per work centre.
  const cap = await capacityView(db, tenant, { includeDemand: false });
  const extra = new Map<string, number>();
  const makePlans = [...new Set(orders.filter((o: any) => o.kind === "MAKE" && o.plan_code).map((o: any) => String(o.plan_code).toUpperCase()))];
  const route = new Map<string, Array<{ node: number; setup: number; per: number }>>();
  for (const code of makePlans) {
    const plan = await queryOneAsync(db, "SELECT id FROM mes_process_plans WHERE tenant_id = ? AND upper(code) = ? AND status = 'RELEASED' ORDER BY revision DESC LIMIT 1", [tenant, code]);
    route.set(code, plan ? (await queryAllAsync(db, "SELECT node_id, setup_minutes, run_minutes_per_unit FROM mes_operations WHERE plan_id = ? AND node_id IS NOT NULL", [plan.id])).map((r: any) => ({ node: Number(r.node_id), setup: num(r.setup_minutes), per: num(r.run_minutes_per_unit) })) : []);
  }
  const first = cap.buckets[0]?.start;
  const last = cap.buckets.at(-1)?.end;
  for (const o of orders) {
    if (o.kind !== "MAKE" || !o.plan_code || !first || !last) continue;
    const at = o.start_date && o.start_date > first ? o.start_date : first; // an order that should already have started loads the first period
    if (at >= last) continue;
    const bucket = cap.buckets.findIndex((b: any) => b.start <= at && at < b.end);
    if (bucket < 0) continue;
    for (const r of route.get(String(o.plan_code).toUpperCase()) ?? []) extra.set(`${r.node}`, (extra.get(`${r.node}`) ?? 0) + r.setup + r.per * num(o.quantity));
  }
  const utilisation = cap.centres.map((c: any) => {
    const available = c.buckets.reduce((t: number, b: any) => t + b.available_minutes, 0);
    const load = c.buckets.reduce((t: number, b: any) => t + b.load_minutes, 0) + (extra.get(String(c.node_id)) ?? 0);
    return { code: c.code, name: c.name, utilisation_percent: available > 0 ? round((load / available) * 100, 1) : null, load_minutes: round(load), available_minutes: round(available), overloaded: load > available + 1e-9 };
  });

  const settings = await getSalesSettings(db, tenant);
  return {
    as_of: asOf,
    currency: settings.currency,
    orders_total: orders.length,
    orders_on_time: orders.length - late,
    orders_late: late,
    late_days_total: lateDays,
    utilisation,
    stock_value: round(stockValue),
    order_value: round(orderValue),
    new_purchase_orders: orders.filter((o: any) => o.kind === "BUY").length,
    new_work_orders: orders.filter((o: any) => o.kind === "MAKE").length,
    missing_costs: ordered.size,
  };
}

// ── Previews ──────────────────────────────────────────────────────────────────

const SELECT = `SELECT p.*, COALESCE(NULLIF(u.display_name, ''), u.username::text) AS created_by_name,
  c.id AS commit_id, c.reason AS commit_reason, c.committed_at, c.committed_by, COALESCE(NULLIF(cu.display_name, ''), cu.username::text) AS committed_by_name
  FROM plan_previews p LEFT JOIN users u ON u.id = p.created_by LEFT JOIN plan_commits c ON c.preview_id = p.id LEFT JOIN users cu ON cu.id = c.committed_by`;

function publicPreview(r: any) {
  return {
    id: Number(r.id),
    name: r.name,
    status: r.status,
    build_state: r.build_state,
    build_error: r.build_error,
    source: r.source,
    change_note: r.change_note,
    run_id: r.run_id == null ? null : Number(r.run_id),
    scorecard: json(r.scorecard_json, {}),
    created_by: r.created_by == null ? null : Number(r.created_by),
    created_by_name: r.created_by_name ?? "",
    created_at: stamp(r.created_at),
    commit: r.commit_id == null ? null : { id: Number(r.commit_id), committed_by: r.committed_by == null ? null : Number(r.committed_by), committed_by_name: r.committed_by_name ?? "", reason: r.commit_reason, committed_at: stamp(r.committed_at) },
  };
}

async function requirePreview(db: Db, tenant: number, ref: unknown) {
  const id = Number(ref);
  const row = Number.isInteger(id) ? await queryOneAsync(db, `${SELECT} WHERE p.tenant_id = ? AND p.id = ?`, [tenant, id]) : null;
  if (!row) throw new HttpError(404, "Plan preview not found");
  return row;
}

export async function listPreviews(db: Db, tenantId: number, { status }: { status?: string } = {}) {
  const tenant = Number(tenantId);
  const rows = await queryAllAsync(db, `${SELECT} WHERE p.tenant_id = ?${status ? " AND p.status = ?" : ""} ORDER BY p.created_at DESC, p.id DESC LIMIT 200`, status ? [tenant, status] : [tenant]);
  return { items: rows.map(publicPreview), total: rows.length };
}

export async function getPreview(db: Db, tenantId: number, ref: unknown) {
  const tenant = Number(tenantId);
  const row = await requirePreview(db, tenant, ref);
  const orders = row.run_id == null ? { items: [], total: 0 } : await listPlannedOrders(db, tenant, { run: row.run_id, pageSize: 500 });
  return { ...publicPreview(row), orders: orders.items.filter((o: any) => o.status !== "CANCELLED"), orders_total: orders.items.filter((o: any) => o.status !== "CANCELLED").length };
}

/** Two or more previews side by side: their scorecards, the difference of each number from the first, and the planning runs behind them. */
export async function comparePreviews(db: Db, tenantId: number, ids: unknown[]) {
  const tenant = Number(tenantId);
  const list = [...new Set((Array.isArray(ids) ? ids : []).map((x) => Number(x)).filter(Number.isInteger))];
  if (list.length < 2) throw bad("Pick two previews to compare");
  const previews = [];
  for (const id of list) previews.push(publicPreview(await requirePreview(db, tenant, id)));
  const metrics = [
    { key: "orders_on_time", label: "Orders on time", better: "higher" },
    { key: "orders_late", label: "Orders late", better: "lower" },
    { key: "late_days_total", label: "Late days in total", better: "lower" },
    { key: "stock_value", label: "Stock value", better: null },
    { key: "order_value", label: "Value of new orders", better: null },
    { key: "new_purchase_orders", label: "New purchase requisitions", better: null },
    { key: "new_work_orders", label: "New work orders", better: null },
  ].map((m) => ({ ...m, values: previews.map((p) => num((p.scorecard as any)[m.key])) }));
  const codes = [...new Set(previews.flatMap((p) => ((p.scorecard as any).utilisation ?? []).map((u: any) => u.code)))].sort();
  const centres = codes.map((code) => ({ code, values: previews.map((p) => ((p.scorecard as any).utilisation ?? []).find((u: any) => u.code === code)?.utilisation_percent ?? null) }));
  const runIds = previews.map((p) => p.run_id).filter((x): x is number => x != null);
  const runs = runIds.length >= 2 ? (await compareRuns(db, tenant, runIds)).runs : [];
  return { previews, metrics, centres, runs };
}

// Builds are one at a time per customer: a planning run replaces the proposed orders of the one before it, and the previews protect each other (see below).
const queues = new Map<number, Promise<unknown>>();
const building = new Map<number, Promise<unknown>>();
export function enqueue<T>(tenant: number, job: () => Promise<T>): Promise<T> {
  const next = (queues.get(tenant) ?? Promise.resolve()).catch(() => undefined).then(job);
  queues.set(tenant, next);
  return next;
}
/** Resolves when the background build of a preview has finished (used by tests and by shutdown). */
export async function whenBuilt(id: number) { await building.get(id)?.catch(() => undefined); }

async function build(db: Db, tenant: number, id: number, actor: any, ip: string | null) {
  try {
    const row = await queryOneAsync(db, "SELECT name FROM plan_previews WHERE id = ?", [id]);
    // A planning run cancels the orders still only proposed by the run before it. Other previews are alternatives, so what it cancels of theirs is put back.
    const others = (await queryAllAsync(db, "SELECT o.id FROM ap_planned_orders o JOIN plan_previews p ON p.run_id = o.run_id WHERE p.tenant_id = ? AND p.status = 'Preview' AND p.id <> ? AND o.status = 'PROPOSED'", [tenant, id])).map((r: any) => Number(r.id));
    const runName = `${row.name} (preview ${id})`.slice(0, 120);
    const plan = await createPlanRun(db, tenant, { name: runName }, actor, ip);
    for (const part of chunks(others)) {
      await runAsync(db, `UPDATE ap_planned_orders SET status = 'PROPOSED', notes = '', updated_at = now() WHERE status = 'CANCELLED' AND notes = ? AND id IN (${part.map(() => "?").join(",")})`, [`superseded by ${runName}`, ...part]);
    }
    const card = await scorecardOf(db, tenant, Number(plan.run.id));
    await runAsync(db, "UPDATE plan_previews SET run_id = ?, scorecard_json = ?::jsonb, build_state = 'ready', build_error = '', updated_at = now() WHERE id = ?", [plan.run.id, JSON.stringify(card), id]);
    const { planningPersonaIds } = await import("./alerts.ts");
    await publishApEvent(db, { eventType: "PlanPreviewReady", objectType: "plan_preview", objectId: id, tenantId: tenant, payload: { event: "plan.preview.ready", preview_id: id, name: row.name, persona_ids: await planningPersonaIds(db, tenant) } }, actor);
  } catch (error: any) {
    await runAsync(db, "UPDATE plan_previews SET build_state = 'failed', build_error = ?, updated_at = now() WHERE id = ?", [String(error?.message ?? error).slice(0, 500), id]);
  }
}

/** Make a preview. The planning run behind it is built now (`wait`) or in the background; either way the preview exists at once, with build_state running until its scorecard is ready. */
export async function createPreview(db: Db, tenantId: number, body: { name?: string; source?: "manual" | "input" | "alert"; change_note?: string } = {}, actor: any = null, ip: string | null = null, { wait = true }: { wait?: boolean } = {}) {
  const tenant = Number(tenantId);
  const name = String(body.name ?? "").trim().slice(0, 100) || `Preview ${new Date().toISOString().slice(0, 16).replace("T", " ")}`;
  const made = await queryOneAsync(db, "INSERT INTO plan_previews (tenant_id, name, source, change_note, created_by) VALUES (?, ?, ?, ?, ?) RETURNING id", [tenant, name, body.source === "input" || body.source === "alert" ? body.source : "manual", String(body.change_note ?? "").slice(0, 300), actor?.id ?? null]);
  const id = Number(made.id);
  const job = enqueue(tenant, () => build(db, tenant, id, actor, ip));
  building.set(id, job);
  job.finally(() => building.delete(id));
  if (wait) await job;
  await writeAuditAsync(db, { actor, action: "advanced_planning.preview.create", resourceType: "plan_preview", resourceId: id, ip, details: { name, source: body.source ?? "manual" } });
  return getPreview(db, tenant, id);
}

export async function discardPreview(db: Db, tenantId: number, ref: unknown, actor: any = null, ip: string | null = null) {
  const tenant = Number(tenantId);
  const row = await requirePreview(db, tenant, ref);
  const done = await runAsync(db, "UPDATE plan_previews SET status = 'Discarded', updated_at = now() WHERE id = ? AND tenant_id = ? AND status = 'Preview'", [row.id, tenant]);
  if (!done.changes) throw new HttpError(409, `A ${String(row.status).toLowerCase()} preview cannot be discarded`);
  if (row.run_id != null) await runAsync(db, "UPDATE ap_planned_orders SET status = 'CANCELLED', notes = 'preview discarded', updated_at = now() WHERE tenant_id = ? AND run_id = ? AND status = 'PROPOSED'", [tenant, row.run_id]);
  await writeAuditAsync(db, { actor, action: "advanced_planning.preview.discard", resourceType: "plan_preview", resourceId: row.id, ip, details: { name: row.name } });
  return getPreview(db, tenant, row.id);
}

// ── Commit ────────────────────────────────────────────────────────────────────

/** Firm and release the preview's orders that are still open. Each release claims its order first, so doing this twice, or twice at once, makes nothing twice. */
async function releaseOpenOrders(db: Db, tenant: number, runId: number, actor: any, ip: string | null) {
  const open = await queryAllAsync(db, "SELECT id, number, status FROM ap_planned_orders WHERE tenant_id = ? AND run_id = ? AND status IN ('PROPOSED', 'FIRM') ORDER BY level DESC, due_date, id", [tenant, runId]);
  const skipped: Array<{ number: string; reason: string }> = [];
  for (const o of open) {
    try {
      if (o.status === "PROPOSED") await updatePlannedOrder(db, tenant, o.id, { status: "FIRM" }, actor, ip);
      await releasePlannedOrder(db, tenant, o.id, actor, ip);
    } catch (error: any) {
      // not released (a make order without a route, procurement not licensed, released by someone else meanwhile): it stays firm, and is named in the answer
      if (!/already released|released or changed by someone else/.test(String(error?.message))) skipped.push({ number: o.number, reason: String(error?.message ?? error) });
    }
  }
  // Another press at the same moment may have released an order this one failed on; only what is still open is reported.
  if (!skipped.length) return skipped;
  const still = new Set((await queryAllAsync(db, `SELECT number FROM ap_planned_orders WHERE tenant_id = ? AND run_id = ? AND status IN ('PROPOSED', 'FIRM') AND number IN (${skipped.map(() => "?").join(",")})`, [tenant, runId, ...skipped.map((x) => x.number)])).map((r: any) => r.number));
  return skipped.filter((x) => still.has(x.number));
}

/**
 * A new plan replaces the plan committed before: the draft requisitions and draft work orders that earlier committed plans released, and that nobody has
 * moved on since, are cancelled (the new plan orders afresh; drafts are not counted as supply). Anything submitted, approved, released or started is kept and
 * named, so a buyer never orders the same parts twice from two plans.
 */
// The plan's own drafts are cancelled by the plan, not by the person's record rights: the planning head may commit (replace) the plan, and these drafts are
// the ones an earlier commit made and nobody has touched since. The audit and history still name the planning head.
const asPlan = <T>(fn: () => Promise<T>): Promise<T> => new Promise((resolve, reject) => runWithRequestContext(() => { fn().then(resolve, reject); }));

async function replaceEarlierDrafts(db: Db, tenant: number, row: any, actor: any, ip: string | null) {
  const earlier = await queryAllAsync(db, `SELECT o.id, o.number, o.kind, o.released_ref FROM ap_planned_orders o
      WHERE o.tenant_id = ? AND o.status = 'RELEASED' AND o.released_ref IS NOT NULL AND o.run_id <> ?
        AND o.run_id IN (SELECT p.run_id FROM plan_previews p JOIN plan_commits c ON c.preview_id = p.id WHERE p.tenant_id = ? AND p.run_id IS NOT NULL)
      ORDER BY o.id`, [tenant, Number(row.run_id), tenant]);
  const reason = `Replaced by the plan ${row.name || `#${row.id}`}`;
  const out = { requisitions: [] as string[], work_orders: [] as string[], kept: [] as Array<{ number: string; reason: string }> };
  for (const o of earlier as any[]) {
    const ref = String(o.released_ref);
    try {
      if (o.kind === "BUY") {
        const req = await queryOneAsync(db, "SELECT status FROM proc_requisitions WHERE tenant_id = ? AND number = ?", [tenant, ref]);
        if (!req) continue;
        if (req.status !== "DRAFT") { if (req.status !== "CANCELLED") out.kept.push({ number: ref, reason: `already ${String(req.status).toLowerCase().replace("_", " ")}` }); continue; }
        await asPlan(() => requisitionStep(db, tenant, ref, "cancel_draft", { reason }, actor, ip));
        out.requisitions.push(ref);
      } else {
        const wo = await queryOneAsync(db, "SELECT status FROM mes_work_orders WHERE tenant_id = ? AND number = ?", [tenant, ref]);
        if (!wo) continue;
        if (wo.status !== "DRAFT") { if (wo.status !== "CANCELLED") out.kept.push({ number: ref, reason: `already ${String(wo.status).toLowerCase().replace("_", " ")}` }); continue; }
        await asPlan(() => cancelWorkOrder(db, tenant, ref, { reason }, actor, ip));
        out.work_orders.push(ref);
      }
      await runAsync(db, "UPDATE ap_planned_orders SET status = 'CANCELLED', notes = ?, updated_at = now() WHERE id = ? AND tenant_id = ?", [reason.slice(0, 200), o.id, tenant]);
    } catch (error: any) {
      out.kept.push({ number: ref, reason: String(error?.message ?? error) });
    }
  }
  return out;
}

async function releasedOf(db: Db, tenant: number, runId: number) {
  const rows = await queryAllAsync(db, "SELECT number, kind, released_ref FROM ap_planned_orders WHERE tenant_id = ? AND run_id = ? AND status = 'RELEASED' ORDER BY number", [tenant, runId]);
  return {
    requisitions: rows.filter((r: any) => r.kind === "BUY").map((r: any) => r.released_ref),
    work_orders: rows.filter((r: any) => r.kind === "MAKE").map((r: any) => r.released_ref),
  };
}

export async function commitPreview(db: Db, tenantId: number, ref: unknown, body: { reason?: string } = {}, actor: any = null, ip: string | null = null) {
  const tenant = Number(tenantId);
  if (!actor?.id || !(await isPlanOwner(db, tenant, Number(actor.id)))) throw new HttpError(403, "Only the planning head can commit a plan");
  const row = await requirePreview(db, tenant, ref);
  const reason = String(body.reason ?? "").trim().slice(0, 500);
  let first = false;
  if (row.status === "Preview" && reason.length < 3) throw new HttpError(422, "Say why this plan is committed: the reason is kept with the plan");
  if (row.status === "Preview") {
    if (row.build_state !== "ready" || row.run_id == null) throw new HttpError(409, row.build_state === "failed" ? "This preview could not be built; make a new one" : "This preview is still being built; try again in a moment");
    first = await transactionAsync(db, async () => {
      // The claim: only one press turns the preview into the plan.
      const claim = await runAsync(db, "UPDATE plan_previews SET status = 'Committed', updated_at = now() WHERE id = ? AND tenant_id = ? AND status = 'Preview'", [row.id, tenant]);
      if (!claim.changes) return false;
      await runAsync(db, "UPDATE plan_previews SET status = 'Superseded', updated_at = now() WHERE tenant_id = ? AND status = 'Committed' AND id <> ?", [tenant, row.id]);
      // The other previews were alternatives to the plan as it was: they go with it, and their proposals no longer count.
      const rest = await queryAllAsync(db, "SELECT id, run_id FROM plan_previews WHERE tenant_id = ? AND status = 'Preview' AND id <> ?", [tenant, row.id]);
      for (const p of rest) {
        await runAsync(db, "UPDATE plan_previews SET status = 'Superseded', updated_at = now() WHERE id = ?", [p.id]);
        if (p.run_id != null) await runAsync(db, "UPDATE ap_planned_orders SET status = 'CANCELLED', notes = 'preview superseded', updated_at = now() WHERE tenant_id = ? AND run_id = ? AND status = 'PROPOSED'", [tenant, p.run_id]);
      }
      await runAsync(db, "INSERT INTO plan_commits (tenant_id, preview_id, committed_by, reason) VALUES (?, ?, ?, ?)", [tenant, row.id, actor.id, reason]);
      return true;
    });
  } else if (row.status !== "Committed") {
    throw new HttpError(409, `A ${String(row.status).toLowerCase()} preview cannot be committed`);
  }
  // The plan committed before is replaced: its untouched drafts go before the new plan's orders are made.
  const replaced = first ? await replaceEarlierDrafts(db, tenant, row, actor, ip) : { requisitions: [], work_orders: [], kept: [] };
  // Pressed again (or at the same moment): nothing is created twice, orders left over from a first press that stopped half way are finished.
  const skipped = await releaseOpenOrders(db, tenant, Number(row.run_id), actor, ip);
  const created = await releasedOf(db, tenant, Number(row.run_id));
  if (first) {
    await writeAuditAsync(db, { actor, action: "advanced_planning.plan.commit", resourceType: "plan_preview", resourceId: row.id, ip, details: { name: row.name, reason, requisitions: created.requisitions.length, work_orders: created.work_orders.length, skipped: skipped.length, replaced_requisitions: replaced.requisitions.length, replaced_work_orders: replaced.work_orders.length, kept: replaced.kept.length } });
    await publishApEvent(db, { eventType: "PlanCommitted", objectType: "plan_preview", objectId: row.id, tenantId: tenant, payload: { event: "plan.committed", preview_id: Number(row.id), name: row.name, run_id: Number(row.run_id), committed_by: Number(actor.id), reason, requisitions: created.requisitions, work_orders: created.work_orders, skipped, persona_ids: await (await import("./alerts.ts")).planningPersonaIds(db, tenant) } }, actor);
    // what is broken now is the new plan's accepted state; alerts this commit has settled clear
    void (await import("./alerts.ts")).settleAfterCommit(db, tenant, Number(row.id)).catch(() => undefined);
  }
  return { preview: await getPreview(db, tenant, row.id), already_committed: !first, ...created, skipped, replaced };
}

// ── Inputs and what the formulas suggest ──────────────────────────────────────

export interface Suggestion {
  safety_stock: number | null;
  reorder_point: number | null;
  min_lot: number | null; // the economic order quantity
  abc_class: AbcClass;
  annual_demand: number;
  weekly_demand: number;
  weekly_deviation: number;
  notes: string[];
}

async function planningSettings(db: Db, tenant: number) {
  const get = async (k: string) => Number((await resolveConfigAsync(db, `planning.${k}`, { tenantId: tenant })).value);
  return { serviceLevel: (await get("service_level_percent")) / 100, orderingCost: await get("ordering_cost"), holdingPercent: (await get("holding_cost_percent")) / 100, abcA: (await get("abc_a_percent")) / 100, abcB: (await get("abc_b_percent")) / 100, windowDays: Math.round(await get("demand_window_days")) };
}

/** The suggested values for the items given (by id → lead time in days): from the customer orders around today, the standard costs and the customer's own settings. */
export async function suggestionsFor(db: Db, tenantId: number, items: Array<{ id: number; lead_time_days: number }>): Promise<Map<number, Suggestion>> {
  const tenant = Number(tenantId);
  const s = await planningSettings(db, tenant);
  const from = new Date(Date.now() - s.windowDays * DAY).toISOString().slice(0, 10);
  const to = new Date(Date.now() + s.windowDays * DAY).toISOString().slice(0, 10);
  const weeks = Math.max(1, Math.ceil((2 * s.windowDays) / 7));
  const lines = await queryAllAsync(db, "SELECT item_id, due_date, quantity FROM ap_demand WHERE tenant_id = ? AND status <> 'CANCELLED' AND due_date >= ? AND due_date <= ?", [tenant, from, to]);
  const perItem = new Map<number, number[]>();
  for (const l of lines) {
    const series = perItem.get(Number(l.item_id)) ?? new Array(weeks).fill(0);
    const w = Math.min(weeks - 1, Math.floor((ms(String(l.due_date)) - ms(from)) / (7 * DAY)));
    series[w] += num(l.quantity);
    perItem.set(Number(l.item_id), series);
  }
  const costs = new Map<number, number>();
  for (const r of await queryAllAsync(db, "SELECT item_id, standard_cost FROM sales_item_costs WHERE tenant_id = ?", [tenant])) costs.set(Number(r.item_id), num(r.standard_cost));
  const yearFactor = 365 / (2 * s.windowDays);
  const classes = abcClassify([...perItem].map(([id, series]) => ({ id: String(id), value: series.reduce((t, v) => t + v, 0) * yearFactor * (costs.get(id) ?? 0) })), s.abcA, s.abcB);
  const out = new Map<number, Suggestion>();
  for (const it of items) {
    const series = perItem.get(it.id);
    const notes: string[] = [];
    if (!series) { out.set(it.id, { safety_stock: null, reorder_point: null, min_lot: null, abc_class: "C", annual_demand: 0, weekly_demand: 0, weekly_deviation: 0, notes: ["no customer demand to learn from"] }); continue; }
    const { mean, deviation } = meanAndDeviation(series);
    const annual = series.reduce((t, v) => t + v, 0) * yearFactor;
    const leadWeeks = it.lead_time_days / 7;
    const ss = safetyStock(s.serviceLevel, deviation, leadWeeks);
    const rop = ss === null ? null : reorderPoint(mean, leadWeeks, ss);
    const cost = costs.get(it.id);
    let eoq: number | null = null;
    if (cost === undefined) notes.push("no standard cost, so no order quantity is suggested");
    else if (!s.orderingCost) notes.push("the cost of placing an order is not set, so no order quantity is suggested");
    else eoq = economicOrderQuantity(annual, s.orderingCost, cost * s.holdingPercent);
    out.set(it.id, { safety_stock: ss === null ? null : Math.ceil(ss), reorder_point: rop === null ? null : Math.ceil(rop), min_lot: eoq === null ? null : Math.ceil(eoq), abc_class: classes.get(String(it.id)) ?? "C", annual_demand: round(annual), weekly_demand: round(mean), weekly_deviation: round(deviation), notes });
  }
  return out;
}

export async function listInputs(db: Db, tenantId: number, { q, page, pageSize }: { q?: string; page?: unknown; pageSize?: unknown } = {}) {
  const tenant = Number(tenantId);
  const size = Math.min(200, Math.max(1, Number(pageSize) || 50));
  const pg = Math.max(1, Number(page) || 1);
  const like = q && String(q).trim() ? `%${String(q).trim()}%` : null;
  // without a search: the items that have values; a search also finds items that have none yet, with the values saving would start from
  const from = like
    ? "pdm_items i LEFT JOIN ap_item_params p ON p.item_id = i.id AND p.tenant_id = i.tenant_id WHERE i.tenant_id = ? AND (i.item_number ILIKE ? OR i.name ILIKE ?)"
    : "ap_item_params p JOIN pdm_items i ON i.id = p.item_id WHERE p.tenant_id = ?";
  const params: unknown[] = like ? [tenant, like, like] : [tenant];
  const total = num((await queryOneAsync(db, `SELECT COUNT(*) AS c FROM ${from}`, params)).c);
  const rows = await queryAllAsync(db, `SELECT i.id AS item_id, i.item_number, i.name, p.item_id AS configured, COALESCE(p.supply, CASE WHEN EXISTS (SELECT 1 FROM mes_process_plans mp WHERE mp.tenant_id = i.tenant_id AND mp.item_id = i.id AND mp.status = 'RELEASED') THEN 'MAKE' ELSE 'STOCK' END) AS supply, COALESCE(p.lead_time_days, 0) AS lead_time_days, COALESCE(p.min_lot, 0) AS min_lot, COALESCE(p.lot_multiple, 0) AS lot_multiple, COALESCE(p.safety_stock, 0) AS safety_stock FROM ${from} ORDER BY i.item_number LIMIT ? OFFSET ?`, [...params, size, (pg - 1) * size]);
  const suggested = await suggestionsFor(db, tenant, rows.map((r: any) => ({ id: Number(r.item_id), lead_time_days: num(r.lead_time_days) })));
  const items = rows.map((r: any) => ({ item: r.item_number, name: r.name, configured: r.configured != null, supply: r.supply, lead_time_days: num(r.lead_time_days), min_lot: num(r.min_lot), lot_multiple: num(r.lot_multiple), safety_stock: num(r.safety_stock), suggested: suggested.get(Number(r.item_id)) }));
  return { items, total, page: pg, page_size: size, work_centres: await workCentres(db, tenant) };
}

/** The work centres and how many of their shifts are running; the shifts themselves are defined with the factory calendar. */
export async function workCentres(db: Db, tenantId: number) {
  const tenant = Number(tenantId);
  const cap = await capacityView(db, tenant, { includeDemand: false });
  const out = [];
  for (const c of cap.centres) {
    const shifts = (await listShifts(db, tenant, c.node_id)).items;
    out.push({ node_id: c.node_id, code: c.code, name: c.name, machines: c.machines, shifts_defined: shifts.length, shifts_running: shifts.filter((s: any) => s.status === "ACTIVE").length, shifts: shifts.map((s: any) => ({ code: s.code, name: s.name, start_time: s.start_time, end_time: s.end_time, status: s.status })), own_calendar: shifts.length > 0 });
  }
  return out;
}

async function replan(db: Db, tenant: number, note: string, actor: any, ip: string | null) {
  return createPreview(db, tenant, { name: `After change: ${note}`.slice(0, 100), source: "input", change_note: note }, actor, ip, { wait: false });
}

/** Save lead time, lot size and safety stock of an item, then plan again in the background: the answer carries the new preview, still building. */
export async function saveItemInputs(db: Db, tenantId: number, itemRef: string, body: Record<string, unknown> = {}, actor: any = null, ip: string | null = null) {
  const tenant = Number(tenantId);
  const allowed = ["lead_time_days", "min_lot", "lot_multiple", "safety_stock"];
  const changes: Record<string, unknown> = {};
  for (const k of allowed) if (body[k] !== undefined) changes[k] = body[k];
  if (!Object.keys(changes).length) throw bad("Give at least one of lead_time_days, min_lot, lot_multiple, safety_stock");
  const before = await getParams(db, tenant, itemRef);
  const params = await saveParams(db, tenant, itemRef, changes, actor, ip);
  const label: Record<string, string> = { lead_time_days: "lead time", min_lot: "lot size", lot_multiple: "lot multiple", safety_stock: "safety stock" };
  const note = Object.keys(changes).filter((k) => (before as any)[k] !== (params as any)[k]).map((k) => `${label[k]} of ${params.item} ${(before as any)[k]} → ${(params as any)[k]}`).join(", ") || `inputs of ${params.item} saved`;
  return { params, preview: await replan(db, tenant, note, actor, ip) };
}

/** How many of a work centre's shifts run: the first n of its defined shifts (by start time) are on, the others off. Then plan again in the background. */
export async function saveShiftsRunning(db: Db, tenantId: number, nodeRef: string, body: { shifts_running?: unknown } = {}, actor: any = null, ip: string | null = null) {
  const tenant = Number(tenantId);
  const wanted = Number(body.shifts_running);
  const listed = await listShifts(db, tenant, nodeRef);
  const shifts = listed.items;
  if (!shifts.length) throw bad("This work centre has no shifts of its own; define them in the factory calendar first");
  if (!Number.isInteger(wanted) || wanted < 0 || wanted > shifts.length) throw bad(`shifts_running must be a whole number from 0 to ${shifts.length}`);
  const ordered = [...shifts].sort((a: any, b: any) => a.start_time.localeCompare(b.start_time) || a.code.localeCompare(b.code));
  const before = ordered.filter((s: any) => s.status === "ACTIVE").length;
  // switch off first, so the shifts never overlap while they are being changed
  for (const [i, s] of ordered.entries()) if (i >= wanted && s.status === "ACTIVE") await updateShift(db, tenant, nodeRef, s.code, { status: "INACTIVE" }, actor, ip);
  for (const [i, s] of ordered.entries()) if (i < wanted && s.status !== "ACTIVE") await updateShift(db, tenant, nodeRef, s.code, { status: "ACTIVE" }, actor, ip);
  const centre = (await workCentres(db, tenant)).find((c) => Number(c.node_id) === Number(listed.node_id));
  const label = centre ? `${centre.code}` : String(nodeRef);
  return { work_centre: centre ?? null, preview: await replan(db, tenant, `shifts at ${label} ${before} → ${wanted}`, actor, ip) };
}
