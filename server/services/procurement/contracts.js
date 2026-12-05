// Price agreements and contracts (docs/PROCUREMENT_PHASE3.md): a vendor, items, a price with quantity breaks, the quantities allowed, the
// dates it is valid, and terms. A contract is made directly (an award's agreement is made by the award); both go to the ERP and come back
// executed through the same steps (send, confirm, cancel) on /purchase-agreements. The catalogue is what executed, valid agreements offer.
// Prices are decimals in major units, as in the bids they come from; a requisition turns them into minor units when it picks one.
import { exponent } from "./currency.js";
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { writeAuditAsync } from "../audit.js";
import { defaultOwnerOrg, guardCreate, listFilter } from "../access-control/engine.js";
import { invalidProcurement, procurementConflict, procurementNotFound } from "../mes-core/errors.js";
import { OBJECT_TYPES } from "../mes-core/constants.js";
import { agreementOut, agreementRow, agreementStep, allocate, requireNoHolds, vendorRow } from "../mes-core/procurement.js";
import { requireItem } from "../mes-core/tracking.js";
import * as v from "../mes-core/validation.js";
import { PROCUREMENT_RESOURCES as PR } from "./constants.js";

const bad = (message, details) => invalidProcurement(message, details);
const conflict = (message, details) => procurementConflict(message, details);
const today = () => new Date().toISOString().slice(0, 10);
const CURRENCY = /^[A-Z]{3}$/;

const price = (value, label) => {
  const n = Number(value);
  if (value === null || value === "" || value === undefined || !Number.isFinite(n) || n < 0 || n > 1e12) throw bad(`${label} must be a number of zero or more`);
  return n;
};
const optionalQuantity = (value, label) => {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0 || n > 1e9) throw bad(`${label} must be above zero`);
  return Math.round(n * 10000) / 10000;
};

/** Lines as typed in: [{ item, uom, unit_price, min_quantity, max_quantity, breaks: [{ from_quantity, unit_price }] }]. Returns clean lines or throws naming the line. */
async function cleanLines(db, tenant, input) {
  if (!Array.isArray(input) || !input.length) throw bad("lines is required: [{ item, unit_price }]");
  if (input.length > 2000) throw bad("A contract can have at most 2000 lines");
  const seen = new Set();
  const out = [];
  for (const [i, l] of input.entries()) {
    const at = `Line ${i + 1}`;
    const item = await requireItem(db, tenant, l.item);
    if (seen.has(Number(item.id))) throw bad(`${at}: item ${item.item_number} is on the contract twice`);
    seen.add(Number(item.id));
    const unit = price(l.unit_price, `${at} unit_price`);
    const min = optionalQuantity(l.min_quantity, `${at} min_quantity`);
    const max = optionalQuantity(l.max_quantity ?? l.quantity, `${at} max_quantity`);
    if (min != null && max != null && min > max) throw bad(`${at}: min_quantity is above max_quantity`);
    const breaks = (Array.isArray(l.breaks) ? l.breaks : []).map((b, n) => {
      const from = optionalQuantity(b.from_quantity, `${at} break ${n + 1} from_quantity`);
      if (from == null) throw bad(`${at} break ${n + 1}: from_quantity is required`);
      return { from_quantity: from, unit_price: price(b.unit_price, `${at} break ${n + 1} unit_price`) };
    });
    breaks.sort((a, b) => a.from_quantity - b.from_quantity);
    let last = unit;
    for (const [n, b] of breaks.entries()) {
      if (n > 0 && b.from_quantity === breaks[n - 1].from_quantity) throw bad(`${at}: two breaks start at ${b.from_quantity}`);
      if (b.unit_price > last + 1e-9) throw bad(`${at}: the price at ${b.from_quantity} (${b.unit_price}) is higher than at the smaller quantity (${last}); a quantity break cannot cost more`);
      last = b.unit_price;
    }
    out.push({ item, uom: v.text(l.uom || "EA", { max: 20, label: `${at} uom`, fail: bad }) || "EA", unit_price: unit, min_quantity: min, quantity: max, breaks });
  }
  return out;
}

async function writeLines(db, tenant, agreementId, lines) {
  for (const l of lines) {
    const made = await runAsync(db, "INSERT INTO proc_agreement_lines (tenant_id, agreement_id, item_id, uom, quantity, min_quantity, unit_price) VALUES (?, ?, ?, ?, ?, ?, ?)", [tenant, agreementId, l.item.id, l.uom, l.quantity, l.min_quantity, l.unit_price]);
    for (const b of l.breaks) await runAsync(db, "INSERT INTO proc_price_breaks (tenant_id, agreement_line_id, from_quantity, unit_price) VALUES (?, ?, ?, ?)", [tenant, Number(made.lastInsertId), b.from_quantity, b.unit_price]);
  }
}

function clean(body, current = null) {
  const pick = (key, fallback) => (body[key] === undefined ? fallback : body[key]);
  const title = v.text(pick("title", current?.title), { max: 200, label: "title", required: true, fail: bad });
  const from = v.dateText(pick("valid_from", current?.valid_from), { label: "valid_from", fail: bad });
  const to = v.dateText(pick("valid_to", current?.valid_to), { label: "valid_to", fail: bad });
  if (!from || !to) throw bad("A contract needs the dates it is valid from and to");
  if (to < from) throw bad("valid_to must be on or after valid_from");
  const currency = String(pick("currency", current?.currency) || "").trim().toUpperCase();
  if (!CURRENCY.test(currency)) throw bad("currency must be a three-letter code such as INR");
  return { title, from, to, currency, terms: v.text(pick("terms", current?.terms), { max: 4000, label: "terms", fail: bad }) };
}

export async function createContract(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  if (!actor?.id) throw bad("A user must be signed in");
  const vendor = await vendorRow(db, tenant, body.vendor);
  if (vendor.status !== "QUALIFIED") throw conflict(`Vendor ${vendor.code} is ${vendor.status.toLowerCase()}; a contract needs a qualified vendor`, { status: vendor.status });
  await requireNoHolds(db, tenant, vendor, null);
  const fields = clean(body);
  const lines = await cleanLines(db, tenant, body.lines);
  const owner = body.organization_id != null && body.organization_id !== "" ? Number(body.organization_id) : defaultOwnerOrg(null);
  await guardCreate(db, { tenantId: tenant, resource: PR.agreements, ownerOrg: owner });
  const id = await transactionAsync(db, () =>
    allocate(db, "mes_purchase_agreements", "PC", tenant, async (seq, number) => {
      const ts = nowIso();
      const made = await runAsync(db, "INSERT INTO mes_purchase_agreements (tenant_id, organization_id, seq, number, event_id, vendor_id, bid_id, status, total, currency, terms, kind, title, valid_from, valid_to, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, NULL, ?, NULL, 'DRAFT', 0, ?, ?, 'CONTRACT', ?, ?, ?, ?, ?, ?)", [tenant, owner, seq, number, vendor.id, fields.currency, fields.terms, fields.title, fields.from, fields.to, actor.id, ts, ts]);
      await writeLines(db, tenant, Number(made.lastInsertId), lines);
      return Number(made.lastInsertId);
    })
  );
  const row = await queryOneAsync(db, "SELECT * FROM mes_purchase_agreements WHERE id = ?", [id]);
  return agreementStep(db, tenant, row, {}, "create_contract", actor, ip, { vendor: vendor.code, valid_to: fields.to });
}

async function contractRow(db, tenant, ref, action = "read") {
  const row = await agreementRow(db, tenant, ref, action);
  if (row.kind !== "CONTRACT") throw procurementNotFound("Contract", ref);
  return row;
}

export async function getContract(db, tenantId, ref) {
  return agreementOut(db, (await contractRow(db, tenantId, ref)).id);
}

/** Change a contract that has not been sent to the ERP yet: its text, dates, and (when given) all its lines. */
export async function updateContract(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await contractRow(db, tenant, ref, "update");
  if (row.status !== "DRAFT") throw conflict(`A ${row.status.toLowerCase()} contract can no longer be edited; cancel it and make a new one`, { status: row.status });
  const fields = clean(body, row);
  const lines = body.lines === undefined ? null : await cleanLines(db, tenant, body.lines);
  await transactionAsync(db, async () => {
    await runAsync(db, "UPDATE mes_purchase_agreements SET title = ?, valid_from = ?, valid_to = ?, currency = ?, terms = ?, updated_at = ? WHERE id = ?", [fields.title, fields.from, fields.to, fields.currency, fields.terms, nowIso(), row.id]);
    if (lines) {
      await runAsync(db, "DELETE FROM proc_agreement_lines WHERE agreement_id = ?", [row.id]);
      await writeLines(db, tenant, row.id, lines);
    }
  });
  return agreementStep(db, tenant, await queryOneAsync(db, "SELECT * FROM mes_purchase_agreements WHERE id = ?", [row.id]), {}, "update_contract", actor, ip);
}

/** Load lines from a file: each row is added, or replaces the same item's line. All rows are checked first; none is saved when one is wrong. */
export async function importLines(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await contractRow(db, tenant, ref, "update");
  if (row.status !== "DRAFT") throw conflict(`A ${row.status.toLowerCase()} contract can no longer be edited`, { status: row.status });
  const incoming = await cleanLines(db, tenant, body.rows);
  const existing = await agreementOut(db, row.id);
  const merged = new Map(existing.lines.map((l) => [l.item_number.toLowerCase(), { item: { id: null, item_number: l.item_number }, uom: l.uom, unit_price: l.unit_price, min_quantity: l.min_quantity, quantity: l.quantity, breaks: l.breaks }]));
  const ids = new Map();
  for (const l of existing.lines) ids.set(l.item_number.toLowerCase(), (await requireItem(db, tenant, l.item_number)).id);
  for (const l of incoming) merged.set(l.item.item_number.toLowerCase(), l);
  const all = [...merged.entries()].map(([key, l]) => ({ ...l, item: { id: l.item.id ?? ids.get(key), item_number: l.item.item_number } }));
  await transactionAsync(db, async () => {
    await runAsync(db, "DELETE FROM proc_agreement_lines WHERE agreement_id = ?", [row.id]);
    await writeLines(db, tenant, row.id, all);
    await runAsync(db, "UPDATE mes_purchase_agreements SET updated_at = ? WHERE id = ?", [nowIso(), row.id]);
  });
  await writeAuditAsync(db, { actor, action: "procurement.contract.import", resourceType: OBJECT_TYPES.purchaseAgreement, resourceId: row.id, ip, details: { number: row.number, rows: incoming.length } });
  return agreementOut(db, row.id);
}

/** The price of an item for a quantity under one agreement: the base price, or the break that applies; says when the quantity or the date is outside what was agreed. */
export async function priceFor(db, tenantId, ref, { item, quantity } = {}) {
  const tenant = Number(tenantId);
  const row = await agreementRow(db, tenant, ref);
  const it = await requireItem(db, tenant, item);
  const q = Number(quantity);
  if (!(q > 0)) throw bad("quantity must be above zero");
  const line = await queryOneAsync(db, "SELECT * FROM proc_agreement_lines WHERE agreement_id = ? AND item_id = ?", [row.id, it.id]);
  if (!line) throw procurementNotFound(`Item ${it.item_number} on agreement ${row.number}`, it.item_number);
  const breaks = await queryAllAsync(db, "SELECT from_quantity, unit_price FROM proc_price_breaks WHERE agreement_line_id = ? ORDER BY from_quantity", [line.id]);
  const hit = [...breaks].reverse().find((b) => q >= Number(b.from_quantity));
  const warnings = [];
  if (line.min_quantity != null && q < Number(line.min_quantity)) warnings.push(`Below the minimum quantity ${Number(line.min_quantity)}`);
  if (line.quantity != null && q > Number(line.quantity)) warnings.push(`Above the quantity agreed (${Number(line.quantity)})`);
  if (row.valid_from && today() < row.valid_from) warnings.push(`Not valid before ${row.valid_from}`);
  if (row.valid_to && today() > row.valid_to) warnings.push(`Expired on ${row.valid_to}`);
  if (row.status !== "EXECUTED") warnings.push(`The agreement is ${row.status.toLowerCase()}, not executed`);
  return {
    agreement: row.number, item: it.item_number, quantity: q, uom: line.uom, currency: row.currency,
    unit_price: hit ? Number(hit.unit_price) : Number(line.unit_price), break_from: hit ? Number(hit.from_quantity) : null,
    amount: Math.round(q * (hit ? Number(hit.unit_price) : Number(line.unit_price)) * 10 ** exponent(row.currency)) / 10 ** exponent(row.currency), allowed: warnings.length === 0, warnings,
  };
}

/** What executed agreements offer today: one row per vendor and item, with the break prices; `quantity` shows the price at that quantity. */
export async function catalogue(db, tenantId, { q, vendor, quantity, page, pageSize } = {}) {
  const tenant = Number(tenantId);
  const on = today();
  const clauses = ["l.tenant_id = ?", "a.status = 'EXECUTED'", "(a.valid_from IS NULL OR a.valid_from <= ?)", "(a.valid_to IS NULL OR a.valid_to >= ?)"];
  const params = [tenant, on, on];
  if (q) {
    clauses.push("(i.item_number ILIKE ? OR i.name ILIKE ? OR vd.name ILIKE ?)");
    const like = `%${String(q).trim()}%`;
    params.push(like, like, like);
  }
  if (vendor) {
    clauses.push("vd.code = ?");
    params.push(String(vendor).trim().toUpperCase());
  }
  const access = await listFilter(db, { tenantId, resource: PR.agreements, objectType: OBJECT_TYPES.purchaseAgreement, orgColumn: "a.organization_id", idColumn: "a.id" });
  if (access) {
    clauses.push(access.sql);
    params.push(...access.params);
  }
  const { limit, offset } = v.pageOf({ page, pageSize });
  const from = "FROM proc_agreement_lines l JOIN mes_purchase_agreements a ON a.id = l.agreement_id JOIN mes_vendors vd ON vd.id = a.vendor_id JOIN pdm_items i ON i.id = l.item_id";
  const total = Number((await queryOneAsync(db, `SELECT COUNT(*) AS c ${from} WHERE ${clauses.join(" AND ")}`, params))?.c || 0);
  const rows = await queryAllAsync(db, `SELECT l.id, l.unit_price, l.uom, l.min_quantity, l.quantity, a.number AS agreement, a.currency, a.valid_to, vd.code AS vendor_code, vd.name AS vendor_name, i.item_number, i.name AS item_name ${from} WHERE ${clauses.join(" AND ")} ORDER BY i.item_number, a.number LIMIT ? OFFSET ?`, [...params, limit, offset]);
  const breaks = rows.length ? await queryAllAsync(db, `SELECT agreement_line_id, from_quantity, unit_price FROM proc_price_breaks WHERE agreement_line_id IN (${rows.map(() => "?").join(",")}) ORDER BY from_quantity`, rows.map((r) => r.id)) : [];
  const wanted = quantity === undefined || quantity === "" ? null : Number(quantity);
  return {
    items: rows.map((r) => {
      const own = breaks.filter((b) => Number(b.agreement_line_id) === Number(r.id)).map((b) => ({ from_quantity: Number(b.from_quantity), unit_price: Number(b.unit_price) }));
      const hit = wanted ? [...own].reverse().find((b) => wanted >= b.from_quantity) : null;
      return {
        agreement: r.agreement, vendor: r.vendor_code, vendor_name: r.vendor_name, item_number: r.item_number, item_name: r.item_name, uom: r.uom, currency: r.currency, valid_to: r.valid_to || null,
        unit_price: hit ? hit.unit_price : Number(r.unit_price), base_price: Number(r.unit_price), breaks: own, min_quantity: r.min_quantity == null ? null : Number(r.min_quantity), max_quantity: r.quantity == null ? null : Number(r.quantity),
      };
    }),
    total, page: Math.floor(offset / limit) + 1, page_size: limit,
  };
}
