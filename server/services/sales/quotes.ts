// Quotes (D3): a customer, one or more lines (a model with chosen options and a quantity), and what each line costs, sells for and when it can be delivered.
//   Draft  -> Sent (to the customer, or to the Sales head when it needs them) -> Approved (customer orders are created, one per line) -> Won/Lost
//   Draft or Sent -> Rejected: the quote goes back to whoever made it (told in their inbox, with the reason); they change it and send it again, or mark it Lost
// A quote needs the Sales head when its value is over the limit or a line sells below the lowest margin (both are the customer's settings); the person
// approving must then hold the quote-approval permission. Approving creates one customer order (demand line) per quote line, with the quote number as its
// external reference and the line number as its line reference, so approving twice can never make a second order.
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";
import { HttpError } from "../../validation.js";
import { writeAuditAsync } from "../audit.js";
import { checkPermissionAsync } from "../authorization.js";
import { createDemand } from "../advanced-planning/demand.js";
import { publishSalesEvent } from "./events.ts";
import { checkSelection, getModel, resolveStructure } from "./configurator.ts";
import { costOf, marginOf } from "./cost.ts";
import { promiseFor } from "./promise.ts";
import { getSalesSettings, type SalesSettings } from "./settings.ts";
import { SALES_RESOURCES as R } from "./constants.js";
import { advanceProject, createProject, findProject, projectForCreate } from "../projects/projects.js";
import { projectFilter, projectRef, projectRefs } from "../projects/refs.js";
import { linkUsedProducts } from "../projects/products.js";

type Db = any;
const bad = (message: string, details: unknown = null) => new HttpError(422, message, details);
const num = (x: unknown) => Number(x ?? 0);
const money = (x: number) => Math.round(x * 100) / 100;
const upper = (x: unknown) => String(x ?? "").trim().toUpperCase();
const STATUSES = ["DRAFT", "SENT", "APPROVED", "REJECTED", "WON", "LOST"];
const label = (s: string) => ({ DRAFT: "Draft", SENT: "Sent", APPROVED: "Approved", REJECTED: "Rejected", WON: "Won", LOST: "Lost" } as Record<string, string>)[s] ?? s;
// The database layer hands jsonb columns back as text.
const json = (v: unknown, fallback: any = {}) => { if (v === null || v === undefined) return fallback; if (typeof v !== "string") return v; try { return JSON.parse(v); } catch { return fallback; } };
const day = (v: unknown) => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : null);

async function takeNumber(db: Db, tenant: number, s: SalesSettings) {
  const row = await queryOneAsync(db, "INSERT INTO sales_counters (tenant_id, kind, value) VALUES (?, 'quote', 1) ON CONFLICT (tenant_id, kind) DO UPDATE SET value = sales_counters.value + 1 RETURNING value", [tenant]);
  return `${s.number_prefix}-${String(num(row.value)).padStart(s.number_digits, "0")}`;
}

// ── One line: configured, costed, priced and promised ────────────────────────────────────────────────────────────

export interface LineInput { model: string; options?: Record<string, unknown>; quantity: number; unit_price?: number | null }

/** Everything a line is worth: refuses an option combination that breaks a rule (naming it), then costs it and finds the promised date. */
export async function priceLine(db: Db, tenantId: number, input: LineInput, settings: SalesSettings, { now = new Date(), withPromise = true }: { now?: Date; withPromise?: boolean } = {}) {
  const tenant = Number(tenantId);
  const quantity = Number(input.quantity);
  if (!Number.isFinite(quantity) || quantity <= 0 || quantity > 1e9) throw bad("quantity must be a number above zero");
  const model = await getModel(db, tenant, input.model);
  if (!model.active) throw bad(`${model.name} is not offered for quotes at the moment`);
  const checked = await checkSelection(db, tenant, model, input.options ?? {});
  if (!checked.valid) throw bad(`These choices cannot be combined: ${checked.problems.map((p) => p.message).join("; ")}`, { problems: checked.problems });
  const variants = new Set(checked.selection.map((s) => upper(s.bom_variant)).filter(Boolean));
  const structure = await resolveStructure(db, tenant, model.item, variants, now.toISOString().slice(0, 10));
  const cost = await costOf(db, tenant, structure, quantity, settings);
  const itemRow = await queryOneAsync(db, "SELECT id FROM pdm_items WHERE tenant_id = ? AND lower(item_number) = lower(?)", [tenant, model.item]);
  const promise = withPromise ? await promiseFor(db, tenant, { item: model.item, quantity, made: structure.made, ids: structure.ids, names: structure.names }, settings, now) : null;
  const overridden = input.unit_price !== undefined && input.unit_price !== null && Number.isFinite(Number(input.unit_price));
  if (overridden && Number(input.unit_price) < 0) throw bad("unit_price must be zero or more");
  const unitPrice = overridden ? money(Number(input.unit_price)) : cost.list_price;
  const warnings = [...cost.warnings, ...structure.warnings, ...(promise?.warnings ?? [])];
  if (promise && promise.promise_date === null) warnings.push("no delivery date could be promised");
  return {
    model_id: model.id, item_id: Number(itemRow.id), model: model.item, model_name: model.name,
    options: Object.fromEntries(checked.selection.map((s) => [s.group, s.option])),
    selection: checked.selection.map((s) => ({ group: s.group, group_name: s.group_name, option: s.option, name: s.name })),
    quantity, unit_cost: cost.unit_cost, list_price: cost.list_price, unit_price: unitPrice, price_overridden: overridden,
    margin_percent: marginOf(unitPrice, cost.unit_cost),
    promise_date: promise?.promise_date ?? null, promise_constraint: promise?.constraint?.text ?? "",
    breakdown: { selection: checked.selection.map((s) => ({ group: s.group, group_name: s.group_name, option: s.option, name: s.name })), cost, bom: structure.bom, routing: structure.routing, promise: promise ? { ready_date: promise.ready_date, constraint: promise.constraint, orders: promise.orders } : null, warnings },
  };
}

// ── The quote ────────────────────────────────────────────────────────────────────────────────────────────────────

const lineOut = (r: any) => ({
  id: Number(r.id), line_no: Number(r.line_no), model: r.item_number, model_name: r.model_name, options: json(r.options_json), quantity: num(r.quantity),
  unit_cost: num(r.unit_cost), list_price: num(r.list_price), unit_price: num(r.unit_price), price_overridden: r.price_overridden === true, margin_percent: num(r.margin_percent),
  line_total: money(num(r.unit_price) * num(r.quantity)), promise_date: day(r.promise_date), promise_constraint: r.promise_constraint, demand_number: r.demand_number,
  breakdown: json(r.breakdown_json),
});
const quoteOut = (q: any, lines: any[] = [], project: any = null) => ({
  id: Number(q.id), number: q.number, customer: q.customer, project, status: label(q.status), status_code: q.status, currency: q.currency, valid_until: day(q.valid_until), notes: q.notes,
  total_cost: num(q.total_cost), total_price: num(q.total_price), margin_percent: num(q.margin_percent), needs_head_approval: q.needs_head_approval === true, approval_reason: q.approval_reason,
  decision_note: q.decision_note, created_at: q.created_at, updated_at: q.updated_at, submitted_at: q.submitted_at ?? null, decided_at: q.decided_at ?? null,
  promise_date: lines.map((l) => l.promise_date).filter(Boolean).sort().at(-1) ?? null,
  lines: lines.map(lineOut),
});
const SELECT_LINES = "SELECT l.*, i.item_number, m.name AS model_name FROM sales_quote_lines l JOIN pdm_items i ON i.id = l.item_id JOIN sales_models m ON m.id = l.model_id";

async function requireQuote(db: Db, tenant: number, ref: unknown) {
  const key = String(ref ?? "").trim();
  const row = /^[0-9]+$/.test(key) ? await queryOneAsync(db, "SELECT * FROM sales_quotes WHERE id = ? AND tenant_id = ?", [Number(key), tenant]) : await queryOneAsync(db, "SELECT * FROM sales_quotes WHERE upper(number) = upper(?) AND tenant_id = ?", [key, tenant]);
  if (!row) throw new HttpError(404, "Quote not found");
  return row;
}

/** May this person approve this quote now? The Sales head (the approval right) may; others only within the limit and the lowest margin, and not
 * the quote they made unless self-approval is switched on in the sales settings. */
async function mayApproveQuote(db: Db, tenant: number, q: any, actor: any, settings?: any) {
  if (!actor || !["DRAFT", "SENT"].includes(q.status)) return false;
  if (await mayApprove(db, actor)) return true;
  if (q.needs_head_approval === true) return false;
  const s = settings ?? await getSalesSettings(db, tenant);
  return s.self_approval || q.created_by == null || Number(q.created_by) !== Number(actor.id);
}

/** "Sent back to me": a rejected quote the person made. The one rule the quote list, the Sales menu, My work and the Sales office count by. */
const SENT_BACK_TO = "status = 'REJECTED' AND created_by = ?";

/** The quotes sent back to this person, newest first, with who sent each back and why (My work's source). */
export async function quotesSentBackTo(db: Db, tenantId: number, actor: any, limit = 100) {
  if (!actor?.id) return [];
  const rows = await queryAllAsync(db, `SELECT * FROM sales_quotes WHERE tenant_id = ? AND ${SENT_BACK_TO} ORDER BY decided_at DESC NULLS LAST, id DESC LIMIT ?`, [Number(tenantId), Number(actor.id), Number(limit)]);
  const names = await usernames(db, rows);
  return rows.map((q: any) => ({ id: Number(q.id), number: q.number, customer: q.customer, decided_at: q.decided_at ?? null, sent_back: sentBackOf(q, names) }));
}

/**
 * How many quotes are sent back: to this person (to_me: theirs to change), and, for the Sales head (the approval right), every quote sent back and still
 * waiting for changes (waiting; null for anyone else). A rejected quote stops waiting once it is sent again or marked lost.
 */
export async function sentBackCounts(db: Db, tenantId: number, actor: any): Promise<{ to_me: number; waiting: number | null }> {
  const tenant = Number(tenantId);
  const toMe = actor?.id ? num((await queryOneAsync(db, `SELECT count(*) AS n FROM sales_quotes WHERE tenant_id = ? AND ${SENT_BACK_TO}`, [tenant, Number(actor.id)])).n) : 0;
  const waiting = actor?.id && (await mayApprove(db, actor)) ? num((await queryOneAsync(db, "SELECT count(*) AS n FROM sales_quotes WHERE tenant_id = ? AND status = 'REJECTED'", [tenant])).n) : null;
  return { to_me: toMe, waiting };
}

// a stored time: the database gives UTC text without a zone ("2027-01-02 07:51:00"); read it as UTC, not as the server's local time
const storedTime = (v: unknown): Date => (v instanceof Date ? v : new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(String(v)) ? String(v) : `${String(v).replace(" ", "T")}Z`));

/** May this person remind the maker now, and if a reminder went too recently, from when (ISO)? The Sales head (the approval right), a quote sent back, not their own. */
async function reminderState(db: Db, tenant: number, q: any, actor: any): Promise<{ may: boolean; after: string | null }> {
  if (!actor?.id || q.status !== "REJECTED" || q.created_by == null || Number(q.created_by) === Number(actor.id) || !(await mayApprove(db, actor))) return { may: false, after: null };
  const gap = Math.max(0, num((await getSalesSettings(db, tenant)).reminder_gap_hours));
  if (!q.last_reminded_at || gap === 0) return { may: true, after: null };
  const next = new Date(storedTime(q.last_reminded_at).getTime() + gap * 3600000);
  return next.getTime() <= Date.now() ? { may: true, after: null } : { may: false, after: next.toISOString() };
}

/**
 * The Sales head reminds the person who made a quote sent back to change it and send it again: a message in their inbox (with the head's note and the
 * reason it was sent back) that opens the quote. At most one every sales.reminder_gap_hours; the count starts over when the quote is sent again.
 */
export async function remindQuote(db: Db, tenantId: number, ref: unknown, body: any = {}, actor: any = null, ip: string | null = null) {
  const tenant = Number(tenantId);
  const q = await requireQuote(db, tenant, ref);
  if (q.status !== "REJECTED") throw new HttpError(409, "Only a quote sent back can be reminded about");
  if (actor && Number(q.created_by) === Number(actor.id)) throw new HttpError(409, "You made this quote");
  const maker = q.created_by == null ? null : await queryOneAsync(db, "SELECT id, username, email, tenant_id FROM users WHERE id = ? AND status = 'active'", [Number(q.created_by)]);
  if (!maker) throw new HttpError(409, "The person who made this quote can no longer be reached: change it yourself or mark it lost");
  const state = await reminderState(db, tenant, q, actor);
  if (!state.may && state.after) throw new HttpError(429, `A reminder went at ${storedTime(q.last_reminded_at).toISOString().slice(0, 16).replace("T", " ")} UTC; send it again after ${state.after.slice(0, 16).replace("T", " ")} UTC`, { remind_after: state.after });
  const note = String(body.note ?? "").trim().slice(0, 1000);
  const claimed = await runAsync(db, "UPDATE sales_quotes SET last_reminded_at = now(), last_reminded_by = ?, reminder_count = reminder_count + 1 WHERE id = ? AND status = 'REJECTED'", [actor?.id ?? null, Number(q.id)]);
  if (!claimed.changes) throw new HttpError(409, "The quote was sent again meanwhile");
  const count = num(q.reminder_count) + 1;
  const by = actor?.username ?? "The Sales head";
  const { deliverDirectAsync } = await import("../notifications/delivery.js");
  await deliverDirectAsync(db, {
    user: maker, tenantId: tenant, priority: "high",
    subject: `Reminder: quote ${q.number} for ${q.customer} is waiting for your changes`,
    body: `${by}${note ? ` says: ${note}` : " reminds you"}. It was sent back because: ${q.decision_note ?? ""}. Change the quote and send it again, or mark it lost.`,
    objectType: "sales_quote", objectId: String(q.id), objectName: `${q.number} ${q.customer}`, deepLink: `/quotes/${q.number}`,
    idempotencyKey: `quote-reminder-${q.id}-${Date.now()}`,
  });
  await writeAuditAsync(db, { actor, action: "sales.quote.remind", resourceType: "sales_quote", resourceId: Number(q.id), ip, details: { number: q.number, to: maker.username, count, note } });
  return getQuote(db, tenant, Number(q.id), actor);
}

/** Whoever sent the quote back is told it is back with changes (with the maker's note, if any), so they can decide again. Not when they made it. */
async function tellRejecter(db: Db, tenant: number, q: any, note: string, actor: any) {
  if (q.decided_by == null || (actor && Number(actor.id) === Number(q.decided_by))) return;
  const head = await queryOneAsync(db, "SELECT id, username, email, tenant_id FROM users WHERE id = ? AND status = 'active'", [Number(q.decided_by)]);
  if (!head) return;
  const by = actor?.username ?? "The person who made it";
  try {
    const { deliverDirectAsync } = await import("../notifications/delivery.js");
    await deliverDirectAsync(db, {
      user: head, tenantId: tenant, priority: "normal",
      subject: `Quote ${q.number} for ${q.customer} is back with changes`,
      body: `${by}${note ? ` says: ${note}` : " sent it again"}. You sent it back because: ${q.decision_note ?? ""}. Approve it or send it back again.`,
      objectType: "sales_quote", objectId: String(q.id), objectName: `${q.number} ${q.customer}`, deepLink: `/quotes/${q.number}`,
      idempotencyKey: `quote-resent-${q.id}-${Date.now()}`,
    });
  } catch { /* the quote is sent either way */ }
}

/** Someone who decides on a quote has seen it: their unread messages about it are read. */
async function readMessagesOf(db: Db, tenant: number, userId: unknown, quoteId: unknown) {
  if (userId == null) return;
  try {
    const { markReadAsync } = await import("../notifications/inbox.js");
    const open = await queryAllAsync(db, "SELECT id FROM notifications WHERE tenant_id = ? AND recipient_id = ? AND object_type = 'sales_quote' AND object_id = ? AND read_at IS NULL AND deleted_at IS NULL", [tenant, Number(userId), String(quoteId)]);
    for (const n of open) await markReadAsync(db, Number(n.id), Number(userId), tenant);
  } catch { /* the decision stands even when an inbox cannot be written */ }
}

/** The maker's messages that the quote was sent back are read once it is sent again or marked lost: nothing keeps saying it waits. */
async function readSentBackMessages(db: Db, tenant: number, q: any) {
  if (q.status !== "REJECTED" || q.created_by == null) return;
  try {
    const { markReadAsync } = await import("../notifications/inbox.js");
    const open = await queryAllAsync(db, "SELECT id FROM notifications WHERE tenant_id = ? AND recipient_id = ? AND object_type = 'sales_quote' AND object_id = ? AND read_at IS NULL AND deleted_at IS NULL", [tenant, Number(q.created_by), String(q.id)]);
    for (const n of open) await markReadAsync(db, Number(n.id), Number(q.created_by), tenant);
  } catch { /* the quote's change stands even when an inbox cannot be written */ }
}

/** Who rejected a quote and sent it back to whom, and why; null unless it is rejected. */
const sentBackOf = (q: any, names: Map<number, string>) => q.status === "REJECTED"
  ? {
    by: names.get(Number(q.decided_by)) ?? null, to: names.get(Number(q.created_by)) ?? null, reason: q.decision_note ?? "", at: q.decided_at ?? null,
    // the reminders sent since it was sent back (null when none)
    reminded: num(q.reminder_count) > 0 ? { count: num(q.reminder_count), at: q.last_reminded_at ? storedTime(q.last_reminded_at).toISOString() : null, by: names.get(Number(q.last_reminded_by)) ?? null } : null,
  }
  : null;
/** A quote sent again after it was sent back: the maker's note, when and by whom, and what it had been sent back for and by whom. Null while it waits
 * for changes (it is sent back now) and for a quote never sent back. */
const resentOf = (q: any, names: Map<number, string>) => (q.status !== "REJECTED" && q.resent_at
  ? { note: q.resend_note ?? "", at: storedTime(q.resent_at).toISOString(), by: names.get(Number(q.resent_by)) ?? null, rejected_for: q.rejected_for ?? "", rejected_by: names.get(Number(q.rejected_by)) ?? null }
  : null);
async function usernames(db: Db, quotes: any[]) {
  const ids = [...new Set(quotes.flatMap((q) => (q.status === "REJECTED" ? [q.decided_by, q.created_by, q.last_reminded_by] : []).concat(q.resent_at ? [q.resent_by, q.rejected_by] : [])).filter((x) => x != null).map(Number))];
  const rows = ids.length ? await queryAllAsync(db, `SELECT id, username FROM users WHERE id IN (${ids.map(() => "?").join(",")})`, ids) : [];
  return new Map<number, string>(rows.map((r: any) => [Number(r.id), r.username]));
}

export async function getQuote(db: Db, tenantId: number, ref: unknown, actor: any = null) {
  const q = await requireQuote(db, Number(tenantId), ref);
  const out = quoteOut(q, await queryAllAsync(db, `${SELECT_LINES} WHERE l.quote_id = ? ORDER BY l.line_no`, [Number(q.id)]), await projectRef(db, q.project_id));
  const names = await usernames(db, [q]);
  const shown = { ...out, sent_back: sentBackOf(q, names), resent: resentOf(q, names) };
  if (!actor) return shown;
  const reminder = await reminderState(db, Number(tenantId), q, actor);
  return { ...shown, may_approve: await mayApproveQuote(db, Number(tenantId), q, actor), may_remind: reminder.may, remind_after: reminder.after };
}

export async function listQuotes(db: Db, tenantId: number, { status, q, customer, project, sentBackTo, page = 1, pageSize = 50 }: any = {}, actor: any = null) {
  const clauses = ["tenant_id = ?"];
  const params: unknown[] = [Number(tenantId)];
  // "sent back to me": the rejected quotes the person asking made (nobody's without a signed-in person)
  if (sentBackTo !== undefined && sentBackTo !== "") {
    if (String(sentBackTo).toLowerCase() !== "me") throw bad("sent_back_to can only be me");
    clauses.push(SENT_BACK_TO); params.push(actor?.id ?? -1);
  }
  if (status) { if (!STATUSES.includes(upper(status))) throw bad(`status must be one of ${STATUSES.map(label).join(", ")}`); clauses.push("status = ?"); params.push(upper(status)); }
  if (customer) { clauses.push("lower(customer) = lower(?)"); params.push(String(customer)); }
  if (q) { clauses.push("(lower(number) LIKE ? OR lower(customer) LIKE ?)"); params.push(`%${String(q).toLowerCase()}%`, `%${String(q).toLowerCase()}%`); }
  const byProject = await projectFilter(db, tenantId, project, "project_id");
  if (byProject) { clauses.push(byProject.sql); params.push(...byProject.params); }
  const size = Math.min(200, Math.max(1, Number(pageSize) || 50));
  const offset = (Math.max(1, Number(page) || 1) - 1) * size;
  const total = num((await queryOneAsync(db, `SELECT count(*) AS n FROM sales_quotes WHERE ${clauses.join(" AND ")}`, params)).n);
  const rows = await queryAllAsync(db, `SELECT * FROM sales_quotes WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`, [...params, size, offset]);
  const lines = rows.length ? await queryAllAsync(db, `${SELECT_LINES} WHERE l.quote_id IN (${rows.map(() => "?").join(",")}) ORDER BY l.line_no`, rows.map((r: any) => Number(r.id))) : [];
  const projects = await projectRefs(db, rows.map((r: any) => r.project_id));
  const names = await usernames(db, rows);
  return { total, page: Number(page) || 1, page_size: size, items: rows.map((r: any) => ({ ...quoteOut(r, lines.filter((l: any) => Number(l.quote_id) === Number(r.id)), r.project_id == null ? null : projects.get(Number(r.project_id)) ?? null), sent_back: sentBackOf(r, names), resent: resentOf(r, names) })) };
}

/** Totals, margin and whether the Sales head must approve, from the saved lines. */
async function totals(db: Db, quoteId: number, s: SalesSettings) {
  const lines = await queryAllAsync(db, "SELECT quantity, unit_cost, unit_price, margin_percent, line_no FROM sales_quote_lines WHERE quote_id = ? ORDER BY line_no", [quoteId]);
  const price = lines.reduce((t: number, l: any) => t + num(l.unit_price) * num(l.quantity), 0);
  const cost = lines.reduce((t: number, l: any) => t + num(l.unit_cost) * num(l.quantity), 0);
  const reasons: string[] = [];
  if (price > s.approval_limit) reasons.push(`the value ${money(price)} is over the limit of ${s.approval_limit}`);
  for (const l of lines) if (num(l.margin_percent) < s.min_margin_percent) reasons.push(`line ${l.line_no} sells at a margin of ${num(l.margin_percent)}%, below ${s.min_margin_percent}%`);
  await runAsync(db, "UPDATE sales_quotes SET total_price = ?, total_cost = ?, margin_percent = ?, needs_head_approval = ?, approval_reason = ?, updated_at = now() WHERE id = ?", [money(price), money(cost), marginOf(price, cost), reasons.length > 0, reasons.join("; "), quoteId]);
}

async function saveLines(db: Db, tenant: number, quoteId: number, lines: LineInput[], s: SalesSettings, now: Date) {
  await runAsync(db, "DELETE FROM sales_quote_lines WHERE quote_id = ?", [quoteId]);
  let n = 0;
  for (const l of lines) {
    const p = await priceLine(db, tenant, l, s, { now });
    n += 1;
    await runAsync(db, "INSERT INTO sales_quote_lines (tenant_id, quote_id, line_no, model_id, item_id, options_json, quantity, unit_cost, list_price, unit_price, price_overridden, margin_percent, promise_date, promise_constraint, breakdown_json) VALUES (?, ?, ?, ?, ?, ?::jsonb, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb)",
      [tenant, quoteId, n, p.model_id, p.item_id, JSON.stringify(p.options), p.quantity, p.unit_cost, p.list_price, p.unit_price, p.price_overridden, p.margin_percent, p.promise_date, p.promise_constraint, JSON.stringify(p.breakdown)]);
  }
}

const checkLines = (lines: unknown): LineInput[] => {
  if (!Array.isArray(lines) || !lines.length) throw bad("A quote needs at least one line");
  if (lines.length > 200) throw bad("A quote has at most 200 lines");
  return lines.map((l: any) => ({ model: String(l.model ?? ""), options: l.options ?? {}, quantity: Number(l.quantity), unit_price: l.unit_price ?? null }));
};

export async function createQuote(db: Db, tenantId: number, body: any = {}, actor: any = null, ip: string | null = null, now = new Date()) {
  const tenant = Number(tenantId);
  // a quote is made inside its project (the customer contract); without a customer it is the project's
  const projectId = await projectForCreate(db, tenant, body, { kind: "quote" });
  const customer = String(body.customer ?? "").trim() || (projectId != null ? String((await findProject(db, tenant, projectId))?.customer ?? "") : "");
  if (!customer) throw bad("customer is required");
  if (customer.length > 200) throw bad("customer is too long (200 characters at most)");
  const lines = checkLines(body.lines);
  const s = await getSalesSettings(db, tenant);
  const valid = body.valid_until ? String(body.valid_until).slice(0, 10) : new Date(now.getTime() + s.valid_days * 86400000).toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(valid) || Number.isNaN(Date.parse(valid))) throw bad("valid_until must be a date like 2027-03-31");
  const id = await transactionAsync(db, async () => {
    const number = await takeNumber(db, tenant, s);
    const made = await runAsync(db, "INSERT INTO sales_quotes (tenant_id, organization_id, number, customer, currency, valid_until, notes, created_by, project_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [tenant, actor?.organization_id ?? null, number, customer, s.currency, valid, String(body.notes ?? "").slice(0, 2000), actor?.id ?? null, projectId]);
    const quoteId = Number(made.lastInsertId);
    await saveLines(db, tenant, quoteId, lines, s, now);
    await totals(db, quoteId, s);
    // a product another project owns, named here, is used by this project unchanged
    await linkUsedProducts(db, tenant, projectId, (await queryAllAsync(db, "SELECT item_id FROM sales_quote_lines WHERE quote_id = ?", [quoteId])).map((r: any) => r.item_id), actor);
    return quoteId;
  });
  const out = await getQuote(db, tenant, id);
  await writeAuditAsync(db, { actor, action: "sales.quote.create", resourceType: "sales_quote", resourceId: id, ip, details: { number: out.number, customer, total: out.total_price } });
  return out;
}

export async function updateQuote(db: Db, tenantId: number, ref: unknown, body: any = {}, actor: any = null, ip: string | null = null, now = new Date()) {
  const tenant = Number(tenantId);
  const q = await requireQuote(db, tenant, ref);
  if (!["DRAFT", "REJECTED"].includes(q.status)) throw new HttpError(409, `A quote that is ${label(q.status).toLowerCase()} can no longer be changed`);
  const s = await getSalesSettings(db, tenant);
  await transactionAsync(db, async () => {
    if (body.customer !== undefined) {
      const c = String(body.customer).trim();
      if (!c || c.length > 200) throw bad("customer must be 1 to 200 characters");
      await runAsync(db, "UPDATE sales_quotes SET customer = ? WHERE id = ?", [c, Number(q.id)]);
    }
    if (body.notes !== undefined) await runAsync(db, "UPDATE sales_quotes SET notes = ? WHERE id = ?", [String(body.notes).slice(0, 2000), Number(q.id)]);
    if (body.valid_until !== undefined) {
      const v = String(body.valid_until).slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v))) throw bad("valid_until must be a date like 2027-03-31");
      await runAsync(db, "UPDATE sales_quotes SET valid_until = ? WHERE id = ?", [v, Number(q.id)]);
    }
    if (body.lines !== undefined) await saveLines(db, tenant, Number(q.id), checkLines(body.lines), s, now);
    await totals(db, Number(q.id), s);
  });
  await writeAuditAsync(db, { actor, action: "sales.quote.update", resourceType: "sales_quote", resourceId: Number(q.id), ip, details: { number: q.number } });
  return getQuote(db, tenant, Number(q.id));
}

/** Prices a line without saving anything: what the quote builder shows as the person picks options. */
export async function previewLine(db: Db, tenantId: number, body: any = {}, now = new Date()) {
  const s = await getSalesSettings(db, tenantId);
  const p = await priceLine(db, tenantId, { model: String(body.model ?? ""), options: body.options ?? {}, quantity: Number(body.quantity ?? 1), unit_price: body.unit_price ?? null }, s, { now });
  return { ...p, currency: s.currency, needs_head_approval: p.margin_percent < s.min_margin_percent || money(p.unit_price * p.quantity) > s.approval_limit };
}

// ── Decisions ────────────────────────────────────────────────────────────────────────────────────────────────────

async function mayApprove(db: Db, actor: any) {
  if (!actor) return true; // a call made by the system itself
  return (await checkPermissionAsync(db, Number(actor.id), R.approval, "execute")).allowed === true;
}

/** Draft -> Sent. The prices and dates are worked out again, so what goes out is what is true today. */
export async function submitQuote(db: Db, tenantId: number, ref: unknown, actor: any = null, ip: string | null = null, now = new Date(), body: any = {}) {
  const tenant = Number(tenantId);
  const q = await requireQuote(db, tenant, ref);
  if (!["DRAFT", "REJECTED"].includes(q.status)) throw new HttpError(409, `A quote that is ${label(q.status).toLowerCase()} cannot be sent`);
  // sending it again after it was sent back: an optional note to whoever sent it back
  const resending = q.status === "REJECTED";
  const note = String(body?.note ?? "").trim();
  if (note && !resending) throw bad("A note goes with a quote only when sending it again after it was sent back");
  if (note.length > 1000) throw bad("Keep the note to 1000 characters");
  const s = await getSalesSettings(db, tenant);
  const lines = await queryAllAsync(db, `${SELECT_LINES} WHERE l.quote_id = ? ORDER BY l.line_no`, [Number(q.id)]);
  await transactionAsync(db, async () => {
    await saveLines(db, tenant, Number(q.id), lines.map((l: any) => ({ model: l.item_number, options: json(l.options_json), quantity: num(l.quantity), unit_price: l.price_overridden === true ? num(l.unit_price) : null })), s, now);
    await totals(db, Number(q.id), s);
    await runAsync(db, "UPDATE sales_quotes SET status = 'SENT', submitted_by = ?, submitted_at = now(), decided_by = NULL, decided_at = NULL, decision_note = '', last_reminded_at = NULL, last_reminded_by = NULL, reminder_count = 0 WHERE id = ?", [actor?.id ?? null, Number(q.id)]);
    if (resending) await runAsync(db, "UPDATE sales_quotes SET resend_note = ?, resent_at = now(), resent_by = ?, rejected_for = ?, rejected_by = ? WHERE id = ?", [note, actor?.id ?? null, String(q.decision_note ?? ""), q.decided_by ?? null, Number(q.id)]);
  });
  const out = await getQuote(db, tenant, Number(q.id));
  await writeAuditAsync(db, { actor, action: "sales.quote.submit", resourceType: "sales_quote", resourceId: Number(q.id), ip, details: { number: q.number } });
  await readSentBackMessages(db, tenant, q);
  if (resending) await tellRejecter(db, tenant, q, note, actor);
  await advanceProject(db, tenant, q.project_id, "QUOTED", actor);
  await publishSalesEvent(db, { eventType: "QuoteSubmitted", id: Number(q.id), tenantId: tenant, payload: { event: "quote.sent", number: out.number, customer: out.customer, total_price: out.total_price, needs_head_approval: out.needs_head_approval } }, actor);
  return out;
}

/**
 * Approves a quote: every line becomes a customer order (a demand line due on its promised date), the quote is Approved and `quote.won` is published. A quote that
 * needs the Sales head can be approved only by someone holding the quote-approval permission. Nothing is half done: a line that cannot become an order undoes all.
 */
export async function approveQuote(db: Db, tenantId: number, ref: unknown, body: any = {}, actor: any = null, ip: string | null = null) {
  const tenant = Number(tenantId);
  const q = await requireQuote(db, tenant, ref);
  if (!["DRAFT", "SENT"].includes(q.status)) throw new HttpError(409, `A quote that is ${label(q.status).toLowerCase()} cannot be approved`);
  if (q.needs_head_approval === true && !(await mayApprove(db, actor))) throw new HttpError(403, `This quote needs the Sales head: ${q.approval_reason}`, { reason: "approval_required", resource: R.approval });
  if (actor && !(await mayApproveQuote(db, tenant, q, actor))) throw new HttpError(403, "You made this quote: another person approves it (such as the Sales head), unless self-approval is switched on in the sales settings", { reason: "self_approval", resource: R.approval });
  const lines = await queryAllAsync(db, `${SELECT_LINES} WHERE l.quote_id = ? ORDER BY l.line_no`, [Number(q.id)]);
  if (q.valid_until && day(q.valid_until)! < new Date().toISOString().slice(0, 10)) throw new HttpError(409, `The quote was valid until ${day(q.valid_until)}`);
  const orders: Array<{ line_no: number; demand_number: string; item: string; quantity: number; due_date: string }> = [];
  let projectId: number | null = q.project_id == null ? null : Number(q.project_id);
  // The customer's choices go to planning as the order's variant: every bill variant they select (the motor, the seal, the casing), joined with "+", so the
  // planned parts are the chosen ones and not only the parts every pump has.
  const variantOf = new Map<number, string>();
  for (const l of lines) {
    try {
      const model = await getModel(db, tenant, l.item_number);
      const checked = await checkSelection(db, tenant, model, typeof l.options_json === "string" ? JSON.parse(l.options_json || "{}") : (l.options_json ?? {}));
      variantOf.set(Number(l.id), [...new Set(checked.selection.map((s: any) => String(s.bom_variant ?? "").trim().toUpperCase()).filter(Boolean))].join("+").slice(0, 40));
    } catch { variantOf.set(Number(l.id), ""); }
  }
  await transactionAsync(db, async () => {
    // Claim the quote first, so two approvals at once cannot both create orders.
    const claimed = await runAsync(db, "UPDATE sales_quotes SET status = 'APPROVED', decided_by = ?, decided_at = now(), decision_note = ?, updated_at = now() WHERE id = ? AND status IN ('DRAFT', 'SENT')", [actor?.id ?? null, String(body.note ?? "").slice(0, 2000), Number(q.id)]);
    if (!claimed.changes) throw new HttpError(409, "The quote was already decided");
    // a quote made outside any project can open its project now (the customer contract it wins); inside the approval, so an approval that fails
    // opens no project
    if (projectId == null && body.create_project === true) {
      const made = await createProject(db, tenant, { name: String(body.project_name ?? "").trim() || `${q.customer} ${q.number}`, customer: q.customer, manager_user_id: actor?.id ?? null }, actor, ip);
      projectId = Number(made.id);
      await runAsync(db, "UPDATE sales_quotes SET project_id = ? WHERE id = ? AND project_id IS NULL", [projectId, Number(q.id)]);
    }
    for (const l of lines) {
      if (!l.promise_date) throw new HttpError(409, `Line ${l.line_no} has no promised date: send the quote again so one is worked out`);
      const due = day(l.promise_date)!;
      const made = await createDemand(db, tenant, { item: l.item_number, quantity: num(l.quantity), due_date: due, customer: q.customer, external_ref: q.number, line_ref: String(l.line_no), notes: String(q.notes ?? ""), variant: variantOf.get(Number(l.id)) ?? "", project_id: projectId }, actor, ip, { source: "API" });
      await runAsync(db, "UPDATE sales_quote_lines SET demand_number = ? WHERE id = ?", [made.number, Number(l.id)]);
      orders.push({ line_no: Number(l.line_no), demand_number: made.number, item: l.item_number, quantity: num(l.quantity), due_date: due });
    }
  });
  await writeAuditAsync(db, { actor, action: "sales.quote.approve", resourceType: "sales_quote", resourceId: Number(q.id), ip, details: { number: q.number, orders: orders.length } });
  await readMessagesOf(db, tenant, actor?.id, q.id);
  await advanceProject(db, tenant, projectId, "WON", actor);
  const out = await getQuote(db, tenant, Number(q.id));
  await publishSalesEvent(db, { eventType: "QuoteWon", id: Number(q.id), tenantId: tenant, payload: { event: "quote.won", number: out.number, customer: out.customer, total_price: out.total_price, currency: out.currency, orders } }, actor);
  return { ...out, orders };
}

export async function rejectQuote(db: Db, tenantId: number, ref: unknown, body: any = {}, actor: any = null, ip: string | null = null) {
  const tenant = Number(tenantId);
  const q = await requireQuote(db, tenant, ref);
  if (!["DRAFT", "SENT"].includes(q.status)) throw new HttpError(409, `A quote that is ${label(q.status).toLowerCase()} cannot be rejected`);
  const note = String(body.note ?? "").trim();
  if (!note) throw bad("Say why the quote is rejected");
  await runAsync(db, "UPDATE sales_quotes SET status = 'REJECTED', decided_by = ?, decided_at = now(), decision_note = ?, updated_at = now() WHERE id = ?", [actor?.id ?? null, note.slice(0, 2000), Number(q.id)]);
  await writeAuditAsync(db, { actor, action: "sales.quote.reject", resourceType: "sales_quote", resourceId: Number(q.id), ip, details: { number: q.number, note } });
  await publishSalesEvent(db, { eventType: "QuoteRejected", id: Number(q.id), tenantId: tenant, payload: { event: "quote.rejected", number: q.number, note } }, actor);
  await tellMaker(db, tenant, q, note, actor);
  await readMessagesOf(db, tenant, actor?.id, q.id);
  return getQuote(db, tenant, Number(q.id));
}

/** The quote goes back to whoever made it: they find it in their inbox with the reason. The rejection stands even when the inbox cannot be written. */
async function tellMaker(db: Db, tenant: number, q: any, note: string, actor: any) {
  if (q.created_by == null || (actor && Number(actor.id) === Number(q.created_by))) return;
  const maker = await queryOneAsync(db, "SELECT id, username, email, tenant_id FROM users WHERE id = ? AND status = 'active'", [Number(q.created_by)]);
  if (!maker) return;
  const by = actor?.username ?? "The approver";
  try {
    const { deliverDirectAsync } = await import("../notifications/delivery.js");
    await deliverDirectAsync(db, { user: maker, tenantId: tenant, subject: `Quote ${q.number} for ${q.customer} was sent back to you`, body: `${by} rejected it: ${note}. Change the quote and send it again, or mark it lost.`, priority: "high", objectType: "sales_quote", objectId: String(q.id), objectName: `${q.number} ${q.customer}`, deepLink: `/quotes/${q.number}`, idempotencyKey: `quote-sent-back-${q.id}-${Date.now()}` });
  } catch { /* the rejection stands */ }
}

/** Lost: the customer went elsewhere (a Sent quote), or the quote is withdrawn (a Draft). Won: an Approved quote the customer confirmed. */
export async function closeQuote(db: Db, tenantId: number, ref: unknown, outcome: "WON" | "LOST", body: any = {}, actor: any = null, ip: string | null = null) {
  const tenant = Number(tenantId);
  const q = await requireQuote(db, tenant, ref);
  const from = outcome === "WON" ? ["APPROVED"] : ["DRAFT", "SENT", "REJECTED"];
  if (!from.includes(q.status)) throw new HttpError(409, `A quote that is ${label(q.status).toLowerCase()} cannot be marked ${label(outcome).toLowerCase()}`);
  const note = String(body.note ?? "").trim();
  if (outcome === "LOST" && !note) throw bad("Say why the quote was lost");
  await runAsync(db, "UPDATE sales_quotes SET status = ?, decision_note = CASE WHEN ? <> '' THEN ? ELSE decision_note END, updated_at = now() WHERE id = ?", [outcome, note, note.slice(0, 2000), Number(q.id)]);
  await readSentBackMessages(db, tenant, q);
  await writeAuditAsync(db, { actor, action: `sales.quote.${outcome.toLowerCase()}`, resourceType: "sales_quote", resourceId: Number(q.id), ip, details: { number: q.number, note } });
  if (outcome === "LOST") await publishSalesEvent(db, { eventType: "QuoteLost", id: Number(q.id), tenantId: tenant, payload: { event: "quote.lost", number: q.number, note } }, actor);
  return getQuote(db, tenant, Number(q.id));
}
