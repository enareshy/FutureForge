// Work orders: what to make, how many, by when, from which process plan revision.
//
// A work order is created from a RELEASED process plan revision and freezes it (plan revisions are immutable, so the order keeps
// the exact routing it was planned with even when the plan is later revised). One row per operation of the plan is created with
// the order; scheduling records planned dates on those rows and production execution (a later phase) records progress on them.
// Statuses managed here: DRAFT -> RELEASED (handed to the floor), and CANCELLED. A work order is a protected record owned by an
// organization (docs/ACCESS_MANAGEMENT.md); its operations follow it.
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { writeAuditAsync } from "../audit.js";
import { resolveConfigAsync } from "../config.js";
import { runWithRequestContext } from "../../request-context.js";
import { defaultOwnerOrg, guardCreate, guardRecord, listFilter } from "../access-control/engine.js";
import { EVENT_CODES, MES_CORE_RESOURCES, OBJECT_TYPES, SOURCE_MODULE, WORK_ORDER_PRIORITIES, WORK_ORDER_STATUSES } from "./constants.js";
import { invalidWorkOrder, workOrderConflict, workOrderNotFound, workOrderState } from "./errors.js";
import { publishMesEvent } from "./events.js";
import { requirePlan } from "./plans.js";
import * as v from "./validation.js";
import { advanceProject, projectForCreate } from "../projects/projects.js";
import { projectFilter, projectRefs } from "../projects/refs.js";

const RESOURCE = MES_CORE_RESOURCES.workOrders;
const OBJECT_TYPE = OBJECT_TYPES.workOrder;
const bad = (message, details) => invalidWorkOrder(message, details);
const isId = (ref) => /^[0-9]+$/.test(String(ref).trim());
const MAX_QUANTITY = 1_000_000_000;

export function publicWorkOrder(row, extras = {}) {
  return {
    id: Number(row.id),
    number: row.number,
    name: row.name,
    description: row.description,
    reference: row.reference,
    organization_id: row.organization_id == null ? null : Number(row.organization_id),
    plan_id: Number(row.plan_id),
    mbom_revision_id: row.mbom_revision_id == null ? null : Number(row.mbom_revision_id),
    item_id: row.item_id == null ? null : Number(row.item_id),
    quantity: Number(row.quantity),
    uom: row.uom,
    priority: Number(row.priority),
    due_date: row.due_date || null,
    customer: row.customer || null,
    project_manager_id: row.project_manager_id == null ? null : Number(row.project_manager_id),
    project: row.project_id == null ? null : { id: Number(row.project_id), number: row.project_number ?? null, name: row.project_name ?? null },
    start_date: row.start_date || null,
    end_date: row.end_date || null,
    status: row.status,
    cancel_reason: row.cancel_reason || null,
    released_at: row.released_at || null,
    released_by: row.released_by == null ? null : Number(row.released_by),
    created_by: row.created_by == null ? null : Number(row.created_by),
    created_at: row.created_at,
    updated_at: row.updated_at,
    source_module: SOURCE_MODULE,
    ...extras,
  };
}

export const publicWorkOrderOperation = (row) => ({
  id: Number(row.id),
  work_order_id: Number(row.work_order_id),
  plan_operation_id: Number(row.plan_operation_id),
  sequence: Number(row.sequence),
  code: row.code,
  name: row.name,
  node_id: row.node_id == null ? null : Number(row.node_id),
  produces_item: row.produces_item === true,
  activity_kind: row.activity_kind || null,
  planned_minutes: Number(row.planned_minutes),
  status: row.status,
  planned_start: row.planned_start || null,
  planned_end: row.planned_end || null,
});

export async function getWorkOrderRow(db, tenantId, ref) {
  const key = String(ref ?? "").trim();
  if (!key) return null;
  return isId(key)
    ? queryOneAsync(db, `${WITH_PROJECT} WHERE w.id = ? AND w.tenant_id = ?`, [Number(key), Number(tenantId)])
    : queryOneAsync(db, `${WITH_PROJECT} WHERE w.number = ? AND w.tenant_id = ?`, [key.toUpperCase(), Number(tenantId)]);
}

// A work order row with its project's number and name, for the public shape.
const WITH_PROJECT = "SELECT w.*, pr.number AS project_number, pr.name AS project_name FROM mes_work_orders w LEFT JOIN projects pr ON pr.id = w.project_id";

export async function requireWorkOrder(db, tenantId, ref, { action = "read" } = {}) {
  const row = await getWorkOrderRow(db, tenantId, ref);
  if (!row) throw workOrderNotFound(ref);
  await guardRecord(db, { tenantId, resource: RESOURCE, action, objectType: OBJECT_TYPE, row });
  return row;
}

const plannedMinutes = (op, quantity) => Number(op.setup_minutes) + Number(op.run_minutes_per_unit) * Number(quantity);

function quantityOf(value, fail = bad) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0 || n > MAX_QUANTITY) throw fail(`quantity must be a number above 0 and at most ${MAX_QUANTITY}`);
  return n;
}

function priorityOf(value, fail = bad) {
  const n = Number(value ?? WORK_ORDER_PRIORITIES.default);
  if (!Number.isInteger(n) || n < WORK_ORDER_PRIORITIES.min || n > WORK_ORDER_PRIORITIES.max) {
    throw fail(`priority must be a whole number from ${WORK_ORDER_PRIORITIES.min} (most urgent) to ${WORK_ORDER_PRIORITIES.max}`);
  }
  return n;
}

export async function listWorkOrders(db, { tenantId, status, q, planId, priority, dueBefore, dueAfter, project, page, pageSize } = {}) {
  const clauses = ["tenant_id = ?"];
  const params = [Number(tenantId)];
  if (status) {
    clauses.push("status = ?");
    params.push(v.oneOf(status, WORK_ORDER_STATUSES, { label: "status", fail: bad }));
  }
  if (planId) {
    clauses.push("plan_id = ?");
    params.push(Number(planId));
  }
  if (priority) {
    clauses.push("priority = ?");
    params.push(priorityOf(priority));
  }
  if (dueBefore) {
    clauses.push("due_date <> '' AND due_date <= ?");
    params.push(v.dateText(dueBefore, { label: "due_before", fail: bad }));
  }
  if (dueAfter) {
    clauses.push("due_date <> '' AND due_date >= ?");
    params.push(v.dateText(dueAfter, { label: "due_after", fail: bad }));
  }
  if (q) {
    clauses.push("(number ILIKE ? OR name ILIKE ? OR reference ILIKE ?)");
    const like = `%${String(q).trim()}%`;
    params.push(like, like, like);
  }
  const byProject = await projectFilter(db, tenantId, project, "project_id");
  if (byProject) {
    clauses.push(byProject.sql);
    params.push(...byProject.params);
  }
  const access = await listFilter(db, { tenantId, resource: RESOURCE, objectType: OBJECT_TYPE });
  if (access) {
    clauses.push(access.sql);
    params.push(...access.params);
  }
  const where = `WHERE ${clauses.join(" AND ")}`;
  const { limit, offset } = v.pageOf({ page, pageSize });
  const total = Number((await queryOneAsync(db, `SELECT COUNT(*) AS c FROM mes_work_orders ${where}`, params))?.c || 0);
  // Earliest due date first (orders without one last), then the most urgent, then by number.
  const rows = await queryAllAsync(db, `SELECT * FROM mes_work_orders ${where} ORDER BY (due_date = ''), due_date, priority, number LIMIT ? OFFSET ?`, [...params, limit, offset]);
  const projects = await projectRefs(db, rows.map((r) => r.project_id));
  const named = (r) => (r.project_id == null ? r : { ...r, project_number: projects.get(Number(r.project_id))?.number, project_name: projects.get(Number(r.project_id))?.name });
  return { items: rows.map((r) => publicWorkOrder(named(r))), total, page: Math.floor(offset / limit) + 1, page_size: limit, source_module: SOURCE_MODULE };
}

async function assertOrganizationInTenant(db, tenantId, organizationId) {
  if (organizationId == null) return;
  const org = await queryOneAsync(db, "SELECT id FROM organizations WHERE id = ? AND (id = ? OR tenant_id = ?)", [Number(organizationId), Number(tenantId), Number(tenantId)]);
  if (!org) throw bad("organization_id is not an organization of this customer");
}

/** Customer, project manager and the planned start and end: the end may not precede the start; the manager is an active user of this customer. */
async function headerOf(db, tenant, body, current = {}) {
  const pick = (key, fallback) => (body[key] !== undefined ? body[key] : fallback);
  const customer = v.text(pick("customer", current.customer ?? ""), { max: 200, label: "customer", fail: bad });
  const start = v.dateText(pick("start_date", current.start_date ?? null), { label: "start_date", fail: bad });
  const end = v.dateText(pick("end_date", current.end_date ?? null), { label: "end_date", fail: bad });
  if (start && end && end < start) throw bad("end_date must not precede start_date", { start_date: start, end_date: end });
  let manager = current.project_manager_id == null ? null : Number(current.project_manager_id);
  if (body.project_manager_id !== undefined) {
    if (body.project_manager_id === null || body.project_manager_id === "") manager = null;
    else {
      const user = await queryOneAsync(db, "SELECT id FROM users WHERE id = ? AND (tenant_id = ? OR organization_id = ?) AND status = 'active'", [Number(body.project_manager_id), tenant, tenant]);
      if (!user) throw bad("project_manager_id is not an active user of this customer");
      manager = Number(user.id);
    }
  }
  return { customer, start_date: start, end_date: end, project_manager_id: manager };
}

/**
 * The phase a work order is in, for the dashboard and the header (FR-007: "Planning / Production / Quality / Complete"). It follows the order's own state:
 * PLANNING until work starts, PRODUCTION while it runs, QUALITY while a non-conformance raised on it is still open (even when the work is done), COMPLETE when it is done
 * with nothing open.
 */
export async function phaseOf(db, row) {
  if (row.status === "CANCELLED") return "CANCELLED";
  if (row.status === "IN_PROGRESS" || row.status === "COMPLETED") {
    const open = await queryOneAsync(
      db,
      `SELECT 1 AS x FROM mes_execution_ncs n JOIN quality_issues q ON q.tenant_id = n.tenant_id AND q.code = n.issue_code
       WHERE n.work_order_id = ? AND q.status IN ('OPEN', 'INVESTIGATING', 'CONTAINED') LIMIT 1`,
      [row.id]
    );
    if (open) return "QUALITY"; // work is done or running, but a non-conformance on it is still open
    return row.status === "COMPLETED" ? "COMPLETE" : "PRODUCTION";
  }
  return "PLANNING";
}

export async function createWorkOrder(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  if (body.plan === undefined || body.plan === null || body.plan === "") throw bad("plan is required (id, code, or CODE@revision)");
  const plan = await requirePlan(db, tenant, body.plan);
  if (plan.status !== "RELEASED") throw bad(`A work order is made from a released process plan (this revision is ${plan.status.toLowerCase()})`, { plan_status: plan.status });
  const quantity = quantityOf(body.quantity);
  const uom = v.text(body.uom ?? "EA", { max: 20, label: "uom", required: true, fail: bad }).toUpperCase();
  const priority = priorityOf(body.priority);
  const dueDate = v.dateText(body.due_date, { label: "due_date", fail: bad });
  const name = v.text(body.name ?? plan.name, { max: 200, label: "name", fail: bad });
  const description = v.text(body.description, { max: 2000, label: "description", fail: bad });
  const reference = v.text(body.reference, { max: 200, label: "reference", fail: bad });
  const header = await headerOf(db, tenant, body);
  const projectId = await projectForCreate(db, tenant, body, { kind: "work order" }); // the contract it is made for (planning passes its customer order's)
  const owner = body.organization_id != null && body.organization_id !== "" ? Number(body.organization_id) : plan.organization_id != null ? Number(plan.organization_id) : defaultOwnerOrg(null);
  await assertOrganizationInTenant(db, tenant, owner);
  await guardCreate(db, { tenantId: tenant, resource: RESOURCE, ownerOrg: owner });
  const givenNumber = body.number !== undefined && body.number !== null && body.number !== "" ? v.code(body.number, { label: "number", fail: bad }) : null;
  if (givenNumber && (await queryOneAsync(db, "SELECT id FROM mes_work_orders WHERE tenant_id = ? AND number = ?", [tenant, givenNumber]))) {
    throw workOrderConflict(`A work order ${givenNumber} already exists`, { number: givenNumber });
  }
  const planOps = await queryAllAsync(db, "SELECT * FROM mes_operations WHERE plan_id = ? ORDER BY sequence", [plan.id]);
  if (!planOps.length) throw bad("The plan has no operations");

  const ts = nowIso();
  let id = null;
  // The running number is the highest so far plus one; two orders created at once can pick the same one, so a lost race retries.
  for (let attempt = 0; attempt < 6 && id == null; attempt += 1) {
    try {
      id = await transactionAsync(db, async () => {
        const max = await queryOneAsync(db, "SELECT COALESCE(MAX(seq), 0) AS m FROM mes_work_orders WHERE tenant_id = ?", [tenant]);
        const seq = Number(max.m) + 1;
        const number = givenNumber || `WO-${String(seq).padStart(6, "0")}`;
        const created = await runAsync(
          db,
          `INSERT INTO mes_work_orders (tenant_id, organization_id, seq, number, name, description, reference, customer, project_manager_id, start_date, end_date, plan_id, mbom_revision_id, item_id, quantity, uom, priority, due_date, status, created_by, created_at, updated_at, project_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'DRAFT', ?, ?, ?, ?)`,
          [tenant, owner, seq, number, name, description, reference, header.customer, header.project_manager_id, header.start_date, header.end_date, plan.id, plan.mbom_revision_id, plan.item_id, quantity, uom, priority, dueDate, actor?.id ?? null, ts, ts, projectId]
        );
        const woId = Number(created.lastInsertId);
        for (const op of planOps) {
          await runAsync(
            db,
            `INSERT INTO mes_work_order_operations (tenant_id, work_order_id, plan_operation_id, sequence, code, name, node_id, planned_minutes, produces_item, activity_kind, status, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)`,
            [tenant, woId, op.id, op.sequence, op.code, op.name, op.node_id, plannedMinutes(op, quantity), op.produces_item === true, op.activity_kind || "", ts, ts]
          );
        }
        return woId;
      });
    } catch (error) {
      if (!v.isUniqueViolation(error)) throw error;
      if (givenNumber) throw workOrderConflict(`A work order ${givenNumber} already exists`, { number: givenNumber });
    }
  }
  if (id == null) throw workOrderConflict("Could not allocate a work order number; try again");
  const row = await queryOneAsync(db, `${WITH_PROJECT} WHERE w.id = ?`, [id]);
  await writeAuditAsync(db, { actor, action: "mes.work_order.create", resourceType: OBJECT_TYPE, resourceId: id, ip, details: { number: row.number, plan: plan.code, plan_revision: Number(plan.revision), quantity, organization_id: owner } });
  await publishMesEvent(db, { eventType: EVENT_CODES.WORK_ORDER_CREATED, objectType: OBJECT_TYPE, objectId: id, tenantId: tenant, organizationId: owner, payload: { number: row.number, plan: plan.code, plan_revision: Number(plan.revision), quantity } }, actor);
  return publicWorkOrder(row, { plan: { id: Number(plan.id), code: plan.code, revision: Number(plan.revision), status: plan.status } });
}

export async function getWorkOrder(db, tenantId, ref) {
  const row = await requireWorkOrder(db, tenantId, ref);
  const plan = await queryOneAsync(db, "SELECT id, code, revision, status, name FROM mes_process_plans WHERE id = ?", [row.plan_id]);
  const ops = await queryAllAsync(db, "SELECT * FROM mes_work_order_operations WHERE work_order_id = ? ORDER BY sequence", [row.id]);
  const manager = row.project_manager_id == null ? null : await queryOneAsync(db, "SELECT id, display_name FROM users WHERE id = ?", [row.project_manager_id]);
  return publicWorkOrder(row, {
    phase: await phaseOf(db, row),
    project_manager: manager ? { user_id: Number(manager.id), name: manager.display_name } : null,
    plan: { id: Number(plan.id), code: plan.code, revision: Number(plan.revision), status: plan.status, name: plan.name },
    operations: ops.map(publicWorkOrderOperation),
    totals: { operations: ops.length, planned_minutes: ops.reduce((sum, o) => sum + Number(o.planned_minutes), 0) },
  });
}

export async function updateWorkOrder(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireWorkOrder(db, tenant, ref, { action: "update" });
  if (!["DRAFT", "RELEASED"].includes(row.status)) throw workOrderState(`A ${row.status.toLowerCase().replace("_", " ")} work order cannot be changed`, { status: row.status });
  const draft = row.status === "DRAFT";
  for (const field of ["plan", "plan_id", "number", "uom", "quantity", "name"]) {
    if (!draft && body[field] !== undefined) throw workOrderState(`${field} can only be changed while the work order is a draft`, { status: row.status, field });
  }
  if (body.plan !== undefined || body.plan_id !== undefined || (body.number !== undefined && String(body.number).trim().toUpperCase() !== row.number)) {
    throw bad("The plan revision and the number of a work order cannot be changed; create a new work order");
  }
  const quantity = body.quantity !== undefined ? quantityOf(body.quantity) : Number(row.quantity);
  const next = {
    name: v.text(body.name ?? row.name, { max: 200, label: "name", fail: bad }),
    description: v.text(body.description ?? row.description, { max: 2000, label: "description", fail: bad }),
    reference: v.text(body.reference ?? row.reference, { max: 200, label: "reference", fail: bad }),
    uom: v.text(body.uom ?? row.uom, { max: 20, label: "uom", required: true, fail: bad }).toUpperCase(),
    priority: body.priority !== undefined ? priorityOf(body.priority) : Number(row.priority),
    due_date: body.due_date !== undefined ? v.dateText(body.due_date, { label: "due_date", fail: bad }) : row.due_date,
    ...(await headerOf(db, tenant, body, row)),
  };
  const before = publicWorkOrder(row);
  const ts = nowIso();
  await transactionAsync(db, async () => {
    await runAsync(
      db,
      "UPDATE mes_work_orders SET name = ?, description = ?, reference = ?, customer = ?, project_manager_id = ?, start_date = ?, end_date = ?, uom = ?, quantity = ?, priority = ?, due_date = ?, updated_at = ? WHERE id = ? AND tenant_id = ?",
      [next.name, next.description, next.reference, next.customer, next.project_manager_id, next.start_date, next.end_date, next.uom, quantity, next.priority, next.due_date, ts, row.id, tenant]
    );
    if (quantity !== Number(row.quantity)) {
      await runAsync(
        db,
        `UPDATE mes_work_order_operations w SET planned_minutes = o.setup_minutes + o.run_minutes_per_unit * ?, updated_at = ?
         FROM mes_operations o WHERE o.id = w.plan_operation_id AND w.work_order_id = ?`,
        [quantity, ts, row.id]
      );
    }
  });
  const updated = await queryOneAsync(db, "SELECT * FROM mes_work_orders WHERE id = ?", [row.id]);
  const after = publicWorkOrder(updated);
  await writeAuditAsync(db, { actor, action: "mes.work_order.update", resourceType: OBJECT_TYPE, resourceId: row.id, ip, details: { number: row.number, before, after } });
  await publishMesEvent(db, { eventType: EVENT_CODES.WORK_ORDER_UPDATED, objectType: OBJECT_TYPE, objectId: row.id, tenantId: tenant, organizationId: row.organization_id, payload: { number: row.number } }, actor);
  return after;
}

/** DRAFT -> RELEASED. The frozen plan revision must not have been made obsolete in the meantime (a superseded one is fine). */
export async function releaseWorkOrder(db, tenantId, ref, actor = null, ip = null, { schedule = true } = {}) {
  const tenant = Number(tenantId);
  const row = await requireWorkOrder(db, tenant, ref, { action: "update" });
  if (row.status !== "DRAFT") throw workOrderState(`Only a draft work order can be released (this one is ${row.status.toLowerCase().replace("_", " ")})`, { status: row.status });
  const plan = await queryOneAsync(db, "SELECT code, revision, status FROM mes_process_plans WHERE id = ?", [row.plan_id]);
  if (plan.status === "OBSOLETE" || plan.status === "DRAFT") throw bad(`The process plan revision is ${plan.status.toLowerCase()}; the work order cannot be released`, { plan_status: plan.status });
  const ts = nowIso();
  await runAsync(db, "UPDATE mes_work_orders SET status = 'RELEASED', released_at = ?, released_by = ?, updated_at = ? WHERE id = ? AND tenant_id = ?", [ts, actor?.id ?? null, ts, row.id, tenant]);
  const updated = await queryOneAsync(db, `${WITH_PROJECT} WHERE w.id = ?`, [row.id]);
  await advanceProject(db, tenant, row.project_id, "IN_PRODUCTION", actor);
  await writeAuditAsync(db, { actor, action: "mes.work_order.release", resourceType: OBJECT_TYPE, resourceId: row.id, ip, details: { number: row.number, plan: plan.code, plan_revision: Number(plan.revision) } });
  await publishMesEvent(db, { eventType: EVENT_CODES.WORK_ORDER_RELEASED, objectType: OBJECT_TYPE, objectId: row.id, tenantId: tenant, organizationId: row.organization_id, payload: { number: row.number } }, actor);
  // schedule: false when the caller places the operations itself right after (the living-factory loader books each one with its operator)
  const scheduled = schedule ? await scheduleOnRelease(db, tenant, row, actor, ip) : null;
  return scheduled ? { ...publicWorkOrder(updated), scheduled } : publicWorkOrder(updated);
}

/**
 * A small shop without a planner (production.schedule_on_release): the released work order's pending operations are scheduled one after the other from now,
 * each on the machine its plan names or, when it names only a kind, the first active machine of the operation's work centre. Each goes through
 * scheduleOperation, so every rule, audit entry and event of a manual schedule applies; a clash moves the operation after the booking it clashes with. What
 * cannot be scheduled is named, and the release stands.
 */
const asSystem = (fn) => new Promise((resolve, reject) => runWithRequestContext(() => { fn().then(resolve, reject); }));

async function scheduleOnRelease(db, tenant, wo, actor, ip) {
  const on = await resolveConfigAsync(db, "production.schedule_on_release", { tenantId: tenant }).then((c) => c.value === true || c.value === "1" || c.value === "true").catch(() => false);
  if (!on) return null;
  const { scheduleOperation } = await import("./scheduling.js");
  // only what is not scheduled yet: an operation the planner already placed (with its machine and operator) keeps its booking
  const ops = await queryAllAsync(db, "SELECT o.id, o.code, o.node_id, o.plan_operation_id, o.planned_minutes FROM mes_work_order_operations o WHERE o.work_order_id = ? AND o.status = 'PENDING' AND o.planned_start IS NULL ORDER BY o.sequence", [wo.id]);
  if (!ops.length) return { operations: [], not_scheduled: [] };
  const last = await queryOneAsync(db, "SELECT MAX(planned_end) AS e FROM mes_work_order_operations WHERE work_order_id = ? AND planned_end IS NOT NULL", [wo.id]);
  const done = [], skipped = [];
  let at = new Date(Math.max(Math.ceil(Date.now() / 60000) * 60000, last?.e ? Date.parse(String(last.e).replace(" ", "T") + (String(last.e).includes("Z") ? "" : "Z")) : 0));
  for (const op of ops) {
    const needs = await queryAllAsync(db, "SELECT resource_id, resource_type FROM mes_operation_resources WHERE operation_id = ? ORDER BY id", [op.plan_operation_id]);
    const ids = [];
    for (const n of needs) {
      if (n.resource_id != null) { ids.push(Number(n.resource_id)); continue; }
      const r = await queryOneAsync(db, "SELECT id FROM mes_resources WHERE tenant_id = ? AND node_id = ? AND resource_type = ? AND status = 'ACTIVE' ORDER BY code LIMIT 1", [tenant, op.node_id, n.resource_type]);
      if (r) ids.push(Number(r.id));
    }
    let placed = null, why = "";
    for (let tries = 0; tries < 20 && !placed; tries += 1) {
      // the release is the supervisor's right; the machine is picked by the release itself, so it is booked as the system (the audit still names the person)
      try { placed = await asSystem(() => scheduleOperation(db, tenant, wo.number, op.id, { start: at.toISOString(), resource_ids: ids }, actor, ip)); }
      catch (e) {
        why = String(e?.message ?? e);
        const ends = (e?.details?.conflicts ?? e?.details ?? []).map?.((c) => Date.parse(String(c.end ?? c.end_at ?? "").replace(" ", "T") + (String(c.end ?? c.end_at ?? "").includes("Z") ? "" : "Z"))).filter((t) => Number.isFinite(t)) ?? [];
        if (!ends.length) break;
        at = new Date(Math.max(...ends));
      }
    }
    if (!placed) { skipped.push({ operation: op.code, reason: why }); continue; }
    done.push({ operation: op.code, start: placed.operation.planned_start, end: placed.operation.planned_end });
    at = new Date(Date.parse(placed.operation.planned_end));
  }
  return { operations: done, not_scheduled: skipped };
}

export async function cancelWorkOrder(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireWorkOrder(db, tenant, ref, { action: "update" });
  if (!["DRAFT", "RELEASED"].includes(row.status)) throw workOrderState(`A ${row.status.toLowerCase().replace("_", " ")} work order cannot be cancelled`, { status: row.status });
  const reason = v.text(body.reason, { max: 500, label: "reason", required: true, fail: bad });
  if (reason.length < 3) throw bad("reason is required");
  const ts = nowIso();
  await runAsync(db, "UPDATE mes_work_orders SET status = 'CANCELLED', cancel_reason = ?, updated_at = ? WHERE id = ? AND tenant_id = ?", [reason, ts, row.id, tenant]);
  const updated = await queryOneAsync(db, "SELECT * FROM mes_work_orders WHERE id = ?", [row.id]);
  await writeAuditAsync(db, { actor, action: "mes.work_order.cancel", resourceType: OBJECT_TYPE, resourceId: row.id, ip, details: { number: row.number, from: row.status, reason } });
  await publishMesEvent(db, { eventType: EVENT_CODES.WORK_ORDER_CANCELLED, objectType: OBJECT_TYPE, objectId: row.id, tenantId: tenant, organizationId: row.organization_id, payload: { number: row.number, reason } }, actor);
  return publicWorkOrder(updated);
}

export async function deleteWorkOrder(db, tenantId, ref, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireWorkOrder(db, tenant, ref, { action: "delete" });
  if (row.status !== "DRAFT") throw workOrderState("Only a draft work order can be deleted; cancel a released one", { status: row.status });
  await runAsync(db, "DELETE FROM mes_work_orders WHERE id = ? AND tenant_id = ?", [row.id, tenant]);
  await writeAuditAsync(db, { actor, action: "mes.work_order.delete", resourceType: OBJECT_TYPE, resourceId: row.id, ip, details: { number: row.number } });
  await publishMesEvent(db, { eventType: EVENT_CODES.WORK_ORDER_DELETED, objectType: OBJECT_TYPE, objectId: row.id, tenantId: tenant, organizationId: row.organization_id, payload: { number: row.number } }, actor);
  return { deleted: true, id: Number(row.id) };
}
