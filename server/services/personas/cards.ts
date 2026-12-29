// The cards of a home screen (D2). A card is one live number (or short text) and one action. What each counts is read from the module
// that owns the data, for the signed-in person's customer; a card is offered only when the person may read what it counts (the
// existing permission check) and the web hides the ones whose module the customer does not use (`feature`).
import { queryOneAsync } from "../../db-async.js";
import { checkPermissionAsync } from "../authorization.js";
import * as execution from "../mes-core/execution.js";
import { listOrders } from "../procurement/orders.js";
import { listRequisitions } from "../procurement/requisitions.js";
import { listInspections } from "../procurement/inspection.js";
import { dockList } from "../procurement/path.ts";
import { listAlerts } from "../advanced-planning/alerts.ts";
import { unreadCountAsync } from "../notifications/inbox.js";

type Db = any;
export interface CardContext { db: Db; tenantId: number; actor: { id: number; [k: string]: any }; today: string }
export interface CardValue { value: number | string; hint?: string }
export interface CardDef {
  key: string;
  title: string;
  /** Deployment feature that must be on for the customer, or null (the platform's own). */
  feature: string | null;
  /** Permission resource the person needs to read. */
  resource: string | null;
  unit: string;
  action: { label: string; to: string };
  value: (c: CardContext) => Promise<CardValue>;
}

/** The requisition statuses the "Open" list of the requisitions page shows (?view=open); the card counts the same. */
export const OPEN_REQUISITIONS = "SUBMITTED,APPROVED,IN_REVIEW,PENDING";

const count = async (c: CardContext, sql: string, params: unknown[] = []): Promise<CardValue> => ({ value: Number((await queryOneAsync(c.db, sql, [c.tenantId, ...params]))?.n ?? 0) });

export const CARDS: CardDef[] = [
  { key: "tasks_waiting", title: "Waiting for you", feature: null, resource: "iam.workflow.tasks", unit: "tasks", action: { label: "Open my tasks", to: "/workflows" },
    value: (c) => count(c, "SELECT count(*) AS n FROM workflow_tasks WHERE tenant_id = ? AND status IN ('open','pending','claimed','in_progress','OPEN','PENDING','CLAIMED','IN_PROGRESS') AND (assignee_id = ? OR claimed_by = ?)", [c.actor.id, c.actor.id]) },
  { key: "alerts_unread", title: "Alerts", feature: null, resource: "iam.notifications.inbox", unit: "open", action: { label: "Open alerts", to: "/planning/alerts" },
    value: async (c) => ({ value: (await alertCounts(c)).total }) },
  { key: "demand_open", title: "Customer orders to plan", feature: "advanced_planning", resource: "iam.advanced-planning.demand", unit: "orders", action: { label: "See customer orders", to: "/planning/demand" },
    value: (c) => count(c, "SELECT count(*) AS n FROM ap_demand WHERE tenant_id = ? AND status NOT IN ('CANCELLED','CLOSED','FULFILLED')") },
  { key: "quotes_open", title: "Quotes in progress", feature: "sales", resource: "iam.sales.quotes", unit: "quotes", action: { label: "Open quotes", to: "/quotes" },
    value: (c) => count(c, "SELECT count(*) AS n FROM sales_quotes WHERE tenant_id = ? AND status IN ('DRAFT','SENT')") },
  { key: "quotes_to_approve", title: "Quotes to approve", feature: "sales", resource: "iam.sales.quote-approval", unit: "quotes", action: { label: "Approve quotes", to: "/quotes" },
    value: (c) => count(c, "SELECT count(*) AS n FROM sales_quotes WHERE tenant_id = ? AND status IN ('DRAFT','SENT') AND needs_head_approval") },
  { key: "previews_open", title: "Plan previews waiting", feature: "advanced_planning", resource: "iam.advanced-planning.previews", unit: "previews", action: { label: "Compare previews", to: "/planning/previews" },
    value: (c) => count(c, "SELECT count(*) AS n FROM plan_previews WHERE tenant_id = ? AND status = 'Preview'") },
  { key: "planned_orders_proposed", title: "Planned orders to review", feature: "advanced_planning", resource: "iam.advanced-planning.runs", unit: "orders", action: { label: "Review the plan", to: "/planning/workbench" },
    value: (c) => count(c, "SELECT count(*) AS n FROM ap_planned_orders WHERE tenant_id = ? AND status IN ('PROPOSED','FIRM')") },
  { key: "purchase_orders_open", title: "Open purchase orders", feature: "procurement", resource: "iam.procurement.orders", unit: "orders", action: { label: "Open buying", to: "/procurement/orders?view=open" },
    value: async (c) => ({ value: Number((await listOrders(c.db, c.tenantId, { view: "open", pageSize: 1 }, c.actor))?.total ?? 0) }) },
  { key: "late_deliveries", title: "Late deliveries", feature: "procurement", resource: "iam.procurement.orders", unit: "orders", action: { label: "See what is late", to: "/procurement/orders?view=late" },
    // the same list the page shows under ?view=late: sent, not closed orders with a delivery past its date (the person's own read access applies)
    value: async (c) => ({ value: Number((await listOrders(c.db, c.tenantId, { view: "late", pageSize: 1 }, c.actor))?.total ?? 0) }) },
  { key: "deliveries_expected", title: "Deliveries due this week", feature: "procurement", resource: "iam.procurement.receipts", unit: "orders", action: { label: "Receive goods", to: "/procurement/dock?due=week" },
    // the dock's own list of orders still to receive, those whose next delivery is due within seven days (or already overdue)
    value: async (c) => ({ value: dueThisWeek((await dockList(c.db, c.tenantId)).items, c.today).length }) },
  { key: "requisitions_open", title: "Purchase requests open", feature: "procurement", resource: "iam.procurement.requisitions", unit: "requests", action: { label: "See requests", to: "/procurement/requisitions?view=open" },
    value: async (c) => ({ value: Number((await listRequisitions(c.db, c.tenantId, { status: OPEN_REQUISITIONS, pageSize: 1 }, c.actor))?.total ?? 0) }) },
  { key: "inspections_waiting", title: "Parts waiting for inspection", feature: "procurement", resource: "iam.procurement.inspection", unit: "lots", action: { label: "Inspect parts", to: "/procurement/dock?show=inspect" },
    value: async (c) => ({ value: (await listInspections(c.db, c.tenantId, { status: "PENDING" })).items.length }) },
  { key: "invoices_to_match", title: "Invoices to check", feature: "procurement", resource: "iam.procurement.invoices", unit: "invoices", action: { label: "Check invoices", to: "/procurement/invoices" },
    value: (c) => count(c, "SELECT count(*) AS n FROM proc_invoices WHERE tenant_id = ? AND status NOT IN ('PAID','CANCELLED','CANCELED') AND match_status NOT IN ('MATCHED','WAIVED')") },
  { key: "stock_lines", title: "Items on the shelf", feature: "mes_core", resource: "iam.mes-core.inventory", unit: "items", action: { label: "Open stock", to: "/stock" },
    value: (c) => count(c, "SELECT count(*) AS n FROM (SELECT item_id FROM mes_stock_movements WHERE tenant_id = ? GROUP BY item_id HAVING SUM(quantity) > 0) t") },
  { key: "material_requests_waiting", title: "Material requests waiting", feature: "mes_core", resource: "iam.mes-core.material-requests", unit: "requests", action: { label: "Open stock", to: "/stock" },
    value: (c) => count(c, "SELECT count(*) AS n FROM mes_material_requests WHERE tenant_id = ? AND status IN ('REQUESTED','PENDING','APPROVED')") },
  { key: "work_orders_open", title: "Work orders in progress", feature: "mes_core", resource: "iam.mes-core.work-orders", unit: "orders", action: { label: "Open production", to: "/production" },
    value: (c) => count(c, "SELECT count(*) AS n FROM mes_work_orders WHERE tenant_id = ? AND status IN ('RELEASED','IN_PROGRESS')") },
  { key: "jobs_in_progress", title: "Jobs running now", feature: "mes_core", resource: "iam.mes-core.execution", unit: "jobs", action: { label: "Open shop floor", to: "/shop-floor" },
    value: (c) => count(c, "SELECT count(*) AS n FROM mes_work_order_operations WHERE tenant_id = ? AND status = 'IN_PROGRESS'") },
  { key: "dispatch_open", title: "Shipments to send", feature: "mes_core", resource: "iam.mes-core.dispatch", unit: "shipments", action: { label: "Open shipping", to: "/dispatch" },
    value: (c) => count(c, "SELECT count(*) AS n FROM mes_dispatch_lists WHERE tenant_id = ? AND status IN ('DRAFT','RELEASED','OPEN','READY')") },
  { key: "service_open", title: "Service requests open", feature: "mes_core", resource: "iam.mes-core.service", unit: "requests", action: { label: "Open service", to: "/service" },
    value: (c) => count(c, "SELECT count(*) AS n FROM mes_service_requests WHERE tenant_id = ? AND status NOT IN ('COMPLETED','CANCELLED','DONE')") },
  { key: "quality_issues_open", title: "Quality issues open", feature: "manufacturing_quality", resource: "iam.manufacturing-quality.issues", unit: "issues", action: { label: "Open quality", to: "/manufacturing-quality" },
    value: (c) => count(c, "SELECT count(*) AS n FROM quality_issues WHERE tenant_id = ? AND status NOT IN ('CLOSED','CANCELLED','RESOLVED')") },
  { key: "items_in_work", title: "Parts being designed", feature: "pdm", resource: "iam.pdm.items", unit: "parts", action: { label: "Open products", to: "/pdm" },
    value: (c) => count(c, "SELECT count(*) AS n FROM pdm_items WHERE tenant_id = ? AND status IN ('DRAFT','IN_WORK','IN_REVIEW')") },
  { key: "changes_open", title: "Engineering changes open", feature: "change_management", resource: "iam.change.requests", unit: "changes", action: { label: "Open changes", to: "/change" },
    value: (c) => count(c, "SELECT count(*) AS n FROM change_requests WHERE tenant_id = ? AND status NOT IN ('CLOSED','CANCELLED','REJECTED','IMPLEMENTED')") },

  // The operator's own: their machine and their next job, from the same list the shop floor shows.
  { key: "my_machine", title: "My machine", feature: "mes_core", resource: "iam.mes-core.execution", unit: "", action: { label: "Open my jobs", to: "/shop-floor" },
    value: async (c) => {
      const next = (await myNext(c)) as any;
      const machine = (next?.machines_and_tools ?? []).find((r: any) => r.type === "MACHINE") ?? null;
      return machine ? { value: machine.name || machine.code, hint: next?.work_centre?.name ?? machine.code } : { value: "None yet", hint: "No machine is booked for you" };
    } },
  { key: "next_job", title: "Next job", feature: "mes_core", resource: "iam.mes-core.execution", unit: "", action: { label: "Start the job", to: "/shop-floor" },
    value: async (c) => {
      const next = (await myNext(c)) as any;
      if (!next) return { value: "Nothing waiting", hint: "You have no jobs right now" };
      return { value: [next.work_order, next.operation_name].filter(Boolean).join(" · ") || "A job is waiting", hint: next.quantity ? `${next.quantity} ${next.uom ?? ""} to make`.trim() : undefined };
    } },
];

/** Orders at the dock whose next delivery is due by today + 7 days (overdue ones included): the dock's "Due this week" list. */
export function dueThisWeek<T extends { next_date: string | null }>(items: T[], today: string): T[] {
  const end = new Date(`${today}T00:00:00Z`);
  end.setUTCDate(end.getUTCDate() + 7);
  const last = end.toISOString().slice(0, 10);
  return items.filter((o) => o.next_date && String(o.next_date).slice(0, 10) <= last);
}

/**
 * One alert number for a person: the open plan alerts for their personas (when they may read plan previews) plus their unread notifications. The alert
 * screen (/planning/alerts) lists exactly these two, so the home, the badge and the screen agree.
 */
export async function alertCounts(c: CardContext): Promise<{ plan: number; unread: number; total: number; plan_allowed: boolean }> {
  const planAllowed = await mayRead(c.db, c.actor, "iam.advanced-planning.previews");
  const plan = planAllowed ? Number((await listAlerts(c.db, c.tenantId, Number(c.actor.id), { status: "open" }).catch(() => ({ total: 0 }))).total ?? 0) : 0;
  const unread = Number((await unreadCountAsync(c.db, c.actor.id, c.tenantId, { excludeObjectType: "plan_alert" }))?.unread ?? 0);
  return { plan, unread, total: plan + unread, plan_allowed: planAllowed };
}

const memo = new WeakMap<object, Promise<any>>();
/** The signed-in operator's first job (the same list the shop floor shows); read once per request. */
function myNext(c: CardContext): Promise<any> {
  if (!memo.has(c)) memo.set(c, execution.myWork(c.db, c.tenantId, c.actor).then((r: any) => (r?.items ?? [])[0] ?? null).catch(() => null));
  return memo.get(c)!;
}

export async function mayRead(db: Db, actor: CardContext["actor"], resource: string | null): Promise<boolean> {
  if (!resource) return true;
  return Boolean((await checkPermissionAsync(db, actor.id, resource, "read")).allowed);
}
