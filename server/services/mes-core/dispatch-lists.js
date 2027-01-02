// Dispatch lists (FR-026, docs/MES_CORE.md "Dispatch lists"): the finished goods that leave the factory together for a customer.
// An *order* (work order) is what is to be made; a *dispatch list* is what is sent out: serial numbers and lots the work orders produced.
// One work order can feed many lists (partial shipments) and one list can carry goods of several work orders.
//
//   DRAFT -> READY -> DISPATCHED -> DELIVERED         (DRAFT and READY can be CANCELLED with a reason; READY can go back to DRAFT)
//
// A unit is on one list that is not cancelled, at most (checked under a row lock on the serial or lot, so two people cannot both take it).
// A lot can be shared by several lists as long as the quantities on open and dispatched lists stay within what the lot made. Dispatching draws
// the lots down (a lot reaching 0 becomes CONSUMED); a serial stays FINISHED, because a unit in the field is what service works on.
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { writeAuditAsync } from "../audit.js";
import { canReadRecord, defaultOwnerOrg, guardCreate, guardRecord, listFilter } from "../access-control/engine.js";
import { EVENT_CODES, MES_CORE_RESOURCES as R, OBJECT_TYPES, SOURCE_MODULE } from "./constants.js";
import { dispatchConflict, dispatchNotFound, invalidDispatch } from "./errors.js";
import { publishMesEvent } from "./events.js";
import { findSerialByNumber, lotNumber } from "./identities.js";
import { fromStore, toIso } from "./time.js";
import { requireItem } from "./tracking.js";
import { getWorkOrderRow } from "./work-orders.js";
import { advanceProject, deliveredInFull, findProject } from "../projects/projects.js";
import { HttpError as ProjectError } from "../../validation.js";
import * as v from "./validation.js";

const bad = (message, details) => invalidDispatch(message, details);
const isId = (ref) => /^[0-9]+$/.test(String(ref).trim());
const STATUSES = ["DRAFT", "READY", "DISPATCHED", "DELIVERED", "CANCELLED"];
const OPEN = ["DRAFT", "READY"];
const COUNTED = ["DRAFT", "READY", "DISPATCHED", "DELIVERED"];
const EPSILON = 1e-9;

// jsonb comes back as an object or as text, depending on the driver path.
const formValuesOf = (r) => {
  const v = r.form_values;
  if (typeof v === "string") { try { return JSON.parse(v) || {}; } catch { return {}; } }
  return v && typeof v === "object" ? v : {};
};

const publicList = (r, extra = {}) => ({
  id: Number(r.id),
  number: r.number,
  customer: r.customer,
  customer_ref: r.customer_ref || null,
  ship_to: r.ship_to || null,
  carrier: r.carrier || null,
  tracking_ref: r.tracking_ref || null,
  planned_date: r.planned_date || null,
  status: r.status,
  notes: r.notes || null,
  form_values: formValuesOf(r),
  cancel_reason: r.cancel_reason || null,
  organization_id: r.organization_id == null ? null : Number(r.organization_id),
  released_at: r.released_at ? toIso(fromStore(r.released_at)) : null,
  dispatched_at: r.dispatched_at ? toIso(fromStore(r.dispatched_at)) : null,
  delivered_at: r.delivered_at ? toIso(fromStore(r.delivered_at)) : null,
  created_by: r.created_by_name ?? null,
  created_at: r.created_at,
  updated_at: r.updated_at,
  ...extra,
  source_module: SOURCE_MODULE,
});

const LIST_SELECT = `SELECT d.*, cu.display_name AS created_by_name,
  (SELECT COUNT(*) FROM mes_dispatch_lines l WHERE l.dispatch_list_id = d.id) AS line_count,
  (SELECT COALESCE(SUM(l.quantity), 0) FROM mes_dispatch_lines l WHERE l.dispatch_list_id = d.id) AS unit_count
  FROM mes_dispatch_lists d LEFT JOIN users cu ON cu.id = d.created_by`;

const LINE_SELECT = `SELECT l.*, s.serial_number, lt.lot_number, COALESCE(si.item_number, li.item_number) AS item_number, COALESCE(si.name, li.name) AS item_name, w.number AS wo_number
  FROM mes_dispatch_lines l LEFT JOIN mes_serials s ON s.id = l.serial_id LEFT JOIN pdm_items si ON si.id = s.item_id
  LEFT JOIN mes_lots lt ON lt.id = l.lot_id LEFT JOIN pdm_items li ON li.id = lt.item_id LEFT JOIN mes_work_orders w ON w.id = l.work_order_id`;

const publicLine = (l) => ({
  id: Number(l.id),
  kind: l.serial_id != null ? "SERIAL" : "LOT",
  item_number: l.item_number,
  item_name: l.item_name,
  serial_number: l.serial_number ?? null,
  lot_number: l.lot_number ?? null,
  quantity: Number(l.quantity),
  uom: l.uom,
  work_order: l.wo_number ?? null,
  added_at: l.added_at,
});

async function linesOf(db, listId) {
  return (await queryAllAsync(db, `${LINE_SELECT} WHERE l.dispatch_list_id = ? ORDER BY l.id`, [Number(listId)])).map(publicLine);
}

async function requireRow(db, tenantId, ref, action = "read") {
  const key = String(ref ?? "").trim();
  const row = isId(key)
    ? await queryOneAsync(db, "SELECT * FROM mes_dispatch_lists WHERE id = ? AND tenant_id = ?", [Number(key), Number(tenantId)])
    : await queryOneAsync(db, "SELECT * FROM mes_dispatch_lists WHERE number = ? AND tenant_id = ?", [key.toUpperCase(), Number(tenantId)]);
  if (!row) throw dispatchNotFound("Dispatch list", ref);
  await guardRecord(db, { tenantId, resource: R.dispatch, action, objectType: OBJECT_TYPES.dispatchList, row });
  return row;
}

async function out(db, id) {
  const row = await queryOneAsync(db, `${LIST_SELECT} WHERE d.id = ?`, [Number(id)]);
  const lines = await linesOf(db, id);
  return publicList(row, { line_count: Number(row.line_count), unit_count: Number(row.unit_count), work_orders: [...new Set(lines.map((l) => l.work_order).filter(Boolean))], lines });
}

// What a line refers to, found and locked. Serials are looked up by id, or by item and number; lots likewise.
async function resolveGoods(db, tenant, spec) {
  if (spec.serial_id != null || spec.serial_number) {
    let row = null;
    if (spec.serial_id != null && spec.serial_id !== "") row = await queryOneAsync(db, "SELECT * FROM mes_serials WHERE id = ? AND tenant_id = ? FOR UPDATE", [Number(spec.serial_id), tenant]);
    else {
      if (!spec.item) throw bad("item is needed to find a serial by number (numbers are unique per item)");
      const found = await findSerialByNumber(db, tenant, (await requireItem(db, tenant, spec.item)).id, spec.serial_number);
      if (found) row = await queryOneAsync(db, "SELECT * FROM mes_serials WHERE id = ? FOR UPDATE", [found.id]);
    }
    if (!row || !(await canReadRecord(db, { tenantId: tenant, objectType: OBJECT_TYPES.serial, resource: R.identities, row }))) throw dispatchNotFound("Serial", spec.serial_id ?? spec.serial_number);
    return { serial: row };
  }
  if (spec.lot_id != null || spec.lot_number) {
    let row = null;
    if (spec.lot_id != null && spec.lot_id !== "") row = await queryOneAsync(db, "SELECT * FROM mes_lots WHERE id = ? AND tenant_id = ? FOR UPDATE", [Number(spec.lot_id), tenant]);
    else {
      if (!spec.item) throw bad("item is needed to find a lot by number (numbers are unique per item)");
      const item = await requireItem(db, tenant, spec.item);
      row = await queryOneAsync(db, "SELECT * FROM mes_lots WHERE tenant_id = ? AND item_id = ? AND lot_number = ? FOR UPDATE", [tenant, item.id, lotNumber(spec.lot_number)]);
    }
    if (!row || !(await canReadRecord(db, { tenantId: tenant, objectType: OBJECT_TYPES.lot, resource: R.identities, row }))) throw dispatchNotFound("Lot", spec.lot_id ?? spec.lot_number);
    return { lot: row };
  }
  throw bad("Each line needs a serial (serial_id, or item and serial_number) or a lot (lot_id, or item and lot_number)");
}

// Quantity of a lot already promised to lists that still count (open or gone out), optionally leaving one list out.
async function committedOfLot(db, lotId, exceptListId = null) {
  const row = await queryOneAsync(
    db,
    `SELECT COALESCE(SUM(l.quantity), 0) AS q FROM mes_dispatch_lines l JOIN mes_dispatch_lists d ON d.id = l.dispatch_list_id
     WHERE l.lot_id = ? AND d.status IN ('DRAFT', 'READY', 'DISPATCHED', 'DELIVERED') AND d.id <> ?`,
    [Number(lotId), Number(exceptListId ?? 0)]
  );
  return Number(row?.q || 0);
}

async function addLineTx(db, tenant, list, spec, actor) {
  const goods = await resolveGoods(db, tenant, spec);
  if (goods.serial) {
    const s = goods.serial;
    if (s.status !== "FINISHED") throw dispatchConflict(`Serial ${s.serial_number} is ${s.status.toLowerCase().replace("_", " ")}; only a finished unit can be dispatched`, { status: s.status });
    if (s.work_order_id == null) throw dispatchConflict(`Serial ${s.serial_number} was not made by a work order`);
    const taken = await queryOneAsync(
      db,
      `SELECT d.number FROM mes_dispatch_lines l JOIN mes_dispatch_lists d ON d.id = l.dispatch_list_id WHERE l.serial_id = ? AND d.status IN ('DRAFT', 'READY', 'DISPATCHED', 'DELIVERED') LIMIT 1`,
      [s.id]
    );
    if (taken) throw dispatchConflict(`Serial ${s.serial_number} is already on dispatch list ${taken.number}`, { dispatch_list: taken.number });
    const created = await runAsync(db, "INSERT INTO mes_dispatch_lines (tenant_id, dispatch_list_id, serial_id, work_order_id, quantity, uom, added_by, added_at) VALUES (?, ?, ?, ?, 1, 'EA', ?, ?)", [tenant, list.id, s.id, s.work_order_id, actor?.id ?? null, nowIso()]);
    return Number(created.lastInsertId);
  }
  const lot = goods.lot;
  if (lot.source !== "PRODUCED" || lot.work_order_id == null) throw dispatchConflict(`Lot ${lot.lot_number} was not produced by a work order; only finished goods are dispatched`);
  if (lot.status !== "AVAILABLE") throw dispatchConflict(`Lot ${lot.lot_number} is ${lot.status.toLowerCase()}; only an available lot can be dispatched`, { status: lot.status });
  const quantity = Number(spec.quantity);
  if (!Number.isFinite(quantity) || quantity <= 0) throw bad("quantity must be a number above 0 for a lot line");
  const here = await queryOneAsync(db, "SELECT id FROM mes_dispatch_lines WHERE dispatch_list_id = ? AND lot_id = ?", [list.id, lot.id]);
  if (here) throw dispatchConflict(`Lot ${lot.lot_number} is already on this list; change its quantity instead`);
  const committed = await committedOfLot(db, lot.id);
  // quantity_remaining already excludes what was dispatched (drawn down), so only the open lists count against it.
  const open = await queryOneAsync(
    db,
    `SELECT COALESCE(SUM(l.quantity), 0) AS q FROM mes_dispatch_lines l JOIN mes_dispatch_lists d ON d.id = l.dispatch_list_id WHERE l.lot_id = ? AND d.status IN ('DRAFT', 'READY')`,
    [lot.id]
  );
  const free = Number(lot.quantity_remaining) - Number(open?.q || 0);
  if (quantity > free + EPSILON) throw dispatchConflict(`Lot ${lot.lot_number} has ${Math.max(0, free)} ${lot.uom} not yet promised to a dispatch list; ${quantity} asked`, { available: Math.max(0, free), committed });
  const created = await runAsync(db, "INSERT INTO mes_dispatch_lines (tenant_id, dispatch_list_id, lot_id, work_order_id, quantity, uom, added_by, added_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [tenant, list.id, lot.id, lot.work_order_id, quantity, lot.uom, actor?.id ?? null, nowIso()]);
  return Number(created.lastInsertId);
}

async function defaultCustomer(db, tenant, lines) {
  for (const spec of lines) {
    try {
      const goods = await resolveGoods(db, tenant, spec);
      const woId = goods.serial?.work_order_id ?? goods.lot?.work_order_id;
      if (woId == null) continue;
      const wo = await queryOneAsync(db, "SELECT customer FROM mes_work_orders WHERE id = ?", [woId]);
      if (wo?.customer) return String(wo.customer);
    } catch {
      /* the real error is raised when the line is added */
    }
  }
  return "";
}

export async function createList(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  if (!actor?.id) throw bad("A user must be signed in to create a dispatch list");
  const specs = Array.isArray(body.lines) ? body.lines : [];
  if (body.lines != null && !Array.isArray(body.lines)) throw bad("lines must be a list");
  if (specs.length > 500) throw bad("A dispatch list takes at most 500 lines at creation; add the rest afterwards");
  let customer = v.text(body.customer, { max: 200, label: "customer", fail: bad });
  if (!customer) customer = await defaultCustomer(db, tenant, specs);
  if (!customer) throw bad("customer is required (a work order's customer is used when its goods are on the list)");
  const fields = {
    customer_ref: v.text(body.customer_ref, { max: 200, label: "customer_ref", fail: bad }),
    ship_to: v.text(body.ship_to, { max: 1000, label: "ship_to", fail: bad }),
    carrier: v.text(body.carrier, { max: 200, label: "carrier", fail: bad }),
    notes: v.text(body.notes, { max: 2000, label: "notes", fail: bad }),
    planned_date: body.planned_date ? v.dateText(body.planned_date, { label: "planned_date", fail: bad }) : null,
  };
  const owner = defaultOwnerOrg(null);
  await guardCreate(db, { tenantId: tenant, resource: R.dispatch, ownerOrg: owner });
  const projectGiven = body.project_id ?? body.project;
  const given = projectGiven != null && String(projectGiven).trim() !== "" ? await findProject(db, tenant, projectGiven) : null;
  if (projectGiven != null && String(projectGiven).trim() !== "" && !given) throw new ProjectError(422, `Unknown project ${projectGiven}`);
  const ts = nowIso();
  let id = null;
  for (let attempt = 0; attempt < 6 && id == null; attempt += 1) {
    try {
      id = await transactionAsync(db, async () => {
        const max = await queryOneAsync(db, "SELECT COALESCE(MAX(seq), 0) AS m FROM mes_dispatch_lists WHERE tenant_id = ?", [tenant]);
        const seq = Number(max.m) + 1;
        const created = await runAsync(
          db,
          `INSERT INTO mes_dispatch_lists (tenant_id, organization_id, seq, number, customer, customer_ref, ship_to, carrier, planned_date, notes, status, created_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'DRAFT', ?, ?, ?)`,
          [tenant, owner, seq, `DSP-${String(seq).padStart(6, "0")}`, customer, fields.customer_ref, fields.ship_to, fields.carrier, fields.planned_date, fields.notes, actor.id, ts, ts]
        );
        const listId = Number(created.lastInsertId);
        const list = await queryOneAsync(db, "SELECT * FROM mes_dispatch_lists WHERE id = ?", [listId]);
        for (const spec of specs) await addLineTx(db, tenant, list, spec || {}, actor);
        // the project shipped: the one asked for, else the one project of every work order whose goods are on the list
        const projects = await queryAllAsync(db, "SELECT DISTINCT w.project_id FROM mes_dispatch_lines l JOIN mes_work_orders w ON w.id = l.work_order_id WHERE l.dispatch_list_id = ?", [listId]);
        const projectId = given ? Number(given.id) : projects.length === 1 && projects[0].project_id != null ? Number(projects[0].project_id) : null;
        if (projectId != null) await runAsync(db, "UPDATE mes_dispatch_lists SET project_id = ? WHERE id = ?", [projectId, listId]);
        return listId;
      });
    } catch (error) {
      if (!v.isUniqueViolation(error) || !/number|seq/i.test(String(error?.message || error?.constraint || ""))) throw error;
    }
  }
  if (id == null) throw dispatchConflict("Could not allocate a dispatch list number; try again");
  const result = await out(db, id);
  await writeAuditAsync(db, { actor, action: "mes.dispatch_list.create", resourceType: OBJECT_TYPES.dispatchList, resourceId: id, ip, details: { number: result.number, customer, lines: result.line_count } });
  await publishMesEvent(db, { eventType: EVENT_CODES.DISPATCH_LIST_CHANGED, objectType: OBJECT_TYPES.dispatchList, objectId: id, tenantId: tenant, organizationId: owner, payload: { number: result.number, status: result.status, customer, lines: result.line_count } }, actor);
  return result;
}

export async function getList(db, tenantId, ref) {
  const row = await requireRow(db, tenantId, ref);
  return out(db, row.id);
}

export async function listLists(db, tenantId, { status, q, workOrder, serial, page, pageSize } = {}) {
  const clauses = ["d.tenant_id = ?"];
  const params = [Number(tenantId)];
  if (status) {
    const wanted = String(status).split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
    if (wanted.some((s) => !STATUSES.includes(s))) throw bad(`status must be one of ${STATUSES.join(", ")}`);
    clauses.push(`d.status IN (${wanted.map(() => "?").join(",")})`);
    params.push(...wanted);
  }
  if (q) {
    clauses.push("(d.number ILIKE ? OR d.customer ILIKE ? OR d.customer_ref ILIKE ? OR d.tracking_ref ILIKE ?)");
    const like = `%${String(q).trim()}%`;
    params.push(like, like, like, like);
  }
  if (workOrder) {
    const wo = await getWorkOrderRow(db, tenantId, workOrder);
    if (!wo) return { items: [], total: 0, page: 1, page_size: v.pageOf({ page, pageSize }).limit, source_module: SOURCE_MODULE };
    clauses.push("EXISTS (SELECT 1 FROM mes_dispatch_lines l WHERE l.dispatch_list_id = d.id AND l.work_order_id = ?)");
    params.push(wo.id);
  }
  if (serial) {
    clauses.push("EXISTS (SELECT 1 FROM mes_dispatch_lines l JOIN mes_serials s ON s.id = l.serial_id WHERE l.dispatch_list_id = d.id AND s.serial_number = ?)");
    params.push(String(serial).trim().toUpperCase());
  }
  const access = await listFilter(db, { tenantId, resource: R.dispatch, objectType: OBJECT_TYPES.dispatchList, orgColumn: "d.organization_id", idColumn: "d.id" });
  if (access) {
    clauses.push(access.sql);
    params.push(...access.params);
  }
  const { limit, offset } = v.pageOf({ page, pageSize });
  const total = Number((await queryOneAsync(db, `SELECT COUNT(*) AS c FROM mes_dispatch_lists d WHERE ${clauses.join(" AND ")}`, params))?.c || 0);
  const rows = await queryAllAsync(db, `${LIST_SELECT} WHERE ${clauses.join(" AND ")} ORDER BY d.created_at DESC, d.id DESC LIMIT ? OFFSET ?`, [...params, limit, offset]);
  return { items: rows.map((r) => publicList(r, { line_count: Number(r.line_count), unit_count: Number(r.unit_count) })), total, page: Math.floor(offset / limit) + 1, page_size: limit, source_module: SOURCE_MODULE };
}

export async function updateList(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireRow(db, tenant, ref, "update");
  const patch = {};
  const allowedAlways = ["tracking_ref", "carrier"];
  const editable = ["customer", "customer_ref", "ship_to", "carrier", "planned_date", "notes", "tracking_ref"];
  for (const key of editable) {
    if (body[key] === undefined) continue;
    if (row.status === "CANCELLED" || row.status === "DELIVERED") throw dispatchConflict(`A ${row.status.toLowerCase()} dispatch list cannot be changed`, { status: row.status });
    // Once a list is ready it is frozen, except for who carries it and the tracking reference.
    if (row.status !== "DRAFT" && !allowedAlways.includes(key)) throw dispatchConflict(`A ${row.status.toLowerCase()} dispatch list can no longer change ${key}; send it back to draft first`, { status: row.status });
    patch[key] = key === "planned_date" ? (body[key] ? v.dateText(body[key], { label: key, fail: bad }) : null) : v.text(body[key], { max: key === "ship_to" ? 1000 : key === "notes" ? 2000 : 200, label: key, required: key === "customer", fail: bad });
  }
  if (!Object.keys(patch).length) throw bad("Nothing to change");
  const sets = Object.keys(patch);
  await runAsync(db, `UPDATE mes_dispatch_lists SET ${sets.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE id = ?`, [...sets.map((k) => patch[k]), nowIso(), row.id]);
  const result = await out(db, row.id);
  await writeAuditAsync(db, { actor, action: "mes.dispatch_list.update", resourceType: OBJECT_TYPES.dispatchList, resourceId: row.id, ip, details: { number: row.number, fields: sets } });
  await publishMesEvent(db, { eventType: EVENT_CODES.DISPATCH_LIST_CHANGED, objectType: OBJECT_TYPES.dispatchList, objectId: row.id, tenantId: tenant, organizationId: row.organization_id, payload: { number: row.number, status: result.status, customer: result.customer, lines: result.line_count } }, actor);
  return result;
}

// What was typed into the customer's form (pallet labels, net weight, certificate numbers ...), by field key. The same record serves every customer's
// form: a key that two forms share shows the same value in both. Only a list that is not yet gone out can still change.
export async function setFormValues(db, tenantId, ref, values = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireRow(db, tenant, ref, "update");
  if (row.status === "CANCELLED" || row.status === "DELIVERED" || row.status === "DISPATCHED") throw dispatchConflict(`A ${row.status.toLowerCase()} dispatch list's form can no longer change`, { status: row.status });
  if (!values || typeof values !== "object" || Array.isArray(values)) throw bad("values must be an object of field key to value");
  const keys = Object.keys(values);
  if (keys.length > 100) throw bad("At most 100 form values at a time");
  const merged = { ...formValuesOf(row) };
  for (const key of keys) {
    if (!/^[a-z][a-z0-9_.]*$/.test(key)) throw bad(`${key} is not a form field key`);
    let value = values[key];
    if (Array.isArray(value)) value = value.map((x) => String(x).trim()).filter(Boolean).slice(0, 500);
    else if (value === null || value === undefined || value === "") value = null;
    else if (typeof value === "number" && Number.isFinite(value)) value = value;
    else value = String(value).slice(0, 4000);
    if (value === null || (Array.isArray(value) && !value.length)) delete merged[key];
    else merged[key] = value;
  }
  await runAsync(db, "UPDATE mes_dispatch_lists SET form_values = ?::jsonb, updated_at = ? WHERE id = ?", [JSON.stringify(merged), nowIso(), row.id]);
  const result = await out(db, row.id);
  await writeAuditAsync(db, { actor, action: "mes.dispatch_list.form_values", resourceType: OBJECT_TYPES.dispatchList, resourceId: row.id, ip, details: { number: row.number, fields: keys } });
  await publishMesEvent(db, { eventType: EVENT_CODES.DISPATCH_LIST_CHANGED, objectType: OBJECT_TYPES.dispatchList, objectId: row.id, tenantId: tenant, organizationId: row.organization_id, payload: { number: row.number, status: result.status, customer: result.customer, lines: result.line_count, form: true } }, actor);
  return result;
}

async function touch(db, tenant, row, action, extra, actor, ip) {
  const result = await out(db, row.id);
  await writeAuditAsync(db, { actor, action: `mes.dispatch_list.${action}`, resourceType: OBJECT_TYPES.dispatchList, resourceId: row.id, ip, details: { number: row.number, from: row.status, to: result.status, ...extra } });
  await publishMesEvent(db, { eventType: EVENT_CODES.DISPATCH_LIST_CHANGED, objectType: OBJECT_TYPES.dispatchList, objectId: row.id, tenantId: tenant, organizationId: row.organization_id, payload: { number: row.number, status: result.status, customer: result.customer, lines: result.line_count, ...extra } }, actor);
  return result;
}

export async function addLines(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireRow(db, tenant, ref, "update");
  const specs = Array.isArray(body.lines) ? body.lines : [body];
  if (!specs.length || specs.length > 500) throw bad("Give between 1 and 500 lines");
  await transactionAsync(db, async () => {
    const locked = await queryOneAsync(db, "SELECT * FROM mes_dispatch_lists WHERE id = ? FOR UPDATE", [row.id]);
    if (locked.status !== "DRAFT") throw dispatchConflict(`Goods can be added to a draft list only; ${row.number} is ${locked.status.toLowerCase()}`, { status: locked.status });
    for (const spec of specs) await addLineTx(db, tenant, locked, spec || {}, actor);
    await runAsync(db, "UPDATE mes_dispatch_lists SET updated_at = ? WHERE id = ?", [nowIso(), row.id]);
  });
  return touch(db, tenant, row, "add_lines", { added: specs.length }, actor, ip);
}

export async function removeLine(db, tenantId, ref, lineId, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireRow(db, tenant, ref, "update");
  await transactionAsync(db, async () => {
    const locked = await queryOneAsync(db, "SELECT * FROM mes_dispatch_lists WHERE id = ? FOR UPDATE", [row.id]);
    if (locked.status !== "DRAFT") throw dispatchConflict(`Goods can be taken off a draft list only; ${row.number} is ${locked.status.toLowerCase()}`, { status: locked.status });
    const gone = await runAsync(db, "DELETE FROM mes_dispatch_lines WHERE id = ? AND dispatch_list_id = ?", [Number(lineId), row.id]);
    if (!gone.changes) throw dispatchNotFound("Line", lineId);
    await runAsync(db, "UPDATE mes_dispatch_lists SET updated_at = ? WHERE id = ?", [nowIso(), row.id]);
  });
  return touch(db, tenant, row, "remove_line", { line: Number(lineId) }, actor, ip);
}

export async function releaseList(db, tenantId, ref, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireRow(db, tenant, ref, "update");
  await transactionAsync(db, async () => {
    const locked = await queryOneAsync(db, "SELECT * FROM mes_dispatch_lists WHERE id = ? FOR UPDATE", [row.id]);
    if (locked.status !== "DRAFT") throw dispatchConflict(`Only a draft list can be marked ready; ${row.number} is ${locked.status.toLowerCase()}`, { status: locked.status });
    const lines = Number((await queryOneAsync(db, "SELECT COUNT(*) AS c FROM mes_dispatch_lines WHERE dispatch_list_id = ?", [row.id])).c);
    if (!lines) throw dispatchConflict("A dispatch list needs at least one line before it is ready");
    await runAsync(db, "UPDATE mes_dispatch_lists SET status = 'READY', released_at = ?, released_by = ?, updated_at = ? WHERE id = ?", [nowIso(), actor?.id ?? null, nowIso(), row.id]);
  });
  return touch(db, tenant, row, "release", {}, actor, ip);
}

export async function reopenList(db, tenantId, ref, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireRow(db, tenant, ref, "update");
  const changed = await runAsync(db, "UPDATE mes_dispatch_lists SET status = 'DRAFT', released_at = NULL, released_by = NULL, updated_at = ? WHERE id = ? AND status = 'READY'", [nowIso(), row.id]);
  if (!changed.changes) throw dispatchConflict(`Only a ready list can go back to draft; ${row.number} is ${row.status.toLowerCase()}`, { status: row.status });
  return touch(db, tenant, row, "reopen", {}, actor, ip);
}

export async function dispatchList(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireRow(db, tenant, ref, "update");
  const carrier = body.carrier === undefined ? null : v.text(body.carrier, { max: 200, label: "carrier", fail: bad });
  const tracking = body.tracking_ref === undefined ? null : v.text(body.tracking_ref, { max: 200, label: "tracking_ref", fail: bad });
  await transactionAsync(db, async () => {
    const locked = await queryOneAsync(db, "SELECT * FROM mes_dispatch_lists WHERE id = ? FOR UPDATE", [row.id]);
    if (locked.status !== "READY") throw dispatchConflict(`Only a ready list can be dispatched; ${row.number} is ${locked.status.toLowerCase()}`, { status: locked.status });
    const lines = await queryAllAsync(db, "SELECT * FROM mes_dispatch_lines WHERE dispatch_list_id = ? ORDER BY id", [row.id]);
    // Everything is checked again under a lock: the goods may have been quarantined, scrapped or used since the line was added.
    for (const line of lines) {
      if (line.serial_id != null) {
        const s = await queryOneAsync(db, "SELECT serial_number, status FROM mes_serials WHERE id = ? FOR UPDATE", [line.serial_id]);
        if (s.status !== "FINISHED") throw dispatchConflict(`Serial ${s.serial_number} is ${s.status.toLowerCase().replace("_", " ")} now and cannot go out`, { serial: s.serial_number, status: s.status });
      } else {
        const lot = await queryOneAsync(db, "SELECT * FROM mes_lots WHERE id = ? FOR UPDATE", [line.lot_id]);
        if (lot.status !== "AVAILABLE") throw dispatchConflict(`Lot ${lot.lot_number} is ${lot.status.toLowerCase()} now and cannot go out`, { lot: lot.lot_number, status: lot.status });
        if (Number(line.quantity) > Number(lot.quantity_remaining) + EPSILON) throw dispatchConflict(`Lot ${lot.lot_number} has only ${lot.quantity_remaining} ${lot.uom} left; ${line.quantity} on the list`, { lot: lot.lot_number });
      }
    }
    for (const line of lines.filter((l) => l.lot_id != null)) {
      const lot = await queryOneAsync(db, "SELECT quantity_remaining FROM mes_lots WHERE id = ?", [line.lot_id]);
      const left = Math.max(0, Number(lot.quantity_remaining) - Number(line.quantity));
      await runAsync(db, "UPDATE mes_lots SET quantity_remaining = ?, status = CASE WHEN ? <= ? THEN 'CONSUMED' ELSE status END, updated_at = ? WHERE id = ?", [left < EPSILON ? 0 : left, left, EPSILON, nowIso(), line.lot_id]);
    }
    const ts = nowIso();
    await runAsync(
      db,
      "UPDATE mes_dispatch_lists SET status = 'DISPATCHED', dispatched_at = ?, dispatched_by = ?, carrier = COALESCE(?, carrier), tracking_ref = COALESCE(?, tracking_ref), updated_at = ? WHERE id = ?",
      [ts, actor?.id ?? null, carrier, tracking, ts, row.id]
    );
  });
  // The lots and serials changed: publish them again so their copies (search, AI sync) follow.
  const lines = await queryAllAsync(db, "SELECT * FROM mes_dispatch_lines WHERE dispatch_list_id = ?", [row.id]);
  for (const line of lines.filter((l) => l.lot_id != null)) await publishMesEvent(db, { eventType: EVENT_CODES.LOT_UPDATED, objectType: OBJECT_TYPES.lot, objectId: line.lot_id, tenantId: tenant, payload: { dispatched_on: row.number } }, actor);
  return touch(db, tenant, row, "dispatch", { carrier, tracking_ref: tracking }, actor, ip);
}

export async function deliverList(db, tenantId, ref, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireRow(db, tenant, ref, "update");
  const changed = await runAsync(db, "UPDATE mes_dispatch_lists SET status = 'DELIVERED', delivered_at = ?, updated_at = ? WHERE id = ? AND status = 'DISPATCHED'", [nowIso(), nowIso(), row.id]);
  if (!changed.changes) throw dispatchConflict(`Only a dispatched list can be marked delivered; ${row.number} is ${row.status.toLowerCase()}`, { status: row.status });
  if (row.project_id != null && (await deliveredInFull(db, tenant, row.project_id))) await advanceProject(db, tenant, row.project_id, "DELIVERED", actor);
  return touch(db, tenant, row, "deliver", {}, actor, ip);
}

export async function cancelList(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireRow(db, tenant, ref, "update");
  const reason = v.text(body.reason, { max: 500, label: "reason", required: true, fail: bad });
  const changed = await runAsync(db, "UPDATE mes_dispatch_lists SET status = 'CANCELLED', cancel_reason = ?, updated_at = ? WHERE id = ? AND status IN ('DRAFT', 'READY')", [reason, nowIso(), row.id]);
  if (!changed.changes) throw dispatchConflict(`A ${row.status.toLowerCase()} dispatch list cannot be cancelled; goods that have gone out are returned by a service or quality process`, { status: row.status });
  return touch(db, tenant, row, "cancel", { reason }, actor, ip);
}

// What a work order made and where it stands: made, on an open list, gone out, still free. Serials are listed one by one, lots with quantities.
export async function workOrderGoods(db, tenantId, ref) {
  const tenant = Number(tenantId);
  const wo = await getWorkOrderRow(db, tenant, ref);
  if (!wo) throw dispatchNotFound("Work order", ref);
  await guardRecord(db, { tenantId: tenant, resource: R.workOrders, action: "read", objectType: OBJECT_TYPES.workOrder, row: wo });
  const serials = await queryAllAsync(
    db,
    `SELECT s.id, s.serial_number, s.status, i.item_number, i.name AS item_name,
       (SELECT d.number FROM mes_dispatch_lines l JOIN mes_dispatch_lists d ON d.id = l.dispatch_list_id WHERE l.serial_id = s.id AND d.status IN ('DRAFT','READY','DISPATCHED','DELIVERED') LIMIT 1) AS list_number,
       (SELECT d.status FROM mes_dispatch_lines l JOIN mes_dispatch_lists d ON d.id = l.dispatch_list_id WHERE l.serial_id = s.id AND d.status IN ('DRAFT','READY','DISPATCHED','DELIVERED') LIMIT 1) AS list_status
     FROM mes_serials s JOIN pdm_items i ON i.id = s.item_id WHERE s.work_order_id = ? AND s.status = 'FINISHED' ORDER BY s.serial_number`,
    [wo.id]
  );
  const lots = await queryAllAsync(
    db,
    `SELECT t.id, t.lot_number, t.status, t.quantity_initial, t.quantity_remaining, t.uom, i.item_number, i.name AS item_name,
       COALESCE((SELECT SUM(l.quantity) FROM mes_dispatch_lines l JOIN mes_dispatch_lists d ON d.id = l.dispatch_list_id WHERE l.lot_id = t.id AND d.status IN ('DRAFT','READY')), 0) AS on_open,
       COALESCE((SELECT SUM(l.quantity) FROM mes_dispatch_lines l JOIN mes_dispatch_lists d ON d.id = l.dispatch_list_id WHERE l.lot_id = t.id AND d.status IN ('DISPATCHED','DELIVERED')), 0) AS gone
     FROM mes_lots t JOIN pdm_items i ON i.id = t.item_id WHERE t.work_order_id = ? AND t.source = 'PRODUCED' AND t.status IN ('AVAILABLE', 'CONSUMED') ORDER BY t.lot_number`,
    [wo.id]
  );
  const goneSerials = serials.filter((s) => ["DISPATCHED", "DELIVERED"].includes(s.list_status)).length;
  const openSerials = serials.filter((s) => OPEN.includes(s.list_status)).length;
  const lotMade = lots.reduce((a, l) => a + Number(l.quantity_initial), 0);
  const lotGone = lots.reduce((a, l) => a + Number(l.gone), 0);
  const lotOpen = lots.reduce((a, l) => a + Number(l.on_open), 0);
  const made = serials.length + lotMade;
  const gone = goneSerials + lotGone;
  const open = openSerials + lotOpen;
  const lists = await listLists(db, tenant, { workOrder: wo.id, pageSize: 200 });
  return {
    work_order: { id: Number(wo.id), number: wo.number, quantity: Number(wo.quantity), uom: wo.uom, status: wo.status, customer: wo.customer || null },
    totals: { ordered: Number(wo.quantity), made, on_open_lists: open, dispatched: gone, free: Math.max(0, made - open - gone), still_to_make: Math.max(0, Number(wo.quantity) - made) },
    serials: serials.map((s) => ({ id: Number(s.id), serial_number: s.serial_number, item_number: s.item_number, item_name: s.item_name, state: s.list_number ? (OPEN.includes(s.list_status) ? "ON_LIST" : "DISPATCHED") : "FREE", dispatch_list: s.list_number ?? null })),
    lots: lots.map((l) => ({ id: Number(l.id), lot_number: l.lot_number, item_number: l.item_number, item_name: l.item_name, uom: l.uom, made: Number(l.quantity_initial), on_open_lists: Number(l.on_open), dispatched: Number(l.gone), free: Math.max(0, Number(l.quantity_remaining) - Number(l.on_open)) })),
    dispatch_lists: lists.items,
    source_module: SOURCE_MODULE,
  };
}
