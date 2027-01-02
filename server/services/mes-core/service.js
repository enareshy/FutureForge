// Service and maintenance (FR-037, docs/MES_CORE.md "Service"): a request for work on a unit that is already in the field, or on one of the
// factory's own machines, tools, fixtures or gauges (a maintenance request: migration 0038), planned, carried out
// and closed, with the actions taken on the unit (a part replaced, added or removed, a repair, an inspection). Those actions make the unit's
// **as-maintained** record: what was built into it (the genealogy of the work order that made it), changed by what service did since.
//
//   OPEN -> PLANNED -> IN_SERVICE -> COMPLETED          (OPEN, PLANNED and an untouched IN_SERVICE can be CANCELLED, with a reason)
//
// A part put in from stock is drawn down like any consumption: a lot by quantity (under a row lock; not quarantined, not expired), a serial whole
// (it must be a finished unit, and becomes consumed). Actions are recorded only while the request is in service. A request belongs to the
// department that owns the serial (or the machine); permissions and department rules are those of every MES record. A machine has no
// as-maintained record: its requests keep the work done and the parts used.
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { writeAuditAsync } from "../audit.js";
import { canReadRecord, defaultOwnerOrg, guardCreate, guardRecord, listFilter } from "../access-control/engine.js";
import { EVENT_CODES, MES_CORE_RESOURCES as R, OBJECT_TYPES, SOURCE_MODULE } from "./constants.js";
import { invalidService, serviceConflict, serviceNotFound } from "./errors.js";
import { publishMesEvent } from "./events.js";
import { findSerialByNumber } from "./identities.js";
import { fromStore, parseInstant, toIso, toStore } from "./time.js";
import { requireItem } from "./tracking.js";
import * as v from "./validation.js";
import { findProject } from "../projects/projects.js";

const bad = (message, details) => invalidService(message, details);
const isId = (ref) => /^[0-9]+$/.test(String(ref).trim());
const STATUSES = ["OPEN", "PLANNED", "IN_SERVICE", "COMPLETED", "CANCELLED"];
const KINDS = ["REPLACE", "ADD", "REMOVE", "REPAIR", "INSPECT"];
const EPSILON = 1e-9;
const today = () => new Date().toISOString().slice(0, 10);

const MACHINE_TYPES = ["MACHINE", "TOOL", "FIXTURE", "GAUGE", "OTHER"];
const SELECT = `SELECT q.*, s.serial_number, s.status AS serial_status, i.item_number, i.name AS item_name, w.number AS wo_number,
  r.code AS resource_code, r.name AS resource_name, r.resource_type, r.status AS resource_status,
  ru.display_name AS requested_by_name, au.display_name AS assigned_name
  FROM mes_service_requests q LEFT JOIN mes_serials s ON s.id = q.serial_id LEFT JOIN pdm_items i ON i.id = s.item_id
  LEFT JOIN mes_resources r ON r.id = q.resource_id
  LEFT JOIN mes_work_orders w ON w.id = s.work_order_id LEFT JOIN users ru ON ru.id = q.requested_by LEFT JOIN users au ON au.id = q.assigned_user_id`;

const publicRequest = (r, actions) => ({
  id: Number(r.id),
  number: r.number,
  serial: r.serial_id == null ? null : { id: Number(r.serial_id), serial_number: r.serial_number, item_number: r.item_number, item_name: r.item_name, work_order: r.wo_number ?? null },
  machine: r.resource_id == null ? null : { id: Number(r.resource_id), code: r.resource_code, name: r.resource_name, resource_type: r.resource_type, status: r.resource_status },
  subject: r.resource_id == null ? "unit" : "machine",
  title: r.title,
  description: r.description || null,
  customer_ref: r.customer_ref || null,
  priority: Number(r.priority),
  status: r.status,
  planned_start: r.planned_start ? toIso(fromStore(r.planned_start)) : null,
  plan_note: r.plan_note || null,
  assigned_to: r.assigned_user_id == null ? null : { user_id: Number(r.assigned_user_id), name: r.assigned_name },
  requested_by: r.requested_by_name ?? null,
  started_at: r.started_at ? toIso(fromStore(r.started_at)) : null,
  completed_at: r.completed_at ? toIso(fromStore(r.completed_at)) : null,
  summary: r.summary || null,
  cancel_reason: r.cancel_reason || null,
  organization_id: r.organization_id == null ? null : Number(r.organization_id),
  created_at: r.created_at,
  updated_at: r.updated_at,
  ...(actions ? { actions } : {}),
  source_module: SOURCE_MODULE,
});

const SELECT_ACTION = `SELECT a.*, i.item_number, rli.item_number AS removed_item, ili.item_number AS installed_item, rl.lot_number AS removed_lot, rs.serial_number AS removed_serial, il.lot_number AS installed_lot, isr.serial_number AS installed_serial,
  u.display_name AS performer FROM mes_service_actions a LEFT JOIN pdm_items i ON i.id = a.item_id LEFT JOIN mes_lots rl ON rl.id = a.removed_lot_id
  LEFT JOIN mes_serials rs ON rs.id = a.removed_serial_id LEFT JOIN mes_lots il ON il.id = a.installed_lot_id LEFT JOIN mes_serials isr ON isr.id = a.installed_serial_id
  LEFT JOIN pdm_items rli ON rli.id = COALESCE(rl.item_id, rs.item_id) LEFT JOIN pdm_items ili ON ili.id = COALESCE(il.item_id, isr.item_id)
  LEFT JOIN users u ON u.id = a.performed_by`;

const publicAction = (a) => ({
  id: Number(a.id),
  kind: a.kind,
  item_number: a.item_number ?? null,
  find_ref: a.find_ref || null,
  removed: a.removed_lot ? { item_number: a.removed_item, lot_number: a.removed_lot } : a.removed_serial ? { item_number: a.removed_item, serial_number: a.removed_serial } : null,
  installed: a.installed_lot ? { item_number: a.installed_item, lot_number: a.installed_lot } : a.installed_serial ? { item_number: a.installed_item, serial_number: a.installed_serial } : null,
  quantity: Number(a.quantity),
  uom: a.uom,
  minutes: Number(a.minutes),
  note: a.note || null,
  performed_by: a.performer ?? null,
  performed_at: a.performed_at,
});

async function actionsOf(db, requestId) {
  return (await queryAllAsync(db, `${SELECT_ACTION} WHERE a.request_id = ? ORDER BY a.id`, [Number(requestId)])).map(publicAction);
}

async function requireRow(db, tenantId, ref, action = "read") {
  const key = String(ref ?? "").trim();
  const row = isId(key)
    ? await queryOneAsync(db, "SELECT * FROM mes_service_requests WHERE id = ? AND tenant_id = ?", [Number(key), Number(tenantId)])
    : await queryOneAsync(db, "SELECT * FROM mes_service_requests WHERE number = ? AND tenant_id = ?", [key.toUpperCase(), Number(tenantId)]);
  if (!row) throw serviceNotFound("Service request", ref);
  await guardRecord(db, { tenantId, resource: R.service, action, objectType: OBJECT_TYPES.serviceRequest, row });
  return row;
}

async function out(db, id) {
  const row = await queryOneAsync(db, `${SELECT} WHERE q.id = ?`, [Number(id)]);
  return publicRequest(row, await actionsOf(db, id));
}

async function resolveSerial(db, tenantId, body) {
  let row = null;
  if (body.serial_id != null && body.serial_id !== "") row = await queryOneAsync(db, "SELECT * FROM mes_serials WHERE id = ? AND tenant_id = ?", [Number(body.serial_id), Number(tenantId)]);
  else if (body.serial_number) {
    if (!body.item) throw bad("item is needed to find a serial by number (numbers are unique per item)");
    const item = await requireItem(db, tenantId, body.item);
    row = await findSerialByNumber(db, tenantId, item.id, body.serial_number);
  } else throw bad("Give the unit: serial_id, or item and serial_number");
  if (!row || !(await canReadRecord(db, { tenantId, objectType: OBJECT_TYPES.serial, resource: R.identities, row }))) throw serviceNotFound("Serial", body.serial_id ?? body.serial_number);
  return row;
}

const given = (x) => x != null && String(x).trim() !== "";

/** The machine (or tool, fixture, gauge) a maintenance request is for: by id or by code. Operators are people, not equipment. */
async function resolveMachine(db, tenantId, body) {
  const ref = given(body.resource_id) ? body.resource_id : given(body.machine) ? body.machine : body.resource;
  const key = String(ref).trim();
  const row = isId(key)
    ? await queryOneAsync(db, "SELECT * FROM mes_resources WHERE id = ? AND tenant_id = ?", [Number(key), Number(tenantId)])
    : await queryOneAsync(db, "SELECT * FROM mes_resources WHERE upper(code) = ? AND tenant_id = ?", [key.toUpperCase(), Number(tenantId)]);
  if (!row || !(await canReadRecord(db, { tenantId, objectType: OBJECT_TYPES.resource, resource: R.resources, row }))) throw serviceNotFound("Machine", ref);
  if (!MACHINE_TYPES.includes(row.resource_type)) throw bad(`${row.code} is an operator; a maintenance request is for a machine, tool, fixture or gauge`);
  if (row.status === "RETIRED") throw serviceConflict(`${row.code} is retired and cannot be maintained`, { status: row.status });
  return row;
}

export async function createRequest(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  if (!actor?.id) throw bad("A user must be signed in to log a service request");
  const forMachine = given(body.resource_id) || given(body.machine) || given(body.resource);
  if (forMachine && (given(body.serial_id) || given(body.serial_number))) throw bad("A request is for a unit or for a machine, not both");
  const serial = forMachine ? null : await resolveSerial(db, tenant, body);
  const machine = forMachine ? await resolveMachine(db, tenant, body) : null;
  if (serial && serial.status !== "FINISHED") throw serviceConflict(`Serial ${serial.serial_number} is ${serial.status.toLowerCase().replace("_", " ")}; only a finished unit can be serviced`, { status: serial.status });
  const subject = serial ?? machine;
  const subjectName = serial ? serial.serial_number : machine.code;
  // optional: a unit in the field belongs to the project that delivered it, when someone knows which
  const projectGiven = body.project_id ?? body.project;
  const project = projectGiven != null && String(projectGiven).trim() !== "" ? await findProject(db, tenant, projectGiven) : null;
  if (projectGiven != null && String(projectGiven).trim() !== "" && !project) throw bad(`Unknown project ${projectGiven}`);
  const title = v.text(body.title, { max: 200, label: "title", required: true, fail: bad });
  const priority = v.wholeNumber(body.priority ?? 3, { label: "priority", min: 1, max: 5, fail: bad });
  const owner = subject.organization_id != null ? Number(subject.organization_id) : defaultOwnerOrg(null);
  await guardCreate(db, { tenantId: tenant, resource: R.service, ownerOrg: owner });
  const ts = nowIso();
  let id = null;
  for (let attempt = 0; attempt < 6 && id == null; attempt += 1) {
    try {
      id = await transactionAsync(db, async () => {
        const max = await queryOneAsync(db, "SELECT COALESCE(MAX(seq), 0) AS m FROM mes_service_requests WHERE tenant_id = ?", [tenant]);
        const seq = Number(max.m) + 1;
        const created = await runAsync(
          db,
          `INSERT INTO mes_service_requests (tenant_id, organization_id, seq, number, serial_id, resource_id, title, description, customer_ref, priority, status, requested_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?, ?)`,
          [tenant, owner, seq, `SVC-${String(seq).padStart(6, "0")}`, serial?.id ?? null, machine?.id ?? null, title, v.text(body.description, { max: 2000, label: "description", fail: bad }), v.text(body.customer_ref, { max: 200, label: "customer_ref", fail: bad }), priority, actor.id, ts, ts]
        );
        return Number(created.lastInsertId);
      });
    } catch (error) {
      if (!v.isUniqueViolation(error)) throw error;
    }
  }
  if (id == null) throw serviceConflict("Could not allocate a request number; try again");
  if (project) await runAsync(db, "UPDATE mes_service_requests SET project_id = ? WHERE id = ?", [Number(project.id), id]);
  const result = await out(db, id);
  await writeAuditAsync(db, { actor, action: "mes.service_request.create", resourceType: OBJECT_TYPES.serviceRequest, resourceId: id, ip, details: { number: result.number, ...(serial ? { serial: subjectName } : { machine: subjectName }) } });
  await publishMesEvent(db, { eventType: EVENT_CODES.SERVICE_REQUEST_CREATED, objectType: OBJECT_TYPES.serviceRequest, objectId: id, tenantId: tenant, organizationId: owner, payload: { number: result.number, ...(serial ? { serial: subjectName } : { machine: subjectName }) } }, actor);
  return result;
}

export async function getRequest(db, tenantId, ref) {
  const row = await requireRow(db, tenantId, ref);
  return out(db, row.id);
}

export async function listRequests(db, tenantId, { status, serial, machine, kind, q, assigned, page, pageSize } = {}, actor = null) {
  const clauses = ["q.tenant_id = ?"];
  const params = [Number(tenantId)];
  if (status) {
    const wanted = String(status).split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
    if (wanted.some((s) => !STATUSES.includes(s))) throw bad(`status must be one of ${STATUSES.join(", ")}`);
    clauses.push(`q.status IN (${wanted.map(() => "?").join(",")})`);
    params.push(...wanted);
  }
  if (serial) {
    clauses.push("s.serial_number = ?");
    params.push(String(serial).trim().toUpperCase());
  }
  if (machine) {
    clauses.push("upper(r.code) = ?");
    params.push(String(machine).trim().toUpperCase());
  }
  if (kind) {
    const k = String(kind).trim().toLowerCase();
    if (!["unit", "machine"].includes(k)) throw bad("kind must be unit or machine");
    clauses.push(k === "machine" ? "q.resource_id IS NOT NULL" : "q.serial_id IS NOT NULL");
  }
  if (q) {
    clauses.push("(q.number ILIKE ? OR q.title ILIKE ? OR q.customer_ref ILIKE ? OR s.serial_number ILIKE ? OR r.code ILIKE ? OR r.name ILIKE ?)");
    const like = `%${String(q).trim()}%`;
    params.push(like, like, like, like, like, like);
  }
  if (String(assigned) === "me" && actor?.id) {
    clauses.push("q.assigned_user_id = ?");
    params.push(Number(actor.id));
  }
  const access = await listFilter(db, { tenantId, resource: R.service, objectType: OBJECT_TYPES.serviceRequest, orgColumn: "q.organization_id", idColumn: "q.id" });
  if (access) {
    clauses.push(access.sql);
    params.push(...access.params);
  }
  const { limit, offset } = v.pageOf({ page, pageSize });
  const from = "FROM mes_service_requests q LEFT JOIN mes_serials s ON s.id = q.serial_id LEFT JOIN mes_resources r ON r.id = q.resource_id";
  const total = Number((await queryOneAsync(db, `SELECT COUNT(*) AS c ${from} WHERE ${clauses.join(" AND ")}`, params))?.c || 0);
  const rows = await queryAllAsync(db, `${SELECT} WHERE ${clauses.join(" AND ")} ORDER BY q.priority, q.created_at DESC, q.id DESC LIMIT ? OFFSET ?`, [...params, limit, offset]);
  return { items: rows.map((r) => publicRequest(r)), total, page: Math.floor(offset / limit) + 1, page_size: limit, source_module: SOURCE_MODULE };
}

async function change(db, tenant, row, patch, eventPayload, actor, ip, audit) {
  const sets = Object.keys(patch);
  await runAsync(db, `UPDATE mes_service_requests SET ${sets.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE id = ?`, [...sets.map((k) => patch[k]), nowIso(), row.id]);
  const result = await out(db, row.id);
  await writeAuditAsync(db, { actor, action: `mes.service_request.${audit}`, resourceType: OBJECT_TYPES.serviceRequest, resourceId: row.id, ip, details: { number: row.number, from: row.status, to: result.status } });
  await publishMesEvent(db, { eventType: EVENT_CODES.SERVICE_REQUEST_CHANGED, objectType: OBJECT_TYPES.serviceRequest, objectId: row.id, tenantId: tenant, organizationId: row.organization_id, payload: { number: row.number, status: result.status, ...eventPayload } }, actor);
  return result;
}

export async function planRequest(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireRow(db, tenant, ref, "update");
  if (!["OPEN", "PLANNED"].includes(row.status)) throw serviceConflict(`A ${row.status.toLowerCase().replace("_", " ")} request cannot be planned`, { status: row.status });
  let start = null;
  if (body.planned_start) {
    try {
      start = toStore(parseInstant(body.planned_start, "planned_start"));
    } catch (error) {
      throw bad(error.message);
    }
  }
  if (!start) throw bad("planned_start is required");
  let assigned = null;
  if (body.assigned_user_id != null && body.assigned_user_id !== "") {
    const user = await queryOneAsync(db, "SELECT id FROM users WHERE id = ? AND (tenant_id = ? OR organization_id = ?) AND status = 'active'", [Number(body.assigned_user_id), tenant, tenant]);
    if (!user) throw bad("assigned_user_id is not an active user of this customer");
    assigned = Number(user.id);
  }
  return change(db, tenant, row, { status: "PLANNED", planned_start: start, plan_note: v.text(body.plan_note, { max: 1000, label: "plan_note", fail: bad }), assigned_user_id: assigned }, { planned_start: start }, actor, ip, "plan");
}

export async function startService(db, tenantId, ref, actor = null, ip = null) {
  const tenant = Number(tenantId);
  if (!actor?.id) throw bad("A user must be signed in to start a service");
  const row = await requireRow(db, tenant, ref, "update");
  if (!["OPEN", "PLANNED"].includes(row.status)) throw serviceConflict(`A ${row.status.toLowerCase().replace("_", " ")} request cannot be started`, { status: row.status });
  return change(db, tenant, row, { status: "IN_SERVICE", started_at: nowIso(), started_by: actor.id }, {}, actor, ip, "start");
}

async function partOf(db, tenant, kind, body, prefix) {
  const lot = body[`${prefix}_lot`] ?? body[`${prefix}_lot_number`];
  const serial = body[`${prefix}_serial`] ?? body[`${prefix}_serial_number`];
  if (lot != null && lot !== "" && serial != null && serial !== "") throw bad(`${prefix}: give a lot or a serial, not both`);
  if ((lot == null || lot === "") && (serial == null || serial === "")) return null;
  const itemRef = body[`${prefix}_item`] ?? body.item;
  if (!itemRef) throw bad(`${prefix}: item is needed to find a lot or serial by number`);
  const item = await requireItem(db, tenant, itemRef);
  if (lot != null && lot !== "") {
    const row = await queryOneAsync(db, "SELECT * FROM mes_lots WHERE tenant_id = ? AND item_id = ? AND lot_number = ? FOR UPDATE", [tenant, item.id, String(lot).trim().toUpperCase()]);
    if (!row) throw serviceNotFound("Lot", lot);
    return { type: "lot", row, item };
  }
  const row = await findSerialByNumber(db, tenant, item.id, serial, { lock: true });
  if (!row) throw serviceNotFound("Serial", serial);
  return { type: "serial", row, item };
}

export async function recordAction(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  if (!actor?.id) throw bad("A user must be signed in to record service work");
  const request = await requireRow(db, tenant, ref, "update");
  if (request.status !== "IN_SERVICE") throw serviceConflict("Work is recorded while the request is in service", { status: request.status });
  const kind = v.oneOf(body.kind, KINDS, { label: "kind", fail: bad });
  const minutes = body.minutes === undefined || body.minutes === "" ? 0 : Number(body.minutes);
  if (!Number.isFinite(minutes) || minutes < 0 || minutes > 24 * 60) throw bad("minutes must be from 0 to 1440");
  const note = v.text(body.note, { max: 1000, label: "note", fail: bad });
  const findRef = v.text(body.find_ref, { max: 100, label: "find_ref", fail: bad });
  const wantsRemoved = kind === "REPLACE" || kind === "REMOVE";
  const wantsInstalled = kind === "REPLACE" || kind === "ADD";
  if (!wantsRemoved && !wantsInstalled && note.trim().length < 3) throw bad(`A ${kind.toLowerCase()} needs a note saying what was found or done`);
  let quantity = body.quantity === undefined || body.quantity === "" ? 1 : Number(body.quantity);
  if (!Number.isFinite(quantity) || quantity <= 0 || quantity > 1_000_000) throw bad("quantity must be above 0");
  const serialOfRequest = request.serial_id == null ? null : Number(request.serial_id);
  let actionId;
  let drawn = null; // the lot or serial put into the unit: its own record changes (quantity left, or consumed)
  await transactionAsync(db, async () => {
    const removed = wantsRemoved ? await partOf(db, tenant, kind, body, "removed") : null;
    const installed = wantsInstalled ? await partOf(db, tenant, kind, body, "installed") : null;
    if (wantsRemoved && !removed) throw bad(`A ${kind.toLowerCase()} names the part taken off: removed_lot or removed_serial, with its item`);
    if (wantsInstalled && !installed) throw bad(`A ${kind.toLowerCase()} names the part put in: installed_lot or installed_serial, with its item`);
    if (installed?.type === "serial" || removed?.type === "serial") quantity = 1;
    for (const part of [removed, installed]) {
      if (part?.type === "serial" && Number(part.row.id) === serialOfRequest) throw bad("The unit being serviced cannot be a part of itself");
    }
    if (installed?.type === "lot") {
      const lot = installed.row;
      if (lot.status !== "AVAILABLE") throw serviceConflict(`Lot ${lot.lot_number} is ${lot.status.toLowerCase()} and cannot be used`, { status: lot.status });
      if (lot.expires_on && lot.expires_on < today()) throw serviceConflict(`Lot ${lot.lot_number} expired on ${lot.expires_on}`, { expires_on: lot.expires_on });
      if (quantity > Number(lot.quantity_remaining) + EPSILON) throw serviceConflict(`Lot ${lot.lot_number} has ${Number(lot.quantity_remaining)} left, ${quantity} asked for`, { remaining: Number(lot.quantity_remaining) });
      const left = Math.max(0, Number(lot.quantity_remaining) - quantity);
      await runAsync(db, "UPDATE mes_lots SET quantity_remaining = ?, status = ?, updated_at = ? WHERE id = ?", [left, left <= EPSILON ? "CONSUMED" : lot.status, nowIso(), lot.id]);
      drawn = { lot: lot.id, number: lot.lot_number };
    } else if (installed?.type === "serial") {
      if (installed.row.status !== "FINISHED") throw serviceConflict(`Serial ${installed.row.serial_number} is ${installed.row.status.toLowerCase().replace("_", " ")}; only a finished unit can be fitted`, { status: installed.row.status });
      await runAsync(db, "UPDATE mes_serials SET status = 'CONSUMED', updated_at = ? WHERE id = ?", [nowIso(), installed.row.id]);
      drawn = { serial: installed.row.id, number: installed.row.serial_number };
    }
    const item = installed?.item ?? removed?.item ?? (body.item ? await requireItem(db, tenant, body.item) : null);
    const uom = installed?.row?.uom || removed?.row?.uom || "EA";
    const created = await runAsync(
      db,
      `INSERT INTO mes_service_actions (tenant_id, organization_id, request_id, kind, item_id, find_ref, removed_lot_id, removed_serial_id, installed_lot_id, installed_serial_id, quantity, uom, minutes, note, performed_by, performed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [tenant, request.organization_id, request.id, kind, item?.id ?? null, findRef, removed?.type === "lot" ? removed.row.id : null, removed?.type === "serial" ? removed.row.id : null, installed?.type === "lot" ? installed.row.id : null, installed?.type === "serial" ? installed.row.id : null, quantity, uom, minutes, note, actor.id, nowIso()]
    );
    actionId = Number(created.lastInsertId);
  });
  const action = (await actionsOf(db, request.id)).find((a) => a.id === actionId);
  await writeAuditAsync(db, { actor, action: "mes.service_action.record", resourceType: OBJECT_TYPES.serviceRequest, resourceId: request.id, ip, details: { number: request.number, kind, item: action.item_number, installed: action.installed, removed: action.removed, minutes } });
  await publishMesEvent(db, { eventType: EVENT_CODES.SERVICE_ACTION_RECORDED, objectType: OBJECT_TYPES.serviceRequest, objectId: request.id, tenantId: tenant, organizationId: request.organization_id, payload: { number: request.number, kind } }, actor);
  if (drawn?.lot) await publishMesEvent(db, { eventType: EVENT_CODES.LOT_UPDATED, objectType: OBJECT_TYPES.lot, objectId: drawn.lot, tenantId: tenant, organizationId: request.organization_id, payload: { lot: drawn.number, drawn: true, service: request.number } }, actor);
  if (drawn?.serial) await publishMesEvent(db, { eventType: EVENT_CODES.SERIAL_UPDATED, objectType: OBJECT_TYPES.serial, objectId: drawn.serial, tenantId: tenant, organizationId: request.organization_id, payload: { serial: drawn.number, status: "CONSUMED", service: request.number } }, actor);
  return action;
}

export async function completeRequest(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  if (!actor?.id) throw bad("A user must be signed in to complete a service");
  const row = await requireRow(db, tenant, ref, "update");
  if (row.status !== "IN_SERVICE") throw serviceConflict(`A ${row.status.toLowerCase().replace("_", " ")} request cannot be completed`, { status: row.status });
  const count = await queryOneAsync(db, "SELECT COUNT(*) AS c FROM mes_service_actions WHERE request_id = ?", [row.id]);
  if (Number(count.c) === 0) throw bad("Record what was done before completing the request");
  return change(db, tenant, row, { status: "COMPLETED", completed_at: nowIso(), completed_by: actor.id, summary: v.text(body.summary, { max: 2000, label: "summary", fail: bad }) }, {}, actor, ip, "complete");
}

export async function cancelRequest(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireRow(db, tenant, ref, "update");
  if (!["OPEN", "PLANNED", "IN_SERVICE"].includes(row.status)) throw serviceConflict(`A ${row.status.toLowerCase().replace("_", " ")} request cannot be cancelled`, { status: row.status });
  if (row.status === "IN_SERVICE") {
    const count = await queryOneAsync(db, "SELECT COUNT(*) AS c FROM mes_service_actions WHERE request_id = ?", [row.id]);
    if (Number(count.c) > 0) throw serviceConflict("Work has been recorded on this request; complete it instead", { actions: Number(count.c) });
  }
  const reason = v.text(body.reason, { max: 500, label: "reason", required: true, fail: bad });
  return change(db, tenant, row, { status: "CANCELLED", cancel_reason: reason }, {}, actor, ip, "cancel");
}

// ── As-maintained ─────────────────────────────────────────────────────────────

/**
 * What is in a unit now: what was built into it (the material its work order consumed) changed by the service actions since, oldest first.
 * Removed parts are listed with the request that took them off. Actions of a request still in service are included and marked `pending`.
 */
export async function asMaintained(db, tenantId, ref, { item } = {}) {
  const tenant = Number(tenantId);
  const serial = await resolveSerial(db, tenant, isId(ref) && !item ? { serial_id: ref } : { serial_number: ref, item });
  const itemRow = await queryOneAsync(db, "SELECT item_number FROM pdm_items WHERE id = ?", [serial.item_id]);
  const builtIn = serial.work_order_id == null ? [] : await queryAllAsync(
    db,
    `SELECT c.quantity, c.uom, i.item_number, l.lot_number, s.serial_number FROM mes_consumptions c JOIN pdm_items i ON i.id = c.item_id
     LEFT JOIN mes_lots l ON l.id = c.lot_id LEFT JOIN mes_serials s ON s.id = c.serial_id WHERE c.work_order_id = ? ORDER BY c.id`,
    [serial.work_order_id]
  );
  const asBuilt = builtIn.map((c) => ({ item_number: c.item_number, lot_number: c.lot_number ?? null, serial_number: c.serial_number ?? null, quantity: Number(c.quantity), uom: c.uom, source: "as-built" }));
  const actions = await queryAllAsync(
    db,
    `${SELECT_ACTION.replace("u.display_name AS performer", "u.display_name AS performer, q.number AS request_number, q.status AS request_status")}
     JOIN mes_service_requests q ON q.id = a.request_id WHERE q.serial_id = ? AND q.status IN ('IN_SERVICE', 'COMPLETED') ORDER BY a.performed_at, a.id`,
    [serial.id]
  );
  const key = (e) => `${e.item_number}|${e.lot_number || ""}|${e.serial_number || ""}`;
  const present = new Map(asBuilt.map((e) => [key(e), { ...e }]));
  const removed = [];
  const history = [];
  for (const a of actions) {
    const pending = a.request_status !== "COMPLETED";
    const take = (itemNo, lot, ser) => {
      const k = `${itemNo}|${lot || ""}|${ser || ""}`;
      const entry = present.get(k);
      if (entry) {
        const left = entry.quantity - Number(a.quantity);
        if (left > EPSILON && lot) entry.quantity = left;
        else present.delete(k);
      }
      removed.push({ item_number: itemNo, lot_number: lot || null, serial_number: ser || null, quantity: Number(a.quantity), request: a.request_number, at: a.performed_at, pending, was_in_unit: Boolean(entry) });
    };
    if (a.removed_lot || a.removed_serial) take(a.removed_item, a.removed_lot, a.removed_serial);
    if (a.installed_lot || a.installed_serial) {
      const itemNo = a.installed_item;
      const k = `${itemNo}|${a.installed_lot || ""}|${a.installed_serial || ""}`;
      const entry = present.get(k);
      if (entry && a.installed_lot) entry.quantity += Number(a.quantity);
      else present.set(k, { item_number: itemNo, lot_number: a.installed_lot ?? null, serial_number: a.installed_serial ?? null, quantity: Number(a.quantity), uom: a.uom, source: "service", request: a.request_number, at: a.performed_at, pending });
    }
    history.push({ request: a.request_number, kind: a.kind, item_number: a.installed_item ?? a.removed_item ?? a.item_number ?? null, find_ref: a.find_ref || null, removed: a.removed_lot || a.removed_serial || null, installed: a.installed_lot || a.installed_serial || null, quantity: Number(a.quantity), minutes: Number(a.minutes), note: a.note || null, at: a.performed_at, pending });
  }
  return {
    serial: { id: Number(serial.id), serial_number: serial.serial_number, item_number: itemRow?.item_number ?? null, status: serial.status },
    as_built: asBuilt,
    current: [...present.values()],
    removed,
    history,
    changed: history.length > 0,
    source_module: SOURCE_MODULE,
  };
}

// ── Reporting ─────────────────────────────────────────────────────────────────

/** Service performance for a period (requests created in it): by status, how long they wait and take, work minutes, and parts replaced most. */
export async function serviceReport(db, tenantId, { from, to } = {}) {
  const end = to ? parseInstantText(to, "to") : new Date(Date.now() + 2000); // timestamps are in whole seconds: "now" must include what happened in this second
  const start = from ? parseInstantText(from, "from") : new Date(end.getTime() - 90 * 86_400_000);
  if (start >= end) throw bad("from must be before to");
  if (end - start > 366 * 86_400_000) throw bad("The period is at most 366 days");
  const clauses = ["q.tenant_id = ?", "q.created_at >= ?", "q.created_at < ?"];
  const params = [Number(tenantId), toStore(start), toStore(end)];
  const access = await listFilter(db, { tenantId, resource: R.service, objectType: OBJECT_TYPES.serviceRequest, orgColumn: "q.organization_id", idColumn: "q.id" });
  if (access) {
    clauses.push(access.sql);
    params.push(...access.params);
  }
  const rows = await queryAllAsync(db, `SELECT q.id, q.status, q.created_at, q.started_at, q.completed_at, i.item_number, r.code AS machine FROM mes_service_requests q LEFT JOIN mes_serials s ON s.id = q.serial_id LEFT JOIN pdm_items i ON i.id = s.item_id LEFT JOIN mes_resources r ON r.id = q.resource_id WHERE ${clauses.join(" AND ")}`, params);
  const byStatus = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  const waits = [];
  const durations = [];
  const byItem = new Map();
  const byMachine = new Map();
  for (const r of rows) {
    byStatus[r.status] += 1;
    if (r.machine) byMachine.set(r.machine, (byMachine.get(r.machine) || 0) + 1);
    else byItem.set(r.item_number, (byItem.get(r.item_number) || 0) + 1);
    if (r.started_at) waits.push((fromStore(r.started_at) - fromStore(r.created_at)) / 60000);
    if (r.status === "COMPLETED" && r.started_at && r.completed_at) durations.push((fromStore(r.completed_at) - fromStore(r.started_at)) / 60000);
  }
  const ids = rows.map((r) => Number(r.id));
  let work = { minutes: 0, actions: 0 };
  let parts = [];
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const marks = chunk.map(() => "?").join(",");
    const w = await queryOneAsync(db, `SELECT COALESCE(SUM(minutes), 0) AS m, COUNT(*) AS c FROM mes_service_actions WHERE request_id IN (${marks})`, chunk);
    work = { minutes: work.minutes + Number(w.m), actions: work.actions + Number(w.c) };
    parts = parts.concat(await queryAllAsync(db, `SELECT i.item_number, SUM(a.quantity) AS q, COUNT(*) AS n FROM mes_service_actions a JOIN pdm_items i ON i.id = a.item_id WHERE a.request_id IN (${marks}) AND a.kind IN ('REPLACE', 'ADD') GROUP BY i.item_number`, chunk));
  }
  const merged = new Map();
  for (const p of parts) merged.set(p.item_number, { item_number: p.item_number, quantity: (merged.get(p.item_number)?.quantity || 0) + Number(p.q), times: (merged.get(p.item_number)?.times || 0) + Number(p.n) });
  const avg = (list) => (list.length ? Math.round((list.reduce((a, b) => a + b, 0) / list.length) * 10) / 10 : null);
  return {
    from: toIso(start),
    to: toIso(end),
    requests: rows.length,
    by_status: byStatus,
    average_wait_minutes: avg(waits),
    average_service_minutes: avg(durations),
    work_minutes: Math.round(work.minutes * 10) / 10,
    actions: work.actions,
    parts_fitted: [...merged.values()].sort((a, b) => b.quantity - a.quantity).slice(0, 10),
    serviced_items: [...byItem.entries()].map(([item_number, requests]) => ({ item_number, requests })).sort((a, b) => b.requests - a.requests).slice(0, 10),
    machines: [...byMachine.entries()].map(([code, requests]) => ({ code, requests })).sort((a, b) => b.requests - a.requests).slice(0, 10),
    source_module: SOURCE_MODULE,
  };
}

function parseInstantText(value, label) {
  const text = String(value).trim();
  try {
    return parseInstant(/^\d{4}-\d{2}-\d{2}$/.test(text) ? `${text} 00:00` : text, label);
  } catch (error) {
    throw bad(error.message);
  }
}
