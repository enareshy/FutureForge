// The living factory (D9): who is on shift, what each person is doing, which pallets are waiting at goods-in, and how busy each area has been.
// Everything is read from what MES core already holds (bookings, executions, material issues, receipts, shift calendars) and nothing is written:
// positions are worked out on the screen and are never sent here, so no one's movements are stored. The traffic count is per area, never per person.
import { queryAllAsync } from "../../db-async.js";
import { resolveConfigAsync } from "../config.js";
import { calendarView } from "./calendar.js";
import { worldState } from "./world.ts";

type Db = any;
export const ROLES = ["operator", "forklift", "inspector", "maintenance"] as const;
export type Role = (typeof ROLES)[number];
export type TaskKind = "work" | "ready" | "fetch" | "break" | "idle" | "haul";
const num = (x: unknown) => Number(x ?? 0);
const stamp = (v: unknown) => (v ? new Date(`${String(v).replace(" ", "T")}${String(v).includes("Z") || String(v).includes("+") ? "" : "Z"}`) : null);
const json = (text: unknown, fallback: any) => { try { return JSON.parse(String(text)); } catch { return fallback; } };

export type Job = { operation_id: number; work_order_id: number; work_order: string; operation: string; operation_name: string; starts: Date | null; machine_id: number | null; open: boolean };

/**
 * What one person is doing now, from their data. The order is the point:
 *   1. an operation of theirs is running: they work at its machine;
 *   2. material was just issued for their next job: they fetch it from the rack, then go to the machine;
 *   3. a job is due soon (within `lookahead` minutes) and its machine is not down: they go to it and wait there;
 *   4. their first job's machine is down: they move on to the next job whose machine is up;
 *   5. nothing is assigned: a forklift driver hauls a waiting pallet, anyone else idles (the break area when there is nothing at all).
 */
export function taskFor(
  person: { role: Role },
  ctx: { jobs: Job[]; machineState: Map<number, string>; issuedFor: Set<number>; pallets: number; now: Date; lookaheadMinutes: number }
): { kind: TaskKind; machine_id: number | null; work_order: string | null; operation: string | null; text: string } {
  const up = (id: number | null) => id != null && ctx.machineState.get(id) !== "down";
  const running = ctx.jobs.find((j) => j.open);
  if (running && running.machine_id != null) return { kind: "work", machine_id: running.machine_id, work_order: running.work_order, operation: running.operation, text: `Working on ${running.work_order} ${running.operation}` };
  const soon = (j: Job) => !j.starts || j.starts.getTime() - ctx.now.getTime() <= ctx.lookaheadMinutes * 60_000;
  const next = ctx.jobs.find((j) => up(j.machine_id) && soon(j));
  if (next) {
    if (ctx.issuedFor.has(next.work_order_id)) return { kind: "fetch", machine_id: next.machine_id, work_order: next.work_order, operation: next.operation, text: `Fetching material for ${next.work_order}` };
    return { kind: "ready", machine_id: next.machine_id, work_order: next.work_order, operation: next.operation, text: `Going to start ${next.work_order} ${next.operation}` };
  }
  if (person.role === "forklift" && ctx.pallets > 0) return { kind: "haul", machine_id: null, work_order: null, operation: null, text: `Moving ${ctx.pallets} pallet${ctx.pallets === 1 ? "" : "s"} to the racks` };
  if (ctx.jobs.length) return { kind: "idle", machine_id: null, work_order: null, operation: null, text: "Waiting for a machine to come back" };
  return { kind: person.role === "forklift" ? "idle" : "break", machine_id: null, work_order: null, operation: null, text: person.role === "forklift" ? "Waiting for goods" : "No work assigned" };
}

async function onShift(db: Db, tenant: number, nodeId: number | null, now: Date, cache: Map<number, boolean>): Promise<boolean> {
  if (nodeId == null) return true;
  if (cache.has(nodeId)) return cache.get(nodeId)!;
  let on = true;
  try {
    const from = new Date(now.getTime() - 86_400_000).toISOString().slice(0, 10);
    const to = new Date(now.getTime() + 2 * 86_400_000).toISOString().slice(0, 10);
    const view: any = await calendarView(db, tenant, nodeId, { from, to });
    on = view.always_working || view.windows.some((w: any) => new Date(w.start).getTime() <= now.getTime() && now.getTime() < new Date(w.end).getTime());
  } catch { on = true; }
  cache.set(nodeId, on);
  return on;
}

async function setting(db: Db, tenant: number, key: string, fallback: number): Promise<number> {
  const v = Number((await resolveConfigAsync(db, key, { tenantId: tenant })).value);
  return Number.isFinite(v) ? v : fallback;
}

export async function livingState(db: Db, tenantId: number) {
  const tenant = Number(tenantId);
  const now = new Date();
  const [lookahead, issueWindow, palletWindow, trafficWindow] = await Promise.all([
    setting(db, tenant, "living.lookahead_minutes", 60), setting(db, tenant, "living.issue_window_minutes", 10),
    setting(db, tenant, "living.pallet_window_minutes", 15), setting(db, tenant, "living.traffic_window_minutes", 60),
  ]);
  const code = (await queryAllAsync(db, "SELECT code FROM organizations WHERE id = ?", [tenant]))[0]?.code;
  const always: string[] = json((await resolveConfigAsync(db, "living.always_on_tenants", { tenantId: tenant })).value, []);
  const ignoreShifts = Boolean(code && always.includes(code));

  const world = await worldState(db, tenant);
  const machineState = new Map<number, string>(world.machines.map((m: any) => [m.resource_id, m.state]));
  const since = (minutes: number) => new Date(now.getTime() - minutes * 60_000).toISOString().replace("T", " ").slice(0, 19);

  const operators = await queryAllAsync(
    db,
    `SELECT r.id, r.code, r.name, r.node_id, r.metadata_json, u.username, NULLIF(u.display_name, '') AS display_name
       FROM mes_resources r LEFT JOIN users u ON u.id = r.user_id
      WHERE r.tenant_id = ? AND r.resource_type = 'OPERATOR' AND r.status = 'ACTIVE' ORDER BY r.code`,
    [tenant]
  );
  const jobRows = await queryAllAsync(
    db,
    `SELECT b.resource_id AS person_id, b.start_at, o.id AS operation_id, o.code AS operation, o.name AS operation_name, w.id AS work_order_id, w.number AS work_order,
            (SELECT m.resource_id FROM mes_resource_bookings m JOIN mes_resources mr ON mr.id = m.resource_id AND mr.resource_type = 'MACHINE'
              WHERE m.work_order_operation_id = o.id AND m.kind = 'JOB' ORDER BY m.start_at LIMIT 1) AS machine_id,
            EXISTS (SELECT 1 FROM mes_operation_executions e WHERE e.work_order_operation_id = o.id AND e.status = 'OPEN') AS open
       FROM mes_resource_bookings b JOIN mes_resources pr ON pr.id = b.resource_id AND pr.resource_type = 'OPERATOR'
       JOIN mes_work_order_operations o ON o.id = b.work_order_operation_id JOIN mes_work_orders w ON w.id = o.work_order_id
      WHERE b.tenant_id = ? AND b.kind = 'JOB' AND o.status IN ('PENDING', 'IN_PROGRESS') AND w.status IN ('RELEASED', 'IN_PROGRESS') ORDER BY b.start_at, w.number`,
    [tenant]
  );
  const jobsBy = new Map<number, Job[]>();
  for (const r of jobRows) {
    const k = num(r.person_id);
    if (!jobsBy.has(k)) jobsBy.set(k, []);
    jobsBy.get(k)!.push({ operation_id: num(r.operation_id), work_order_id: num(r.work_order_id), work_order: r.work_order, operation: r.operation, operation_name: r.operation_name, starts: stamp(r.start_at), machine_id: r.machine_id == null ? null : num(r.machine_id), open: Boolean(r.open) });
  }
  // executions an operator started that have no booking for them (they still work at the machine)
  const walkIns = await queryAllAsync(
    db,
    `SELECT e.operator_resource_id AS person_id, o.id AS operation_id, o.code AS operation, o.name AS operation_name, w.id AS work_order_id, w.number AS work_order,
            (SELECT er.resource_id FROM mes_execution_resources er JOIN mes_resources mr ON mr.id = er.resource_id AND mr.resource_type = 'MACHINE' WHERE er.execution_id = e.id LIMIT 1) AS machine_id
       FROM mes_operation_executions e JOIN mes_work_order_operations o ON o.id = e.work_order_operation_id JOIN mes_work_orders w ON w.id = e.work_order_id
      WHERE e.tenant_id = ? AND e.status = 'OPEN' AND e.operator_resource_id IS NOT NULL`,
    [tenant]
  );
  for (const r of walkIns) {
    const k = num(r.person_id);
    const list = jobsBy.get(k) ?? [];
    if (!list.some((j) => j.operation_id === num(r.operation_id))) list.unshift({ operation_id: num(r.operation_id), work_order_id: num(r.work_order_id), work_order: r.work_order, operation: r.operation, operation_name: r.operation_name, starts: null, machine_id: r.machine_id == null ? null : num(r.machine_id), open: true });
    jobsBy.set(k, list);
  }

  const issued = new Set<number>((await queryAllAsync(db, "SELECT DISTINCT work_order_id FROM mes_stock_movements WHERE tenant_id = ? AND kind = 'ISSUE' AND work_order_id IS NOT NULL AND created_at >= ?", [tenant, since(issueWindow)])).map((r: any) => num(r.work_order_id)));
  const receipts = await queryAllAsync(
    db,
    `SELECT m.id, m.quantity, m.uom, m.created_at, i.item_number, i.name FROM mes_stock_movements m JOIN pdm_items i ON i.id = m.item_id
      WHERE m.tenant_id = ? AND m.kind = 'RECEIPT' AND m.created_at >= ? ORDER BY m.id DESC LIMIT 30`,
    [tenant, since(palletWindow)]
  );
  const pallets = receipts.map((r: any) => ({ id: num(r.id), item: r.item_number, name: r.name, quantity: num(r.quantity), uom: r.uom, at: stamp(r.created_at)?.toISOString() ?? null }));

  const cache = new Map<number, boolean>();
  const people: any[] = [];
  for (const p of operators) {
    const meta = json(p.metadata_json, {});
    const role: Role = (ROLES as readonly string[]).includes(meta.role) ? meta.role : "operator";
    const nodeId = p.node_id == null ? null : num(p.node_id);
    if (!ignoreShifts && !(await onShift(db, tenant, nodeId, now, cache))) continue;
    const task = taskFor({ role }, { jobs: jobsBy.get(num(p.id)) ?? [], machineState, issuedFor: issued, pallets: pallets.length, now, lookaheadMinutes: lookahead });
    people.push({ id: num(p.id), code: p.code, name: p.display_name || p.name || p.username || p.code, role, node_id: nodeId, task });
  }

  // how busy each area has been: starts and ends of operations at its work centres, and receipts, counted over the window; never by person
  const traffic = await queryAllAsync(
    db,
    `SELECT o.node_id, n.code, n.name, COUNT(*) AS movements
       FROM mes_operation_executions e JOIN mes_work_order_operations o ON o.id = e.work_order_operation_id JOIN mes_factory_nodes n ON n.id = o.node_id
      WHERE e.tenant_id = ? AND (e.started_at >= ? OR e.ended_at >= ?) AND o.node_id IS NOT NULL GROUP BY o.node_id, n.code, n.name`,
    [tenant, since(trafficWindow), since(trafficWindow)]
  );
  return {
    at: now.toISOString(),
    people,
    pallets,
    traffic: traffic.map((t: any) => ({ node_id: num(t.node_id), code: t.code, name: t.name, movements: num(t.movements) })),
    traffic_window_minutes: trafficWindow,
  };
}
