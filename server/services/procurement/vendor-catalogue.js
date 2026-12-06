// Vendor catalogue lists (docs/PROCUREMENT_REMAINING_ROUND.md): a vendor keeps its own list prices through the portal. Every change is a request the buyer approves, the same way
// profile and document changes are, so a price never changes behind the buyer's back. A list price is what the vendor says it charges; a contract price (an executed
// agreement) still wins where there is one, and the cheapest-vendor lookup says which of the two it used.
import { queryAllAsync, queryOneAsync, runAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { writeAuditAsync } from "../audit.js";
import { invalidProcurement, procurementNotFound } from "../mes-core/errors.js";
import * as v from "../mes-core/validation.js";
import { exponent, toMajor, toMinor } from "./currency.js";

const bad = (message, details) => invalidProcurement(message, details);
const DATE = /^\d{4}-\d{2}-\d{2}$/;
export const MAX_PENDING_CATALOGUE = 200;

const out = (r) => ({
  vendor: r.vendor_code, vendor_name: r.vendor_name, item: r.item_number, item_name: r.item_name, vendor_part_number: r.vendor_part_number || "", currency: r.currency,
  unit_price: toMajor(r.unit_price_minor, r.currency), unit_price_minor: Number(r.unit_price_minor), uom: r.uom,
  min_order_quantity: r.min_order_quantity == null ? null : Number(r.min_order_quantity), lead_time_days: r.lead_time_days == null ? null : Number(r.lead_time_days),
  valid_from: r.valid_from || null, valid_to: r.valid_to || null, updated_at: r.updated_at,
});

const SELECT = "SELECT c.*, vd.code AS vendor_code, vd.name AS vendor_name, i.item_number, i.name AS item_name FROM proc_vendor_catalogue c JOIN mes_vendors vd ON vd.id = c.vendor_id JOIN pdm_items i ON i.id = c.item_id";

/** The list prices on file, for the buyer (any vendor) or for one vendor. */
export async function listCatalogue(db, tenantId, { vendor, q } = {}) {
  const clauses = ["c.tenant_id = ?"];
  const params = [Number(tenantId)];
  if (vendor) { clauses.push("vd.code = ?"); params.push(String(vendor).trim().toUpperCase()); }
  if (q) { clauses.push("(i.item_number ILIKE ? OR i.name ILIKE ? OR c.vendor_part_number ILIKE ?)"); const like = `%${String(q).trim()}%`; params.push(like, like, like); }
  const rows = await queryAllAsync(db, `${SELECT} WHERE ${clauses.join(" AND ")} ORDER BY vd.code, i.item_number LIMIT 1000`, params);
  return { items: rows.map(out), total: rows.length };
}

/** Checks a requested entry and returns what would be stored; throws a plain message when it cannot be. */
export async function checkEntry(db, tenant, body = {}) {
  const action = String(body.action || "SET").trim().toUpperCase();
  if (!["SET", "REMOVE"].includes(action)) throw bad("action must be SET or REMOVE");
  const number = String(body.item ?? "").trim();
  if (!number) throw bad("item is required");
  const item = await queryOneAsync(db, "SELECT id, item_number FROM pdm_items WHERE tenant_id = ? AND lower(item_number) = lower(?)", [tenant, number]);
  if (!item) throw bad(`Item ${number} is not one of the customer's items`);
  if (action === "REMOVE") return { action, item };
  const currency = String(body.currency ?? "").trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw bad("currency must be a three-letter code such as INR");
  const price = Number(body.unit_price);
  if (!Number.isFinite(price) || price <= 0) throw bad("unit_price must be a number above zero");
  const minor = toMinor(price, currency);
  if (minor <= 0) throw bad(`unit_price is below the smallest ${currency} unit (${10 ** -exponent(currency)})`);
  if (minor > Number.MAX_SAFE_INTEGER / 1000) throw bad("unit_price is too large");
  const dates = {};
  for (const f of ["valid_from", "valid_to"]) {
    if (body[f] === undefined || body[f] === null || body[f] === "") { dates[f] = null; continue; }
    if (!DATE.test(String(body[f])) || Number.isNaN(Date.parse(`${body[f]}T00:00:00Z`))) throw bad(`${f} must be a date like 2027-01-31`);
    dates[f] = String(body[f]);
  }
  if (dates.valid_from && dates.valid_to && dates.valid_from > dates.valid_to) throw bad("valid_from must not be after valid_to");
  const min = body.min_order_quantity === undefined || body.min_order_quantity === null || body.min_order_quantity === "" ? null : Number(body.min_order_quantity);
  if (min != null && (!Number.isFinite(min) || min <= 0)) throw bad("min_order_quantity must be a number above zero");
  const lead = body.lead_time_days === undefined || body.lead_time_days === null || body.lead_time_days === "" ? null : v.wholeNumber(body.lead_time_days, { label: "lead_time_days", min: 0, max: 3650, fail: bad });
  return {
    action, item, currency, minor, ...dates, min, lead,
    uom: v.text(body.uom || "EA", { max: 20, label: "uom", fail: bad }) || "EA",
    part: v.text(body.vendor_part_number, { max: 80, label: "vendor_part_number", fail: bad }),
  };
}

/** Stores the approved entry (or removes it). Called when the buyer approves the vendor's request, and by the buyer directly. */
export async function applyEntry(db, tenantId, vendorCode, body, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const vendor = await queryOneAsync(db, "SELECT id, code FROM mes_vendors WHERE tenant_id = ? AND code = ?", [tenant, String(vendorCode).trim().toUpperCase()]);
  if (!vendor) throw procurementNotFound("Vendor", vendorCode);
  const e = await checkEntry(db, tenant, body);
  if (e.action === "REMOVE") {
    const gone = await runAsync(db, "DELETE FROM proc_vendor_catalogue WHERE tenant_id = ? AND vendor_id = ? AND item_id = ?", [tenant, vendor.id, e.item.id]);
    if (!gone.changes) throw bad(`${vendor.code} has no list price for ${e.item.item_number}`);
  } else {
    await runAsync(
      db,
      `INSERT INTO proc_vendor_catalogue (tenant_id, vendor_id, item_id, vendor_part_number, currency, unit_price_minor, uom, min_order_quantity, lead_time_days, valid_from, valid_to, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (tenant_id, vendor_id, item_id) DO UPDATE SET vendor_part_number = excluded.vendor_part_number, currency = excluded.currency, unit_price_minor = excluded.unit_price_minor, uom = excluded.uom,
         min_order_quantity = excluded.min_order_quantity, lead_time_days = excluded.lead_time_days, valid_from = excluded.valid_from, valid_to = excluded.valid_to, updated_at = excluded.updated_at`,
      [tenant, vendor.id, e.item.id, e.part, e.currency, e.minor, e.uom, e.min, e.lead, e.valid_from, e.valid_to, nowIso()]
    );
  }
  await writeAuditAsync(db, { actor, action: `procurement.catalogue.${e.action.toLowerCase()}`, resourceType: "mes_vendor", resourceId: vendor.id, ip, details: { vendor: vendor.code, item: e.item.item_number } });
  return (await listCatalogue(db, tenant, { vendor: vendor.code })).items.find((x) => x.item === e.item.item_number) || { vendor: vendor.code, item: e.item.item_number, removed: true };
}

/** The list price a vendor offers today for an item (inside its dates), or null. */
export async function currentListPrice(db, tenant, vendorId, itemId, on = new Date().toISOString().slice(0, 10)) {
  return queryOneAsync(db, "SELECT c.*, i.item_number FROM proc_vendor_catalogue c JOIN pdm_items i ON i.id = c.item_id WHERE c.tenant_id = ? AND c.vendor_id = ? AND c.item_id = ? AND (c.valid_from IS NULL OR c.valid_from <= ?) AND (c.valid_to IS NULL OR c.valid_to >= ?)", [tenant, vendorId, itemId, on, on]);
}
