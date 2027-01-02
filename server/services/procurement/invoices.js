// Vendor invoices (docs/PROCUREMENT_PHASE7.md): captured against purchase orders, routed to finance AND to the plant that received the goods, matched
// three ways (order, receipt, invoice), held and released, handed to the finance system, and reported paid. The platform does not pay.
//
//   ROUTED -> HANDED_OFF -> PAID         (CANCELLED before payment)
//   plant:   PENDING -> CONFIRMED | DISPUTED -> RESOLVED      (a dispute puts the invoice on hold until finance resolves it)
//   match:   NOT_MATCHED -> MATCHED | MISMATCH -> WAIVED      (a mismatch puts it on hold; waiving it needs a reason)
// Business differences only warn and are recorded; what the three-way match finds puts the invoice on HOLD, which keeps it out of payment proposals and
// is said to the finance system, but never stops it being captured or handed off. A vendor invoice number is booked once per vendor (integrity).
import { toMajor, toMinor } from "./currency.js";
import { invoiceShares } from "../projects/cost.js";
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { writeAuditAsync } from "../audit.js";
import { guardCreate, guardRecord, listFilter } from "../access-control/engine.js";
import { invalidProcurement, procurementConflict, procurementNotFound } from "../mes-core/errors.js";
import * as v from "../mes-core/validation.js";
import { PROCUREMENT_RESOURCES as PR, INVOICE_OBJECT, ORDER_OBJECT } from "./constants.js";
import { publishProcurementEvent } from "./events.js";
import { getSettings, taxOf } from "./master.js";
import { nextNumber } from "./requisitions.js";

const bad = (message, details) => invalidProcurement(message, details);
const conflict = (message, details) => procurementConflict(message, details);
const isId = (ref) => /^[0-9]+$/.test(String(ref).trim());
const EPS = 1e-6;
const round4 = (n) => Math.round(Number(n) * 10000) / 10000;
const today = () => new Date().toISOString().slice(0, 10);
const json = (raw, fallback) => {
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
};
const addDays = (date, days) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);

// ── Reading ───────────────────────────────────────────────────────────────────

/** The row as the plant's guard sees it: owned by the receiving site, so the plant's own department rules decide. */
const asSite = (row) => ({ ...row, organization_id: row.receiving_site_id });

export async function requireInvoice(db, tenant, ref, { action = "read", resource = PR.invoices } = {}) {
  const key = String(ref ?? "").trim();
  const row = isId(key)
    ? await queryOneAsync(db, "SELECT i.*, vd.code AS vendor_code, vd.name AS vendor_name FROM proc_invoices i JOIN mes_vendors vd ON vd.id = i.vendor_id WHERE i.id = ? AND i.tenant_id = ?", [Number(key), Number(tenant)])
    : await queryOneAsync(db, "SELECT i.*, vd.code AS vendor_code, vd.name AS vendor_name FROM proc_invoices i JOIN mes_vendors vd ON vd.id = i.vendor_id WHERE i.number = ? AND i.tenant_id = ?", [key.toUpperCase(), Number(tenant)]);
  if (!row) throw procurementNotFound("Invoice", ref);
  await guardRecord(db, { tenantId: tenant, resource, action, objectType: INVOICE_OBJECT, row: resource === PR.invoiceSite ? asSite(row) : row });
  return row;
}

async function loadLines(db, id) {
  const rows = await queryAllAsync(db, "SELECT l.*, o.number AS order_number, ol.line_no AS order_line_no, tc.code AS tax_code FROM proc_invoice_lines l LEFT JOIN proc_orders o ON o.id = l.order_id LEFT JOIN proc_order_lines ol ON ol.id = l.order_line_id LEFT JOIN proc_tax_codes tc ON tc.id = l.tax_code_id WHERE l.invoice_id = ? ORDER BY l.line_no", [Number(id)]);
  return rows.map((l) => ({ id: Number(l.id), line_no: Number(l.line_no), order: l.order_number, order_line_no: l.order_line_no == null ? null : Number(l.order_line_no), description: l.description || "", quantity: Number(l.quantity), unit_price_minor: Number(l.unit_price_minor), tax_code: l.tax_code || null, tax_minor: Number(l.tax_minor), line_total_minor: Number(l.line_total_minor), hsn_sac: l.hsn_sac || "" }));
}

const AMOUNTS = ["subtotal_minor", "tax_minor", "total_minor", "stated_total_minor", "tds_minor"];

async function invoiceOut(db, row, { site = false } = {}) {
  const settings = await getSettings(db, row.tenant_id);
  const hide = site && settings.site_sees_amounts === false;
  const lines = await loadLines(db, row.id);
  const tax = (await queryAllAsync(db, "SELECT * FROM proc_invoice_tax WHERE invoice_id = ? ORDER BY code", [row.id])).map((t) => ({ code: t.code, rate_percent: Number(t.rate_percent), base_minor: Number(t.base_minor), cgst_minor: Number(t.cgst_minor), sgst_minor: Number(t.sgst_minor), igst_minor: Number(t.igst_minor), amount_minor: Number(t.amount_minor) }));
  const notes = (await queryAllAsync(db, "SELECT n.*, u.username FROM proc_invoice_notes n LEFT JOIN users u ON u.id = n.by_user WHERE n.invoice_id = ? ORDER BY n.id", [row.id])).map((n) => ({ id: Number(n.id), kind: n.kind, note: n.note, by: n.username || "", at: n.at }));
  const out = {
    entered_via: row.entered_via || "STAFF", id: Number(row.id), number: row.number, vendor: row.vendor_code, vendor_name: row.vendor_name, vendor_invoice_number: row.vendor_invoice_number, invoice_date: row.invoice_date, due_date: row.due_date || null, currency: row.currency,
    subtotal_minor: Number(row.subtotal_minor), tax_minor: Number(row.tax_minor), total_minor: Number(row.total_minor), stated_total_minor: row.stated_total_minor == null ? null : Number(row.stated_total_minor),
    vendor_tax_id: row.vendor_tax_id || "", e_invoice_ref: row.e_invoice_ref || "", tds_section: row.tds_section || "", tds_minor: Number(row.tds_minor),
    status: row.status, site_status: row.site_status, match_status: row.match_status, match: json(row.match_json, []), match_waive_reason: row.match_waive_reason || "", hold: row.hold === true, hold_reason: row.hold_reason || "",
    warnings: json(row.warnings_json, []), file_reference: row.file_reference || "", notes: row.notes || "", finance_reference: row.finance_reference || "", payment_reference: row.payment_reference || "",
    receiving_site_id: row.receiving_site_id == null ? null : Number(row.receiving_site_id), organization_id: row.organization_id == null ? null : Number(row.organization_id),
    routed_at: row.routed_at || null, handed_off_at: row.handed_off_at || null, paid_on: row.paid_on || null, cancel_reason: row.cancel_reason || "", created_at: row.created_at,
    orders: [...new Set(lines.map((l) => l.order).filter(Boolean))], lines, tax, history: notes,
  };
  if (hide) {
    for (const k of AMOUNTS) out[k] = null;
    for (const l of out.lines) { l.unit_price_minor = null; l.tax_minor = null; l.line_total_minor = null; }
    out.tax = [];
  }
  return out;
}

export async function getInvoice(db, tenantId, ref, { site = false } = {}) {
  const row = await requireInvoice(db, tenantId, ref, { resource: site ? PR.invoiceSite : PR.invoices });
  const out = await invoiceOut(db, row, { site });
  // each project's share of the invoice (what its work orders used of what was bought), and what is still in stock
  return site ? out : { ...out, projects: await invoiceShares(db, tenantId, row) };
}

export async function listInvoices(db, tenantId, { status, view, q, vendor, site = false, page, pageSize } = {}) {
  const tenant = Number(tenantId);
  const clauses = ["i.tenant_id = ?"];
  const params = [tenant];
  if (status) { clauses.push("i.status = ?"); params.push(v.oneOf(status, ["ROUTED", "HANDED_OFF", "PAID", "CANCELLED"], { label: "status", fail: bad })); }
  if (view === "mismatch") clauses.push("i.match_status = 'MISMATCH' AND i.status NOT IN ('CANCELLED', 'PAID')");
  else if (view === "hold") clauses.push("i.hold = true AND i.status NOT IN ('CANCELLED', 'PAID')");
  else if (view === "disputed") clauses.push("i.site_status = 'DISPUTED'");
  else if (view === "unconfirmed") clauses.push("i.site_status = 'PENDING' AND i.status NOT IN ('CANCELLED')");
  else if (view === "open") clauses.push("i.status IN ('ROUTED', 'HANDED_OFF')");
  else if (view) throw bad("view must be mismatch, hold, disputed, unconfirmed or open");
  if (q) { clauses.push("(i.number ILIKE ? OR i.vendor_invoice_number ILIKE ? OR vd.name ILIKE ?)"); const like = `%${String(q).trim()}%`; params.push(like, like, like); }
  if (vendor) { clauses.push("vd.code = ?"); params.push(String(vendor).trim().toUpperCase()); }
  const access = await listFilter(db, { tenantId: tenant, resource: site ? PR.invoiceSite : PR.invoices, objectType: INVOICE_OBJECT, orgColumn: site ? "i.receiving_site_id" : "i.organization_id", idColumn: "i.id" });
  if (access) { clauses.push(access.sql); params.push(...access.params); }
  const { limit, offset } = v.pageOf({ page, pageSize });
  const from = "FROM proc_invoices i JOIN mes_vendors vd ON vd.id = i.vendor_id";
  const total = Number((await queryOneAsync(db, `SELECT COUNT(*) AS c ${from} WHERE ${clauses.join(" AND ")}`, params))?.c || 0);
  const rows = await queryAllAsync(db, `SELECT i.*, vd.code AS vendor_code, vd.name AS vendor_name ${from} WHERE ${clauses.join(" AND ")} ORDER BY i.id DESC LIMIT ? OFFSET ?`, [...params, limit, offset]);
  const items = [];
  for (const r of rows) {
    const o = await invoiceOut(db, r, { site });
    delete o.lines; delete o.tax; delete o.history;
    items.push(o);
  }
  return { items, total, page: Math.floor(offset / limit) + 1, page_size: limit };
}

// ── The three-way match ───────────────────────────────────────────────────────

/** Compares each invoice line with its order line and with what was received and already invoiced elsewhere. Returns the differences, in plain sentences. */
async function matchOf(db, tenant, invoice, lines) {
  const settings = await getSettings(db, tenant);
  const issues = [];
  for (const l of lines) {
    if (!l.order_line_id) { issues.push({ line_no: l.line_no, issue: "Not tied to an order line" }); continue; }
    const ol = await queryOneAsync(db, "SELECT l.*, o.number AS order_number, o.currency AS order_currency FROM proc_order_lines l JOIN proc_orders o ON o.id = l.order_id WHERE l.id = ?", [l.order_line_id]);
    const at = `Line ${l.line_no} (${ol.order_number} line ${ol.line_no})`;
    if (ol.order_currency !== invoice.currency) issues.push({ line_no: l.line_no, issue: `${at}: the invoice is in ${invoice.currency}, the order in ${ol.order_currency}` });
    const price = Number(ol.unit_price_minor);
    if (price > 0) {
      const diff = ((Number(l.unit_price_minor) - price) / price) * 100;
      if (Math.abs(diff) > Number(settings.match_price_percent) + EPS) issues.push({ line_no: l.line_no, issue: `${at}: price ${Number(l.unit_price_minor) / 100} against ${price / 100} ordered (${Math.round(diff * 10) / 10}%, the limit is ${settings.match_price_percent}%)` });
    }
    const before = Number((await queryOneAsync(db, "SELECT COALESCE(SUM(il.quantity), 0) AS q FROM proc_invoice_lines il JOIN proc_invoices i ON i.id = il.invoice_id WHERE il.order_line_id = ? AND i.id <> ? AND i.status <> 'CANCELLED'", [ol.id, invoice.id])).q);
    const invoiced = before + Number(l.quantity);
    const received = Number(ol.received_quantity);
    const tol = 1 + Number(settings.match_quantity_percent) / 100;
    if (ol.item_id != null && invoiced > received * tol + EPS) issues.push({ line_no: l.line_no, issue: `${at}: ${round4(invoiced)} invoiced in all, but only ${received} received` });
    if (invoiced > Number(ol.quantity) * tol + EPS) issues.push({ line_no: l.line_no, issue: `${at}: ${round4(invoiced)} invoiced in all, more than the ${Number(ol.quantity)} ordered` });
  }
  return issues;
}

async function applyMatch(db, tenant, row, actor, { auto = false } = {}) {
  const lines = (await queryAllAsync(db, "SELECT * FROM proc_invoice_lines WHERE invoice_id = ? ORDER BY line_no", [row.id])).map((l) => ({ ...l }));
  const issues = await matchOf(db, tenant, row, lines);
  const status = issues.length ? "MISMATCH" : "MATCHED";
  const keepWaived = row.match_status === "WAIVED" && issues.length;
  const next = keepWaived ? "WAIVED" : status;
  const holdReason = "Three-way match differences";
  let hold = row.hold === true;
  let reason = row.hold_reason || "";
  if (next === "MISMATCH" && !hold) { hold = true; reason = holdReason; }
  if (next === "MATCHED" && hold && reason === holdReason) { hold = false; reason = ""; }
  await runAsync(db, "UPDATE proc_invoices SET match_status = ?, match_json = ?, hold = ?, hold_reason = ?, updated_at = ? WHERE id = ?", [next, JSON.stringify(issues), hold, reason, nowIso(), row.id]);
  if (!auto || next !== row.match_status) await runAsync(db, "INSERT INTO proc_invoice_notes (tenant_id, invoice_id, kind, note, by_user) VALUES (?, ?, 'MATCH', ?, ?)", [tenant, row.id, issues.length ? `${issues.length} difference${issues.length === 1 ? "" : "s"}: ${issues.map((i) => i.issue).join("; ")}` : "Order, receipt and invoice agree", actor?.id ?? null]);
  return { status: next, issues };
}

/** Run the match again (after a receipt arrived, or a price was corrected). */
export async function rematch(db, tenantId, ref, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireInvoice(db, tenant, ref, { action: "update" });
  if (["PAID", "CANCELLED"].includes(row.status)) throw conflict(`A ${row.status.toLowerCase()} invoice is not matched again`, { status: row.status });
  await transactionAsync(db, async () => { await applyMatch(db, tenant, row, actor); });
  await changed(db, tenant, row, "match", actor);
  return getInvoice(db, tenant, row.id);
}

export async function waiveMatch(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireInvoice(db, tenant, ref, { action: "update" });
  if (row.match_status !== "MISMATCH") throw conflict("Only an invoice with match differences can have them waived", { match_status: row.match_status });
  const reason = v.text(body.reason, { max: 500, label: "reason", required: true, fail: bad });
  if (reason.length < 3) throw bad("Waiving the differences needs a reason");
  await transactionAsync(db, async () => {
    const onlyMatchHold = row.hold_reason === "Three-way match differences";
    await runAsync(db, "UPDATE proc_invoices SET match_status = 'WAIVED', match_waive_reason = ?, hold = ?, hold_reason = ?, updated_at = ? WHERE id = ?", [reason, onlyMatchHold ? false : row.hold, onlyMatchHold ? "" : row.hold_reason, nowIso(), row.id]);
    await runAsync(db, "INSERT INTO proc_invoice_notes (tenant_id, invoice_id, kind, note, by_user) VALUES (?, ?, 'WAIVE', ?, ?)", [tenant, row.id, reason, actor?.id ?? null]);
  });
  await writeAuditAsync(db, { actor, action: "procurement.invoice.waive_match", resourceType: INVOICE_OBJECT, resourceId: row.id, ip, details: { number: row.number, reason } });
  await changed(db, tenant, row, "waive", actor);
  return getInvoice(db, tenant, row.id);
}

const changed = (db, tenant, row, action, actor, extra = {}) => publishProcurementEvent(db, { eventType: "ProcInvoiceChanged", objectType: INVOICE_OBJECT, objectId: row.id, tenantId: tenant, organizationId: row.organization_id, payload: { number: row.number, vendor: row.vendor_code, action, ...extra } }, actor);

// ── Capture ───────────────────────────────────────────────────────────────────

/**
 * Enter a vendor invoice against purchase orders: lines [{ order, line, quantity, unit_price_minor?, tax_code?, description? }]. The price and tax code default to the order line's.
 * It is routed at once to finance (this record) and to the receiving plant, matched, and held when the match finds differences.
 */
export async function captureInvoice(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  if (!actor?.id && !actor?.portal_vendor_user_id) throw bad("A user must be signed in");
  const vkey = String(body.vendor ?? "").trim();
  if (!vkey) throw bad("vendor is required");
  const vendor = isId(vkey) ? await queryOneAsync(db, "SELECT * FROM mes_vendors WHERE id = ? AND tenant_id = ?", [Number(vkey), tenant]) : await queryOneAsync(db, "SELECT * FROM mes_vendors WHERE code = ? AND tenant_id = ?", [vkey.toUpperCase(), tenant]);
  if (!vendor) throw bad(`Vendor ${vkey} does not exist`);
  const vendorNumber = v.text(body.vendor_invoice_number, { max: 100, label: "vendor_invoice_number", required: true, fail: bad });
  const invoiceDate = v.dateText(body.invoice_date || today(), { label: "invoice_date", fail: bad });
  if (!Array.isArray(body.lines) || !body.lines.length) throw bad("lines is required: [{ order, line, quantity }]");
  if (body.lines.length > 500) throw bad("An invoice can have at most 500 lines");
  const warnings = [];
  const prepared = [];
  const orders = new Map();
  let currency = body.currency ? String(body.currency).trim().toUpperCase() : "";
  if (currency && !/^[A-Z]{3}$/.test(currency)) throw bad("currency must be a three-letter code such as INR");
  for (const [i, l] of body.lines.entries()) {
    const at = `Line ${i + 1}`;
    const okey = String(l.order ?? "").trim();
    if (!okey) throw bad(`${at}: order is required`);
    if (!orders.has(okey)) {
      const order = isId(okey) ? await queryOneAsync(db, "SELECT * FROM proc_orders WHERE id = ? AND tenant_id = ?", [Number(okey), tenant]) : await queryOneAsync(db, "SELECT * FROM proc_orders WHERE number = ? AND tenant_id = ?", [okey.toUpperCase(), tenant]);
      if (!order) throw bad(`${at}: order ${okey} does not exist`);
      await guardRecord(db, { tenantId: tenant, resource: PR.invoices, action: "create", objectType: ORDER_OBJECT, row: order });
      if (Number(order.vendor_id) !== Number(vendor.id)) throw bad(`${at}: order ${order.number} is not with vendor ${vendor.code}`);
      orders.set(okey, order);
    }
    const order = orders.get(okey);
    const ol = await queryOneAsync(db, "SELECT * FROM proc_order_lines WHERE order_id = ? AND line_no = ?", [order.id, Number(l.line)]);
    if (!ol) throw bad(`${at}: order ${order.number} has no line ${l.line}`);
    if (!currency) currency = order.currency;
    const quantity = Number(l.quantity);
    if (!(quantity > 0)) throw bad(`${at}: quantity must be above zero`);
    const price = l.unit_price_minor == null || l.unit_price_minor === "" ? (l.unit_price == null || l.unit_price === "" ? Number(ol.unit_price_minor) : (Number.isFinite(Number(l.unit_price)) ? toMinor(l.unit_price, currency || order.currency) : NaN)) : Number(l.unit_price_minor);
    if (!Number.isInteger(price) || price < 0) throw bad(`${at}: unit_price_minor must be a whole number of minor units of zero or more`);
    let code = null;
    const ckey = l.tax_code ?? (ol.tax_code_id ? ol.tax_code_id : null);
    if (ckey != null && ckey !== "") {
      code = isId(ckey) ? await queryOneAsync(db, "SELECT * FROM proc_tax_codes WHERE id = ? AND tenant_id = ?", [Number(ckey), tenant]) : await queryOneAsync(db, "SELECT * FROM proc_tax_codes WHERE code = ? AND tenant_id = ?", [String(ckey).toUpperCase(), tenant]);
      if (!code) throw bad(`${at}: tax code ${ckey} does not exist`);
    }
    const total = Math.round(quantity * price);
    prepared.push({ order, ol, quantity: round4(quantity), price, code, total, tax: code ? taxOf(total, code) : { total: 0, cgst: 0, sgst: 0, igst: 0 }, description: v.text(l.description, { max: 500, label: `${at} description`, fail: bad }) });
  }
  const subtotal = prepared.reduce((s, p) => s + p.total, 0);
  const tax = prepared.reduce((s, p) => s + p.tax.total, 0);
  const total = subtotal + tax;
  let stated = null;
  // Amounts may be given in major units (`stated_total`, `tds`: 1180.50), which the invoice's own currency turns into minor units; the `_minor` forms are exact.
  const asMinor = (minorKey, majorKey) => (body[minorKey] != null && body[minorKey] !== "" ? body[minorKey] : body[majorKey] != null && body[majorKey] !== "" ? (Number.isFinite(Number(body[majorKey])) ? toMinor(body[majorKey], currency) : NaN) : null);
  const statedGiven = asMinor("stated_total_minor", "stated_total");
  if (statedGiven != null) {
    stated = Number(statedGiven);
    if (!Number.isInteger(stated) || stated < 0) throw bad("stated_total_minor must be a whole number of minor units");
    if (Math.abs(stated - total) > 1) warnings.push(`The vendor's total ${toMajor(stated, currency)} differs from the lines' ${toMajor(total, currency)}`);
  }
  for (const order of orders.values()) if (!order.sent_at && order.mode !== "ERP") warnings.push(`Order ${order.number} has not been sent to the vendor`);
  if (!vendor.tax_id && (vendor.country || "").toUpperCase() === "IN") warnings.push(`Vendor ${vendor.code} has no GSTIN in the vendor master`);
  const received = await queryOneAsync(db, `SELECT 1 AS x FROM mes_purchase_receipts WHERE received_by = ? AND order_id IN (${[...orders.values()].map(() => "?").join(",")}) LIMIT 1`, [actor.id, ...[...orders.values()].map((o) => o.id)]);
  if (received) warnings.push("Entered by a person who received goods on these orders");
  const first = [...orders.values()][0];
  const site = first.ship_to_organization_id ?? first.organization_id;
  let due = body.due_date ? v.dateText(body.due_date, { label: "due_date", fail: bad }) : "";
  if (!due && first.payment_terms_id) {
    const terms = await queryOneAsync(db, "SELECT net_days FROM proc_payment_terms WHERE id = ?", [first.payment_terms_id]);
    if (terms) due = addDays(invoiceDate, Number(terms.net_days));
  }
  const tdsGiven = asMinor("tds_minor", "tds");
  const tdsMinor = tdsGiven == null ? 0 : Number(tdsGiven);
  if (!Number.isInteger(tdsMinor) || tdsMinor < 0) throw bad("tds_minor must be a whole number of minor units of zero or more");
  await guardCreate(db, { tenantId: tenant, resource: PR.invoices, ownerOrg: first.organization_id });
  const created = await transactionAsync(db, async () => {
    const number = await nextNumber(db, tenant, "invoice", "INV");
    const ts = nowIso();
    let made;
    try {
      made = await runAsync(
        db,
        `INSERT INTO proc_invoices (tenant_id, organization_id, receiving_site_id, number, vendor_id, vendor_invoice_number, invoice_date, due_date, currency, subtotal_minor, tax_minor, total_minor, stated_total_minor, vendor_tax_id, e_invoice_ref, tds_section, tds_minor, status, routed_at, warnings_json, file_reference, notes, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ROUTED', ?, ?, ?, ?, ?, ?, ?)`,
        [tenant, first.organization_id, site, number, vendor.id, vendorNumber, invoiceDate, due || null, currency, subtotal, tax, total, stated, vendor.tax_id || "", v.text(body.e_invoice_ref, { max: 200, label: "e_invoice_ref", fail: bad }), v.text(body.tds_section, { max: 20, label: "tds_section", fail: bad }), tdsMinor, ts, JSON.stringify(warnings), v.text(body.file_reference, { max: 500, label: "file_reference", fail: bad }), v.text(body.notes, { max: 2000, label: "notes", fail: bad }), actor.id, ts, ts]
      );
    } catch (error) {
      if (v.isUniqueViolation(error)) throw conflict(`Vendor ${vendor.code} invoice ${vendorNumber} is already booked`, { vendor_invoice_number: vendorNumber });
      throw error;
    }
    const id = Number(made.lastInsertId);
    let n = 0;
    const byCode = new Map();
    for (const p of prepared) {
      n += 1;
      await runAsync(db, "INSERT INTO proc_invoice_lines (tenant_id, invoice_id, line_no, order_id, order_line_id, description, quantity, unit_price_minor, tax_code_id, tax_minor, line_total_minor, hsn_sac) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [tenant, id, n, p.order.id, p.ol.id, p.description, p.quantity, p.price, p.code?.id ?? null, p.tax.total, p.total, p.code?.hsn_sac || ""]);
      if (p.code) {
        const t = byCode.get(p.code.code) || { rate: Number(p.code.rate_percent), base: 0, cgst: 0, sgst: 0, igst: 0, amount: 0 };
        t.base += p.total; t.cgst += p.tax.cgst; t.sgst += p.tax.sgst; t.igst += p.tax.igst; t.amount += p.tax.total;
        byCode.set(p.code.code, t);
      }
    }
    for (const [code, t] of byCode) await runAsync(db, "INSERT INTO proc_invoice_tax (tenant_id, invoice_id, code, rate_percent, base_minor, cgst_minor, sgst_minor, igst_minor, amount_minor) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", [tenant, id, code, t.rate, t.base, t.cgst, t.sgst, t.igst, t.amount]);
    await runAsync(db, "INSERT INTO proc_invoice_notes (tenant_id, invoice_id, kind, note, by_user) VALUES (?, ?, 'ROUTED', ?, ?)", [tenant, id, `Routed to finance and to the receiving plant (${orders.size} order${orders.size === 1 ? "" : "s"})`, actor.id]);
    const row = await queryOneAsync(db, "SELECT i.*, vd.code AS vendor_code FROM proc_invoices i JOIN mes_vendors vd ON vd.id = i.vendor_id WHERE i.id = ?", [id]);
    const result = await applyMatch(db, tenant, row, actor, { auto: true });
    await writeAuditAsync(db, { actor, action: "procurement.invoice.capture", resourceType: INVOICE_OBJECT, resourceId: id, ip, details: { number, vendor: vendor.code, total, match: result.status, warnings } });
    return { id, number, result };
  });
  const row = await queryOneAsync(db, "SELECT i.*, vd.code AS vendor_code FROM proc_invoices i JOIN mes_vendors vd ON vd.id = i.vendor_id WHERE i.id = ?", [created.id]);
  await publishProcurementEvent(db, { eventType: "ProcInvoiceRouted", objectType: INVOICE_OBJECT, objectId: created.id, tenantId: tenant, organizationId: row.organization_id, payload: { number: created.number, vendor: vendor.code, vendor_invoice_number: vendorNumber, orders: [...orders.values()].map((o) => o.number), receiving_site_id: site, total_minor: total, currency, match_status: created.result.status } }, actor);
  return getInvoice(db, tenant, created.id);
}

// ── The plant ─────────────────────────────────────────────────────────────────

/** The plant confirms ("received as invoiced"), disputes (with a reason; the invoice goes on hold) or comments. */
export async function siteAction(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  if (!actor?.id) throw bad("A user must be signed in");
  const row = await requireInvoice(db, tenant, ref, { action: "update", resource: PR.invoiceSite });
  if (["CANCELLED"].includes(row.status)) throw conflict("A cancelled invoice cannot be commented on", { status: row.status });
  const action = v.oneOf(body.action, ["CONFIRM", "DISPUTE", "COMMENT"], { label: "action", fail: bad });
  const note = v.text(body.note, { max: 2000, label: "note", fail: bad });
  if (action !== "CONFIRM" && note.length < 3) throw bad(action === "DISPUTE" ? "A dispute needs a reason" : "A comment needs text");
  await transactionAsync(db, async () => {
    if (action === "CONFIRM") await runAsync(db, "UPDATE proc_invoices SET site_status = 'CONFIRMED', updated_at = ? WHERE id = ?", [nowIso(), row.id]);
    if (action === "DISPUTE") await runAsync(db, "UPDATE proc_invoices SET site_status = 'DISPUTED', hold = true, hold_reason = ?, updated_at = ? WHERE id = ?", [`Disputed by the plant: ${note}`.slice(0, 500), nowIso(), row.id]);
    await runAsync(db, "INSERT INTO proc_invoice_notes (tenant_id, invoice_id, kind, note, by_user) VALUES (?, ?, ?, ?, ?)", [tenant, row.id, action, note, actor.id]);
  });
  await writeAuditAsync(db, { actor, action: `procurement.invoice.site_${action.toLowerCase()}`, resourceType: INVOICE_OBJECT, resourceId: row.id, ip, details: { number: row.number, note } });
  await changed(db, tenant, row, `site_${action.toLowerCase()}`, actor, { note });
  return getInvoice(db, tenant, row.id, { site: true });
}

/** Finance records that the plant's dispute is settled, with what was agreed; the dispute's hold is lifted. */
export async function resolveDispute(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireInvoice(db, tenant, ref, { action: "update" });
  if (row.site_status !== "DISPUTED") throw conflict("This invoice is not disputed", { site_status: row.site_status });
  const note = v.text(body.note, { max: 2000, label: "note", required: true, fail: bad });
  await transactionAsync(db, async () => {
    // A dispute's hold goes with the dispute; when the match found differences that are still standing, their hold takes its place.
    const disputeHold = String(row.hold_reason || "").startsWith("Disputed by the plant");
    const stillMismatched = row.match_status === "MISMATCH";
    const hold = disputeHold ? stillMismatched : row.hold;
    const reason = disputeHold ? (stillMismatched ? "Three-way match differences" : "") : row.hold_reason;
    await runAsync(db, "UPDATE proc_invoices SET site_status = 'RESOLVED', hold = ?, hold_reason = ?, updated_at = ? WHERE id = ?", [hold, reason, nowIso(), row.id]);
    await runAsync(db, "INSERT INTO proc_invoice_notes (tenant_id, invoice_id, kind, note, by_user) VALUES (?, ?, 'RESOLVE', ?, ?)", [tenant, row.id, note, actor?.id ?? null]);
  });
  await writeAuditAsync(db, { actor, action: "procurement.invoice.resolve_dispute", resourceType: INVOICE_OBJECT, resourceId: row.id, ip, details: { number: row.number, note } });
  await changed(db, tenant, row, "resolve", actor, { note });
  return getInvoice(db, tenant, row.id);
}

// ── Hold, release, hand-off, paid, cancel ─────────────────────────────────────

export async function holdInvoice(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireInvoice(db, tenant, ref, { action: "update" });
  if (["PAID", "CANCELLED"].includes(row.status)) throw conflict(`A ${row.status.toLowerCase()} invoice cannot be held`, { status: row.status });
  const reason = v.text(body.reason, { max: 500, label: "reason", required: true, fail: bad });
  await runAsync(db, "UPDATE proc_invoices SET hold = true, hold_reason = ?, updated_at = ? WHERE id = ?", [reason, nowIso(), row.id]);
  await runAsync(db, "INSERT INTO proc_invoice_notes (tenant_id, invoice_id, kind, note, by_user) VALUES (?, ?, 'HOLD', ?, ?)", [tenant, row.id, reason, actor?.id ?? null]);
  await writeAuditAsync(db, { actor, action: "procurement.invoice.hold", resourceType: INVOICE_OBJECT, resourceId: row.id, ip, details: { number: row.number, reason } });
  await changed(db, tenant, row, "hold", actor, { reason });
  return getInvoice(db, tenant, row.id);
}

export async function releaseInvoice(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireInvoice(db, tenant, ref, { action: "update" });
  if (!row.hold) throw conflict("This invoice is not on hold");
  const note = v.text(body.note, { max: 500, label: "note", required: true, fail: bad });
  const warnings = [];
  if (row.match_status === "MISMATCH") warnings.push("Released although the match found differences");
  if (row.site_status === "DISPUTED") warnings.push("Released although the plant's dispute is not resolved");
  await runAsync(db, "UPDATE proc_invoices SET hold = false, hold_reason = '', updated_at = ? WHERE id = ?", [nowIso(), row.id]);
  await runAsync(db, "INSERT INTO proc_invoice_notes (tenant_id, invoice_id, kind, note, by_user) VALUES (?, ?, 'RELEASE', ?, ?)", [tenant, row.id, [note, ...warnings].join("; "), actor?.id ?? null]);
  await writeAuditAsync(db, { actor, action: "procurement.invoice.release", resourceType: INVOICE_OBJECT, resourceId: row.id, ip, details: { number: row.number, note, warnings } });
  await changed(db, tenant, row, "release", actor, { note });
  return { ...(await getInvoice(db, tenant, row.id)), release_warnings: warnings };
}

/** Send the invoice to the finance system with its orders and receipts. A hold, a mismatch or an unconfirmed plant only warn: finance is told. */
export async function handOff(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireInvoice(db, tenant, ref, { action: "update" });
  if (row.status !== "ROUTED") throw conflict(`Only a routed invoice is handed off; this one is ${row.status.toLowerCase().replace(/_/g, " ")}`, { status: row.status });
  const warnings = [];
  if (row.hold) warnings.push(`On hold: ${row.hold_reason}`);
  if (row.match_status === "MISMATCH") warnings.push("The three-way match found differences");
  if (row.site_status === "PENDING") warnings.push("The plant has not confirmed it");
  if (row.site_status === "DISPUTED") warnings.push("The plant disputes it");
  const lines = await loadLines(db, row.id);
  const orderIds = [...new Set((await queryAllAsync(db, "SELECT DISTINCT order_id FROM proc_invoice_lines WHERE invoice_id = ?", [row.id])).map((r) => Number(r.order_id)))];
  const receipts = orderIds.length ? await queryAllAsync(db, `SELECT rc.id, rc.quantity, rc.delivery_note, rc.received_at, o.number AS order_number, l.line_no, i.item_number FROM mes_purchase_receipts rc JOIN proc_orders o ON o.id = rc.order_id JOIN proc_order_lines l ON l.id = rc.order_line_id JOIN pdm_items i ON i.id = rc.item_id WHERE rc.order_id IN (${orderIds.map(() => "?").join(",")}) ORDER BY rc.id`, orderIds) : [];
  const received = await queryOneAsync(db, `SELECT 1 AS x FROM mes_purchase_receipts WHERE received_by = ? AND order_id IN (${orderIds.map(() => "?").join(",") || "0"}) LIMIT 1`, [actor?.id ?? 0, ...orderIds]);
  if (received) warnings.push("Handed off by a person who received goods on these orders");
  const tax = await queryAllAsync(db, "SELECT * FROM proc_invoice_tax WHERE invoice_id = ?", [row.id]);
  await transactionAsync(db, async () => {
    await runAsync(db, "UPDATE proc_invoices SET status = 'HANDED_OFF', handed_off_at = ?, updated_at = ? WHERE id = ?", [nowIso(), nowIso(), row.id]);
    await runAsync(db, "INSERT INTO proc_invoice_notes (tenant_id, invoice_id, kind, note, by_user) VALUES (?, ?, 'HANDED_OFF', ?, ?)", [tenant, row.id, warnings.join("; "), actor?.id ?? null]);
  });
  await writeAuditAsync(db, { actor, action: "procurement.invoice.hand_off", resourceType: INVOICE_OBJECT, resourceId: row.id, ip, details: { number: row.number, warnings } });
  await publishProcurementEvent(db, {
    eventType: "ProcInvoiceHandedOff", objectType: INVOICE_OBJECT, objectId: row.id, tenantId: tenant, organizationId: row.organization_id,
    payload: {
      number: row.number, vendor: row.vendor_code, vendor_tax_id: row.vendor_tax_id || null, vendor_invoice_number: row.vendor_invoice_number, invoice_date: row.invoice_date, due_date: row.due_date, currency: row.currency,
      subtotal_minor: Number(row.subtotal_minor), tax_minor: Number(row.tax_minor), total_minor: Number(row.total_minor), tds_section: row.tds_section || null, tds_minor: Number(row.tds_minor), e_invoice_ref: row.e_invoice_ref || null,
      hold: row.hold === true, hold_reason: row.hold_reason || null, match_status: row.match_status, site_status: row.site_status, warnings,
      lines: lines.map((l) => ({ line_no: l.line_no, order: l.order, order_line_no: l.order_line_no, quantity: l.quantity, unit_price_minor: l.unit_price_minor, tax_code: l.tax_code, tax_minor: l.tax_minor, line_total_minor: l.line_total_minor, hsn_sac: l.hsn_sac })),
      tax: tax.map((t) => ({ code: t.code, rate_percent: Number(t.rate_percent), base_minor: Number(t.base_minor), cgst_minor: Number(t.cgst_minor), sgst_minor: Number(t.sgst_minor), igst_minor: Number(t.igst_minor) })),
      receipts: receipts.map((r) => ({ id: Number(r.id), order: r.order_number, line_no: Number(r.line_no), item: r.item_number, quantity: Number(r.quantity), delivery_note: r.delivery_note || null, received_at: r.received_at })),
    },
  }, actor);
  return { ...(await getInvoice(db, tenant, row.id)), hand_off_warnings: warnings };
}

/** The finance system reports its own reference, and that the invoice was paid. */
export async function recordPaid(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireInvoice(db, tenant, ref, { action: "update" });
  if (row.status !== "HANDED_OFF") throw conflict(`Only an invoice handed to finance can be reported paid; this one is ${row.status.toLowerCase().replace(/_/g, " ")}`, { status: row.status });
  const paidOn = v.dateText(body.paid_on || today(), { label: "paid_on", fail: bad });
  const payment = v.text(body.payment_reference, { max: 200, label: "payment_reference", required: true, fail: bad });
  await runAsync(db, "UPDATE proc_invoices SET status = 'PAID', paid_on = ?, payment_reference = ?, finance_reference = ?, updated_at = ? WHERE id = ?", [paidOn, payment, v.text(body.finance_reference, { max: 200, label: "finance_reference", fail: bad }) || row.finance_reference, nowIso(), row.id]);
  await runAsync(db, "INSERT INTO proc_invoice_notes (tenant_id, invoice_id, kind, note, by_user) VALUES (?, ?, 'PAID', ?, ?)", [tenant, row.id, `Paid ${paidOn}: ${payment}`, actor?.id ?? null]);
  await writeAuditAsync(db, { actor, action: "procurement.invoice.paid", resourceType: INVOICE_OBJECT, resourceId: row.id, ip, details: { number: row.number, paid_on: paidOn, payment_reference: payment } });
  await publishProcurementEvent(db, { eventType: "ProcInvoicePaid", objectType: INVOICE_OBJECT, objectId: row.id, tenantId: tenant, organizationId: row.organization_id, payload: { number: row.number, vendor: row.vendor_code, paid_on: paidOn, payment_reference: payment } }, actor);
  return getInvoice(db, tenant, row.id);
}

export async function cancelInvoice(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireInvoice(db, tenant, ref, { action: "update" });
  if (["PAID", "CANCELLED"].includes(row.status)) throw conflict(`A ${row.status.toLowerCase()} invoice cannot be cancelled`, { status: row.status });
  const reason = v.text(body.reason, { max: 500, label: "reason", required: true, fail: bad });
  await runAsync(db, "UPDATE proc_invoices SET status = 'CANCELLED', cancel_reason = ?, updated_at = ? WHERE id = ?", [reason, nowIso(), row.id]);
  await runAsync(db, "INSERT INTO proc_invoice_notes (tenant_id, invoice_id, kind, note, by_user) VALUES (?, ?, 'CANCEL', ?, ?)", [tenant, row.id, reason, actor?.id ?? null]);
  await writeAuditAsync(db, { actor, action: "procurement.invoice.cancel", resourceType: INVOICE_OBJECT, resourceId: row.id, ip, details: { number: row.number, reason } });
  await changed(db, tenant, row, "cancel", actor, { reason });
  return getInvoice(db, tenant, row.id);
}

// ── Received, not invoiced ────────────────────────────────────────────────────

/** Goods received and not yet invoiced, at the order price: what a period-end accrual needs. Per vendor and currency, with the order lines behind it. */
export async function receivedNotInvoiced(db, tenantId, { asOf } = {}) {
  const tenant = Number(tenantId);
  const date = asOf ? v.dateText(asOf, { label: "as_of", fail: bad }) : "";
  const access = await listFilter(db, { tenantId: tenant, resource: PR.invoices, objectType: ORDER_OBJECT, orgColumn: "o.organization_id", idColumn: "o.id" });
  const rows = await queryAllAsync(
    db,
    `SELECT o.number AS order_number, o.currency, vd.code AS vendor_code, l.line_no, l.unit_price_minor, i.item_number,
            COALESCE((SELECT SUM(rc.quantity) FROM mes_purchase_receipts rc WHERE rc.order_line_id = l.id${date ? " AND to_char(rc.received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') <= ?" : ""}), 0) AS received,
            COALESCE((SELECT SUM(il.quantity) FROM proc_invoice_lines il JOIN proc_invoices inv ON inv.id = il.invoice_id WHERE il.order_line_id = l.id AND inv.status <> 'CANCELLED'), 0) AS invoiced
       FROM proc_order_lines l JOIN proc_orders o ON o.id = l.order_id JOIN mes_vendors vd ON vd.id = o.vendor_id JOIN pdm_items i ON i.id = l.item_id
      WHERE o.tenant_id = ?${access ? ` AND ${access.sql}` : ""} ORDER BY vd.code, o.number, l.line_no LIMIT 2000`,
    [...(date ? [date] : []), tenant, ...(access ? access.params : [])]
  );
  const lines = rows
    .map((r) => ({ order: r.order_number, vendor: r.vendor_code, line_no: Number(r.line_no), item: r.item_number, currency: r.currency, received: Number(r.received), invoiced: Number(r.invoiced), open: round4(Number(r.received) - Number(r.invoiced)), unit_price_minor: Number(r.unit_price_minor) }))
    .filter((l) => l.open > EPS)
    .map((l) => ({ ...l, value_minor: Math.round(l.open * l.unit_price_minor) }));
  const totals = {};
  for (const l of lines) totals[`${l.vendor}|${l.currency}`] = (totals[`${l.vendor}|${l.currency}`] || 0) + l.value_minor;
  return { as_of: date || today(), lines, by_vendor: Object.entries(totals).map(([k, value_minor]) => { const [vendor, currency] = k.split("|"); return { vendor, currency, value_minor }; }) };
}
