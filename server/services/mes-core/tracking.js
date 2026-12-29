// How an item is tracked (docs/MES_EXECUTION_PROPOSAL.md, step E2): not at all (NONE), by a serial number per unit (SERIAL), or by lot (LOT,
// a quantity of interchangeable parts under one number: ten nuts can be one lot). Set per item, with an optional shelf life (a lot made or
// received gets an expiry that many days on) and, for serial items, the pattern serial numbers are generated from.
//
// A pattern is text with tokens: {item} the item number, {yy} and {yyyy} the year, {wo} the work order number, and {seq:N} the next
// sequence number of the item, zero-padded to N digits (default 5). {seq} is required: it is what keeps generated numbers unique, and the
// counter lives in the database (one atomic UPDATE), so two operators generating at once never get the same number.
// An item's tracking follows the item: reading and changing it needs the item to be readable (PDM item access) and the tracking permission.
import { queryAllAsync, queryOneAsync, runAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { writeAuditAsync } from "../audit.js";
import { listFilter, requireRecordById } from "../access-control/engine.js";
import { EVENT_CODES, MES_CORE_RESOURCES, SERIAL_PATTERN_TOKENS, TRACKING_MODES } from "./constants.js";
import { invalidTracking, trackingConflict } from "./errors.js";
import { publishMesEvent } from "./events.js";
import * as v from "./validation.js";
import { HttpError } from "../../validation.js";

const bad = (message, details) => invalidTracking(message, details);
const isId = (ref) => /^[0-9]+$/.test(String(ref).trim());
const PDM_ITEM = { objectType: "pdm_item", resource: "iam.pdm.items" };

export function publicTracking(row, item) {
  return {
    item_id: Number(item.id),
    item_number: item.item_number,
    item_name: item.name,
    mode: row?.mode ?? "NONE",
    shelf_life_days: row?.shelf_life_days == null ? null : Number(row.shelf_life_days),
    serial_pattern: row?.serial_pattern || null,
    serial_next: row ? Number(row.serial_next) : null,
    stock_controlled: row?.stock_controlled === true,
    configured: Boolean(row),
  };
}

/**
 * An item by id or number, for a caller who may read it (otherwise "not found"). `fromRecord`: the item comes from a record the caller is already allowed
 * to act on (a purchase order line being received), so it is looked up without the product-data check.
 */
export async function requireItem(db, tenantId, ref, { fromRecord = false } = {}) {
  const key = String(ref ?? "").trim();
  let row;
  if (fromRecord) {
    row = await queryOneAsync(db, `SELECT * FROM pdm_items WHERE tenant_id = ? AND ${isId(key) ? "id = ?" : "lower(item_number) = lower(?)"}`, [Number(tenantId), key]);
    if (!row) throw new HttpError(404, "Item not found", { ref: key });
    return row;
  }
  if (isId(key)) {
    row = await requireRecordById(db, {
      tenantId,
      objectType: PDM_ITEM.objectType,
      id: key,
      resource: PDM_ITEM.resource,
      notFound: () => new HttpError(404, "Item not found", { ref: key }),
    });
  } else {
    const found = await queryOneAsync(db, "SELECT id FROM pdm_items WHERE tenant_id = ? AND lower(item_number) = lower(?)", [Number(tenantId), key]);
    if (!found) throw new HttpError(404, "Item not found", { ref: key });
    row = await requireRecordById(db, { tenantId, objectType: PDM_ITEM.objectType, id: found.id, resource: PDM_ITEM.resource, notFound: () => new HttpError(404, "Item not found", { ref: key }) });
  }
  return row;
}

/** The tracking of an item, internally (no access check): the stored row, or null for an item never configured (= NONE). */
export function trackingRow(db, tenantId, itemId) {
  return queryOneAsync(db, "SELECT * FROM mes_item_tracking WHERE tenant_id = ? AND item_id = ?", [Number(tenantId), Number(itemId)]);
}

export async function trackingModeOf(db, tenantId, itemId) {
  if (itemId == null) return { mode: "NONE", row: null };
  const row = await trackingRow(db, tenantId, itemId);
  return { mode: row?.mode ?? "NONE", row };
}

export function validatePattern(pattern) {
  const text = String(pattern ?? "").trim();
  if (!text) return "";
  if (text.length > 80) throw bad("serial_pattern may be at most 80 characters");
  const tokens = [...text.matchAll(/\{([^}]*)\}/g)].map((m) => m[1]);
  let hasSeq = false;
  for (const token of tokens) {
    const parts = token.split(":");
    const [name, width] = parts;
    if (parts.length > 2) throw bad(`{${token}}: a token takes at most one value (for example {seq:4})`);
    if (!SERIAL_PATTERN_TOKENS.includes(name)) throw bad(`Unknown token {${token}} in serial_pattern (use ${SERIAL_PATTERN_TOKENS.map((t) => `{${t}}`).join(", ")})`);
    if (width !== undefined && (name !== "seq" || !/^[1-9]\d?$/.test(width) || Number(width) > 12)) throw bad(`{${token}}: only {seq:N} takes a width, from 1 to 12`);
    if (name === "seq") hasSeq = true;
  }
  if (!hasSeq) throw bad("serial_pattern needs {seq}: it is what keeps generated serial numbers unique");
  const stripped = text.replace(/\{[^}]*\}/g, "");
  if (/[{}]/.test(stripped) || /[^A-Za-z0-9._\-/ ]/.test(stripped)) throw bad("Outside the tokens, serial_pattern may hold only letters, digits, dot, dash, underscore, slash and space");
  return text;
}

/** Render a pattern for one sequence number. */
export function renderSerial(pattern, { item, workOrder = "", sequence, now = new Date() }) {
  const year = String(now.getUTCFullYear());
  return pattern.replace(/\{([^}]*)\}/g, (_, token) => {
    const [name, width] = token.split(":");
    if (name === "item") return item;
    if (name === "yy") return year.slice(2);
    if (name === "yyyy") return year;
    if (name === "wo") return workOrder;
    return String(sequence).padStart(Number(width) || 5, "0");
  });
}

/**
 * Reserve `count` sequence numbers of an item and return the serial numbers they make. Call inside a transaction: the reservation is one
 * UPDATE, so concurrent callers get disjoint ranges; if the transaction rolls back the numbers are simply skipped (gaps are allowed).
 */
export async function generateSerials(db, tenantId, item, tracking, count, { workOrder = "" } = {}) {
  if (!tracking?.serial_pattern) throw bad(`Item ${item.item_number} has no serial_pattern, so serial numbers cannot be generated; enter them instead`);
  const row = await queryOneAsync(db, "UPDATE mes_item_tracking SET serial_next = serial_next + ?, updated_at = ? WHERE id = ? AND tenant_id = ? RETURNING serial_next", [Number(count), nowIso(), tracking.id, Number(tenantId)]);
  const first = Number(row.serial_next) - Number(count);
  return Array.from({ length: count }, (_, i) => renderSerial(tracking.serial_pattern, { item: item.item_number, workOrder, sequence: first + i }));
}

export async function getTracking(db, tenantId, itemRef) {
  const item = await requireItem(db, tenantId, itemRef);
  return publicTracking(await trackingRow(db, tenantId, item.id), item);
}

export async function listTracking(db, tenantId, { mode, q, configured, page, pageSize } = {}) {
  const clauses = ["i.tenant_id = ?"];
  const params = [Number(tenantId)];
  if (mode) {
    const wanted = v.oneOf(mode, TRACKING_MODES, { label: "mode", fail: bad });
    clauses.push(wanted === "NONE" ? "(t.mode IS NULL OR t.mode = 'NONE')" : "t.mode = ?");
    if (wanted !== "NONE") params.push(wanted);
  }
  if (String(configured) === "true") clauses.push("t.id IS NOT NULL");
  if (q) {
    clauses.push("(i.item_number ILIKE ? OR i.name ILIKE ?)");
    params.push(`%${String(q).trim()}%`, `%${String(q).trim()}%`);
  }
  const access = await listFilter(db, { tenantId, resource: PDM_ITEM.resource, objectType: PDM_ITEM.objectType, orgColumn: "i.organization_id", idColumn: "i.id" });
  if (access) {
    clauses.push(access.sql);
    params.push(...access.params);
  }
  const { limit, offset } = v.pageOf({ page, pageSize });
  const from = `FROM pdm_items i LEFT JOIN mes_item_tracking t ON t.item_id = i.id WHERE ${clauses.join(" AND ")}`;
  const total = Number((await queryOneAsync(db, `SELECT COUNT(*) AS c ${from}`, params))?.c || 0);
  const rows = await queryAllAsync(
    db,
    `SELECT i.id AS iid, i.item_number, i.name, t.* ${from} ORDER BY i.item_number LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );
  return {
    items: rows.map((r) => publicTracking(r.id == null ? null : r, { id: r.iid, item_number: r.item_number, name: r.name })),
    total,
    page: Math.floor(offset / limit) + 1,
    page_size: limit,
  };
}

export async function setTracking(db, tenantId, itemRef, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const item = await requireItem(db, tenant, itemRef);
  const existing = await trackingRow(db, tenant, item.id);
  const mode = v.oneOf(body.mode ?? existing?.mode, TRACKING_MODES, { label: "mode", fail: bad });
  const shelf = body.shelf_life_days === undefined ? existing?.shelf_life_days ?? null : body.shelf_life_days;
  let shelfLifeDays = null;
  if (shelf !== null && shelf !== "") {
    shelfLifeDays = Number(shelf);
    if (!Number.isInteger(shelfLifeDays) || shelfLifeDays < 1 || shelfLifeDays > 36500) throw bad("shelf_life_days must be a whole number of days, 1 or more");
  }
  if (existing && existing.mode !== mode) {
    const used = await queryOneAsync(db, "SELECT (SELECT COUNT(*) FROM mes_serials WHERE item_id = ?) AS serials, (SELECT COUNT(*) FROM mes_lots WHERE item_id = ?) AS lots", [item.id, item.id]);
    if (Number(used.serials) > 0 || Number(used.lots) > 0) throw trackingConflict("The tracking mode cannot change once serials or lots exist for the item", { serials: Number(used.serials), lots: Number(used.lots) });
  }
  const pattern = validatePattern(body.serial_pattern === undefined ? existing?.serial_pattern : body.serial_pattern);
  if (pattern && mode !== "SERIAL") throw bad("serial_pattern only applies to a serial-tracked item");
  if (mode === "NONE" && shelfLifeDays != null) throw bad("An untracked item has no shelf life");
  const stockControlled = body.stock_controlled === undefined ? existing?.stock_controlled === true : body.stock_controlled === true;
  const ts = nowIso();
  if (existing) {
    await runAsync(db, "UPDATE mes_item_tracking SET mode = ?, shelf_life_days = ?, serial_pattern = ?, stock_controlled = ?, updated_by = ?, updated_at = ? WHERE id = ?", [mode, shelfLifeDays, pattern, stockControlled, actor?.id ?? null, ts, existing.id]);
  } else {
    await runAsync(db, "INSERT INTO mes_item_tracking (tenant_id, item_id, mode, shelf_life_days, serial_pattern, stock_controlled, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", [tenant, item.id, mode, shelfLifeDays, pattern, stockControlled, actor?.id ?? null, ts, ts]);
  }
  const row = await trackingRow(db, tenant, item.id);
  await writeAuditAsync(db, { actor, action: "mes.tracking.set", resourceType: "pdm_item", resourceId: item.id, ip, details: { item: item.item_number, mode, shelf_life_days: shelfLifeDays, serial_pattern: pattern || null, was: existing?.mode ?? null } });
  await publishMesEvent(db, { eventType: EVENT_CODES.TRACKING_CHANGED, objectType: "pdm_item", objectId: item.id, tenantId: tenant, organizationId: item.organization_id, payload: { item: item.item_number, mode } }, actor);
  return publicTracking(row, item);
}

export const trackingResource = MES_CORE_RESOURCES.tracking;
