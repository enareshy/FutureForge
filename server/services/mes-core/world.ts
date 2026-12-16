// The plant world (D8): what the 3D view and the 2D fallback show about each machine, in one read. Everything is derived from what MES core already holds:
// the machine's status, the gateway's last reported state, the execution that is using it, the jobs booked on it, the load of its work centre (the capacity
// view of advanced planning), and the work orders that will not finish by their due date. Nothing here is written; the screen refreshes it when a live event
// (machine.state, operation.started / done / blocked) arrives.
import { queryAllAsync, queryOneAsync } from "../../db-async.js";
import { capacityView } from "../advanced-planning/capacity.js";
import { getSettings } from "../advanced-planning/settings.js";
import { HttpError } from "../../validation.js";
import { toStore } from "./time.js";

type Db = any;
export type MachineState = "running" | "idle" | "down" | "setup" | "waiting";
const num = (x: unknown) => Number(x ?? 0);
const DAY = 86400000;
const stampOf = (v: unknown) => (v ? `${String(v).replace(" ", "T")}Z` : null);
const MAX_JOBS = 5;

export async function worldState(db: Db, tenantId: number) {
  const tenant = Number(tenantId);
  const now = new Date();
  const machines = await queryAllAsync(db, "SELECT id, code, name, status, node_id FROM mes_resources WHERE tenant_id = ? AND resource_type = 'MACHINE' AND status <> 'RETIRED' ORDER BY code", [tenant]);

  // what the gateway last said about each machine
  const events = await queryAllAsync(db, "SELECT DISTINCT ON (resource_id) resource_id, state FROM mes_machine_events WHERE tenant_id = ? AND kind = 'STATE' AND state <> '' ORDER BY resource_id, at DESC, id DESC", [tenant]);
  const reported = new Map<number, string>(events.map((e: any) => [num(e.resource_id), String(e.state)]));

  // the execution that is using each machine now
  const open = await queryAllAsync(
    db,
    `SELECT er.resource_id, e.id AS execution_id, w.number AS work_order, o.code AS operation, o.name AS operation_name, u.username AS operator,
            EXISTS (SELECT 1 FROM mes_execution_pauses p WHERE p.execution_id = e.id AND p.ended_at IS NULL AND p.kind = 'SETUP') AS setting_up
       FROM mes_execution_resources er JOIN mes_operation_executions e ON e.id = er.execution_id AND e.status = 'OPEN'
       JOIN mes_work_orders w ON w.id = e.work_order_id JOIN mes_work_order_operations o ON o.id = e.work_order_operation_id LEFT JOIN users u ON u.id = e.operator_user_id
      WHERE er.tenant_id = ?`,
    [tenant]
  );
  const openBy = new Map<number, any>(open.map((r: any) => [num(r.resource_id), r]));

  // the jobs booked on each machine that are still to be done, soonest first
  const jobs = await queryAllAsync(
    db,
    `SELECT b.resource_id, b.start_at, w.id AS work_order_id, w.number AS work_order, w.due_date, o.code AS operation, o.name AS operation_name, o.status AS operation_status
       FROM mes_resource_bookings b JOIN mes_work_order_operations o ON o.id = b.work_order_operation_id JOIN mes_work_orders w ON w.id = o.work_order_id
      WHERE b.tenant_id = ? AND b.kind = 'JOB' AND o.status IN ('PENDING', 'IN_PROGRESS') AND w.status IN ('RELEASED', 'IN_PROGRESS') ORDER BY b.start_at, w.number`,
    [tenant]
  );
  const jobsBy = new Map<number, any[]>();
  for (const j of jobs) { const k = num(j.resource_id); if (!jobsBy.has(k)) jobsBy.set(k, []); jobsBy.get(k)!.push(j); }

  // work orders still waiting for material they asked for (a request submitted or approved, not yet fulfilled)
  const waitingOrders = new Set<number>((await queryAllAsync(db, "SELECT DISTINCT work_order_id FROM mes_material_requests WHERE tenant_id = ? AND status IN ('SUBMITTED', 'APPROVED')", [tenant])).map((r: any) => num(r.work_order_id)));

  // the work orders that will not be ready by their due date: past due, or planned to finish after it
  const today = now.toISOString().slice(0, 10);
  const lateRows = await queryAllAsync(
    db,
    `SELECT w.id, w.number, w.due_date,
            (SELECT MAX(o.planned_end) FROM mes_work_order_operations o WHERE o.work_order_id = w.id) AS planned_end
       FROM mes_work_orders w WHERE w.tenant_id = ? AND w.status IN ('RELEASED', 'IN_PROGRESS') AND w.due_date IS NOT NULL AND w.due_date <> ''`,
    [tenant]
  );
  const late = lateRows
    .filter((w: any) => String(w.due_date).slice(0, 10) < today || (w.planned_end && String(w.planned_end).slice(0, 10) > String(w.due_date).slice(0, 10)))
    .map((w: any) => ({ number: w.number, due_date: String(w.due_date).slice(0, 10), planned_end: w.planned_end ? String(w.planned_end).slice(0, 10) : null }));
  const lateNumbers = new Set(late.map((w: any) => w.number));

  // the load of each work centre over the planning horizon (capacity view), and which are the bottlenecks
  const settings = await getSettings(db, tenant);
  const horizon = Math.max(1, Math.min(60, num(settings.horizon_days) || 14));
  const cap = await capacityView(db, tenant, { from: today, to: new Date(now.getTime() + horizon * DAY).toISOString().slice(0, 10), bucket: "week", includeDemand: false });
  const centres = cap.centres.map((c: any) => {
    const available = c.buckets.reduce((t: number, b: any) => t + num(b.available_minutes), 0);
    const load = c.buckets.reduce((t: number, b: any) => t + num(b.load_minutes), 0);
    return { node_id: num(c.node_id), code: c.code, name: c.name, machines: num(c.machines), load_percent: available > 0 ? Math.round((load / available) * 100) : load > 0 ? 999 : 0 };
  });
  const heat = Math.max(0, ...centres.map((c: any) => c.load_percent));
  for (const c of centres) (c as any).bottleneck = c.load_percent >= 100 || (heat > 0 && c.load_percent === heat && c.load_percent >= 85);
  const centreOf = new Map<number, any>(centres.map((c: any) => [c.node_id, c]));

  const out = machines.map((m: any) => {
    const id = num(m.id);
    const using = openBy.get(id);
    const said = reported.get(id);
    let state: MachineState = "idle";
    let why = "";
    if (m.status !== "ACTIVE") { state = "down"; why = m.status === "MAINTENANCE" ? "In maintenance" : "Out of service"; }
    else if (said === "FAULT" || said === "STOP") { state = "down"; why = said === "FAULT" ? "Fault reported by the machine" : "Machine stopped"; }
    else if (using) state = using.setting_up ? "setup" : "running";
    else if (said === "RUN") state = "running";
    else if (said === "SETUP") state = "setup";
    const mine = jobsBy.get(id) ?? [];
    if (state === "idle" && mine[0] && waitingOrders.has(num(mine[0].work_order_id))) { state = "waiting"; why = "Waiting for material"; }
    const centre = centreOf.get(num(m.node_id));
    return {
      resource_id: id, code: m.code, name: m.name, node_id: m.node_id == null ? null : num(m.node_id), status: m.status, state, why,
      job: using ? { work_order: using.work_order, operation: using.operation, operation_name: using.operation_name, operator: using.operator ?? null, execution_id: num(using.execution_id) } : null,
      queue: mine.length,
      next: mine[0] ? { work_order: mine[0].work_order, operation: mine[0].operation, operation_name: mine[0].operation_name, starts: stampOf(mine[0].start_at) } : null,
      jobs: mine.slice(0, MAX_JOBS).map((j: any) => ({ work_order: j.work_order, operation: j.operation, operation_name: j.operation_name, starts: stampOf(j.start_at), due_date: j.due_date ? String(j.due_date).slice(0, 10) : null, in_progress: j.operation_status === "IN_PROGRESS", late: lateNumbers.has(j.work_order) })),
      load_percent: centre ? centre.load_percent : 0,
      bottleneck: centre ? Boolean(centre.bottleneck) : false,
      late: mine.some((j: any) => lateNumbers.has(j.work_order)) || (using ? lateNumbers.has(using.work_order) : false),
    };
  });
  return { at: now.toISOString(), horizon_days: horizon, machines: out, centres, late };
}

/** Where an order goes: its operations in order with the work centre each one is at, for the material-flow arrows. */
export async function orderFlow(db: Db, tenantId: number, ref: unknown) {
  const tenant = Number(tenantId);
  const key = String(ref ?? "").trim();
  const wo = /^[0-9]+$/.test(key)
    ? await queryOneAsync(db, "SELECT id, number, status FROM mes_work_orders WHERE id = ? AND tenant_id = ?", [Number(key), tenant])
    : await queryOneAsync(db, "SELECT id, number, status FROM mes_work_orders WHERE number = ? AND tenant_id = ?", [key.toUpperCase(), tenant]);
  if (!wo) throw new HttpError(404, "Work order not found");
  const steps = await queryAllAsync(
    db,
    `SELECT o.sequence, o.code, o.name, o.status, o.node_id,
            (SELECT b.resource_id FROM mes_resource_bookings b WHERE b.work_order_operation_id = o.id AND b.kind = 'JOB' ORDER BY b.start_at LIMIT 1) AS resource_id
       FROM mes_work_order_operations o WHERE o.work_order_id = ? ORDER BY o.sequence`,
    [wo.id]
  );
  return { work_order: wo.number, status: wo.status, steps: steps.map((s: any) => ({ sequence: num(s.sequence), operation: s.code, name: s.name, status: s.status, node_id: s.node_id == null ? null : num(s.node_id), resource_id: s.resource_id == null ? null : num(s.resource_id) })) };
}

/** The open work orders, for the picker of the flow overlay. */
export async function flowChoices(db: Db, tenantId: number) {
  const rows = await queryAllAsync(db, "SELECT number, name, status FROM mes_work_orders WHERE tenant_id = ? AND status IN ('RELEASED', 'IN_PROGRESS') ORDER BY number LIMIT 100", [Number(tenantId)]);
  return rows.map((r: any) => ({ number: r.number, name: r.name, status: r.status }));
}
void toStore;

const layoutOnly = (json: unknown) => {
  try { const m = typeof json === "string" ? JSON.parse(json) : json; return m && typeof m === "object" && (m as any).layout ? { layout: (m as any).layout } : {}; } catch { return {}; }
};

/**
 * The factory and its machines as the scene draws them, in one read: the tree of nodes (name, type, saved place) and the machines (name, saved place),
 * with the live state beside them. Only what the picture needs is sent, so it is open to anyone who may see the plant at all (the route checks that),
 * not only to those who may edit the factory.
 */
export async function worldScene(db: Db, tenantId: number) {
  const tenant = Number(tenantId);
  const [nodes, machines, state] = await Promise.all([
    queryAllAsync(db, "SELECT id, parent_id, node_type, code, name, status, sort_order, metadata_json FROM mes_factory_nodes WHERE tenant_id = ? AND status <> 'RETIRED' ORDER BY sort_order, code", [tenant]),
    queryAllAsync(db, "SELECT id, code, name, resource_type, status, node_id, metadata_json FROM mes_resources WHERE tenant_id = ? AND status <> 'RETIRED' AND resource_type <> 'OPERATOR' AND (resource_type = 'MACHINE' OR metadata_json::text LIKE '%\"layout\"%') ORDER BY code", [tenant]),
    worldState(db, tenant),
  ]);
  const byId = new Map<number, any>(nodes.map((n: any) => [Number(n.id), { id: Number(n.id), parent_id: n.parent_id == null ? null : Number(n.parent_id), node_type: n.node_type, code: n.code, name: n.name, status: n.status, metadata: layoutOnly(n.metadata_json), children: [] as any[] }]));
  const roots: any[] = [];
  for (const n of byId.values()) (n.parent_id != null && byId.has(n.parent_id) ? byId.get(n.parent_id).children : roots).push(n);
  const resources = machines.map((r: any) => ({ id: Number(r.id), code: r.code, name: r.name, resource_type: r.resource_type, status: r.status, node_id: r.node_id == null ? null : Number(r.node_id), metadata: layoutOnly(r.metadata_json) }));
  return { tree: roots, resources, state };
}
