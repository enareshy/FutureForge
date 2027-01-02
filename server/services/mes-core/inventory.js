// Inventory (docs/MES_EXECUTION_PROPOSAL.md, step E4a): where material is held, a ledger of every movement, requests for material
// that a stores manager approves and fulfils, returns, and the check that material has reached the work order before it starts.
//
//   locations  a place that holds stock (stores, a line-side rack), optionally at a factory node. A protected record owned by a department.
//   ledger     every receipt, issue, return and adjustment is a signed row; on hand is the sum, per item, lot or serial, and location. Rows are
//              never edited. An issue or adjustment cannot take a location below zero (the location row is locked, so two issues cannot both win).
//   requests   a work order's request for material: SUBMITTED, then APPROVED (or REJECTED), then FULFILLED once every line is issued; the
//              requester can cancel until something has been issued. Issuing needs the stock, an available lot and, for an expired lot, the
//              expiry-override permission with a reason.
//   returns    material issued to a work order and not consumed goes back to a location; it cannot exceed what is outstanding.
//   readiness  an item marked `stock_controlled` must have been issued to the work order (net of returns) before an operation that uses it can
//              start; other items are not checked, so nothing changes for a customer that does not use stock control.
//
// Issuing moves stock out of a location to the work order; it does not change a lot's quantity_remaining, which counts what is not yet consumed.
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { writeAuditAsync } from "../audit.js";
import { defaultOwnerOrg, guardCreate, guardRecord, listFilter } from "../access-control/engine.js";
import { EVENT_CODES, MES_CORE_RESOURCES as R, OBJECT_TYPES, SOURCE_MODULE } from "./constants.js";
import { inventoryConflict, inventoryNotFound, invalidInventory } from "./errors.js";
import { publishMesEvent } from "./events.js";
import { worldPersonaIds } from "./progress.ts";
import { mayOverrideExpiry } from "./genealogy.js";
import { findSerialByNumber } from "./identities.js";
import { requireItem, trackingModeOf } from "./tracking.js";
import { getWorkOrderRow } from "./work-orders.js";
import * as v from "./validation.js";

const bad = (message, details) => invalidInventory(message, details);
const isId = (ref) => /^[0-9]+$/.test(String(ref ?? "").trim());
const EPSILON = 1e-9;
const today = () => new Date().toISOString().slice(0, 10);
const OPEN_REQUEST = ["SUBMITTED", "APPROVED"];

const quantityOf = (value, label = "quantity") => {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw bad(`${label} must be a number above 0`);
  return n;
};

// ── Locations ─────────────────────────────────────────────────────────────────

const publicLocation = (r) => ({
  id: Number(r.id),
  code: r.code,
  name: r.name,
  node_id: r.node_id == null ? null : Number(r.node_id),
  status: r.status,
  organization_id: r.organization_id == null ? null : Number(r.organization_id),
  created_at: r.created_at,
  source_module: SOURCE_MODULE,
});

export async function requireLocation(db, tenantId, ref, action = "read") {
  const key = String(ref ?? "").trim();
  const row = isId(key)
    ? await queryOneAsync(db, "SELECT * FROM mes_stock_locations WHERE id = ? AND tenant_id = ?", [Number(key), Number(tenantId)])
    : await queryOneAsync(db, "SELECT * FROM mes_stock_locations WHERE code = ? AND tenant_id = ?", [key.toUpperCase(), Number(tenantId)]);
  if (!row) throw inventoryNotFound("Stock location", ref);
  await guardRecord(db, { tenantId, resource: R.inventory, action, objectType: OBJECT_TYPES.stockLocation, row });
  return row;
}

async function nodeIdOf(db, tenantId, ref) {
  if (ref === undefined || ref === null || ref === "") return null;
  const node = isId(ref)
    ? await queryOneAsync(db, "SELECT id FROM mes_factory_nodes WHERE id = ? AND tenant_id = ?", [Number(ref), Number(tenantId)])
    : await queryOneAsync(db, "SELECT id FROM mes_factory_nodes WHERE code = ? AND tenant_id = ?", [String(ref).trim().toUpperCase(), Number(tenantId)]);
  if (!node) throw bad("node_id is not a factory node of this customer");
  return Number(node.id);
}

export async function createLocation(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const code = v.code(body.code, { fail: bad });
  const name = v.text(body.name, { max: 200, label: "name", required: true, fail: bad });
  const owner = body.organization_id != null && body.organization_id !== "" ? Number(body.organization_id) : defaultOwnerOrg(null);
  if (owner != null && !(await queryOneAsync(db, "SELECT id FROM organizations WHERE id = ? AND (id = ? OR tenant_id = ?)", [owner, tenant, tenant]))) throw bad("organization_id is not an organization of this customer");
  await guardCreate(db, { tenantId: tenant, resource: R.inventory, ownerOrg: owner });
  const nodeId = await nodeIdOf(db, tenant, body.node_id);
  if (await queryOneAsync(db, "SELECT id FROM mes_stock_locations WHERE tenant_id = ? AND code = ?", [tenant, code])) throw inventoryConflict(`A stock location ${code} already exists`, { code });
  const ts = nowIso();
  const result = await runAsync(db, "INSERT INTO mes_stock_locations (tenant_id, organization_id, code, name, node_id, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [tenant, owner, code, name, nodeId, actor?.id ?? null, ts, ts]);
  const row = await queryOneAsync(db, "SELECT * FROM mes_stock_locations WHERE id = ?", [Number(result.lastInsertId)]);
  await writeAuditAsync(db, { actor, action: "mes.stock_location.create", resourceType: OBJECT_TYPES.stockLocation, resourceId: row.id, ip, details: { code, node_id: nodeId } });
  return publicLocation(row);
}

export async function updateLocation(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const row = await requireLocation(db, tenantId, ref, "update");
  const name = v.text(body.name !== undefined ? body.name : row.name, { max: 200, label: "name", required: true, fail: bad });
  const status = body.status === undefined ? row.status : v.oneOf(body.status, ["ACTIVE", "INACTIVE"], { label: "status", fail: bad });
  const nodeId = body.node_id === undefined ? row.node_id : await nodeIdOf(db, tenantId, body.node_id);
  await runAsync(db, "UPDATE mes_stock_locations SET name = ?, status = ?, node_id = ?, updated_at = ? WHERE id = ?", [name, status, nodeId, nowIso(), row.id]);
  await writeAuditAsync(db, { actor, action: "mes.stock_location.update", resourceType: OBJECT_TYPES.stockLocation, resourceId: row.id, ip, details: { code: row.code, status } });
  return publicLocation(await queryOneAsync(db, "SELECT * FROM mes_stock_locations WHERE id = ?", [row.id]));
}

export async function getLocation(db, tenantId, ref) {
  return publicLocation(await requireLocation(db, tenantId, ref));
}

export async function listLocations(db, tenantId, { status, q, page, pageSize } = {}) {
  const clauses = ["tenant_id = ?"];
  const params = [Number(tenantId)];
  if (status) {
    clauses.push("status = ?");
    params.push(v.oneOf(status, ["ACTIVE", "INACTIVE"], { label: "status", fail: bad }));
  }
  if (q) {
    clauses.push("(code ILIKE ? OR name ILIKE ?)");
    params.push(`%${String(q).trim()}%`, `%${String(q).trim()}%`);
  }
  const access = await listFilter(db, { tenantId, resource: R.inventory, objectType: OBJECT_TYPES.stockLocation });
  if (access) {
    clauses.push(access.sql);
    params.push(...access.params);
  }
  const { limit, offset } = v.pageOf({ page, pageSize });
  const where = `WHERE ${clauses.join(" AND ")}`;
  const total = Number((await queryOneAsync(db, `SELECT COUNT(*) AS c FROM mes_stock_locations ${where}`, params))?.c || 0);
  const rows = await queryAllAsync(db, `SELECT * FROM mes_stock_locations ${where} ORDER BY code LIMIT ? OFFSET ?`, [...params, limit, offset]);
  return { items: rows.map(publicLocation), total, page: Math.floor(offset / limit) + 1, page_size: limit, source_module: SOURCE_MODULE };
}

// ── The ledger ────────────────────────────────────────────────────────────────

const publicMovement = (r) => ({
  id: Number(r.id),
  kind: r.kind,
  item_number: r.item_number,
  lot_number: r.lot_number ?? null,
  serial_number: r.serial_number ?? null,
  location: r.location_code,
  quantity: Number(r.quantity),
  uom: r.uom,
  work_order: r.wo_number ?? null,
  request: r.request_number ?? null,
  reason: r.reason || null,
  expiry_override_reason: r.expiry_override_reason || null,
  created_by: r.created_by == null ? null : Number(r.created_by),
  created_at: r.created_at,
  source_module: SOURCE_MODULE,
});

const SELECT_MOVEMENT = `SELECT m.*, i.item_number, l.lot_number, s.serial_number, loc.code AS location_code, w.number AS wo_number, q.number AS request_number
  FROM mes_stock_movements m JOIN pdm_items i ON i.id = m.item_id JOIN mes_stock_locations loc ON loc.id = m.location_id
  LEFT JOIN mes_lots l ON l.id = m.lot_id LEFT JOIN mes_serials s ON s.id = m.serial_id
  LEFT JOIN mes_work_orders w ON w.id = m.work_order_id LEFT JOIN mes_material_requests q ON q.id = m.request_id`;

// What the item is identified by in the ledger: its lot or serial (by number), or neither.
async function identityOf(db, tenantId, item, body, { forReceipt = false } = {}) {
  const { mode } = await trackingModeOf(db, tenantId, item.id);
  if (mode === "LOT") {
    if (body.serial_number) throw bad(`Item ${item.item_number} is tracked by lot, not by serial number`);
    if (!body.lot_number) throw bad(`Item ${item.item_number} is tracked by lot: give lot_number`);
    const lot = await queryOneAsync(db, "SELECT * FROM mes_lots WHERE tenant_id = ? AND item_id = ? AND lot_number = ?", [Number(tenantId), item.id, String(body.lot_number).trim().toUpperCase()]);
    if (!lot) throw inventoryNotFound("Lot", body.lot_number);
    await guardRecord(db, { tenantId, resource: R.identities, action: "read", objectType: OBJECT_TYPES.lot, row: lot });
    if (["SCRAPPED", "CONSUMED"].includes(lot.status) && forReceipt) throw inventoryConflict(`Lot ${lot.lot_number} is ${lot.status.toLowerCase()}`, { status: lot.status });
    return { mode, lot, serial: null };
  }
  if (mode === "SERIAL") {
    if (body.lot_number) throw bad(`Item ${item.item_number} is tracked by serial number, not by lot`);
    if (!body.serial_number) throw bad(`Item ${item.item_number} is tracked by serial number: give serial_number`);
    const serial = await findSerialByNumber(db, tenantId, item.id, body.serial_number);
    if (!serial) throw inventoryNotFound("Serial", body.serial_number);
    await guardRecord(db, { tenantId, resource: R.identities, action: "read", objectType: OBJECT_TYPES.serial, row: serial });
    if (["SCRAPPED", "CONSUMED"].includes(serial.status) && forReceipt) throw inventoryConflict(`Serial ${serial.serial_number} is ${serial.status.toLowerCase()}`, { status: serial.status });
    return { mode, lot: null, serial };
  }
  if (body.lot_number || body.serial_number) throw bad(`Item ${item.item_number} is not tracked by lot or serial number`);
  return { mode, lot: null, serial: null };
}

async function onHand(db, tenantId, { itemId, lotId = null, serialId = null, locationId }) {
  const row = await queryOneAsync(
    db,
    `SELECT COALESCE(SUM(quantity), 0) AS q FROM mes_stock_movements WHERE tenant_id = ? AND item_id = ? AND location_id = ?
     ${lotId == null ? "AND lot_id IS NULL" : "AND lot_id = ?"} ${serialId == null ? "AND serial_id IS NULL" : "AND serial_id = ?"}`,
    [Number(tenantId), itemId, locationId, ...(lotId == null ? [] : [lotId]), ...(serialId == null ? [] : [serialId])]
  );
  return Number(row.q);
}

async function lockLocation(db, id) {
  await queryAllAsync(db, "SELECT id FROM mes_stock_locations WHERE id = ? FOR UPDATE", [id]);
}

async function addMovement(db, tenantId, m, actor) {
  const result = await runAsync(
    db,
    `INSERT INTO mes_stock_movements (tenant_id, organization_id, item_id, lot_id, serial_id, location_id, kind, quantity, uom, work_order_id, request_id, reason, expiry_override_reason, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [Number(tenantId), m.organization_id ?? null, m.item_id, m.lot_id ?? null, m.serial_id ?? null, m.location_id, m.kind, m.quantity, m.uom ?? "EA", m.work_order_id ?? null, m.request_id ?? null, m.reason ?? "", m.expiry_override_reason ?? "", actor?.id ?? null, nowIso()]
  );
  return Number(result.lastInsertId);
}

async function movementOut(db, id) {
  return publicMovement(await queryOneAsync(db, `${SELECT_MOVEMENT} WHERE m.id = ?`, [id]));
}

/** Put material into a location (a delivery, or a produced lot moved to stores). A lot or serial cannot be placed more than it exists. */
export async function receiveStock(db, tenantId, body = {}, actor = null, ip = null, { itemFromRecord = false } = {}) {
  const tenant = Number(tenantId);
  const item = await requireItem(db, tenant, body.item, { fromRecord: itemFromRecord });
  const location = await requireLocation(db, tenant, body.location, "update");
  if (location.status !== "ACTIVE") throw bad(`Location ${location.code} is inactive`);
  const quantity = quantityOf(body.quantity);
  const id = await transactionAsync(db, async () => {
    await lockLocation(db, location.id);
    const { mode, lot, serial } = await identityOf(db, tenant, item, body, { forReceipt: true });
    if (mode === "SERIAL" && quantity !== 1) throw bad("A serial number is one unit: quantity must be 1");
    if (lot || serial) {
      const placed = await queryOneAsync(db, `SELECT COALESCE(SUM(quantity), 0) AS q FROM mes_stock_movements WHERE kind = 'RECEIPT' AND ${lot ? "lot_id" : "serial_id"} = ?`, [lot ? lot.id : serial.id]);
      const cap = lot ? Number(lot.quantity_initial) : 1;
      if (Number(placed.q) + quantity > cap + EPSILON) throw inventoryConflict(`${lot ? `Lot ${lot.lot_number}` : `Serial ${serial.serial_number}`} has ${cap - Number(placed.q)} not yet placed in stock, ${quantity} offered`, { not_placed: cap - Number(placed.q) });
    }
    return addMovement(db, tenant, { organization_id: location.organization_id, item_id: item.id, lot_id: lot?.id, serial_id: serial?.id, location_id: location.id, kind: "RECEIPT", quantity, uom: lot?.uom ?? "EA", reason: v.text(body.reason, { max: 300, label: "reason", fail: bad }) }, actor);
  });
  const out = await movementOut(db, id);
  await writeAuditAsync(db, { actor, action: "mes.stock.receive", resourceType: OBJECT_TYPES.stockLocation, resourceId: location.id, ip, details: { item: out.item_number, lot: out.lot_number, serial: out.serial_number, quantity, location: location.code } });
  await publishMesEvent(db, { eventType: EVENT_CODES.STOCK_MOVED, objectType: OBJECT_TYPES.stockLocation, objectId: location.id, tenantId: tenant, organizationId: location.organization_id, payload: { kind: "RECEIPT", item: out.item_number, quantity, location: location.code, event: "stock.moved", persona_ids: await worldPersonaIds(db, tenant).catch(() => []) } }, actor);
  return out;
}

/** A correction (a count, a loss): signed, with a reason, and never below zero. */
export async function adjustStock(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const item = await requireItem(db, tenant, body.item);
  const location = await requireLocation(db, tenant, body.location, "update");
  const delta = Number(body.quantity);
  if (!Number.isFinite(delta) || delta === 0) throw bad("quantity must be a number other than 0 (negative takes stock out)");
  const reason = v.text(body.reason, { max: 300, label: "reason", fail: bad });
  if (reason.length < 3) throw bad("An adjustment needs a reason");
  const id = await transactionAsync(db, async () => {
    await lockLocation(db, location.id);
    const { lot, serial } = await identityOf(db, tenant, item, body);
    const have = await onHand(db, tenant, { itemId: item.id, lotId: lot?.id, serialId: serial?.id, locationId: location.id });
    if (have + delta < -EPSILON) throw inventoryConflict(`Only ${have} on hand at ${location.code}`, { on_hand: have });
    return addMovement(db, tenant, { organization_id: location.organization_id, item_id: item.id, lot_id: lot?.id, serial_id: serial?.id, location_id: location.id, kind: "ADJUST", quantity: delta, uom: lot?.uom ?? "EA", reason }, actor);
  });
  const out = await movementOut(db, id);
  await writeAuditAsync(db, { actor, action: "mes.stock.adjust", resourceType: OBJECT_TYPES.stockLocation, resourceId: location.id, ip, details: { item: out.item_number, lot: out.lot_number, serial: out.serial_number, quantity: delta, location: location.code, reason } });
  await publishMesEvent(db, { eventType: EVENT_CODES.STOCK_MOVED, objectType: OBJECT_TYPES.stockLocation, objectId: location.id, tenantId: tenant, organizationId: location.organization_id, payload: { kind: "ADJUST", item: out.item_number, quantity: delta, location: location.code } }, actor);
  return out;
}

async function visibleLocationFilter(db, tenantId) {
  return listFilter(db, { tenantId, resource: R.inventory, objectType: OBJECT_TYPES.stockLocation, orgColumn: "loc.organization_id", idColumn: "loc.id" });
}

/** On hand now: per item, lot or serial, and location (rows that sum to zero are left out). */
export async function listStock(db, tenantId, { item, location, lot, q, page, pageSize } = {}) {
  const clauses = ["m.tenant_id = ?"];
  const params = [Number(tenantId)];
  if (item) {
    clauses.push("lower(i.item_number) = lower(?)");
    params.push(String(item).trim());
  }
  if (location) {
    clauses.push("loc.code = ?");
    params.push(String(location).trim().toUpperCase());
  }
  if (lot) {
    clauses.push("l.lot_number = ?");
    params.push(String(lot).trim().toUpperCase());
  }
  if (q) {
    clauses.push("(i.item_number ILIKE ? OR l.lot_number ILIKE ? OR s.serial_number ILIKE ?)");
    params.push(`%${String(q).trim()}%`, `%${String(q).trim()}%`, `%${String(q).trim()}%`);
  }
  const access = await visibleLocationFilter(db, tenantId);
  if (access) {
    clauses.push(access.sql);
    params.push(...access.params);
  }
  const { limit, offset } = v.pageOf({ page, pageSize });
  const grouped = `FROM mes_stock_movements m JOIN pdm_items i ON i.id = m.item_id JOIN mes_stock_locations loc ON loc.id = m.location_id
    LEFT JOIN mes_lots l ON l.id = m.lot_id LEFT JOIN mes_serials s ON s.id = m.serial_id WHERE ${clauses.join(" AND ")}
    GROUP BY i.item_number, l.lot_number, l.expires_on, l.status, s.serial_number, loc.code, m.uom HAVING ABS(SUM(m.quantity)) > 0.000000001`;
  const total = Number((await queryOneAsync(db, `SELECT COUNT(*) AS c FROM (SELECT 1 ${grouped}) t`, params))?.c || 0);
  const rows = await queryAllAsync(
    db,
    `SELECT i.item_number, l.lot_number, l.expires_on, l.status AS lot_status, s.serial_number, loc.code AS location, m.uom, SUM(m.quantity) AS quantity ${grouped} ORDER BY i.item_number, l.lot_number, s.serial_number, loc.code LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );
  return {
    items: rows.map((r) => ({ item_number: r.item_number, lot_number: r.lot_number ?? null, serial_number: r.serial_number ?? null, location: r.location, quantity: Number(r.quantity), uom: r.uom, expires_on: r.expires_on || null, expired: Boolean(r.expires_on) && r.expires_on < today(), lot_status: r.lot_status ?? null })),
    total,
    page: Math.floor(offset / limit) + 1,
    page_size: limit,
    source_module: SOURCE_MODULE,
  };
}

export async function listMovements(db, tenantId, { item, kind, workOrder, request, location, page, pageSize } = {}) {
  const clauses = ["m.tenant_id = ?"];
  const params = [Number(tenantId)];
  if (item) {
    clauses.push("lower(i.item_number) = lower(?)");
    params.push(String(item).trim());
  }
  if (kind) {
    clauses.push("m.kind = ?");
    params.push(v.oneOf(kind, ["RECEIPT", "ISSUE", "RETURN", "ADJUST"], { label: "kind", fail: bad }));
  }
  if (workOrder) {
    clauses.push("w.number = ?");
    params.push(String(workOrder).trim().toUpperCase());
  }
  if (request) {
    clauses.push("q.number = ?");
    params.push(String(request).trim().toUpperCase());
  }
  if (location) {
    clauses.push("loc.code = ?");
    params.push(String(location).trim().toUpperCase());
  }
  const access = await visibleLocationFilter(db, tenantId);
  if (access) {
    clauses.push(access.sql);
    params.push(...access.params);
  }
  const { limit, offset } = v.pageOf({ page, pageSize });
  const from = `FROM mes_stock_movements m JOIN pdm_items i ON i.id = m.item_id JOIN mes_stock_locations loc ON loc.id = m.location_id
    LEFT JOIN mes_lots l ON l.id = m.lot_id LEFT JOIN mes_serials s ON s.id = m.serial_id
    LEFT JOIN mes_work_orders w ON w.id = m.work_order_id LEFT JOIN mes_material_requests q ON q.id = m.request_id WHERE ${clauses.join(" AND ")}`;
  const total = Number((await queryOneAsync(db, `SELECT COUNT(*) AS c ${from}`, params))?.c || 0);
  const rows = await queryAllAsync(db, `SELECT m.*, i.item_number, l.lot_number, s.serial_number, loc.code AS location_code, w.number AS wo_number, q.number AS request_number ${from} ORDER BY m.id DESC LIMIT ? OFFSET ?`, [...params, limit, offset]);
  return { items: rows.map(publicMovement), total, page: Math.floor(offset / limit) + 1, page_size: limit, source_module: SOURCE_MODULE };
}

// What a work order holds of an item: issued, less returned (the ledger), and what it has consumed.
async function heldBy(db, tenantId, workOrderId, itemId) {
  const net = await queryOneAsync(db, "SELECT COALESCE(-SUM(quantity), 0) AS q FROM mes_stock_movements WHERE tenant_id = ? AND work_order_id = ? AND item_id = ? AND kind IN ('ISSUE', 'RETURN')", [Number(tenantId), workOrderId, itemId]);
  const used = await consumedBy(db, workOrderId, itemId);
  return { net_issued: Number(net.q), consumed: used, outstanding: Number(net.q) - used };
}
async function consumedBy(db, workOrderId, itemId) {
  const r = await queryOneAsync(db, "SELECT COALESCE(SUM(quantity), 0) AS q FROM mes_consumptions WHERE work_order_id = ? AND item_id = ?", [workOrderId, itemId]);
  return Number(r.q);
}

// ── Material requests ─────────────────────────────────────────────────────────

const publicRequest = (r, lines = []) => ({
  id: Number(r.id),
  number: r.number,
  work_order: r.wo_number,
  purpose: r.purpose,
  status: r.status,
  requested_by: r.requested_by == null ? null : Number(r.requested_by),
  decided_by: r.decided_by == null ? null : Number(r.decided_by),
  decided_at: r.decided_at || null,
  decision_note: r.decision_note || null,
  organization_id: r.organization_id == null ? null : Number(r.organization_id),
  lines,
  created_at: r.created_at,
  source_module: SOURCE_MODULE,
});

const publicLine = (l) => ({ id: Number(l.id), item_number: l.item_number, quantity_requested: Number(l.quantity_requested), quantity_issued: Number(l.quantity_issued), pending: Math.max(0, Number(l.quantity_requested) - Number(l.quantity_issued)), uom: l.uom });

async function linesOf(db, requestId) {
  const rows = await queryAllAsync(db, "SELECT l.*, i.item_number FROM mes_material_request_lines l JOIN pdm_items i ON i.id = l.item_id WHERE l.request_id = ? ORDER BY l.id", [requestId]);
  return rows.map(publicLine);
}

async function requireRequestRow(db, tenantId, ref, action = "read") {
  const key = String(ref ?? "").trim();
  const row = isId(key)
    ? await queryOneAsync(db, "SELECT * FROM mes_material_requests WHERE id = ? AND tenant_id = ?", [Number(key), Number(tenantId)])
    : await queryOneAsync(db, "SELECT * FROM mes_material_requests WHERE number = ? AND tenant_id = ?", [key.toUpperCase(), Number(tenantId)]);
  if (!row) throw inventoryNotFound("Material request", ref);
  await guardRecord(db, { tenantId, resource: R.materialRequests, action, objectType: OBJECT_TYPES.materialRequest, row });
  return row;
}

async function requestOut(db, id) {
  const r = await queryOneAsync(db, "SELECT q.*, w.number AS wo_number FROM mes_material_requests q JOIN mes_work_orders w ON w.id = q.work_order_id WHERE q.id = ?", [id]);
  return publicRequest(r, await linesOf(db, id));
}

export async function createRequest(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  if (!actor?.id) throw bad("A user must be signed in to request material");
  const wo = await getWorkOrderRow(db, tenant, body.work_order);
  if (!wo) throw inventoryNotFound("Work order", body.work_order);
  await guardRecord(db, { tenantId: tenant, resource: R.workOrders, action: "read", objectType: OBJECT_TYPES.workOrder, row: wo });
  if (["COMPLETED", "CANCELLED"].includes(wo.status)) throw inventoryConflict(`Work order ${wo.number} is ${wo.status.toLowerCase()}`, { status: wo.status });
  if (!Array.isArray(body.lines) || !body.lines.length) throw bad("lines is required: [{ item, quantity }]");
  const lines = [];
  const seen = new Set();
  for (const l of body.lines) {
    const item = await requireItem(db, tenant, l.item);
    if (seen.has(Number(item.id))) throw bad(`Item ${item.item_number} is on the request twice`);
    seen.add(Number(item.id));
    lines.push({ item, quantity: quantityOf(l.quantity, `quantity of ${item.item_number}`) });
  }
  const purpose = v.text(body.purpose, { max: 300, label: "purpose", fail: bad });
  await guardCreate(db, { tenantId: tenant, resource: R.materialRequests, ownerOrg: wo.organization_id });
  const ts = nowIso();
  let id = null;
  for (let attempt = 0; attempt < 6 && id == null; attempt += 1) {
    try {
      id = await transactionAsync(db, async () => {
        const max = await queryOneAsync(db, "SELECT COALESCE(MAX(seq), 0) AS m FROM mes_material_requests WHERE tenant_id = ?", [tenant]);
        const seq = Number(max.m) + 1;
        const created = await runAsync(db, "INSERT INTO mes_material_requests (tenant_id, organization_id, seq, number, work_order_id, purpose, status, requested_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'SUBMITTED', ?, ?, ?)", [tenant, wo.organization_id, seq, `MR-${String(seq).padStart(6, "0")}`, wo.id, purpose, actor.id, ts, ts]);
        const requestId = Number(created.lastInsertId);
        for (const l of lines) await runAsync(db, "INSERT INTO mes_material_request_lines (tenant_id, request_id, item_id, quantity_requested) VALUES (?, ?, ?, ?)", [tenant, requestId, l.item.id, l.quantity]);
        return requestId;
      });
    } catch (error) {
      if (!v.isUniqueViolation(error)) throw error;
    }
  }
  if (id == null) throw inventoryConflict("Could not allocate a request number; try again");
  const out = await requestOut(db, id);
  await writeAuditAsync(db, { actor, action: "mes.material_request.create", resourceType: OBJECT_TYPES.materialRequest, resourceId: id, ip, details: { number: out.number, work_order: wo.number, lines: out.lines.length } });
  await publishMesEvent(db, { eventType: EVENT_CODES.MATERIAL_REQUESTED, objectType: OBJECT_TYPES.materialRequest, objectId: id, tenantId: tenant, organizationId: wo.organization_id, payload: { number: out.number, work_order: wo.number } }, actor);
  return out;
}

export async function getRequest(db, tenantId, ref) {
  const row = await requireRequestRow(db, tenantId, ref);
  return requestOut(db, row.id);
}

export async function listRequests(db, tenantId, { status, workOrder, q, page, pageSize } = {}) {
  const clauses = ["q.tenant_id = ?"];
  const params = [Number(tenantId)];
  if (status) {
    clauses.push("q.status = ?");
    params.push(v.oneOf(status, ["SUBMITTED", "APPROVED", "FULFILLED", "REJECTED", "CANCELLED"], { label: "status", fail: bad }));
  }
  if (workOrder) {
    clauses.push("w.number = ?");
    params.push(String(workOrder).trim().toUpperCase());
  }
  if (q) {
    clauses.push("(q.number ILIKE ? OR q.purpose ILIKE ?)");
    params.push(`%${String(q).trim()}%`, `%${String(q).trim()}%`);
  }
  const access = await listFilter(db, { tenantId, resource: R.materialRequests, objectType: OBJECT_TYPES.materialRequest, orgColumn: "q.organization_id", idColumn: "q.id" });
  if (access) {
    clauses.push(access.sql);
    params.push(...access.params);
  }
  const { limit, offset } = v.pageOf({ page, pageSize });
  const from = `FROM mes_material_requests q JOIN mes_work_orders w ON w.id = q.work_order_id WHERE ${clauses.join(" AND ")}`;
  const total = Number((await queryOneAsync(db, `SELECT COUNT(*) AS c ${from}`, params))?.c || 0);
  const rows = await queryAllAsync(db, `SELECT q.*, w.number AS wo_number ${from} ORDER BY q.id DESC LIMIT ? OFFSET ?`, [...params, limit, offset]);
  const items = [];
  for (const r of rows) items.push(publicRequest(r, await linesOf(db, r.id)));
  return { items, total, page: Math.floor(offset / limit) + 1, page_size: limit, source_module: SOURCE_MODULE };
}

async function decide(db, tenantId, ref, to, body, actor, ip, { from, label }) {
  const row = await requireRequestRow(db, tenantId, ref, "update");
  if (!from.includes(row.status)) throw inventoryConflict(`A ${row.status.toLowerCase()} request cannot be ${label}`, { status: row.status });
  const note = v.text(body.note, { max: 500, label: "note", fail: bad });
  if (to === "REJECTED" && note.length < 3) throw bad("Rejecting a request needs a note");
  if (to === "CANCELLED") {
    const issued = await queryOneAsync(db, "SELECT COALESCE(SUM(quantity_issued), 0) AS q FROM mes_material_request_lines WHERE request_id = ?", [row.id]);
    if (Number(issued.q) > 0) throw inventoryConflict("Material has been issued against this request; return it instead", { issued: Number(issued.q) });
  }
  const ts = nowIso();
  await runAsync(db, "UPDATE mes_material_requests SET status = ?, decided_by = ?, decided_at = ?, decision_note = ?, updated_at = ? WHERE id = ?", [to, actor?.id ?? null, ts, note, ts, row.id]);
  await writeAuditAsync(db, { actor, action: `mes.material_request.${label}`, resourceType: OBJECT_TYPES.materialRequest, resourceId: row.id, ip, details: { number: row.number, note } });
  await publishMesEvent(db, { eventType: EVENT_CODES.MATERIAL_REQUEST_DECIDED, objectType: OBJECT_TYPES.materialRequest, objectId: row.id, tenantId, organizationId: row.organization_id, payload: { number: row.number, status: to } }, actor);
  return requestOut(db, row.id);
}

export const approveRequest = (db, t, ref, body = {}, actor, ip) => decide(db, t, ref, "APPROVED", body, actor, ip, { from: ["SUBMITTED"], label: "approved" });
export const rejectRequest = (db, t, ref, body = {}, actor, ip) => decide(db, t, ref, "REJECTED", body, actor, ip, { from: ["SUBMITTED"], label: "rejected" });
export const cancelRequest = (db, t, ref, body = {}, actor, ip) => decide(db, t, ref, "CANCELLED", body, actor, ip, { from: OPEN_REQUEST, label: "cancelled" });

/** Issue stock against an approved request: `lines: [{ item, location, lot_number | serial_number, quantity }]`. All of it or none. */
export async function issueMaterial(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const request = await requireRequestRow(db, tenant, ref, "update");
  if (request.status !== "APPROVED") throw inventoryConflict(`Only an approved request can be issued against (this one is ${request.status.toLowerCase()})`, { status: request.status });
  if (!Array.isArray(body.lines) || !body.lines.length) throw bad("lines is required: [{ item, location, quantity, lot_number | serial_number }]");
  const wo = await queryOneAsync(db, "SELECT * FROM mes_work_orders WHERE id = ?", [request.work_order_id]);
  const made = [];
  await transactionAsync(db, async () => {
    for (const l of body.lines) {
      const item = await requireItem(db, tenant, l.item);
      const line = await queryOneAsync(db, "SELECT * FROM mes_material_request_lines WHERE request_id = ? AND item_id = ? FOR UPDATE", [request.id, item.id]);
      if (!line) throw bad(`Item ${item.item_number} is not on request ${request.number}`);
      const quantity = quantityOf(l.quantity, `quantity of ${item.item_number}`);
      const pending = Number(line.quantity_requested) - Number(line.quantity_issued);
      if (quantity > pending + EPSILON) throw inventoryConflict(`${quantity} of ${item.item_number} offered, ${pending} still to issue`, { pending });
      const location = await requireLocation(db, tenant, l.location, "update");
      await lockLocation(db, location.id);
      const { mode, lot, serial } = await identityOf(db, tenant, item, l);
      if (mode === "SERIAL" && quantity !== 1) throw bad("A serial number is one unit: quantity must be 1");
      let override = "";
      if (lot) {
        if (lot.status !== "AVAILABLE") throw inventoryConflict(`Lot ${lot.lot_number} is ${lot.status.toLowerCase()} and cannot be issued`, { status: lot.status });
        if (lot.expires_on && lot.expires_on < today()) {
          if (!(await mayOverrideExpiry(db, actor, tenant, wo.organization_id))) throw inventoryConflict(`Lot ${lot.lot_number} expired on ${lot.expires_on}`, { expires_on: lot.expires_on, hint: "a user with the expiry override permission can issue it, with a reason" });
          override = v.text(l.expiry_override_reason, { max: 500, label: "expiry_override_reason", fail: bad });
          if (override.length < 3) throw bad(`Lot ${lot.lot_number} expired on ${lot.expires_on}; issuing it needs expiry_override_reason`);
        }
      }
      if (serial && serial.status !== "FINISHED") throw inventoryConflict(`Serial ${serial.serial_number} is ${serial.status.toLowerCase().replace("_", " ")}; only a finished unit can be issued`, { status: serial.status });
      const have = await onHand(db, tenant, { itemId: item.id, lotId: lot?.id, serialId: serial?.id, locationId: location.id });
      if (have < quantity - EPSILON) throw inventoryConflict(`Only ${have} of ${item.item_number}${lot ? ` lot ${lot.lot_number}` : serial ? ` ${serial.serial_number}` : ""} on hand at ${location.code}`, { on_hand: have });
      made.push(await addMovement(db, tenant, { organization_id: location.organization_id, item_id: item.id, lot_id: lot?.id, serial_id: serial?.id, location_id: location.id, kind: "ISSUE", quantity: -quantity, uom: line.uom, work_order_id: wo.id, request_id: request.id, expiry_override_reason: override }, actor));
      await runAsync(db, "UPDATE mes_material_request_lines SET quantity_issued = quantity_issued + ? WHERE id = ?", [quantity, line.id]);
    }
    const open = await queryOneAsync(db, "SELECT COUNT(*) AS c FROM mes_material_request_lines WHERE request_id = ? AND quantity_issued < quantity_requested - 0.000000001", [request.id]);
    await runAsync(db, "UPDATE mes_material_requests SET status = ?, updated_at = ? WHERE id = ?", [Number(open.c) === 0 ? "FULFILLED" : "APPROVED", nowIso(), request.id]);
  });
  const out = await requestOut(db, request.id);
  await writeAuditAsync(db, { actor, action: "mes.material.issue", resourceType: OBJECT_TYPES.materialRequest, resourceId: request.id, ip, details: { number: request.number, work_order: wo.number, movements: made.length, status: out.status } });
  await publishMesEvent(db, { eventType: EVENT_CODES.MATERIAL_ISSUED, objectType: OBJECT_TYPES.materialRequest, objectId: request.id, tenantId: tenant, organizationId: request.organization_id, payload: { event: "stock.moved", persona_ids: await worldPersonaIds(db, tenant).catch(() => []), number: request.number, work_order: wo.number, status: out.status } }, actor);
  return { request: out, movements: await Promise.all(made.map((id) => movementOut(db, id))) };
}

/** Material issued to a work order and not used goes back to a location. It cannot exceed what is outstanding. */
export async function returnMaterial(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const wo = await getWorkOrderRow(db, tenant, body.work_order);
  if (!wo) throw inventoryNotFound("Work order", body.work_order);
  await guardRecord(db, { tenantId: tenant, resource: R.workOrders, action: "read", objectType: OBJECT_TYPES.workOrder, row: wo });
  const item = await requireItem(db, tenant, body.item);
  const location = await requireLocation(db, tenant, body.location, "update");
  if (location.status !== "ACTIVE") throw bad(`Location ${location.code} is inactive`);
  const quantity = quantityOf(body.quantity);
  const reason = v.text(body.reason, { max: 300, label: "reason", fail: bad });
  if (reason.length < 3) throw bad("A return needs a reason (excess, defective, ...)");
  const id = await transactionAsync(db, async () => {
    await lockLocation(db, location.id);
    const { mode, lot, serial } = await identityOf(db, tenant, item, body);
    if (mode === "SERIAL" && quantity !== 1) throw bad("A serial number is one unit: quantity must be 1");
    if (lot && ["SCRAPPED", "CONSUMED"].includes(lot.status)) throw inventoryConflict(`Lot ${lot.lot_number} is ${lot.status.toLowerCase()} and cannot be returned`, { status: lot.status });
    if (serial && serial.status === "SCRAPPED") throw inventoryConflict(`Serial ${serial.serial_number} is scrapped and cannot be returned`, { status: serial.status });
    const held = await heldBy(db, tenant, wo.id, item.id);
    if (quantity > held.outstanding + EPSILON) throw inventoryConflict(`${wo.number} holds ${held.outstanding} of ${item.item_number} (issued ${held.net_issued}, used ${held.consumed}); ${quantity} offered`, { outstanding: held.outstanding });
    return addMovement(db, tenant, { organization_id: location.organization_id, item_id: item.id, lot_id: lot?.id, serial_id: serial?.id, location_id: location.id, kind: "RETURN", quantity, uom: lot?.uom ?? "EA", work_order_id: wo.id, reason }, actor);
  });
  const out = await movementOut(db, id);
  await writeAuditAsync(db, { actor, action: "mes.material.return", resourceType: OBJECT_TYPES.stockLocation, resourceId: location.id, ip, details: { work_order: wo.number, item: out.item_number, lot: out.lot_number, serial: out.serial_number, quantity, reason } });
  await publishMesEvent(db, { eventType: EVENT_CODES.MATERIAL_RETURNED, objectType: OBJECT_TYPES.stockLocation, objectId: location.id, tenantId: tenant, organizationId: location.organization_id, payload: { work_order: wo.number, item: out.item_number, quantity } }, actor);
  return out;
}

// ── Readiness and the inventory view ──────────────────────────────────────────

/**
 * Material for one work order operation: its consumed MBOM lines whose item is stock controlled must have been issued to the work order
 * (net of returns) in the quantity the order needs. Other items are not checked. `not_checked` when there is nothing to check.
 */
export async function materialReadiness(db, tenantId, workOrder, op) {
  const lines = await queryAllAsync(
    db,
    `SELECT l.child_object_id, l.quantity, l.uom, i.id AS item_id
     FROM mes_operation_materials m JOIN bom_lines l ON l.id = m.bom_line_id
     JOIN pdm_items i ON i.tenant_id = l.tenant_id AND lower(i.item_number) = lower(l.child_object_id)
     JOIN mes_item_tracking t ON t.item_id = i.id AND t.stock_controlled = true
     WHERE m.operation_id = ?`,
    [op.plan_operation_id]
  );
  if (!lines.length) return { status: "not_checked", note: "No stock-controlled material is consumed by this operation.", lines: [] };
  const checked = [];
  for (const l of lines) {
    const required = Number(l.quantity) * Number(workOrder.quantity);
    const net = await queryOneAsync(db, "SELECT COALESCE(-SUM(quantity), 0) AS q FROM mes_stock_movements WHERE tenant_id = ? AND work_order_id = ? AND item_id = ? AND kind IN ('ISSUE', 'RETURN')", [Number(tenantId), workOrder.id, l.item_id]);
    checked.push({ item: l.child_object_id, required, issued: Number(net.q), uom: l.uom, ok: Number(net.q) >= required - EPSILON });
  }
  return { status: checked.every((c) => c.ok) ? "ready" : "not_ready", lines: checked };
}

/**
 * Required against on hand, requested and issued for the lines of an MBOM (FR-020). For a work order the demand is that order's quantity; for
 * an MBOM revision it is the quantity of every open work order built from it.
 */
export async function inventoryView(db, tenantId, { workOrder, mbomRevisionId } = {}) {
  const tenant = Number(tenantId);
  let revisionId;
  let orders;
  if (workOrder) {
    const wo = await getWorkOrderRow(db, tenant, workOrder);
    if (!wo) throw inventoryNotFound("Work order", workOrder);
    await guardRecord(db, { tenantId: tenant, resource: R.workOrders, action: "read", objectType: OBJECT_TYPES.workOrder, row: wo });
    revisionId = wo.mbom_revision_id;
    orders = [wo];
  } else if (mbomRevisionId) {
    revisionId = Number(mbomRevisionId);
    const all = await queryAllAsync(db, "SELECT * FROM mes_work_orders WHERE tenant_id = ? AND mbom_revision_id = ? AND status NOT IN ('COMPLETED', 'CANCELLED')", [tenant, revisionId]);
    orders = [];
    for (const w of all) if ((await getWorkOrderRowIfReadable(db, tenant, w))) orders.push(w);
  } else throw bad("Give work_order or mbom_revision_id");
  const lines = revisionId == null ? [] : await queryAllAsync(db, "SELECT find_number, child_object_id, quantity, uom FROM bom_lines WHERE bom_revision_id = ? AND tenant_id = ? AND line_status = 'ACTIVE' ORDER BY sequence, id", [revisionId, tenant]);
  const demand = orders.reduce((sum, w) => sum + Number(w.quantity), 0);
  const ids = orders.map((w) => Number(w.id));
  const rows = [];
  for (const l of lines) {
    const item = await queryOneAsync(db, "SELECT id, item_number, item_type FROM pdm_items WHERE tenant_id = ? AND lower(item_number) = lower(?)", [tenant, l.child_object_id]);
    const required = Number(l.quantity) * demand;
    let onHandQty = 0;
    let requested = 0;
    let issued = 0;
    if (item) {
      const access = await visibleLocationFilter(db, tenant);
      const stock = await queryOneAsync(db, `SELECT COALESCE(SUM(m.quantity), 0) AS q FROM mes_stock_movements m JOIN mes_stock_locations loc ON loc.id = m.location_id WHERE m.tenant_id = ? AND m.item_id = ?${access ? ` AND ${access.sql}` : ""}`, [tenant, item.id, ...(access ? access.params : [])]);
      onHandQty = Number(stock.q);
      if (ids.length) {
        const marks = ids.map(() => "?").join(",");
        const open = await queryOneAsync(db, `SELECT COALESCE(SUM(l2.quantity_requested - l2.quantity_issued), 0) AS q FROM mes_material_request_lines l2 JOIN mes_material_requests r ON r.id = l2.request_id WHERE l2.item_id = ? AND r.status IN ('SUBMITTED', 'APPROVED') AND r.work_order_id IN (${marks})`, [item.id, ...ids]);
        requested = Number(open.q);
        const net = await queryOneAsync(db, `SELECT COALESCE(-SUM(quantity), 0) AS q FROM mes_stock_movements WHERE item_id = ? AND kind IN ('ISSUE', 'RETURN') AND work_order_id IN (${marks})`, [item.id, ...ids]);
        issued = Number(net.q);
      }
    }
    const short = Math.max(0, required - issued - onHandQty);
    rows.push({ find_number: l.find_number, item_number: l.child_object_id, item_type: item?.item_type ?? null, required, inventory_qty: onHandQty, requested_qty: requested, issued_qty: issued, uom: l.uom, shortage: short > EPSILON, short_by: short });
  }
  return { work_order: workOrder ? orders[0].number : null, mbom_revision_id: revisionId == null ? null : Number(revisionId), demand, lines: rows, source_module: SOURCE_MODULE };
}

async function getWorkOrderRowIfReadable(db, tenantId, row) {
  try {
    await guardRecord(db, { tenantId, resource: R.workOrders, action: "read", objectType: OBJECT_TYPES.workOrder, row });
    return true;
  } catch (error) {
    if (error?.status === 404 || error?.status === 403) return false;
    throw error;
  }
}
