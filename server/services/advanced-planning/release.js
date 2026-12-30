// Release: a planned order becomes a real record through the owning module's own service, once. A make order becomes an MES work order (of the order's make route,
// carrying the demand numbers as its reference); a buy order becomes a Procurement requisition (source kind PLANNING, source ref the planned number) that goes through the
// buyer's normal approval. The order is claimed first, so two releases at the same moment cannot both succeed; if the creation fails the claim is undone.
// Projects (docs/superpowers/specs/2026-12-30-projects-design.md): production is kept per project, so a make order pegged to customer orders of two
// projects becomes one work order per project (quantities from the pegging, adding up); purchases are shared, so a buy order stays one requisition
// and its line remembers each project's planned share (project_allocations).
import { queryAllAsync, queryOneAsync, runAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { HttpError } from "../../validation.js";
import { writeAuditAsync } from "../audit.js";
import { moduleLicenseDecision } from "../deployment/module-licenses.js";
import { createWorkOrder } from "../mes-core/work-orders.js";
import { createRequisition } from "../procurement/requisitions.js";
import { ADVANCED_PLANNING_RESOURCES as R } from "./constants.js";
import { publishApEvent } from "./events.js";
import { PLANNED_OBJECT, publicPlanned, requirePlanned } from "./planned-orders.js";
import { guardRecord } from "../access-control/engine.js";

/**
 * The planned quantity split by the projects of the customer orders it is pegged to (each pegging entry carries project_id: null for forecast, safety
 * stock or an order with no project). Shares follow the pegged quantities; a whole planned quantity is split in whole units, else to four decimals;
 * the rounding difference goes to the largest share, so the parts add up to the planned quantity. Shares that round to nothing are left out.
 */
export function splitByProject(pegging, quantity) {
  const total = Number(quantity);
  const groups = new Map();
  for (const p of pegging ?? []) {
    const key = p.project_id == null ? null : Number(p.project_id);
    groups.set(key, (groups.get(key) ?? 0) + Math.max(0, Number(p.quantity) || 0));
  }
  const pegged = [...groups.values()].reduce((s, q) => s + q, 0);
  if (!groups.size || pegged <= 0) return [{ project_id: null, quantity: total }];
  const whole = Number.isInteger(total);
  const round = (x) => (whole ? Math.floor(x) : Math.round(x * 1e4) / 1e4);
  const parts = [...groups.entries()].map(([project_id, q]) => ({ project_id, quantity: round((total * q) / pegged), weight: q }));
  const diff = Math.round((total - parts.reduce((s, p) => s + p.quantity, 0)) * 1e4) / 1e4;
  if (diff) parts.sort((a, b) => b.weight - a.weight)[0].quantity = Math.round((parts[0].quantity + diff) * 1e4) / 1e4;
  return parts.filter((p) => p.quantity > 0).map(({ project_id, quantity: q }) => ({ project_id, quantity: q }));
}

/** The pegging of a planned order with each customer order's project. */
async function peggingWithProjects(db, tenant, pegging) {
  const ids = [...new Set(pegging.map((p) => Number(p.demand_id ?? p.demandId)).filter(Boolean))];
  const rows = ids.length ? await queryAllAsync(db, `SELECT id, project_id FROM ap_demand WHERE tenant_id = ? AND id IN (${ids.map(() => "?").join(",")})`, [tenant, ...ids]) : [];
  const projectOf = new Map(rows.map((r) => [Number(r.id), r.project_id == null ? null : Number(r.project_id)]));
  return pegging.map((p) => ({ ...p, project_id: projectOf.get(Number(p.demand_id ?? p.demandId)) ?? null }));
}

async function createdFor(db, tenant, row, since) {
  if (row.kind === "BUY") {
    const r = await queryOneAsync(db, "SELECT number FROM proc_requisitions WHERE tenant_id = ? AND source_kind = 'PLANNING' AND source_ref = ? AND id > ? ORDER BY id DESC LIMIT 1", [tenant, row.number, since]);
    return r ? { kind: "REQUISITION", number: r.number } : null;
  }
  const w = await queryOneAsync(db, "SELECT number FROM mes_work_orders WHERE tenant_id = ? AND description = ? AND id > ? ORDER BY id DESC LIMIT 1", [tenant, `Released from planned order ${row.number}`, since]);
  return w ? { kind: "WORK_ORDER", number: w.number } : null;
}

export async function releasePlannedOrder(db, tenantId, ref, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requirePlanned(db, tenant, ref, "update");
  await guardRecord(db, { tenantId: tenant, resource: R.release, action: "execute", objectType: PLANNED_OBJECT, row });
  if (!["PROPOSED", "FIRM"].includes(row.status)) throw new HttpError(409, row.status === "RELEASED" ? `${row.number} is already released as ${row.released_ref}` : `A ${row.status.toLowerCase()} planned order cannot be released`);
  if (row.kind === "MAKE" && !row.plan_code) throw new HttpError(422, `${row.number} has no make route: set one for ${row.item_number} in the item parameters, or edit the order`);
  if (row.kind === "BUY" && !(await moduleLicenseDecision(db, tenant, "procurement")).allowed) throw new HttpError(409, "Procurement is not licensed, so a buy order cannot be released as a requisition");

  // Anything this release created has a higher id than the newest record of that kind now.
  const since = Number((await queryOneAsync(db, row.kind === "BUY" ? "SELECT COALESCE(MAX(id), 0) AS m FROM proc_requisitions" : "SELECT COALESCE(MAX(id), 0) AS m FROM mes_work_orders")).m);
  const claim = await runAsync(db, "UPDATE ap_planned_orders SET status = 'RELEASED', updated_at = ? WHERE id = ? AND tenant_id = ? AND status IN ('PROPOSED', 'FIRM')", [nowIso(), row.id, tenant]);
  if (!claim.changes) throw new HttpError(409, `${row.number} was released or changed by someone else`);
  let created;
  try {
    const pegged = await peggingWithProjects(db, tenant, JSON.parse(row.pegging_json || "[]"));
    const shares = splitByProject(pegged, Number(row.quantity));
    if (row.kind === "MAKE") {
      // one work order per project (a work order with no project makes stock)
      const numbers = [];
      for (const share of shares) {
        const orders = [...new Set(pegged.filter((p) => (p.project_id ?? null) === share.project_id).map((p) => p.number))];
        const wo = await createWorkOrder(db, tenant, {
          plan: row.plan_code, quantity: share.quantity, due_date: row.due_date, priority: Number(row.priority), ...(share.project_id != null ? { project_id: share.project_id } : {}),
          reference: `${(orders.length ? orders : [...new Set(pegged.map((p) => p.number))]).join(", ")}${row.variant ? ` [variant ${row.variant}]` : ""}`.slice(0, 200), description: `Released from planned order ${row.number}`,
        }, actor, ip);
        numbers.push(wo.number);
      }
      created = { kind: "WORK_ORDER", number: numbers[0], numbers };
    } else {
      const req = await createRequisition(db, tenant, {
        title: `Planned order ${row.number}: ${row.item_number}`, source_kind: "PLANNING", source_ref: row.number, need_by: row.due_date,
        lines: [{ kind: "ITEM", item: row.item_number, quantity: Number(row.quantity), ...(row.vendor_code ? { suggested_vendor: row.vendor_code } : {}) }],
      }, actor, ip);
      created = { kind: "REQUISITION", number: req.number };
      // the shared purchase remembers what each project is planned to use of it
      const line = await queryOneAsync(db, "SELECT l.id FROM proc_requisition_lines l JOIN proc_requisitions r ON r.id = l.requisition_id WHERE r.tenant_id = ? AND r.number = ? ORDER BY l.id LIMIT 1", [tenant, req.number]);
      if (line) for (const share of shares.filter((s) => s.project_id != null)) {
        await runAsync(db, "INSERT INTO project_allocations (tenant_id, project_id, requisition_line_id, quantity) VALUES (?, ?, ?, ?) ON CONFLICT (requisition_line_id, project_id) DO UPDATE SET quantity = EXCLUDED.quantity", [tenant, share.project_id, Number(line.id), share.quantity]);
      }
    }
  } catch (error) {
    // The record may have been saved before a later check failed (for example the read-back of a requisition the releasing user may create but not read). Then the
    // release is completed, not undone: restoring the order would let a second release create a duplicate.
    created = await createdFor(db, tenant, row, since);
    if (!created) {
      await runAsync(db, "UPDATE ap_planned_orders SET status = ?, updated_at = ? WHERE id = ? AND tenant_id = ?", [row.status, nowIso(), row.id, tenant]);
      throw error;
    }
  }
  await runAsync(db, "UPDATE ap_planned_orders SET released_ref = ?, released_at = ?, released_by = ?, updated_at = ? WHERE id = ?", [created.number, nowIso(), actor?.id ?? null, nowIso(), row.id]);
  await writeAuditAsync(db, { actor, action: "advanced_planning.plan.release", resourceType: PLANNED_OBJECT, resourceId: row.id, ip, details: { number: row.number, created: created.kind, created_number: created.number } });
  await publishApEvent(db, { eventType: "ApPlannedOrderReleased", objectType: PLANNED_OBJECT, objectId: row.id, tenantId: tenant, organizationId: row.organization_id, payload: { number: row.number, created } }, actor);
  const done = await queryOneAsync(db, "SELECT o.*, i.item_number, i.name AS item_name, v.code AS vendor_code FROM ap_planned_orders o JOIN pdm_items i ON i.id = o.item_id LEFT JOIN mes_vendors v ON v.id = o.vendor_id WHERE o.id = ?", [row.id]);
  return { order: publicPlanned(done), created };
}
