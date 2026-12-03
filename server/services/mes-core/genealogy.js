// Genealogy (docs/MES_EXECUTION_PROPOSAL.md, step E3): what an execution consumed, and from it the as-built record and the trace.
//
//   consume   during an open execution the operator records the lot (a quantity of it) or the serial (whole) that went into the work order.
//             A lot must be AVAILABLE and have enough left; a lot past its expiry is refused unless the caller holds the expiry-override
//             permission and gives a reason (audited). A serial must be a finished good, and is consumed whole.
//   trace     forward from a lot or serial (where did it go: the recall question) and backward from a serial or lot (what is in it), through
//             as many work orders as it passed. The link is the work order: a consumption belongs to the work order's output, not to one unit.
//   as-built  the work order's MBOM lines against what was consumed.
// Every node of a trace is shown only to someone who could open that record; a hidden record is left out, never named.
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { writeAuditAsync } from "../audit.js";
import { canReadRecord, guardRecord, resolveScope } from "../access-control/engine.js";
import { scopeDecision } from "../access-control/scope.js";
import { EVENT_CODES, MES_CORE_RESOURCES as R, OBJECT_TYPES, SOURCE_MODULE } from "./constants.js";
import { executionNotFound, executionNotReady, executionState, identityConflict, identityNotFound, invalidIdentity } from "./errors.js";
import { publishMesEvent } from "./events.js";
import { findSerialByNumber } from "./identities.js";
import { toStore } from "./time.js";
import { getWorkOrderRow } from "./work-orders.js";
import * as v from "./validation.js";

const bad = (message, details) => invalidIdentity(message, details);
const isId = (ref) => /^[0-9]+$/.test(String(ref ?? "").trim());
const EPSILON = 1e-9;
const MAX_DEPTH = 8;
const today = () => new Date().toISOString().slice(0, 10);

const publicConsumption = (r) => ({
  id: Number(r.id),
  execution_id: Number(r.execution_id),
  work_order: r.wo_number,
  item_number: r.item_number,
  lot_number: r.lot_number ?? null,
  serial_number: r.serial_number ?? null,
  quantity: Number(r.quantity),
  uom: r.uom,
  expiry_override_reason: r.expiry_override_reason || null,
  consumed_by: r.created_by == null ? null : Number(r.created_by),
  consumed_at: r.created_at,
  source_module: SOURCE_MODULE,
});

const SELECT_CONSUMPTION = `SELECT c.*, w.number AS wo_number, i.item_number, l.lot_number, s.serial_number
  FROM mes_consumptions c JOIN mes_work_orders w ON w.id = c.work_order_id JOIN pdm_items i ON i.id = c.item_id
  LEFT JOIN mes_lots l ON l.id = c.lot_id LEFT JOIN mes_serials s ON s.id = c.serial_id`;

async function itemByRef(db, tenantId, ref) {
  const key = String(ref ?? "").trim();
  if (!key) return null;
  return isId(key)
    ? queryOneAsync(db, "SELECT id, item_number FROM pdm_items WHERE id = ? AND tenant_id = ?", [Number(key), Number(tenantId)])
    : queryOneAsync(db, "SELECT id, item_number FROM pdm_items WHERE tenant_id = ? AND lower(item_number) = lower(?)", [Number(tenantId), key]);
}

export async function mayOverrideExpiry(db, actor, tenantId, ownerOrg) {
  const scope = await resolveScope(db, actor, tenantId, R.expiryOverride, "execute");
  return scopeDecision(scope, ownerOrg) === "allow";
}

/** Record that an open execution used a lot (a quantity) or a serial. */
export async function consume(db, tenantId, executionId, body = {}, actor = null, ip = null, internal = {}) {
  const tenant = Number(tenantId);
  if (!actor?.id) throw bad("An operator must be signed in to record material");
  const exec = isId(executionId) ? await queryOneAsync(db, "SELECT * FROM mes_operation_executions WHERE id = ? AND tenant_id = ?", [Number(executionId), tenant]) : null;
  if (!exec) throw executionNotFound(executionId);
  await guardRecord(db, { tenantId: tenant, resource: R.execution, action: "update", objectType: OBJECT_TYPES.execution, row: exec });
  if (exec.status !== "OPEN") throw executionState("Material is recorded while the execution is open", { status: exec.status });
  const supervised = Number(exec.operator_user_id) !== Number(actor.id);
  if (supervised) throw executionNotReady("Only the operator of this execution records its material", { operator: Number(exec.operator_user_id) });
  const wo = await queryOneAsync(db, "SELECT * FROM mes_work_orders WHERE id = ?", [exec.work_order_id]);

  const wantsLot = body.lot_id != null || body.lot_number != null;
  const wantsSerial = body.serial_id != null || body.serial_number != null;
  if (wantsLot === wantsSerial) throw bad("Give a lot (lot_id, or item and lot_number) or a serial (serial_id, or item and serial_number)");
  const item = body.item != null && body.item !== "" ? await itemByRef(db, tenant, body.item) : null;
  if (body.item != null && body.item !== "" && !item) throw identityNotFound(body.item);

  let override = "";
  let created;
  await transactionAsync(db, async () => {
    let row;
    if (wantsLot) {
      if (body.lot_id != null) row = await queryOneAsync(db, "SELECT * FROM mes_lots WHERE id = ? AND tenant_id = ? FOR UPDATE", [Number(body.lot_id), tenant]);
      else if (item) row = await queryOneAsync(db, "SELECT * FROM mes_lots WHERE tenant_id = ? AND item_id = ? AND lot_number = ? FOR UPDATE", [tenant, item.id, String(body.lot_number).trim().toUpperCase()]);
      else throw bad("item is needed with lot_number (lot numbers are unique per item)");
    } else if (body.serial_id != null) row = await queryOneAsync(db, "SELECT * FROM mes_serials WHERE id = ? AND tenant_id = ? FOR UPDATE", [Number(body.serial_id), tenant]);
    else if (item) row = await findSerialByNumber(db, tenant, item.id, body.serial_number, { lock: true });
    else throw bad("item is needed with serial_number (serial numbers are unique per item)");
    if (!row) throw identityNotFound(body.lot_id ?? body.lot_number ?? body.serial_id ?? body.serial_number);
    await guardRecord(db, { tenantId: tenant, resource: R.identities, action: "read", objectType: wantsLot ? OBJECT_TYPES.lot : OBJECT_TYPES.serial, row });
    const itemRow = await queryOneAsync(db, "SELECT id, item_number FROM pdm_items WHERE id = ?", [row.item_id]);
    if (Number(row.item_id) === Number(wo.item_id)) throw bad("A work order cannot consume the item it makes");
    const ts = nowIso();

    if (wantsLot) {
      const quantity = Number(body.quantity);
      if (!Number.isFinite(quantity) || quantity <= 0) throw bad("quantity must be a number above 0");
      if (row.status !== "AVAILABLE") throw identityConflict(`Lot ${row.lot_number} is ${row.status.toLowerCase()} and cannot be used`, { status: row.status });
      if (quantity > Number(row.quantity_remaining) + EPSILON) throw identityConflict(`Lot ${row.lot_number} has ${Number(row.quantity_remaining)} left, ${quantity} asked for`, { remaining: Number(row.quantity_remaining) });
      if (row.expires_on && row.expires_on < today()) {
        // The expiry gate: refused, unless someone with the specific permission says why (audited).
        if (!(await mayOverrideExpiry(db, actor, tenant, wo.organization_id))) throw identityConflict(`Lot ${row.lot_number} expired on ${row.expires_on}`, { expires_on: row.expires_on, hint: "a user with the expiry override permission can use it, with a reason" });
        override = v.text(body.expiry_override_reason, { max: 500, label: "expiry_override_reason", fail: bad });
        if (override.length < 3) throw bad(`Lot ${row.lot_number} expired on ${row.expires_on}; using it needs expiry_override_reason`);
      }
      const left = Math.max(0, Number(row.quantity_remaining) - quantity);
      await runAsync(db, "UPDATE mes_lots SET quantity_remaining = ?, status = ?, updated_at = ? WHERE id = ?", [left, left <= EPSILON ? "CONSUMED" : row.status, ts, row.id]);
      const result = await runAsync(
        db,
        "INSERT INTO mes_consumptions (tenant_id, organization_id, execution_id, work_order_id, item_id, lot_id, quantity, uom, expiry_override_reason, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [tenant, wo.organization_id, exec.id, wo.id, itemRow.id, row.id, quantity, row.uom, override, actor.id, internal.at ? toStore(internal.at) : ts]
      );
      created = Number(result.lastInsertId);
    } else {
      if (row.status !== "FINISHED") throw identityConflict(`Serial ${row.serial_number} is ${row.status.toLowerCase().replace("_", " ")}; only a finished unit can be used`, { status: row.status });
      await runAsync(db, "UPDATE mes_serials SET status = 'CONSUMED', updated_at = ? WHERE id = ?", [ts, row.id]);
      const result = await runAsync(
        db,
        "INSERT INTO mes_consumptions (tenant_id, organization_id, execution_id, work_order_id, item_id, serial_id, quantity, uom, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, 'EA', ?, ?)",
        [tenant, wo.organization_id, exec.id, wo.id, itemRow.id, row.id, actor.id, internal.at ? toStore(internal.at) : ts]
      );
      created = Number(result.lastInsertId);
    }
  });
  const out = await queryOneAsync(db, `${SELECT_CONSUMPTION} WHERE c.id = ?`, [created]);
  await writeAuditAsync(db, { actor, action: override ? "mes.consume.expired_override" : "mes.consume", resourceType: OBJECT_TYPES.execution, resourceId: exec.id, ip, details: { work_order: wo.number, item: out.item_number, lot: out.lot_number, serial: out.serial_number, quantity: Number(out.quantity), override: override || undefined } });
  await publishMesEvent(db, { eventType: EVENT_CODES.MATERIAL_CONSUMED, objectType: OBJECT_TYPES.execution, objectId: exec.id, tenantId: tenant, organizationId: exec.organization_id, payload: { work_order: wo.number, item: out.item_number, lot: out.lot_number, serial: out.serial_number, quantity: Number(out.quantity) } }, actor);
  // What was drawn down changes the lot's quantity and status, or the serial's status: the copies elsewhere (search, AI) follow.
  if (out.lot_id != null) await publishMesEvent(db, { eventType: EVENT_CODES.LOT_UPDATED, objectType: OBJECT_TYPES.lot, objectId: out.lot_id, tenantId: tenant, organizationId: wo.organization_id, payload: { lot: out.lot_number, drawn: true } }, actor);
  else await publishMesEvent(db, { eventType: EVENT_CODES.SERIAL_UPDATED, objectType: OBJECT_TYPES.serial, objectId: out.serial_id, tenantId: tenant, organizationId: wo.organization_id, payload: { serial: out.serial_number, status: "CONSUMED" } }, actor);
  return publicConsumption(out);
}

export async function executionConsumption(db, tenantId, executionId) {
  const exec = isId(executionId) ? await queryOneAsync(db, "SELECT * FROM mes_operation_executions WHERE id = ? AND tenant_id = ?", [Number(executionId), Number(tenantId)]) : null;
  if (!exec) throw executionNotFound(executionId);
  await guardRecord(db, { tenantId, resource: R.execution, action: "read", objectType: OBJECT_TYPES.execution, row: exec });
  const rows = await queryAllAsync(db, `${SELECT_CONSUMPTION} WHERE c.execution_id = ? ORDER BY c.id`, [exec.id]);
  return { execution_id: Number(exec.id), items: rows.map(publicConsumption), total: rows.length };
}

export async function workOrderConsumption(db, tenantId, woRef) {
  const wo = await getWorkOrderRow(db, tenantId, woRef);
  if (!wo) return { work_order: String(woRef), items: [], total: 0 };
  await guardRecord(db, { tenantId, resource: R.workOrders, action: "read", objectType: OBJECT_TYPES.workOrder, row: wo });
  const rows = await queryAllAsync(db, `${SELECT_CONSUMPTION} WHERE c.work_order_id = ? ORDER BY c.id`, [wo.id]);
  return { work_order: wo.number, items: rows.map(publicConsumption), total: rows.length };
}

// ── Trace ─────────────────────────────────────────────────────────────────────

const lotNode = (l) => ({ type: "lot", id: Number(l.id), item_number: l.item_number, lot_number: l.lot_number, status: l.status, source: l.source, quantity_initial: Number(l.quantity_initial), quantity_remaining: Number(l.quantity_remaining), expires_on: l.expires_on || null });
const serialNode = (s) => ({ type: "serial", id: Number(s.id), item_number: s.item_number, serial_number: s.serial_number, status: s.status });

async function visibleWorkOrder(db, tenantId, id) {
  const wo = await queryOneAsync(db, "SELECT * FROM mes_work_orders WHERE id = ? AND tenant_id = ?", [Number(id), Number(tenantId)]);
  if (!wo) return null;
  return (await canReadRecord(db, { tenantId, objectType: OBJECT_TYPES.workOrder, resource: R.workOrders, row: wo })) ? wo : null;
}

async function loadLot(db, tenantId, id) {
  const row = await queryOneAsync(db, "SELECT l.*, i.item_number FROM mes_lots l JOIN pdm_items i ON i.id = l.item_id WHERE l.id = ? AND l.tenant_id = ?", [Number(id), Number(tenantId)]);
  return row && (await canReadRecord(db, { tenantId, objectType: OBJECT_TYPES.lot, resource: R.identities, row })) ? row : null;
}

async function loadSerial(db, tenantId, id) {
  const row = await queryOneAsync(db, "SELECT s.*, i.item_number FROM mes_serials s JOIN pdm_items i ON i.id = s.item_id WHERE s.id = ? AND s.tenant_id = ?", [Number(id), Number(tenantId)]);
  return row && (await canReadRecord(db, { tenantId, objectType: OBJECT_TYPES.serial, resource: R.identities, row })) ? row : null;
}

/** What a work order made, as nodes the caller may see. */
async function outputsOf(db, tenantId, woId) {
  const serials = await queryAllAsync(db, "SELECT s.*, i.item_number FROM mes_serials s JOIN pdm_items i ON i.id = s.item_id WHERE s.work_order_id = ? AND s.tenant_id = ? ORDER BY s.id", [woId, Number(tenantId)]);
  const lots = await queryAllAsync(db, "SELECT l.*, i.item_number FROM mes_lots l JOIN pdm_items i ON i.id = l.item_id WHERE l.work_order_id = ? AND l.tenant_id = ? ORDER BY l.id", [woId, Number(tenantId)]);
  const out = [];
  for (const s of serials) if (await canReadRecord(db, { tenantId, objectType: OBJECT_TYPES.serial, resource: R.identities, row: s })) out.push({ row: s, node: serialNode(s) });
  for (const l of lots) if (await canReadRecord(db, { tenantId, objectType: OBJECT_TYPES.lot, resource: R.identities, row: l })) out.push({ row: l, node: lotNode(l) });
  return out;
}

/** Forward: where did this lot or serial go (and what was made from that, onwards). */
async function forward(db, tenantId, kind, row, depth, seen) {
  const node = kind === "lot" ? lotNode(row) : serialNode(row);
  const key = `${kind}:${row.id}`;
  node.used_in = [];
  if (seen.has(key) || depth >= MAX_DEPTH) return node;
  seen.add(key);
  if (kind === "lot") {
    node.split_into = [];
    const children = await queryAllAsync(db, "SELECT l.*, i.item_number FROM mes_lots l JOIN pdm_items i ON i.id = l.item_id WHERE l.split_from_lot_id = ? AND l.tenant_id = ? ORDER BY l.id", [row.id, Number(tenantId)]);
    for (const child of children) {
      if (await canReadRecord(db, { tenantId, objectType: OBJECT_TYPES.lot, resource: R.identities, row: child })) node.split_into.push(await forward(db, tenantId, "lot", child, depth + 1, seen));
    }
  }
  const uses = await queryAllAsync(db, `${SELECT_CONSUMPTION} WHERE c.${kind}_id = ? AND c.tenant_id = ? ORDER BY c.id`, [row.id, Number(tenantId)]);
  for (const use of uses) {
    const wo = await visibleWorkOrder(db, tenantId, use.work_order_id);
    if (!wo) continue; // the order is out of the caller's reach: not shown, not named
    const made = [];
    for (const out of await outputsOf(db, tenantId, wo.id)) made.push(await forward(db, tenantId, out.node.type, out.row, depth + 1, seen));
    node.used_in.push({ work_order: wo.number, execution_id: Number(use.execution_id), quantity: Number(use.quantity), uom: use.uom, at: use.created_at, produced: made });
  }
  return node;
}

/** Backward: what went into this lot or serial (the work order that made it, and what that consumed, and so on). */
async function backward(db, tenantId, kind, row, depth, seen) {
  const node = kind === "lot" ? lotNode(row) : serialNode(row);
  node.made_by = null;
  if (kind === "lot" && row.split_from_lot_id != null) {
    const parent = await loadLot(db, tenantId, row.split_from_lot_id);
    if (parent) {
      const up = await backward(db, tenantId, "lot", parent, depth + 1, seen);
      node.split_from = { id: up.id, lot_number: up.lot_number };
      node.made_by = up.made_by;
      return node;
    }
  }
  if (row.work_order_id == null) return node; // a received lot comes from outside
  const key = `${kind}:${row.id}`;
  if (seen.has(key) || depth >= MAX_DEPTH) return node;
  seen.add(key);
  const wo = await visibleWorkOrder(db, tenantId, row.work_order_id);
  if (!wo) return node;
  const uses = await queryAllAsync(db, `${SELECT_CONSUMPTION} WHERE c.work_order_id = ? ORDER BY c.id`, [wo.id]);
  const consumed = [];
  for (const use of uses) {
    const source = use.lot_id != null ? await loadLot(db, tenantId, use.lot_id) : await loadSerial(db, tenantId, use.serial_id);
    if (!source) continue;
    const sub = await backward(db, tenantId, use.lot_id != null ? "lot" : "serial", source, depth + 1, seen);
    consumed.push({ ...sub, quantity_used: Number(use.quantity), uom: use.uom, at: use.created_at, execution_id: Number(use.execution_id) });
  }
  node.made_by = { work_order: wo.number, consumed };
  return node;
}

async function traceTarget(db, tenantId, kind, ref, item) {
  const table = kind === "lot" ? "mes_lots" : "mes_serials";
  const numberColumn = kind === "lot" ? "lot_number" : "serial_number";
  let row;
  if (isId(ref) && !item) row = await queryOneAsync(db, `SELECT t.*, i.item_number FROM ${table} t JOIN pdm_items i ON i.id = t.item_id WHERE t.id = ? AND t.tenant_id = ?`, [Number(ref), Number(tenantId)]);
  else {
    const it = await itemByRef(db, tenantId, item);
    if (!it) throw bad(`item is needed to find a ${kind} by number (numbers are unique per item)`);
    row = kind === "serial"
      ? await findSerialByNumber(db, tenantId, it.id, ref)
      : await queryOneAsync(db, `SELECT t.*, i.item_number FROM ${table} t JOIN pdm_items i ON i.id = t.item_id WHERE t.item_id = ? AND t.${numberColumn} = ? AND t.tenant_id = ?`, [it.id, String(ref).trim().toUpperCase(), Number(tenantId)]);
    if (row && !row.item_number) row.item_number = it.item_number;
  }
  if (!row) throw identityNotFound(ref);
  const visible = await canReadRecord(db, { tenantId, objectType: kind === "lot" ? OBJECT_TYPES.lot : OBJECT_TYPES.serial, resource: R.identities, row });
  if (!visible) throw identityNotFound(ref);
  return row;
}

/** `kind` is "lot" or "serial"; `ref` an id, or a number with `item`. Both directions in one answer. */
export async function trace(db, tenantId, kind, ref, { item } = {}) {
  const row = await traceTarget(db, tenantId, kind, ref, item);
  return {
    ...(kind === "lot" ? lotNode(row) : serialNode(row)),
    forward: (await forward(db, tenantId, kind, row, 0, new Set())).used_in,
    split_from: (await backward(db, tenantId, kind, row, 0, new Set())).split_from ?? null,
    backward: (await backward(db, tenantId, kind, row, 0, new Set())).made_by,
    split_into: kind === "lot" ? (await forward(db, tenantId, kind, row, 0, new Set())).split_into : undefined,
    source_module: SOURCE_MODULE,
  };
}

// ── As-built against the MBOM (FR-012) ────────────────────────────────────────

/** The MBOM lines of a work order against what was consumed: required, used, and whether they match. */
export async function asBuilt(db, tenantId, woRef) {
  const wo = await getWorkOrderRow(db, tenantId, woRef);
  if (!wo) throw identityNotFound(woRef);
  await guardRecord(db, { tenantId, resource: R.workOrders, action: "read", objectType: OBJECT_TYPES.workOrder, row: wo });
  const lines = wo.mbom_revision_id == null
    ? []
    : await queryAllAsync(db, "SELECT find_number, child_object_id, quantity, uom FROM bom_lines WHERE bom_revision_id = ? AND tenant_id = ? AND line_status = 'ACTIVE' ORDER BY sequence, id", [wo.mbom_revision_id, Number(tenantId)]);
  const used = await queryAllAsync(db, `${SELECT_CONSUMPTION} WHERE c.work_order_id = ? ORDER BY c.id`, [wo.id]);
  const byItem = new Map();
  for (const u of used) {
    const key = String(u.item_number).toLowerCase();
    const entry = byItem.get(key) || { quantity: 0, sources: [] };
    entry.quantity += Number(u.quantity);
    entry.sources.push(u.lot_number ? { lot: u.lot_number, quantity: Number(u.quantity) } : { serial: u.serial_number, quantity: 1 });
    byItem.set(key, entry);
  }
  const quantity = Number(wo.quantity);
  const seen = new Set();
  const rows = lines.map((l) => {
    const key = String(l.child_object_id).toLowerCase();
    seen.add(key);
    const required = Number(l.quantity) * quantity;
    const got = byItem.get(key);
    const consumed = got?.quantity ?? 0;
    const status = consumed === 0 ? "NOT_USED" : Math.abs(consumed - required) <= 1e-6 ? "MATCH" : consumed < required ? "SHORT" : "OVER";
    return { find_number: l.find_number, item: l.child_object_id, required, uom: l.uom, consumed, status, sources: got?.sources ?? [] };
  });
  const extra = [...byItem.entries()].filter(([key]) => !seen.has(key)).map(([key, e]) => ({ item: used.find((u) => String(u.item_number).toLowerCase() === key).item_number, consumed: e.quantity, sources: e.sources }));
  return {
    work_order: wo.number,
    quantity,
    mbom_revision_id: wo.mbom_revision_id == null ? null : Number(wo.mbom_revision_id),
    lines: rows,
    not_in_mbom: extra,
    matches: rows.every((r) => r.status === "MATCH") && extra.length === 0,
    source_module: SOURCE_MODULE,
  };
}
