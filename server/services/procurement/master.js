// Procurement master data: the vendor profile, vendor documents, the approved vendor list, categories, payment terms, tax profiles and
// codes, and the customer's settings. The vendor itself (status, qualification) stays in mes-core/procurement.js.
import { queryAllAsync, queryOneAsync, runAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { writeAuditAsync } from "../audit.js";
import { invalidProcurement, procurementConflict, procurementNotFound } from "../mes-core/errors.js";
import { vendorRow } from "../mes-core/procurement.js";
import * as v from "../mes-core/validation.js";
import { lapseDate, vendorHolds } from "./eligibility.js";

const bad = (message, details) => invalidProcurement(message, details);
const conflict = (message, details) => procurementConflict(message, details);
const RISKS = ["", "LOW", "MEDIUM", "HIGH"];
const AVL_STATUSES = ["PREFERRED", "APPROVED", "TRIAL", "BLOCKED"];
const SPLITS = ["SINGLE", "CGST_SGST", "IGST"];
const ORDER_MODES = ["PLATFORM", "ERP"];
const MATCH_MODES = ["PRIORITY", "SPECIFIC", "ALL"];
const GSTIN = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const PAN = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
const CURRENCY = /^[A-Z]{3}$/;
const flag = (value) => value === true || value === "true" || value === 1 || value === "1";

// ── Vendor profile ────────────────────────────────────────────────────────────

const PROFILE_TEXT = { legal_name: 200, address: 1000, email: 200, phone: 50, incoterms: 20, finance_reference: 100 };

export async function vendorProfile(db, tenantId, ref) {
  const row = await vendorRow(db, tenantId, ref);
  const lapses = await lapseDate(db, tenantId, row.id);
  const holds = await vendorHolds(db, tenantId, row.id);
  return {
    id: Number(row.id), code: row.code, name: row.name, status: row.status,
    legal_name: row.legal_name || "", tax_id: row.tax_id || "", pan: row.pan || "", address: row.address || "", email: row.email || "", phone: row.phone || "",
    country: row.country || "", currency: row.currency || "", incoterms: row.incoterms || "",
    category_id: row.category_id == null ? null : Number(row.category_id), payment_terms_id: row.payment_terms_id == null ? null : Number(row.payment_terms_id),
    risk: row.risk || "", risk_review_on: row.risk_review_on || null, finance_reference: row.finance_reference || "",
    qualification_lapses_on: lapses, holds, usable: row.status === "QUALIFIED" && holds.length === 0,
  };
}

async function own(db, tenant, table, id, what) {
  if (id == null || id === "") return null;
  const row = await queryOneAsync(db, `SELECT id FROM ${table} WHERE id = ? AND tenant_id = ?`, [Number(id), Number(tenant)]);
  if (!row) throw bad(`${what} ${id} does not exist`);
  return Number(row.id);
}

export async function updateVendorProfile(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await vendorRow(db, tenant, ref, "update");
  const next = {};
  for (const [field, max] of Object.entries(PROFILE_TEXT)) next[field] = body[field] === undefined ? row[field] || "" : v.text(body[field], { max, label: field, fail: bad });
  next.country = body.country === undefined ? row.country || "" : v.text(body.country, { max: 2, label: "country", fail: bad }).toUpperCase();
  next.currency = body.currency === undefined ? row.currency || "" : v.text(body.currency, { max: 3, label: "currency", fail: bad }).toUpperCase();
  if (next.currency && !CURRENCY.test(next.currency)) throw bad("currency must be a three-letter code such as INR");
  next.tax_id = body.tax_id === undefined ? row.tax_id || "" : v.text(body.tax_id, { max: 20, label: "tax_id", fail: bad }).toUpperCase();
  next.pan = body.pan === undefined ? row.pan || "" : v.text(body.pan, { max: 10, label: "pan", fail: bad }).toUpperCase();
  if (next.country === "IN") {
    if (next.tax_id && !GSTIN.test(next.tax_id)) throw bad("tax_id must be a 15-character GSTIN");
    if (next.pan && !PAN.test(next.pan)) throw bad("pan must be 10 characters, for example ABCDE1234F");
    if (next.tax_id && next.pan && next.tax_id.slice(2, 12) !== next.pan) throw bad("The PAN must be the same as characters 3 to 12 of the GSTIN");
  }
  next.risk = body.risk === undefined ? row.risk || "" : v.oneOf(body.risk || "", RISKS, { label: "risk", fail: bad }).trim();
  next.risk_review_on = body.risk_review_on === undefined ? row.risk_review_on || null : v.dateText(body.risk_review_on, { label: "risk_review_on", fail: bad }) || null;
  next.category_id = body.category_id === undefined ? row.category_id : await own(db, tenant, "proc_categories", body.category_id, "Category");
  next.payment_terms_id = body.payment_terms_id === undefined ? row.payment_terms_id : await own(db, tenant, "proc_payment_terms", body.payment_terms_id, "Payment terms");
  const fields = Object.keys(next);
  await runAsync(db, `UPDATE mes_vendors SET ${fields.map((f) => `${f} = ?`).join(", ")}, updated_at = ? WHERE id = ?`, [...fields.map((f) => next[f]), nowIso(), row.id]);
  await writeAuditAsync(db, { actor, action: "procurement.vendor.profile", resourceType: "mes_vendor", resourceId: row.id, ip, details: { code: row.code, fields: fields.filter((f) => body[f] !== undefined) } });
  return vendorProfile(db, tenant, row.id);
}

// ── Vendor documents ──────────────────────────────────────────────────────────

const publicDocument = (r) => ({
  id: Number(r.id), vendor_id: Number(r.vendor_id), kind: r.kind, title: r.title, number: r.number, issued_on: r.issued_on || null, expires_on: r.expires_on || null,
  required_for_qualification: r.required_for_qualification === true, file_reference: r.file_reference, note: r.note,
  expired: !!r.expires_on && r.expires_on < new Date().toISOString().slice(0, 10), created_at: r.created_at,
});

export async function listDocuments(db, tenantId, vendorRef) {
  const vendor = await vendorRow(db, tenantId, vendorRef);
  const rows = await queryAllAsync(db, "SELECT * FROM proc_vendor_documents WHERE tenant_id = ? AND vendor_id = ? ORDER BY expires_on NULLS LAST, id", [Number(tenantId), vendor.id]);
  return { items: rows.map(publicDocument) };
}

function documentFields(body, existing = {}) {
  const pick = (name, max) => (body[name] === undefined ? existing[name] || "" : v.text(body[name], { max, label: name, fail: bad }));
  const kind = body.kind === undefined ? existing.kind : v.text(body.kind, { max: 80, label: "kind", required: true, fail: bad });
  if (!kind) throw bad("kind is required, for example ISO 9001 certificate");
  const issued = body.issued_on === undefined ? existing.issued_on || "" : v.dateText(body.issued_on, { label: "issued_on", fail: bad });
  const expires = body.expires_on === undefined ? existing.expires_on || "" : v.dateText(body.expires_on, { label: "expires_on", fail: bad });
  if (issued && expires && expires < issued) throw bad("expires_on cannot be before issued_on");
  const required = body.required_for_qualification === undefined ? existing.required_for_qualification === true : flag(body.required_for_qualification);
  if (required && !expires) throw bad("A document required for qualification needs an expiry date");
  return { kind, title: pick("title", 200), number: pick("number", 100), issued_on: issued || null, expires_on: expires || null, required_for_qualification: required, file_reference: pick("file_reference", 500), note: pick("note", 1000) };
}

export async function addDocument(db, tenantId, vendorRef, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const vendor = await vendorRow(db, tenant, vendorRef, "update");
  const f = documentFields(body);
  const ts = nowIso();
  const created = await runAsync(
    db,
    "INSERT INTO proc_vendor_documents (tenant_id, vendor_id, kind, title, number, issued_on, expires_on, required_for_qualification, file_reference, note, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [tenant, vendor.id, f.kind, f.title, f.number, f.issued_on, f.expires_on, f.required_for_qualification, f.file_reference, f.note, actor?.id ?? null, ts, ts]
  );
  await writeAuditAsync(db, { actor, action: "procurement.vendor.document.add", resourceType: "mes_vendor", resourceId: vendor.id, ip, details: { code: vendor.code, kind: f.kind } });
  return publicDocument(await queryOneAsync(db, "SELECT * FROM proc_vendor_documents WHERE id = ?", [Number(created.lastInsertId)]));
}

async function documentOf(db, tenant, vendor, id) {
  const row = await queryOneAsync(db, "SELECT * FROM proc_vendor_documents WHERE id = ? AND tenant_id = ? AND vendor_id = ?", [Number(id), Number(tenant), vendor.id]);
  if (!row) throw procurementNotFound("Document", id);
  return row;
}

export async function updateDocument(db, tenantId, vendorRef, id, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const vendor = await vendorRow(db, tenant, vendorRef, "update");
  const row = await documentOf(db, tenant, vendor, id);
  const f = documentFields(body, row);
  await runAsync(
    db,
    "UPDATE proc_vendor_documents SET kind = ?, title = ?, number = ?, issued_on = ?, expires_on = ?, required_for_qualification = ?, file_reference = ?, note = ?, updated_at = ? WHERE id = ?",
    [f.kind, f.title, f.number, f.issued_on, f.expires_on, f.required_for_qualification, f.file_reference, f.note, nowIso(), row.id]
  );
  await writeAuditAsync(db, { actor, action: "procurement.vendor.document.update", resourceType: "mes_vendor", resourceId: vendor.id, ip, details: { code: vendor.code, document: Number(row.id) } });
  return publicDocument(await queryOneAsync(db, "SELECT * FROM proc_vendor_documents WHERE id = ?", [row.id]));
}

export async function deleteDocument(db, tenantId, vendorRef, id, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const vendor = await vendorRow(db, tenant, vendorRef, "update");
  const row = await documentOf(db, tenant, vendor, id);
  await runAsync(db, "DELETE FROM proc_vendor_documents WHERE id = ?", [row.id]);
  await writeAuditAsync(db, { actor, action: "procurement.vendor.document.delete", resourceType: "mes_vendor", resourceId: vendor.id, ip, details: { code: vendor.code, document: Number(row.id), kind: row.kind } });
  return { deleted: true };
}

// ── Approved vendor list ──────────────────────────────────────────────────────

const publicListing = (r) => ({
  id: Number(r.id), vendor_id: Number(r.vendor_id), item_id: r.item_id == null ? null : Number(r.item_id), item_number: r.item_number || null,
  category_id: r.category_id == null ? null : Number(r.category_id), category_code: r.category_code || null, status: r.status, reason: r.reason, set_at: r.set_at,
});
const LISTING_SELECT = "SELECT a.*, i.item_number, c.code AS category_code FROM proc_vendor_items a LEFT JOIN pdm_items i ON i.id = a.item_id LEFT JOIN proc_categories c ON c.id = a.category_id";

export async function listApproved(db, tenantId, vendorRef) {
  const vendor = await vendorRow(db, tenantId, vendorRef);
  const rows = await queryAllAsync(db, `${LISTING_SELECT} WHERE a.tenant_id = ? AND a.vendor_id = ? ORDER BY a.id`, [Number(tenantId), vendor.id]);
  return { items: rows.map(publicListing) };
}

/** Set a vendor's standing for one item (by item number or id) or one category. Setting it again changes it. A block needs a reason. */
export async function setApproved(db, tenantId, vendorRef, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const vendor = await vendorRow(db, tenant, vendorRef, "update");
  const status = v.oneOf(body.status, AVL_STATUSES, { label: "status", fail: bad });
  const reason = v.text(body.reason, { max: 500, label: "reason", fail: bad });
  if (status === "BLOCKED" && reason.length < 3) throw bad("A block needs a reason");
  const hasItem = body.item !== undefined && body.item !== null && body.item !== "";
  const hasCategory = body.category_id !== undefined && body.category_id !== null && body.category_id !== "";
  if (hasItem === hasCategory) throw bad("Give either an item or a category");
  let itemId = null;
  let categoryId = null;
  if (hasItem) {
    const key = String(body.item).trim();
    const item = /^[0-9]+$/.test(key)
      ? await queryOneAsync(db, "SELECT id FROM pdm_items WHERE id = ? AND tenant_id = ?", [Number(key), tenant])
      : await queryOneAsync(db, "SELECT id FROM pdm_items WHERE item_number = ? AND tenant_id = ?", [key, tenant]);
    if (!item) throw bad(`Item ${key} does not exist`);
    itemId = Number(item.id);
  } else {
    categoryId = await own(db, tenant, "proc_categories", body.category_id, "Category");
  }
  const existing = itemId
    ? await queryOneAsync(db, "SELECT id FROM proc_vendor_items WHERE vendor_id = ? AND item_id = ?", [vendor.id, itemId])
    : await queryOneAsync(db, "SELECT id FROM proc_vendor_items WHERE vendor_id = ? AND category_id = ?", [vendor.id, categoryId]);
  if (existing) await runAsync(db, "UPDATE proc_vendor_items SET status = ?, reason = ?, set_by = ?, set_at = ? WHERE id = ?", [status, reason, actor?.id ?? null, nowIso(), existing.id]);
  else await runAsync(db, "INSERT INTO proc_vendor_items (tenant_id, vendor_id, item_id, category_id, status, reason, set_by) VALUES (?, ?, ?, ?, ?, ?, ?)", [tenant, vendor.id, itemId, categoryId, status, reason, actor?.id ?? null]);
  await writeAuditAsync(db, { actor, action: "procurement.vendor.avl", resourceType: "mes_vendor", resourceId: vendor.id, ip, details: { code: vendor.code, item_id: itemId, category_id: categoryId, status, reason } });
  return listApproved(db, tenant, vendor.id);
}

export async function removeApproved(db, tenantId, vendorRef, id, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const vendor = await vendorRow(db, tenant, vendorRef, "update");
  const row = await queryOneAsync(db, "SELECT id FROM proc_vendor_items WHERE id = ? AND tenant_id = ? AND vendor_id = ?", [Number(id), tenant, vendor.id]);
  if (!row) throw procurementNotFound("Approved list entry", id);
  await runAsync(db, "DELETE FROM proc_vendor_items WHERE id = ?", [row.id]);
  await writeAuditAsync(db, { actor, action: "procurement.vendor.avl.remove", resourceType: "mes_vendor", resourceId: vendor.id, ip, details: { code: vendor.code, entry: Number(row.id) } });
  return listApproved(db, tenant, vendor.id);
}

/** Which vendors may supply an item: the approved list, best standing first. Blocked vendors are listed last and marked. */
export async function vendorsForItem(db, tenantId, itemRef) {
  const key = String(itemRef ?? "").trim();
  const item = /^[0-9]+$/.test(key)
    ? await queryOneAsync(db, "SELECT id, item_number FROM pdm_items WHERE id = ? AND tenant_id = ?", [Number(key), Number(tenantId)])
    : await queryOneAsync(db, "SELECT id, item_number FROM pdm_items WHERE item_number = ? AND tenant_id = ?", [key, Number(tenantId)]);
  if (!item) throw procurementNotFound("Item", itemRef);
  const rows = await queryAllAsync(
    db,
    `SELECT a.status, a.reason, vd.id, vd.code, vd.name, vd.status AS vendor_status FROM proc_vendor_items a JOIN mes_vendors vd ON vd.id = a.vendor_id
      WHERE a.tenant_id = ? AND a.item_id = ? ORDER BY CASE a.status WHEN 'PREFERRED' THEN 1 WHEN 'APPROVED' THEN 2 WHEN 'TRIAL' THEN 3 ELSE 4 END, vd.code`,
    [Number(tenantId), item.id]
  );
  return { item: item.item_number, items: rows.map((r) => ({ vendor_id: Number(r.id), code: r.code, name: r.name, vendor_status: r.vendor_status, standing: r.status, reason: r.reason })) };
}

// ── Categories, payment terms, tax ────────────────────────────────────────────

async function list(db, table, tenant, order = "code") {
  return { items: await queryAllAsync(db, `SELECT * FROM ${table} WHERE tenant_id = ? ORDER BY ${order}`, [Number(tenant)]) };
}
async function uniqueCode(db, table, tenant, code, extra = "") {
  if (await queryOneAsync(db, `SELECT id FROM ${table} WHERE tenant_id = ? AND code = ? ${extra}`, [Number(tenant), code])) throw conflict(`${code} already exists`);
}

export const listCategories = (db, tenant) => list(db, "proc_categories", tenant);
export async function saveCategory(db, tenantId, body = {}, actor = null, ip = null, id = null) {
  const tenant = Number(tenantId);
  const name = v.text(body.name, { max: 200, label: "name", required: true, fail: bad });
  if (id) {
    const row = await queryOneAsync(db, "SELECT * FROM proc_categories WHERE id = ? AND tenant_id = ?", [Number(id), tenant]);
    if (!row) throw procurementNotFound("Category", id);
    await runAsync(db, "UPDATE proc_categories SET name = ?, active = ? WHERE id = ?", [name, body.active === undefined ? row.active : flag(body.active), row.id]);
    await writeAuditAsync(db, { actor, action: "procurement.category.update", resourceType: "proc_category", resourceId: row.id, ip, details: { code: row.code } });
    return queryOneAsync(db, "SELECT * FROM proc_categories WHERE id = ?", [row.id]);
  }
  const code = v.code(body.code, { fail: bad });
  await uniqueCode(db, "proc_categories", tenant, code);
  const created = await runAsync(db, "INSERT INTO proc_categories (tenant_id, code, name) VALUES (?, ?, ?)", [tenant, code, name]);
  await writeAuditAsync(db, { actor, action: "procurement.category.create", resourceType: "proc_category", resourceId: created.lastInsertId, ip, details: { code } });
  return queryOneAsync(db, "SELECT * FROM proc_categories WHERE id = ?", [Number(created.lastInsertId)]);
}

export const listPaymentTerms = (db, tenant) => list(db, "proc_payment_terms", tenant);
export async function savePaymentTerms(db, tenantId, body = {}, actor = null, ip = null, id = null) {
  const tenant = Number(tenantId);
  const name = v.text(body.name, { max: 200, label: "name", required: true, fail: bad });
  const netDays = v.wholeNumber(body.net_days ?? 30, { label: "net_days", max: 365, fail: bad });
  const discount = body.discount_percent == null || body.discount_percent === "" ? 0 : Number(body.discount_percent);
  if (!Number.isFinite(discount) || discount < 0 || discount >= 100) throw bad("discount_percent must be from 0 up to 100");
  const discountDays = v.wholeNumber(body.discount_days ?? 0, { label: "discount_days", max: 365, fail: bad });
  if (discount > 0 && discountDays >= netDays) throw bad("The discount period must be shorter than the payment period");
  if (id) {
    const row = await queryOneAsync(db, "SELECT * FROM proc_payment_terms WHERE id = ? AND tenant_id = ?", [Number(id), tenant]);
    if (!row) throw procurementNotFound("Payment terms", id);
    await runAsync(db, "UPDATE proc_payment_terms SET name = ?, net_days = ?, discount_percent = ?, discount_days = ?, active = ? WHERE id = ?", [name, netDays, discount, discountDays, body.active === undefined ? row.active : flag(body.active), row.id]);
    await writeAuditAsync(db, { actor, action: "procurement.terms.update", resourceType: "proc_payment_terms", resourceId: row.id, ip, details: { code: row.code } });
    return queryOneAsync(db, "SELECT * FROM proc_payment_terms WHERE id = ?", [row.id]);
  }
  const code = v.code(body.code, { fail: bad });
  await uniqueCode(db, "proc_payment_terms", tenant, code);
  const created = await runAsync(db, "INSERT INTO proc_payment_terms (tenant_id, code, name, net_days, discount_percent, discount_days) VALUES (?, ?, ?, ?, ?, ?)", [tenant, code, name, netDays, discount, discountDays]);
  await writeAuditAsync(db, { actor, action: "procurement.terms.create", resourceType: "proc_payment_terms", resourceId: created.lastInsertId, ip, details: { code } });
  return queryOneAsync(db, "SELECT * FROM proc_payment_terms WHERE id = ?", [Number(created.lastInsertId)]);
}

export async function listTax(db, tenantId) {
  const profiles = await queryAllAsync(db, "SELECT * FROM proc_tax_profiles WHERE tenant_id = ? ORDER BY code", [Number(tenantId)]);
  const codes = await queryAllAsync(db, "SELECT * FROM proc_tax_codes WHERE tenant_id = ? ORDER BY profile_id, rate_percent, code", [Number(tenantId)]);
  return { items: profiles.map((p) => ({ ...p, codes: codes.filter((c) => Number(c.profile_id) === Number(p.id)) })) };
}
export async function saveTaxProfile(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const code = v.code(body.code, { fail: bad });
  const name = v.text(body.name, { max: 200, label: "name", required: true, fail: bad });
  const country = v.text(body.country || "IN", { max: 2, label: "country", fail: bad }).toUpperCase();
  await uniqueCode(db, "proc_tax_profiles", tenant, code);
  const created = await runAsync(db, "INSERT INTO proc_tax_profiles (tenant_id, code, name, country) VALUES (?, ?, ?, ?)", [tenant, code, name, country]);
  await writeAuditAsync(db, { actor, action: "procurement.tax.profile", resourceType: "proc_tax_profile", resourceId: created.lastInsertId, ip, details: { code } });
  return (await listTax(db, tenant)).items.find((p) => Number(p.id) === Number(created.lastInsertId));
}
export async function saveTaxCode(db, tenantId, profileId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const profile = await queryOneAsync(db, "SELECT * FROM proc_tax_profiles WHERE id = ? AND tenant_id = ?", [Number(profileId), tenant]);
  if (!profile) throw procurementNotFound("Tax profile", profileId);
  const code = v.code(body.code, { fail: bad });
  const name = v.text(body.name, { max: 200, label: "name", required: true, fail: bad });
  const rate = Number(body.rate_percent);
  if (!Number.isFinite(rate) || rate < 0 || rate > 100) throw bad("rate_percent must be from 0 to 100");
  const split = v.oneOf(body.split || "SINGLE", SPLITS, { label: "split", fail: bad });
  const hsn = v.text(body.hsn_sac, { max: 20, label: "hsn_sac", fail: bad });
  if (hsn && !/^[0-9]{4,8}$/.test(hsn)) throw bad("hsn_sac must be 4 to 8 digits");
  if (await queryOneAsync(db, "SELECT id FROM proc_tax_codes WHERE profile_id = ? AND code = ?", [profile.id, code])) throw conflict(`${code} already exists in ${profile.code}`);
  await runAsync(db, "INSERT INTO proc_tax_codes (tenant_id, profile_id, code, name, rate_percent, split, hsn_sac) VALUES (?, ?, ?, ?, ?, ?, ?)", [tenant, profile.id, code, name, rate, split, hsn]);
  await writeAuditAsync(db, { actor, action: "procurement.tax.code", resourceType: "proc_tax_profile", resourceId: profile.id, ip, details: { profile: profile.code, code, rate_percent: rate, split } });
  return (await listTax(db, tenant)).items.find((p) => Number(p.id) === Number(profile.id));
}

/** The tax of an amount under a code, split the way the code says (minor units in, minor units out; the halves of CGST and SGST add up to the whole). */
export function taxOf(amountMinor, code) {
  const total = Math.round((Number(amountMinor) * Number(code.rate_percent)) / 100);
  if (code.split === "CGST_SGST") {
    const cgst = Math.floor(total / 2);
    return { total, cgst, sgst: total - cgst, igst: 0 };
  }
  if (code.split === "IGST") return { total, cgst: 0, sgst: 0, igst: total };
  return { total, cgst: 0, sgst: 0, igst: 0 };
}

// ── Settings ──────────────────────────────────────────────────────────────────

export const WEIGHT_KEYS = ["delivery", "quality", "price", "invoices", "acknowledgement"];
const DEFAULT_WEIGHTS = { delivery: 40, quality: 30, price: 15, invoices: 10, acknowledgement: 5 };
export function parseWeights(raw) {
  try {
    const w = JSON.parse(raw || "{}");
    return Object.fromEntries(WEIGHT_KEYS.map((k) => [k, Number.isFinite(Number(w[k])) ? Number(w[k]) : DEFAULT_WEIGHTS[k]]));
  } catch {
    return { ...DEFAULT_WEIGHTS };
  }
}

const publicSettings = (r) => ({ order_mode: r.order_mode, site_sees_amounts: r.site_sees_amounts === true, default_currency: r.default_currency, approval_rule_match: r.approval_rule_match || "PRIORITY", order_revision_threshold_percent: r.order_revision_threshold_percent == null ? 10 : Number(r.order_revision_threshold_percent), default_over_percent: r.default_over_percent == null ? 10 : Number(r.default_over_percent), default_under_percent: r.default_under_percent == null ? 0 : Number(r.default_under_percent), match_price_percent: r.match_price_percent == null ? 2 : Number(r.match_price_percent), match_quantity_percent: r.match_quantity_percent == null ? 0 : Number(r.match_quantity_percent), scorecard_weights: parseWeights(r.scorecard_weights_json), default_tax_profile_id: r.default_tax_profile_id == null ? null : Number(r.default_tax_profile_id), updated_at: r.updated_at });

export async function getSettings(db, tenantId) {
  const row = await queryOneAsync(db, "SELECT * FROM proc_settings WHERE tenant_id = ?", [Number(tenantId)]);
  return publicSettings(row || { order_mode: "PLATFORM", site_sees_amounts: true, default_currency: "INR", approval_rule_match: "PRIORITY", order_revision_threshold_percent: 10, default_over_percent: 10, default_under_percent: 0, match_price_percent: 2, match_quantity_percent: 0, scorecard_weights: parseWeights(null), default_tax_profile_id: null, updated_at: null });
}
export async function updateSettings(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const current = await getSettings(db, tenant);
  const mode = body.order_mode === undefined ? current.order_mode : v.oneOf(body.order_mode, ORDER_MODES, { label: "order_mode", fail: bad });
  const sees = body.site_sees_amounts === undefined ? current.site_sees_amounts : flag(body.site_sees_amounts);
  const currency = body.default_currency === undefined ? current.default_currency : v.text(body.default_currency, { max: 3, label: "default_currency", fail: bad }).toUpperCase();
  if (!CURRENCY.test(currency)) throw bad("default_currency must be a three-letter code such as INR");
  const match = body.approval_rule_match === undefined ? current.approval_rule_match : v.oneOf(body.approval_rule_match, MATCH_MODES, { label: "approval_rule_match", fail: bad });
  const threshold = body.order_revision_threshold_percent === undefined ? current.order_revision_threshold_percent : Number(body.order_revision_threshold_percent);
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1000) throw bad("order_revision_threshold_percent must be from 0 to 1000");
  const pct = (key, fallback) => {
    if (body[key] === undefined) return fallback;
    const n = Number(body[key]);
    if (!Number.isFinite(n) || n < 0 || n > 1000) throw bad(`${key} must be from 0 to 1000`);
    return n;
  };
  const overPct = pct("default_over_percent", current.default_over_percent);
  const underPct = pct("default_under_percent", current.default_under_percent);
  const matchPrice = pct("match_price_percent", current.match_price_percent);
  const matchQty = pct("match_quantity_percent", current.match_quantity_percent);
  let weights = current.scorecard_weights;
  if (body.scorecard_weights !== undefined) {
    const given = body.scorecard_weights;
    if (!given || typeof given !== "object") throw bad("scorecard_weights must be an object such as { delivery: 40, quality: 30 }");
    weights = {};
    for (const k of WEIGHT_KEYS) {
      const n = given[k] === undefined ? current.scorecard_weights[k] : Number(given[k]);
      if (!Number.isFinite(n) || n < 0 || n > 100) throw bad(`The weight of ${k} must be from 0 to 100`);
      weights[k] = n;
    }
    if (!Object.values(weights).some((n) => n > 0)) throw bad("At least one weight must be above zero");
  }
  const profile = body.default_tax_profile_id === undefined ? current.default_tax_profile_id : await own(db, tenant, "proc_tax_profiles", body.default_tax_profile_id, "Tax profile");
  await runAsync(
    db,
    `INSERT INTO proc_settings (tenant_id, order_mode, site_sees_amounts, default_currency, approval_rule_match, order_revision_threshold_percent, default_over_percent, default_under_percent, match_price_percent, match_quantity_percent, scorecard_weights_json, default_tax_profile_id, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (tenant_id) DO UPDATE SET order_mode = EXCLUDED.order_mode, site_sees_amounts = EXCLUDED.site_sees_amounts, default_currency = EXCLUDED.default_currency, approval_rule_match = EXCLUDED.approval_rule_match, order_revision_threshold_percent = EXCLUDED.order_revision_threshold_percent, default_over_percent = EXCLUDED.default_over_percent, default_under_percent = EXCLUDED.default_under_percent, match_price_percent = EXCLUDED.match_price_percent, match_quantity_percent = EXCLUDED.match_quantity_percent, scorecard_weights_json = EXCLUDED.scorecard_weights_json,
       default_tax_profile_id = EXCLUDED.default_tax_profile_id, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`,
    [tenant, mode, sees, currency, match, threshold, overPct, underPct, matchPrice, matchQty, JSON.stringify(weights), profile, actor?.id ?? null, nowIso()]
  );
  await writeAuditAsync(db, { actor, action: "procurement.settings", resourceType: "proc_settings", resourceId: tenant, ip, details: { order_mode: mode, site_sees_amounts: sees, default_currency: currency } });
  return getSettings(db, tenant);
}
