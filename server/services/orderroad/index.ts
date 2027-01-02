// The order road (D19): one customer order followed from quote to shipment as seven stops through the places, the parts it has collected, and its story.
// It only reads: each stop's records come from the module that owns them (sales quotes, the committed plan, purchase orders and receipts, work orders,
// quality, dispatch), the "stuck" stop follows the cause the late-order list already gives (controltower/late.ts), and the parts are the planning
// workbench's coverage of the order. A person who may not read a module sees its stop's state without its record numbers. Nothing is guessed: what
// cannot be read says so.
import { queryAllAsync, queryOneAsync } from "../../db-async.js";
import { HttpError } from "../../validation.js";
import { hasAnyAccess } from "../access-control/engine.js";
import { lateOrders } from "../controltower/late.ts";
import { runCoverage } from "../advanced-planning/coverage-data.js";
import { placeSettings, placeOfAlert } from "../game/places.ts";
import { eventName } from "../gameevents/index.ts";

type Db = any;
const num = (x: unknown) => Number(x ?? 0);
const day = (v: unknown) => (v ? String(v).slice(0, 10) : null);
const stamp = (v: unknown) => (v ? new Date(String(v).includes("T") || /Z|[+-]\d\d:?\d\d$/.test(String(v)) ? String(v) : `${String(v).replace(" ", "T")}Z`).toISOString() : null);

export type StopState = "done" | "stuck" | "waiting" | "coming_up";
export const STOP_WORDS: Record<StopState, string> = { done: "Done", stuck: "Stuck", waiting: "Waiting", coming_up: "Coming up" };
export const STOPS = [
  { key: "quote", name: "Quote", place: "sales" },
  { key: "plan", name: "Plan", place: "planning" },
  { key: "buy", name: "Buy", place: "buying" },
  { key: "receive", name: "Receive", place: "receiving" },
  { key: "make", name: "Make", place: "shop_floor" },
  { key: "test", name: "Test", place: "quality" },
  { key: "ship", name: "Ship", place: "shipping" },
] as const;

interface Stop { key: string; name: string; place: string; state: StopState; state_word: string; helper: { name: string; color: string }; says: string; date: string | null; date_kind: "finished" | "due" | null; action: { label: string; to: string } | null; records: Array<{ type: string; ref: string | null; status?: string; link: string | null }>; restricted: boolean }

/** Which stop a late-order cause points at (the cause's own route), so the road and the control tower agree on what is stuck. */
export function stopOfCause(route: string | undefined, text: string): string {
  if (route?.startsWith("/procurement")) return "buy";
  if (route?.startsWith("/production")) return "make";
  if (route?.startsWith("/manufacturing-quality")) return "test";
  if (route?.startsWith("/dispatch")) return "ship";
  // the plan alert's own cause (it opens the alert centre) says in words what changed: a supplier's date is Buy, a machine is Make, a lot is Test
  if (/supplier|delivery|vendor|arrive/i.test(text)) return "buy";
  if (/machine|breakdown|stopped/i.test(text)) return "make";
  if (/quality|inspection|reject|lot/i.test(text)) return "test";
  return "plan";
}

const may = (db: Db, actor: any, tenant: number, resource: string) => hasAnyAccess(db, actor, { tenantId: tenant, resource, action: "read" }).then(Boolean).catch(() => false);

/** The road of one customer order (its number, or its quote's number), for this person. */
export async function roadOf(db: Db, tenantId: number, actor: any, ref: string, { today = new Date().toISOString().slice(0, 10) }: { today?: string } = {}) {
  const tenant = Number(tenantId);
  const key = String(ref ?? "").trim();
  if (!key) throw new HttpError(400, "Name a customer order");
  if (!(await may(db, actor, tenant, "iam.advanced-planning.demand"))) throw new HttpError(403, "You may not see customer orders");
  const order = await queryOneAsync(db, "SELECT d.*, i.item_number, i.name AS item_name FROM ap_demand d LEFT JOIN pdm_items i ON i.id = d.item_id WHERE d.tenant_id = ? AND (d.number = ? OR d.external_ref = ?) ORDER BY d.id LIMIT 1", [tenant, key, key]);
  if (!order) throw new HttpError(404, "Customer order not found");
  const number = String(order.number);
  const named = await placeSettings(db, tenant);
  const access = {
    sales: await may(db, actor, tenant, "iam.sales.quotes"),
    buy: await may(db, actor, tenant, "iam.procurement.orders"),
    receive: await may(db, actor, tenant, "iam.procurement.receipts"),
    make: await may(db, actor, tenant, "iam.mes-core.work-orders"),
    test: await may(db, actor, tenant, "iam.manufacturing-quality.issues"),
    ship: await may(db, actor, tenant, "iam.mes-core.dispatch"),
  };

  // the state the control tower gives this order, and its causes
  const late = (await lateOrders(db, tenant, today)).find((o) => o.number === number || o.number === order.external_ref) ?? null;
  const due = day(order.due_date);
  const state = late ? (late.state === "late" ? "late" : "at_risk") : "on_time";
  const stuckAt = new Set<string>((late?.causes ?? []).map((c) => stopOfCause(c.route, c.text)));

  // the records behind each stop
  const quote = order.external_ref ? await queryOneAsync(db, "SELECT number, status, created_at, updated_at FROM sales_quotes WHERE tenant_id = ? AND number = ?", [tenant, order.external_ref]).catch(() => null) : null;
  const commit = await queryOneAsync(db, "SELECT c.committed_at, p.name FROM plan_commits c JOIN plan_previews p ON p.id = c.preview_id WHERE c.tenant_id = ? ORDER BY c.committed_at DESC LIMIT 1", [tenant]).catch(() => null);
  const workOrders = await queryAllAsync(db, "SELECT id, number, status, due_date, updated_at FROM mes_work_orders WHERE tenant_id = ? AND status <> 'CANCELLED' AND (reference = ? OR reference LIKE ? OR reference LIKE ? OR reference LIKE ?) ORDER BY number", [tenant, number, `${number},%`, `%,${number}`, `%,${number},%`]);
  const alerts = (await queryAllAsync(db, "SELECT id, severity, title, cause, impacted_json, status, created_at, closed_at, fix_preview_id FROM plan_alerts WHERE tenant_id = ? ORDER BY id DESC LIMIT 200", [tenant])).filter((a: any) => {
    try { return (JSON.parse(typeof a.impacted_json === "string" ? a.impacted_json : JSON.stringify(a.impacted_json ?? {})).customer_orders ?? []).includes(number); } catch { return false; }
  });
  const impacted = alerts.flatMap((a: any) => { const j = typeof a.impacted_json === "string" ? JSON.parse(a.impacted_json) : a.impacted_json; return (j?.shortages ?? []).filter((s: any) => (s.customer_orders ?? []).includes(number)); });
  const poNumbers = [...new Set<string>(impacted.map((s: any) => /\b(PO-[A-Z0-9-]+)\b/.exec(String(s.note ?? ""))?.[1]).filter(Boolean))];
  let coverage: any = null;
  try { coverage = (await runCoverage(db, tenant, {})).lines.find((l: any) => l.number === number) ?? null; } catch { coverage = null; }
  for (const c of coverage?.covered ?? []) if (c.source === "PURCHASE_ORDER" && c.ref) poNumbers.push(String(c.ref).split(" ")[0]);
  const pos = poNumbers.length ? await queryAllAsync(db, `SELECT o.number, o.status, o.closed_at, (SELECT MIN(COALESCE(s.expected_on, s.confirmed_date, s.due_date)) FROM proc_order_schedules s JOIN proc_order_lines l ON l.id = s.order_line_id WHERE l.order_id = o.id AND s.received_quantity < s.quantity) AS next_due, (SELECT COALESCE(SUM(s.received_quantity), 0) FROM proc_order_schedules s JOIN proc_order_lines l ON l.id = s.order_line_id WHERE l.order_id = o.id) AS received FROM proc_orders o WHERE o.tenant_id = ? AND o.number IN (${[...new Set(poNumbers)].map(() => "?").join(",")})`, [tenant, ...new Set(poNumbers)]) : [];
  const woIds = workOrders.map((w: any) => Number(w.id));
  const shipments = woIds.length ? await queryAllAsync(db, `SELECT DISTINCT dl.number, dl.status, dl.updated_at FROM mes_dispatch_lists dl JOIN mes_dispatch_lines ln ON ln.dispatch_list_id = dl.id WHERE dl.tenant_id = ? AND ln.work_order_id IN (${woIds.map(() => "?").join(",")})`, [tenant, ...woIds]).catch(() => []) : [];
  const issues = workOrders.length ? await queryAllAsync(db, `SELECT code AS number, status FROM quality_issues WHERE tenant_id = ? AND status NOT IN ('CLOSED','CANCELLED','RESOLVED') AND (${workOrders.map(() => "title ILIKE ?").join(" OR ")})`, [tenant, ...workOrders.map((w: any) => `%${w.number}%`)]).catch(() => []) : [];

  const helper = (place: string) => ({ name: named[place].helper_name, color: named[place].helper_color });
  const hide = (records: Stop["records"], allowed: boolean) => (allowed ? records : records.map((r) => ({ type: r.type, ref: null, status: r.status, link: null })));
  const stuckCause = (stop: string) => (late?.causes ?? []).find((c) => stopOfCause(c.route, c.text) === stop)?.text ?? null;
  const stops: Stop[] = [];
  const add = (k: (typeof STOPS)[number]["key"], s: Omit<Stop, "key" | "name" | "place" | "helper" | "state_word" | "restricted">, allowed = true) => {
    const def = STOPS.find((x) => x.key === k)!;
    const st = stuckAt.has(k) ? "stuck" : s.state;
    stops.push({ key: k, name: def.name, place: def.place, helper: helper(def.place), ...s, state: st, state_word: STOP_WORDS[st], says: stuckAt.has(k) ? (stuckCause(k) ?? s.says) : s.says, records: hide(s.records, allowed), restricted: !allowed });
  };

  add("quote", quote
    ? { state: ["APPROVED", "WON"].includes(quote.status) ? "done" : quote.status === "LOST" || quote.status === "REJECTED" ? "stuck" : "waiting", says: ["APPROVED", "WON"].includes(quote.status) ? `Quote ${quote.number} was approved and became this order.` : `Quote ${quote.number} is ${String(quote.status).toLowerCase()}.`, date: day(quote.updated_at), date_kind: "finished", action: { label: "Open the quote", to: `/quotes/${encodeURIComponent(quote.number)}` }, records: [{ type: "quote", ref: quote.number, status: quote.status, link: `/quotes/${encodeURIComponent(quote.number)}` }] }
    : { state: "done", says: "This order came in without a quote.", date: day(order.created_at), date_kind: "finished", action: null, records: [] }, access.sales);
  const planned = ["PLANNED", "DONE"].includes(String(order.status)) || workOrders.length > 0;
  add("plan", { state: planned ? "done" : commit ? "waiting" : "coming_up", says: planned ? `The plan has it${commit ? ` (committed: ${commit.name})` : ""}.` : "It waits for the next plan.", date: commit ? day(commit.committed_at) : null, date_kind: commit ? "finished" : null, action: { label: "Open the plan", to: "/planning/workbench" }, records: commit ? [{ type: "plan", ref: commit.name, link: "/planning/previews" }] : [] });
  const allIn = pos.length > 0 && pos.every((p: any) => p.closed_at || p.next_due == null);
  add("buy", pos.length
    ? { state: allIn ? "done" : "waiting", says: allIn ? "Everything bought for it has arrived." : `${pos.length} purchase order${pos.length === 1 ? "" : "s"} on the way, the next due ${day(pos.map((p: any) => p.next_due).filter(Boolean).sort()[0]) ?? "soon"}.`, date: day(pos.map((p: any) => p.next_due).filter(Boolean).sort()[0] ?? null), date_kind: allIn ? null : "due", action: { label: "Open the orders", to: "/procurement/orders?view=open" }, records: pos.map((p: any) => ({ type: "purchase_order", ref: p.number, status: p.status, link: `/procurement/orders?order=${encodeURIComponent(p.number)}` })) }
    : { state: planned ? "done" : "coming_up", says: planned ? "Nothing needs to be bought for it." : "What to buy follows from the plan.", date: null, date_kind: null, action: null, records: [] }, access.buy);
  const received = pos.some((p: any) => num(p.received) > 0);
  add("receive", pos.length
    ? { state: allIn ? "done" : received ? "waiting" : "coming_up", says: allIn ? "Received at the dock." : received ? "Part of it is in." : "Not arrived yet.", date: null, date_kind: null, action: { label: "Open the dock", to: "/procurement/dock" }, records: pos.map((p: any) => ({ type: "receipt", ref: p.number, status: num(p.received) > 0 ? "received" : "expected", link: "/procurement/dock" })) }
    : { state: planned ? "done" : "coming_up", says: planned ? "Nothing to receive for it." : "Comes after buying.", date: null, date_kind: null, action: null, records: [] }, access.receive);
  const made = workOrders.length > 0 && workOrders.every((w: any) => w.status === "COMPLETED");
  const making = workOrders.some((w: any) => w.status === "IN_PROGRESS" || w.status === "RELEASED");
  add("make", { state: made ? "done" : making ? "waiting" : "coming_up", says: made ? "Made." : workOrders.length ? `${workOrders.length} work order${workOrders.length === 1 ? "" : "s"}: ${workOrders.map((w: any) => `${w.number} ${String(w.status).toLowerCase().replace("_", " ")}`).slice(0, 3).join(", ")}.` : "No work order yet.", date: day(workOrders.map((w: any) => w.due_date).filter(Boolean).sort()[0] ?? null), date_kind: made ? "finished" : "due", action: { label: "Open production", to: "/production" }, records: workOrders.map((w: any) => ({ type: "work_order", ref: w.number, status: w.status, link: "/production" })) }, access.make);
  add("test", { state: issues.length ? "stuck" : made ? "done" : "coming_up", says: issues.length ? `${issues.length} quality issue${issues.length === 1 ? "" : "s"} open for its work.` : made ? "Passed." : "Tested once it is made.", date: null, date_kind: null, action: { label: "Open quality", to: "/manufacturing-quality" }, records: issues.map((q: any) => ({ type: "quality_issue", ref: q.number, status: q.status, link: "/manufacturing-quality" })) }, access.test);
  const shipped = shipments.some((s: any) => s.status === "DISPATCHED" || s.status === "DELIVERED");
  add("ship", { state: shipped ? "done" : shipments.length ? "waiting" : "coming_up", says: shipped ? "Shipped." : shipments.length ? "On a dispatch list." : `Due to the customer ${due ?? "on its date"}.`, date: due, date_kind: shipped ? "finished" : "due", action: { label: "Open shipping", to: "/dispatch" }, records: shipments.map((s: any) => ({ type: "dispatch_list", ref: s.number, status: s.status, link: "/dispatch" })) }, access.ship);

  // where the order is: the first stuck stop, else the first stop not done
  const here = stops.find((s) => s.state === "stuck") ?? stops.find((s) => s.state !== "done") ?? stops[stops.length - 1];

  // parts collected: the workbench's coverage of the order, plus the parts an open alert says are short for it
  const needed = num(order.quantity);
  const parts = [
    ...(coverage?.covered ?? []).map((c: any) => ({ part: order.item_number ?? "", needed, covered_by: c.source === "STOCK" ? "stock" : c.source === "WORK_ORDER" ? "a work order" : "a purchase order", ref: access.buy || c.source !== "PURCHASE_ORDER" ? c.ref ?? null : null, ready_by: day(c.date), share: needed ? Math.min(1, num(c.quantity) / needed) : 0, status: c.source === "STOCK" ? "reserved" : c.date && due && c.date > due ? "late" : "booked" })),
    ...impacted.map((s: any) => ({ part: s.item, needed: num(s.quantity), covered_by: "a purchase order", ref: access.buy ? /\b(PO-[A-Z0-9-]+)\b/.exec(String(s.note ?? ""))?.[1] ?? null : null, ready_by: /arrives (\d{4}-\d{2}-\d{2})/.exec(String(s.note ?? ""))?.[1] ?? null, share: 0, status: "late" })),
  ];

  // the story so far, newest first: one plain line each from the records' own times
  const story: Array<{ at: string | null; text: string; tone: "ok" | "alert" | "info"; link: string | null }> = [];
  if (quote) story.push({ at: stamp(quote.created_at), text: `Quote ${quote.number} made.`, tone: "info", link: access.sales ? `/quotes/${encodeURIComponent(quote.number)}` : null });
  story.push({ at: stamp(order.created_at), text: `Customer order ${number} for ${order.customer || "the customer"}: ${needed} ${order.item_number ?? ""} due ${due}.`.replace(/\s+/g, " "), tone: "info", link: null });
  if (commit) story.push({ at: stamp(commit.committed_at), text: `The plan was committed (${commit.name}).`, tone: "ok", link: "/planning/previews" });
  for (const a of alerts) {
    const nm = eventName(a).name;
    story.push({ at: stamp(a.created_at), text: `${nm}: ${a.title}`, tone: "alert", link: `/events/${a.id}` });
    if (a.closed_at) story.push({ at: stamp(a.closed_at), text: `${nm} cleared${a.status === "dismissed" ? " (dismissed)" : ""}.`, tone: "ok", link: `/events/${a.id}` });
  }
  const runs = alerts.length ? await queryAllAsync(db, `SELECT r.alert_id, r.updated_at, r.state, u.display_name FROM event_runs r LEFT JOIN users u ON u.id = r.created_by WHERE r.tenant_id = ? AND r.alert_id IN (${alerts.map(() => "?").join(",")})`, [tenant, ...alerts.map((a: any) => a.id)]).catch(() => []) : [];
  for (const r of runs) if (r.state === "done") story.push({ at: stamp(r.updated_at), text: `The moves were played 30 days forward${r.display_name ? ` by ${r.display_name}` : ""}.`, tone: "info", link: `/events/${r.alert_id}` });
  for (const w of workOrders) if (w.status === "COMPLETED") story.push({ at: stamp(w.updated_at), text: `Work order ${w.number} finished.`, tone: "ok", link: "/production" });
  for (const s of shipments) if (s.status === "DISPATCHED" || s.status === "DELIVERED") story.push({ at: stamp(s.updated_at), text: `Shipped on ${s.number}.`, tone: "ok", link: "/dispatch" });
  story.sort((a, b) => String(b.at ?? "").localeCompare(String(a.at ?? "")));

  const openAlert = alerts.find((a: any) => a.status === "open") ?? null;
  return {
    order: { number, external_ref: order.external_ref || null, customer: order.customer, item: order.item_number, item_name: order.item_name, quantity: needed, promised: due, state, state_word: state === "late" ? "Late" : state === "at_risk" ? "Will be late" : "On time", days_late: late?.days_late ?? null },
    stops, here: here.key,
    parts,
    story,
    fix: openAlert ? { alert_id: Number(openAlert.id), label: `Play ${eventName(openAlert).name}`, to: `/events/${openAlert.id}`, place: placeOfAlert({ cause: openAlert.cause, title: openAlert.title, impacted: typeof openAlert.impacted_json === "string" ? JSON.parse(openAlert.impacted_json) : openAlert.impacted_json }) } : null,
    factory: { places: [...new Set(stops.filter((s) => s.state === "stuck" || s.key === here.key).map((s) => s.place))], work_orders: access.make ? workOrders.map((w: any) => w.number) : [] },
  };
}

/** The customer orders this person may read, by risk then due date, for the Orders list (search by number or customer). */
export async function orderList(db: Db, tenantId: number, actor: any, { q = "", today = new Date().toISOString().slice(0, 10) }: { q?: string; today?: string } = {}) {
  const tenant = Number(tenantId);
  if (!(await may(db, actor, tenant, "iam.advanced-planning.demand"))) throw new HttpError(403, "You may not see customer orders");
  const like = `%${String(q).trim()}%`;
  const rows = await queryAllAsync(db, `SELECT d.number, d.external_ref, d.customer, d.quantity, d.due_date, d.status, i.item_number FROM ap_demand d LEFT JOIN pdm_items i ON i.id = d.item_id WHERE d.tenant_id = ? AND d.status NOT IN ('CANCELLED') ${q ? "AND (d.number ILIKE ? OR d.customer ILIKE ? OR d.external_ref ILIKE ?)" : ""} ORDER BY d.due_date, d.number LIMIT 300`, q ? [tenant, like, like, like] : [tenant]);
  const late = new Map((await lateOrders(db, tenant, today)).map((o) => [o.number, o]));
  const risk = (n: string) => { const o = late.get(n); return o ? (o.state === "late" ? 0 : 1) : 2; };
  return {
    items: rows.map((r: any) => { const o = late.get(r.number); const state = o ? (o.state === "late" ? "late" : "at_risk") : "on_time"; return { number: r.number, external_ref: r.external_ref || null, customer: r.customer, item: r.item_number, quantity: num(r.quantity), due: day(r.due_date), state, state_word: state === "late" ? "Late" : state === "at_risk" ? "Will be late" : "On time" }; })
      .sort((a: any, b: any) => risk(a.number) - risk(b.number) || String(a.due ?? "").localeCompare(String(b.due ?? ""))),
  };
}
