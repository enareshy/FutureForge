// Identity at stock (docs/MES_EXECUTION_PROPOSAL.md, step E4b): renumbering a finished unit, splitting a lot, and barcode labels and scans.
//
//   renumber  a FINISHED serial can be given a new number, with a reason (AR-12). The old number is kept and still finds the unit (and its
//             genealogy); a number already used for the item, as a current or a previous number, is refused.
//   split     part of a lot becomes a lot of its own (for example one per pallet). Quantities are conserved: the source loses what the new lot
//             gets, stock placed in a location moves with it, and a recall of the parent includes the part split off.
//   labels    the text a label carries: LOT:<item>:<lot>, SER:<item>:<serial>, LOC:<code>, ITM:<item>. A scan resolves it to the record, with
//             where it is and whether it is expired, and rejects a code it does not know. A scan can also confirm a put-away.
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { writeAuditAsync } from "../audit.js";
import { guardRecord } from "../access-control/engine.js";
import { EVENT_CODES, OBJECT_TYPES, MES_CORE_RESOURCES as R, SOURCE_MODULE } from "./constants.js";
import { identityConflict, identityNotFound, invalidIdentity } from "./errors.js";
import { publishMesEvent } from "./events.js";
import { findSerialByNumber, getLot, getSerial, lotNumber, serialNumber } from "./identities.js";
import { receiveStock, requireLocation } from "./inventory.js";
import { requireItem } from "./tracking.js";
import * as v from "./validation.js";

const bad = (message, details) => invalidIdentity(message, details);
const isId = (ref) => /^[0-9]+$/.test(String(ref ?? "").trim());
const EPSILON = 1e-9;
const today = () => new Date().toISOString().slice(0, 10);

// ── Renumber a finished serial ────────────────────────────────────────────────

export async function renumberSerial(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = isId(ref) ? await queryOneAsync(db, "SELECT * FROM mes_serials WHERE id = ? AND tenant_id = ?", [Number(ref), tenant]) : null;
  if (!row) throw identityNotFound(ref);
  await guardRecord(db, { tenantId: tenant, resource: R.identities, action: "update", objectType: OBJECT_TYPES.serial, row });
  if (row.status !== "FINISHED") throw identityConflict(`Only a finished unit can be renumbered (this one is ${row.status.toLowerCase().replace("_", " ")})`, { status: row.status });
  const next = serialNumber(body.serial_number);
  const reason = v.text(body.reason, { max: 300, label: "reason", fail: bad });
  if (reason.length < 3) throw bad("Renumbering needs a reason");
  if (next === row.serial_number) throw bad("That is already the serial number");
  await transactionAsync(db, async () => {
    if (await findSerialByNumber(db, tenant, row.item_id, next)) throw identityConflict(`Serial number ${next} is already used for this item (as a current or previous number)`, { serial_number: next });
    const ts = nowIso();
    await runAsync(db, "INSERT INTO mes_serial_aliases (tenant_id, serial_id, item_id, serial_number, reason, renumbered_by, renumbered_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [tenant, row.id, row.item_id, row.serial_number, reason, actor?.id ?? null, ts]);
    await runAsync(db, "UPDATE mes_serials SET serial_number = ?, updated_at = ? WHERE id = ?", [next, ts, row.id]);
  });
  await writeAuditAsync(db, { actor, action: "mes.serial.renumber", resourceType: OBJECT_TYPES.serial, resourceId: row.id, ip, details: { from: row.serial_number, to: next, reason } });
  await publishMesEvent(db, { eventType: EVENT_CODES.SERIAL_RENUMBERED, objectType: OBJECT_TYPES.serial, objectId: row.id, tenantId: tenant, organizationId: row.organization_id, payload: { from: row.serial_number, to: next } }, actor);
  return getSerial(db, tenant, row.id);
}

// ── Split a lot ───────────────────────────────────────────────────────────────

/** Split `quantity` off a lot into a new lot `lot_number`. If the lot has stock in a location, `location` says which one the split part is in. */
export async function splitLot(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const source = isId(ref) ? await queryOneAsync(db, "SELECT * FROM mes_lots WHERE id = ? AND tenant_id = ?", [Number(ref), tenant]) : null;
  if (!source) throw identityNotFound(ref);
  await guardRecord(db, { tenantId: tenant, resource: R.identities, action: "update", objectType: OBJECT_TYPES.lot, row: source });
  const quantity = Number(body.quantity);
  if (!Number.isFinite(quantity) || quantity <= 0) throw bad("quantity must be a number above 0");
  const number = lotNumber(body.lot_number);
  let created;
  await transactionAsync(db, async () => {
    const lot = await queryOneAsync(db, "SELECT * FROM mes_lots WHERE id = ? FOR UPDATE", [source.id]);
    if (["SCRAPPED", "CONSUMED"].includes(lot.status)) throw identityConflict(`A ${lot.status.toLowerCase()} lot cannot be split`, { status: lot.status });
    if (quantity >= Number(lot.quantity_remaining) - EPSILON) throw identityConflict(`Lot ${lot.lot_number} has ${Number(lot.quantity_remaining)} left; split off less than that`, { remaining: Number(lot.quantity_remaining) });
    if (await queryOneAsync(db, "SELECT id FROM mes_lots WHERE tenant_id = ? AND item_id = ? AND lot_number = ?", [tenant, lot.item_id, number])) throw identityConflict(`Lot ${number} already exists for this item`, { lot_number: number });
    // Stock placed in locations moves with the part: give the location the part is in.
    const placed = await queryAllAsync(db, "SELECT location_id, SUM(quantity) AS q FROM mes_stock_movements WHERE lot_id = ? GROUP BY location_id HAVING SUM(quantity) > 0.000000001", [lot.id]);
    let location = null;
    if (placed.length) {
      if (body.location === undefined || body.location === null || body.location === "") throw bad("This lot has stock in a location: give the location the split part is in", { locations: placed.length });
      // the location the lot is already in: the split part stays there and no stock moves between places, so the right to change the lot
      // (checked by the route) is enough; any other location needs the right to change stock there
      const key = String(body.location).trim();
      const named = await queryOneAsync(db, `SELECT * FROM mes_stock_locations WHERE tenant_id = ? AND ${/^\d+$/.test(key) ? "id = ?" : "code = ?"}`, [tenant, /^\d+$/.test(key) ? Number(key) : key.toUpperCase()]);
      location = named && placed.some((p) => Number(p.location_id) === Number(named.id)) ? named : await requireLocation(db, tenant, body.location, "update");
      await queryAllAsync(db, "SELECT id FROM mes_stock_locations WHERE id = ? FOR UPDATE", [location.id]);
      const here = placed.find((p) => Number(p.location_id) === Number(location.id));
      if (!here || Number(here.q) < quantity - EPSILON) throw identityConflict(`Only ${here ? Number(here.q) : 0} of lot ${lot.lot_number} is at ${location.code}`, { on_hand: here ? Number(here.q) : 0 });
    }
    const ts = nowIso();
    await runAsync(db, "UPDATE mes_lots SET quantity_initial = quantity_initial - ?, quantity_remaining = quantity_remaining - ?, updated_at = ? WHERE id = ?", [quantity, quantity, ts, lot.id]);
    const result = await runAsync(
      db,
      `INSERT INTO mes_lots (tenant_id, organization_id, item_id, lot_number, source, quantity_initial, quantity_remaining, uom, status, expires_on, supplier_ref, work_order_id, split_from_lot_id, notes, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [tenant, lot.organization_id, lot.item_id, number, lot.source, quantity, quantity, lot.uom, lot.status, lot.expires_on, lot.supplier_ref, lot.work_order_id, lot.id, v.text(body.notes, { max: 500, label: "notes", fail: bad }), actor?.id ?? null, ts, ts]
    );
    created = Number(result.lastInsertId);
    if (location) {
      const why = `Split of lot ${lot.lot_number} into ${number}`;
      await runAsync(db, "INSERT INTO mes_stock_movements (tenant_id, organization_id, item_id, lot_id, location_id, kind, quantity, uom, reason, created_by, created_at) VALUES (?, ?, ?, ?, ?, 'ADJUST', ?, ?, ?, ?, ?)", [tenant, location.organization_id, lot.item_id, lot.id, location.id, -quantity, lot.uom, why, actor?.id ?? null, ts]);
      await runAsync(db, "INSERT INTO mes_stock_movements (tenant_id, organization_id, item_id, lot_id, location_id, kind, quantity, uom, reason, created_by, created_at) VALUES (?, ?, ?, ?, ?, 'RECEIPT', ?, ?, ?, ?, ?)", [tenant, location.organization_id, lot.item_id, created, location.id, quantity, lot.uom, why, actor?.id ?? null, ts]);
    }
  });
  await writeAuditAsync(db, { actor, action: "mes.lot.split", resourceType: OBJECT_TYPES.lot, resourceId: source.id, ip, details: { from: source.lot_number, to: number, quantity } });
  await publishMesEvent(db, { eventType: EVENT_CODES.LOT_SPLIT, objectType: OBJECT_TYPES.lot, objectId: source.id, tenantId: tenant, organizationId: source.organization_id, payload: { from: source.lot_number, to: number, quantity } }, actor);
  await publishMesEvent(db, { eventType: EVENT_CODES.LOT_CREATED, objectType: OBJECT_TYPES.lot, objectId: created, tenantId: tenant, organizationId: source.organization_id, payload: { lot: number, source: source.source, split_from: source.lot_number } }, actor);
  return { source: await getLot(db, tenant, source.id), created: await getLot(db, tenant, created) };
}

// ── Labels and scans ──────────────────────────────────────────────────────────

/** The text a label carries for a lot or serial. */
export async function labelFor(db, tenantId, kind, ref) {
  if (kind === "lot") {
    const lot = await getLot(db, tenantId, ref);
    return { type: "lot", code: `LOT:${lot.item_number}:${lot.lot_number}`, item_number: lot.item_number, lot_number: lot.lot_number, expires_on: lot.expires_on, source_module: SOURCE_MODULE };
  }
  const serial = await getSerial(db, tenantId, ref);
  return { type: "serial", code: `SER:${serial.item_number}:${serial.serial_number}`, item_number: serial.item_number, serial_number: serial.serial_number, source_module: SOURCE_MODULE };
}

async function stockOf(db, tenantId, where, params) {
  const rows = await queryAllAsync(
    db,
    `SELECT loc.code AS location, SUM(m.quantity) AS q FROM mes_stock_movements m JOIN mes_stock_locations loc ON loc.id = m.location_id
     WHERE m.tenant_id = ? AND ${where} GROUP BY loc.code HAVING ABS(SUM(m.quantity)) > 0.000000001 ORDER BY loc.code`,
    [Number(tenantId), ...params]
  );
  return rows.map((r) => ({ location: r.location, quantity: Number(r.q) }));
}

/**
 * Resolve what a scanner read. An unknown code is rejected, never ignored. With `action: "receive"`, `location` and `quantity` a scan of a
 * lot or serial also records the put-away (a scan of a location label can give `location` as its own code, `LOC:<code>`).
 */
export async function scan(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const code = String(body.code ?? "").trim();
  if (!code) throw bad("code is required: what the scanner read");
  const unknown = () => identityNotFound(code.slice(0, 80));
  const m = /^(LOT|SER|LOC|ITM):(.+)$/i.exec(code);
  if (!m) throw unknown();
  const kind = m[1].toUpperCase();
  const rest = m[2];
  if (["LOC", "ITM"].includes(kind) && body.action) throw bad("Scan a lot or serial label to put it away; a location or item label cannot be received");
  if (kind === "LOC") {
    const location = await requireLocation(db, tenant, rest).catch(() => null);
    if (!location) throw unknown();
    return { type: "location", code: location.code, name: location.name, status: location.status, source_module: SOURCE_MODULE };
  }
  if (kind === "ITM") {
    const item = await requireItem(db, tenant, rest).catch(() => null);
    if (!item) throw unknown();
    return { type: "item", item_number: item.item_number, name: item.name, on_hand: await stockOf(db, tenant, "m.item_id = ?", [item.id]), source_module: SOURCE_MODULE };
  }
  const cut = rest.lastIndexOf(":");
  if (cut < 1) throw unknown();
  const item = await requireItem(db, tenant, rest.slice(0, cut)).catch(() => null);
  if (!item) throw unknown();
  const number = rest.slice(cut + 1);
  let out;
  if (kind === "LOT") {
    const lot = await queryOneAsync(db, "SELECT * FROM mes_lots WHERE tenant_id = ? AND item_id = ? AND lot_number = ?", [tenant, item.id, number.toUpperCase()]);
    if (!lot) throw unknown();
    await guardRecord(db, { tenantId: tenant, resource: R.identities, action: "read", objectType: OBJECT_TYPES.lot, row: lot });
    const expired = Boolean(lot.expires_on) && lot.expires_on < today();
    out = { type: "lot", item_number: item.item_number, lot_number: lot.lot_number, status: lot.status, quantity_remaining: Number(lot.quantity_remaining), expires_on: lot.expires_on || null, expired, warnings: expired ? [`expired on ${lot.expires_on}`] : [], on_hand: await stockOf(db, tenant, "m.lot_id = ?", [lot.id]) };
  } else {
    const serial = await findSerialByNumber(db, tenant, item.id, number);
    if (!serial) throw unknown();
    await guardRecord(db, { tenantId: tenant, resource: R.identities, action: "read", objectType: OBJECT_TYPES.serial, row: serial });
    out = { type: "serial", item_number: item.item_number, serial_number: serial.serial_number, status: serial.status, renumbered_from: number.toUpperCase() !== serial.serial_number ? number.toUpperCase() : null, warnings: [], on_hand: await stockOf(db, tenant, "m.serial_id = ?", [serial.id]) };
  }
  if (body.action !== undefined && body.action !== null && body.action !== "") {
    if (body.action !== "receive") throw bad('action can only be "receive" (a put-away)');
    const where = String(body.location ?? "").replace(/^LOC:/i, "");
    out.movement = await receiveStock(db, tenant, { item: item.item_number, ...(kind === "LOT" ? { lot_number: out.lot_number } : { serial_number: out.serial_number }), quantity: body.quantity ?? (kind === "SER" ? 1 : undefined), location: where, reason: "Scanned put-away" }, actor, ip);
  }
  return { ...out, source_module: SOURCE_MODULE };
}
