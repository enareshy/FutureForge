// Serial and lot records (docs/MES_EXECUTION_PROPOSAL.md, step E2).
//
//   serial  one unit with its own number, unique per item (stored upper-case). IN_PROCESS while its work order runs, FINISHED when it
//           completes.
//   lot     a quantity of interchangeable parts under one number, unique per item. RECEIVED (an input lot, for example nuts from a
//           supplier) or PRODUCED by an operation. It has a remaining quantity, a status, and an expiry (given, or the shelf life of the item
//           from the day it was received or made). An expired lot is flagged here; refusing to consume it comes with genealogy (step E3).
//
// An operation that produces the work order's item records the identities of what it accepted at its End: one serial per unit, or the
// lot(s) the accepted quantity makes, one lot per work order by default (`captureProducedIdentities`, called by `endExecution` inside its
// transaction, so an execution never ends with its quantity accepted and its identities missing).
// Serials and lots are protected records owned by a department (the work order's, or the creator's for a received lot).
import { queryAllAsync, queryOneAsync, runAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { writeAuditAsync } from "../audit.js";
import { guardCreate, guardRecord, listFilter, defaultOwnerOrg } from "../access-control/engine.js";
import { EVENT_CODES, LOT_SOURCES, LOT_STATUSES, MES_CORE_RESOURCES, OBJECT_TYPES, SERIAL_STATUSES, SOURCE_MODULE } from "./constants.js";
import { identityConflict, identityNotFound, invalidIdentity } from "./errors.js";
import { publishMesEvent } from "./events.js";
import { generateSerials, requireItem, trackingModeOf } from "./tracking.js";
import { getWorkOrderRow } from "./work-orders.js";
import * as v from "./validation.js";

const RESOURCE = MES_CORE_RESOURCES.identities;
const bad = (message, details) => invalidIdentity(message, details);
const isId = (ref) => /^[0-9]+$/.test(String(ref).trim());
const EPSILON = 1e-9;
const SERIAL_TEXT = /^[A-Za-z0-9._\-/ ]{1,100}$/;
const today = () => new Date().toISOString().slice(0, 10);
const addDays = (date, days) => new Date(Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10) + days)).toISOString().slice(0, 10);

const publicLot = (r) => ({
  id: Number(r.id),
  item_id: Number(r.item_id),
  item_number: r.item_number,
  lot_number: r.lot_number,
  source: r.source,
  quantity_initial: Number(r.quantity_initial),
  quantity_remaining: Number(r.quantity_remaining),
  uom: r.uom,
  status: r.status,
  expires_on: r.expires_on || null,
  expired: Boolean(r.expires_on) && r.expires_on < today(),
  supplier_ref: r.supplier_ref || null,
  work_order: r.wo_number ?? null,
  notes: r.notes || null,
  organization_id: r.organization_id == null ? null : Number(r.organization_id),
  created_at: r.created_at,
  source_module: SOURCE_MODULE,
});

const publicSerial = (r) => ({
  id: Number(r.id),
  item_id: Number(r.item_id),
  item_number: r.item_number,
  serial_number: r.serial_number,
  status: r.status,
  work_order: r.wo_number ?? null,
  produced_by_execution_id: r.produced_by_execution_id == null ? null : Number(r.produced_by_execution_id),
  organization_id: r.organization_id == null ? null : Number(r.organization_id),
  created_at: r.created_at,
  source_module: SOURCE_MODULE,
});

const SELECT_LOT = "SELECT l.*, i.item_number, w.number AS wo_number FROM mes_lots l JOIN pdm_items i ON i.id = l.item_id LEFT JOIN mes_work_orders w ON w.id = l.work_order_id";
const SELECT_SERIAL = "SELECT s.*, i.item_number, w.number AS wo_number FROM mes_serials s JOIN pdm_items i ON i.id = s.item_id LEFT JOIN mes_work_orders w ON w.id = s.work_order_id";

export function lotNumber(value, label = "lot_number") {
  const text = String(value ?? "").trim().toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9._\-/]{0,59}$/.test(text)) throw bad(`${label} must be 1 to 60 characters: letters, digits, dot, dash, underscore, slash`);
  return text;
}

export function serialNumber(value) {
  const text = String(value ?? "").trim().toUpperCase();
  if (!SERIAL_TEXT.test(text)) throw bad(`Serial number "${String(value).slice(0, 40)}" must be 1 to 100 characters: letters, digits, dot, dash, underscore, slash, space`);
  return text;
}

/** A serial of an item by its number, current or a previous one (a renumbered unit is still found by the number it had). */
export async function findSerialByNumber(db, tenantId, itemId, number, { lock = false } = {}) {
  const text = String(number ?? "").trim().toUpperCase();
  const suffix = lock ? " FOR UPDATE" : "";
  const direct = await queryOneAsync(db, `SELECT * FROM mes_serials WHERE tenant_id = ? AND item_id = ? AND serial_number = ?${suffix}`, [Number(tenantId), Number(itemId), text]);
  if (direct) return direct;
  const alias = await queryOneAsync(db, "SELECT serial_id FROM mes_serial_aliases WHERE tenant_id = ? AND item_id = ? AND serial_number = ?", [Number(tenantId), Number(itemId), text]);
  return alias ? queryOneAsync(db, `SELECT * FROM mes_serials WHERE id = ?${suffix}`, [alias.serial_id]) : null;
}

async function withPrevious(db, serials) {
  if (!serials.length) return serials;
  const rows = await queryAllAsync(db, `SELECT serial_id, serial_number, reason, renumbered_at FROM mes_serial_aliases WHERE serial_id IN (${serials.map(() => "?").join(",")}) ORDER BY id`, serials.map((s) => s.id));
  return serials.map((s) => ({ ...s, previous_numbers: rows.filter((r) => Number(r.serial_id) === s.id).map((r) => ({ serial_number: r.serial_number, reason: r.reason, until: r.renumbered_at })) }));
}

// ── Produced by an operation ──────────────────────────────────────────────────

/**
 * Record the identities of what an execution accepted at the operation that produces the work order's item. Call inside the End
 * transaction. Returns `{ serials, lots }` (the rows created or extended). An untracked item, or an operation that does not produce the
 * item, records nothing (and refuses identities that were sent, rather than ignoring them).
 */
export async function captureProducedIdentities(db, tenantId, { workOrder, operation, executionId, accepted, body, actor }) {
  const tenant = Number(tenantId);
  const sent = body.serials !== undefined || body.lots !== undefined || body.generate_serials === true;
  const empty = { serials: [], lots: [] };
  if (!workOrder.item_id || !operation.produces_item) {
    if (sent) throw bad("This operation does not produce the work order's item, so it takes no serial numbers or lots");
    return empty;
  }
  const { mode, row: tracking } = await trackingModeOf(db, tenant, workOrder.item_id);
  const item = await queryOneAsync(db, "SELECT id, item_number FROM pdm_items WHERE id = ?", [workOrder.item_id]);
  if (mode === "NONE") {
    if (sent) throw bad(`Item ${item.item_number} is not tracked by serial or lot`);
    return empty;
  }
  if (!(accepted > 0)) {
    if (sent) throw bad("Nothing was accepted, so there is nothing to give a serial number or lot");
    return empty;
  }
  const ts = nowIso();
  if (mode === "SERIAL") {
    if (body.lots !== undefined) throw bad(`Item ${item.item_number} is tracked by serial number, not by lot`);
    if (!Number.isInteger(accepted)) throw bad("Units with serial numbers are whole: accepted must be a whole number");
    let numbers = Array.isArray(body.serials) ? body.serials.map(serialNumber) : [];
    if (body.serials !== undefined && !Array.isArray(body.serials)) throw bad("serials must be a list");
    if (body.generate_serials === true) {
      if (numbers.length) throw bad("Give serial numbers or ask for them to be generated, not both");
      numbers = await generateSerials(db, tenant, item, tracking, accepted, { workOrder: workOrder.number });
    }
    if (!numbers.length) throw bad(`${accepted} accepted: give ${accepted} serial number(s) in serials, or generate_serials: true`, { item: item.item_number, accepted });
    if (numbers.length !== accepted) throw bad(`${accepted} accepted need ${accepted} serial number(s), ${numbers.length} given`, { accepted, given: numbers.length });
    if (new Set(numbers).size !== numbers.length) throw bad("A serial number appears twice in the list");
    const taken = await queryAllAsync(db, `SELECT serial_number FROM mes_serials WHERE tenant_id = ? AND item_id = ? AND serial_number IN (${numbers.map(() => "?").join(",")})`, [tenant, item.id, ...numbers]);
    if (taken.length) throw identityConflict(`Serial number ${taken[0].serial_number} already exists for ${item.item_number}`, { serial_numbers: taken.map((t) => t.serial_number) });
    const created = [];
    for (const number of numbers) {
      const result = await runAsync(
        db,
        "INSERT INTO mes_serials (tenant_id, organization_id, item_id, serial_number, status, work_order_id, produced_by_execution_id, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, 'IN_PROCESS', ?, ?, ?, ?, ?)",
        [tenant, workOrder.organization_id, item.id, number, workOrder.id, executionId, actor?.id ?? null, ts, ts]
      );
      created.push(Number(result.lastInsertId));
    }
    return { serials: (await queryAllAsync(db, `${SELECT_SERIAL} WHERE s.id IN (${created.map(() => "?").join(",")}) ORDER BY s.id`, created)).map(publicSerial), lots: [] };
  }

  // LOT
  if (body.serials !== undefined || body.generate_serials === true) throw bad(`Item ${item.item_number} is tracked by lot, not by serial number`);
  let wanted;
  if (body.lots === undefined) wanted = [{ lot_number: `LOT-${workOrder.number}`, quantity: accepted }]; // one lot per work order by default
  else if (!Array.isArray(body.lots) || !body.lots.length) throw bad("lots must be a list of { lot_number, quantity, expires_on }");
  else wanted = body.lots.map((l) => ({ lot_number: l.lot_number, quantity: Number(l.quantity), expires_on: l.expires_on }));
  const lots = wanted.map((l) => ({ lot_number: lotNumber(l.lot_number), quantity: l.quantity, expires_on: l.expires_on }));
  if (lots.some((l) => !Number.isFinite(l.quantity) || l.quantity <= 0)) throw bad("Every lot needs a quantity above 0");
  if (new Set(lots.map((l) => l.lot_number)).size !== lots.length) throw bad("A lot number appears twice in the list");
  const total = lots.reduce((sum, l) => sum + l.quantity, 0);
  if (Math.abs(total - accepted) > EPSILON) throw bad(`The lots add up to ${total}, but ${accepted} were accepted`, { accepted, lots_total: total });
  const touched = [];
  for (const lot of lots) {
    const expires = lot.expires_on ? v.dateText(lot.expires_on, { label: "expires_on", fail: bad }) : tracking.shelf_life_days ? addDays(today(), Number(tracking.shelf_life_days)) : null;
    const existing = await queryOneAsync(db, "SELECT * FROM mes_lots WHERE tenant_id = ? AND item_id = ? AND lot_number = ?", [tenant, item.id, lot.lot_number]);
    if (existing) {
      // The lot of this work order is extended by a later execution; any other existing lot is somebody else's.
      if (Number(existing.work_order_id) !== Number(workOrder.id) || existing.source !== "PRODUCED" || existing.status !== "AVAILABLE") {
        throw identityConflict(`Lot ${lot.lot_number} already exists for ${item.item_number}`, { lot_number: lot.lot_number });
      }
      await runAsync(db, "UPDATE mes_lots SET quantity_initial = quantity_initial + ?, quantity_remaining = quantity_remaining + ?, updated_at = ? WHERE id = ?", [lot.quantity, lot.quantity, ts, existing.id]);
      touched.push(Number(existing.id));
    } else {
      const result = await runAsync(
        db,
        `INSERT INTO mes_lots (tenant_id, organization_id, item_id, lot_number, source, quantity_initial, quantity_remaining, uom, status, expires_on, work_order_id, produced_by_execution_id, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'PRODUCED', ?, ?, ?, 'AVAILABLE', ?, ?, ?, ?, ?, ?)`,
        [tenant, workOrder.organization_id, item.id, lot.lot_number, lot.quantity, lot.quantity, workOrder.uom, expires, workOrder.id, executionId, actor?.id ?? null, ts, ts]
      );
      touched.push(Number(result.lastInsertId));
    }
  }
  return { serials: [], lots: (await queryAllAsync(db, `${SELECT_LOT} WHERE l.id IN (${touched.map(() => "?").join(",")}) ORDER BY l.id`, touched)).map(publicLot) };
}

/** When a work order completes, its serials are finished goods. */
export async function finishSerials(db, workOrderId) {
  await runAsync(db, "UPDATE mes_serials SET status = 'FINISHED', updated_at = ? WHERE work_order_id = ? AND status = 'IN_PROCESS'", [nowIso(), Number(workOrderId)]);
}

// ── Received lots ─────────────────────────────────────────────────────────────

/** An input lot arriving (for example a lot of nuts from a supplier). The item must be tracked by lot. */
export async function receiveLot(db, tenantId, body = {}, actor = null, ip = null, { itemFromRecord = false } = {}) {
  const tenant = Number(tenantId);
  const item = await requireItem(db, tenant, body.item ?? body.item_id ?? body.item_number, { fromRecord: itemFromRecord });
  const { mode, row: tracking } = await trackingModeOf(db, tenant, item.id);
  if (mode !== "LOT") throw bad(`Item ${item.item_number} is ${mode === "NONE" ? "not tracked" : "tracked by serial number"}; set its tracking to LOT to receive lots`, { mode });
  const number = lotNumber(body.lot_number);
  const quantity = Number(body.quantity);
  if (!Number.isFinite(quantity) || quantity <= 0) throw bad("quantity must be a number above 0");
  const uom = v.text(body.uom ?? "EA", { max: 20, label: "uom", required: true, fail: bad }).toUpperCase();
  const expires = body.expires_on ? v.dateText(body.expires_on, { label: "expires_on", fail: bad }) : tracking?.shelf_life_days ? addDays(today(), Number(tracking.shelf_life_days)) : null;
  const owner = body.organization_id != null && body.organization_id !== "" ? Number(body.organization_id) : defaultOwnerOrg(null);
  if (owner != null) {
    const org = await queryOneAsync(db, "SELECT id FROM organizations WHERE id = ? AND (id = ? OR tenant_id = ?)", [owner, tenant, tenant]);
    if (!org) throw bad("organization_id is not an organization of this customer");
  }
  await guardCreate(db, { tenantId: tenant, resource: RESOURCE, ownerOrg: owner });
  if (await queryOneAsync(db, "SELECT id FROM mes_lots WHERE tenant_id = ? AND item_id = ? AND lot_number = ?", [tenant, item.id, number])) throw identityConflict(`Lot ${number} already exists for ${item.item_number}`, { lot_number: number });
  const ts = nowIso();
  const result = await runAsync(
    db,
    `INSERT INTO mes_lots (tenant_id, organization_id, item_id, lot_number, source, quantity_initial, quantity_remaining, uom, status, expires_on, supplier_ref, notes, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'RECEIVED', ?, ?, ?, 'AVAILABLE', ?, ?, ?, ?, ?, ?)`,
    [tenant, owner, item.id, number, quantity, quantity, uom, expires, v.text(body.supplier_ref, { max: 200, label: "supplier_ref", fail: bad }), v.text(body.notes, { max: 500, label: "notes", fail: bad }), actor?.id ?? null, ts, ts]
  );
  const row = await queryOneAsync(db, `${SELECT_LOT} WHERE l.id = ?`, [Number(result.lastInsertId)]);
  await writeAuditAsync(db, { actor, action: "mes.lot.receive", resourceType: OBJECT_TYPES.lot, resourceId: row.id, ip, details: { item: item.item_number, lot: number, quantity, uom, expires_on: expires } });
  await publishMesEvent(db, { eventType: EVENT_CODES.LOT_CREATED, objectType: OBJECT_TYPES.lot, objectId: row.id, tenantId: tenant, organizationId: owner, payload: { item: item.item_number, lot: number, source: "RECEIVED" } }, actor);
  return publicLot(row);
}

async function requireLotRow(db, tenantId, ref, action = "read") {
  const row = isId(ref) ? await queryOneAsync(db, "SELECT * FROM mes_lots WHERE id = ? AND tenant_id = ?", [Number(ref), Number(tenantId)]) : null;
  if (!row) throw identityNotFound(ref);
  await guardRecord(db, { tenantId, resource: RESOURCE, action, objectType: OBJECT_TYPES.lot, row });
  return row;
}

export async function getLot(db, tenantId, ref) {
  const row = await requireLotRow(db, tenantId, ref);
  return publicLot(await queryOneAsync(db, `${SELECT_LOT} WHERE l.id = ?`, [row.id]));
}

/** Quarantine, release, scrap; change expiry, notes or supplier reference. Quantity changes are stock movements (inventory, step E4). */
export async function updateLot(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireLotRow(db, tenant, ref, "update");
  if (["SCRAPPED", "CONSUMED"].includes(row.status)) throw identityConflict(`A ${row.status.toLowerCase()} lot cannot be changed`, { status: row.status });
  if (body.quantity !== undefined || body.quantity_remaining !== undefined) throw bad("The quantity of a lot changes by stock movements (receipt, issue, return), not by editing it");
  const status = body.status === undefined ? row.status : v.oneOf(body.status, LOT_STATUSES, { label: "status", fail: bad });
  if (status === "CONSUMED") throw bad("A lot becomes consumed when its quantity is used up, not by setting the status");
  const expires = body.expires_on === undefined ? row.expires_on : body.expires_on === null || body.expires_on === "" ? null : v.dateText(body.expires_on, { label: "expires_on", fail: bad });
  await runAsync(
    db,
    "UPDATE mes_lots SET status = ?, expires_on = ?, supplier_ref = ?, notes = ?, updated_at = ? WHERE id = ?",
    [status, expires, body.supplier_ref === undefined ? row.supplier_ref : v.text(body.supplier_ref, { max: 200, label: "supplier_ref", fail: bad }), body.notes === undefined ? row.notes : v.text(body.notes, { max: 500, label: "notes", fail: bad }), nowIso(), row.id]
  );
  const updated = await queryOneAsync(db, `${SELECT_LOT} WHERE l.id = ?`, [row.id]);
  await writeAuditAsync(db, { actor, action: "mes.lot.update", resourceType: OBJECT_TYPES.lot, resourceId: row.id, ip, details: { lot: row.lot_number, from: row.status, to: status, expires_on: expires } });
  await publishMesEvent(db, { eventType: EVENT_CODES.LOT_UPDATED, objectType: OBJECT_TYPES.lot, objectId: row.id, tenantId: tenant, organizationId: row.organization_id, payload: { lot: row.lot_number, status } }, actor);
  return publicLot(updated);
}

async function itemFilter(db, tenantId, ref) {
  if (ref === undefined || ref === null || ref === "") return null;
  const key = String(ref).trim();
  const row = isId(key)
    ? await queryOneAsync(db, "SELECT id FROM pdm_items WHERE id = ? AND tenant_id = ?", [Number(key), Number(tenantId)])
    : await queryOneAsync(db, "SELECT id FROM pdm_items WHERE lower(item_number) = lower(?) AND tenant_id = ?", [key, Number(tenantId)]);
  return row ? Number(row.id) : 0;
}

export async function listLots(db, tenantId, { item, status, source, q, expired, expiringBefore, workOrder, page, pageSize } = {}) {
  const clauses = ["l.tenant_id = ?"];
  const params = [Number(tenantId)];
  const itemId = await itemFilter(db, tenantId, item);
  if (itemId !== null) {
    clauses.push("l.item_id = ?");
    params.push(itemId);
  }
  if (status) {
    clauses.push("l.status = ?");
    params.push(v.oneOf(status, LOT_STATUSES, { label: "status", fail: bad }));
  }
  if (source) {
    clauses.push("l.source = ?");
    params.push(v.oneOf(source, LOT_SOURCES, { label: "source", fail: bad }));
  }
  if (String(expired) === "true") {
    clauses.push("l.expires_on IS NOT NULL AND l.expires_on < ?");
    params.push(today());
  }
  if (expiringBefore) {
    clauses.push("l.expires_on IS NOT NULL AND l.expires_on <= ?");
    params.push(v.dateText(expiringBefore, { label: "expiring_before", fail: bad }));
  }
  if (workOrder) {
    const wo = await getWorkOrderRow(db, tenantId, workOrder);
    clauses.push("l.work_order_id = ?");
    params.push(wo ? Number(wo.id) : 0);
  }
  if (q) {
    clauses.push("(l.lot_number ILIKE ? OR l.supplier_ref ILIKE ? OR i.item_number ILIKE ?)");
    const like = `%${String(q).trim()}%`;
    params.push(like, like, like);
  }
  const access = await listFilter(db, { tenantId, resource: RESOURCE, objectType: OBJECT_TYPES.lot, orgColumn: "l.organization_id", idColumn: "l.id" });
  if (access) {
    clauses.push(access.sql);
    params.push(...access.params);
  }
  const { limit, offset } = v.pageOf({ page, pageSize });
  const from = `FROM mes_lots l JOIN pdm_items i ON i.id = l.item_id LEFT JOIN mes_work_orders w ON w.id = l.work_order_id WHERE ${clauses.join(" AND ")}`;
  const total = Number((await queryOneAsync(db, `SELECT COUNT(*) AS c ${from}`, params))?.c || 0);
  const rows = await queryAllAsync(db, `SELECT l.*, i.item_number, w.number AS wo_number ${from} ORDER BY l.id DESC LIMIT ? OFFSET ?`, [...params, limit, offset]);
  return { items: rows.map(publicLot), total, page: Math.floor(offset / limit) + 1, page_size: limit, source_module: SOURCE_MODULE };
}

// ── Serials ───────────────────────────────────────────────────────────────────

export async function getSerial(db, tenantId, ref) {
  const row = isId(ref) ? await queryOneAsync(db, "SELECT * FROM mes_serials WHERE id = ? AND tenant_id = ?", [Number(ref), Number(tenantId)]) : null;
  if (!row) throw identityNotFound(ref);
  await guardRecord(db, { tenantId, resource: RESOURCE, action: "read", objectType: OBJECT_TYPES.serial, row });
  return (await withPrevious(db, [publicSerial(await queryOneAsync(db, `${SELECT_SERIAL} WHERE s.id = ?`, [row.id]))]))[0];
}

export async function listSerials(db, tenantId, { item, status, q, workOrder, page, pageSize } = {}) {
  const clauses = ["s.tenant_id = ?"];
  const params = [Number(tenantId)];
  const itemId = await itemFilter(db, tenantId, item);
  if (itemId !== null) {
    clauses.push("s.item_id = ?");
    params.push(itemId);
  }
  if (status) {
    clauses.push("s.status = ?");
    params.push(v.oneOf(status, SERIAL_STATUSES, { label: "status", fail: bad }));
  }
  if (workOrder) {
    const wo = await getWorkOrderRow(db, tenantId, workOrder);
    clauses.push("s.work_order_id = ?");
    params.push(wo ? Number(wo.id) : 0);
  }
  if (q) {
    clauses.push("(s.serial_number ILIKE ? OR i.item_number ILIKE ? OR EXISTS (SELECT 1 FROM mes_serial_aliases a WHERE a.serial_id = s.id AND a.serial_number ILIKE ?))");
    params.push(`%${String(q).trim()}%`, `%${String(q).trim()}%`, `%${String(q).trim()}%`);
  }
  const access = await listFilter(db, { tenantId, resource: RESOURCE, objectType: OBJECT_TYPES.serial, orgColumn: "s.organization_id", idColumn: "s.id" });
  if (access) {
    clauses.push(access.sql);
    params.push(...access.params);
  }
  const { limit, offset } = v.pageOf({ page, pageSize });
  const from = `FROM mes_serials s JOIN pdm_items i ON i.id = s.item_id LEFT JOIN mes_work_orders w ON w.id = s.work_order_id WHERE ${clauses.join(" AND ")}`;
  const total = Number((await queryOneAsync(db, `SELECT COUNT(*) AS c ${from}`, params))?.c || 0);
  const rows = await queryAllAsync(db, `SELECT s.*, i.item_number, w.number AS wo_number ${from} ORDER BY s.id DESC LIMIT ? OFFSET ?`, [...params, limit, offset]);
  return { items: await withPrevious(db, rows.map(publicSerial)), total, page: Math.floor(offset / limit) + 1, page_size: limit, source_module: SOURCE_MODULE };
}

/** What a work order made: its serials and lots, as far as the caller may see them. */
export async function workOrderIdentities(db, tenantId, woRef) {
  const wo = await getWorkOrderRow(db, tenantId, woRef);
  if (!wo) return { work_order: String(woRef), serials: [], lots: [] };
  const [serials, lots] = await Promise.all([listSerials(db, tenantId, { workOrder: wo.number, pageSize: 500 }), listLots(db, tenantId, { workOrder: wo.number, pageSize: 500 })]);
  return { work_order: wo.number, serials: serials.items, lots: lots.items };
}
