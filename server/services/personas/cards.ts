// The cards of a home screen (D2). A card is one live number (or short text) and one action. What each counts is read from the module
// that owns the data, for the signed-in person's customer; a card is offered only when the person may read what it counts (the
// existing permission check) and the web hides the ones whose module the customer does not use (`feature`).
import { queryOneAsync } from "../../db-async.js";
import { checkPermissionAsync } from "../authorization.js";
import * as execution from "../mes-core/execution.js";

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

const count = async (c: CardContext, sql: string, params: unknown[] = []): Promise<CardValue> => ({ value: Number((await queryOneAsync(c.db, sql, [c.tenantId, ...params]))?.n ?? 0) });

export const CARDS: CardDef[] = [
  { key: "tasks_waiting", title: "Waiting for you", feature: null, resource: "iam.workflow.tasks", unit: "tasks", action: { label: "Open my tasks", to: "/workflows" },
    value: (c) => count(c, "SELECT count(*) AS n FROM workflow_tasks WHERE tenant_id = ? AND status IN ('open','pending','claimed','in_progress','OPEN','PENDING','CLAIMED','IN_PROGRESS') AND (assignee_id = ? OR claimed_by = ?)", [c.actor.id, c.actor.id]) },
  { key: "alerts_unread", title: "Alerts", feature: null, resource: "iam.notifications.inbox", unit: "unread", action: { label: "Open alerts", to: "/notifications" },
    value: (c) => count(c, "SELECT count(*) AS n FROM notifications WHERE tenant_id = ? AND recipient_id = ? AND read_at IS NULL AND archived_at IS NULL AND deleted_at IS NULL", [c.actor.id]) },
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
  { key: "purchase_orders_open", title: "Open purchase orders", feature: "procurement", resource: "iam.procurement.orders", unit: "orders", action: { label: "Open buying", to: "/procurement" },
    value: (c) => count(c, "SELECT count(*) AS n FROM proc_orders WHERE tenant_id = ? AND closed_at IS NULL AND status NOT IN ('DRAFT','CANCELLED','CLOSED','REJECTED')") },
  { key: "late_deliveries", title: "Late deliveries", feature: "procurement", resource: "iam.procurement.orders", unit: "deliveries", action: { label: "See what is late", to: "/procurement" },
    value: (c) => count(c, "SELECT count(*) AS n FROM proc_order_schedules s WHERE s.tenant_id = ? AND s.received_quantity < s.quantity AND COALESCE(s.confirmed_date, s.due_date) < ?", [c.today]) },
  { key: "deliveries_expected", title: "Deliveries due this week", feature: "procurement", resource: "iam.procurement.receipts", unit: "deliveries", action: { label: "Receive goods", to: "/procurement/receiving" },
    value: (c) => count(c, "SELECT count(*) AS n FROM proc_order_schedules s WHERE s.tenant_id = ? AND s.received_quantity < s.quantity AND COALESCE(s.confirmed_date, s.due_date) <= to_char(?::date + 7, 'YYYY-MM-DD')", [c.today]) },
  { key: "requisitions_open", title: "Purchase requests open", feature: "procurement", resource: "iam.procurement.requisitions", unit: "requests", action: { label: "See requests", to: "/procurement" },
    value: (c) => count(c, "SELECT count(*) AS n FROM proc_requisitions WHERE tenant_id = ? AND is_template = false AND status IN ('SUBMITTED','APPROVED','IN_REVIEW','PENDING')") },
  { key: "inspections_waiting", title: "Parts waiting for inspection", feature: "procurement", resource: "iam.procurement.inspection", unit: "lots", action: { label: "Inspect parts", to: "/procurement/receiving" },
    value: (c) => count(c, "SELECT count(*) AS n FROM proc_receipt_inspections WHERE tenant_id = ? AND status = 'PENDING'") },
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
