// EDI with a vendor's system (docs/PROCUREMENT_REMAINING_ROUND.md). The customer sets up one trading-partner record per vendor (X12 or JSON, the two ids) and is given a key for the
// vendor's system, shown once. With the key the vendor's system collects the orders in its outbox and sends back acknowledgements (855), shipping notices (856) and invoices (810).
// An inbound document is not a back door: it becomes the same call the portal makes for a person (acknowledge, shipping notice, invoice), through a hidden portal user of that
// vendor, so it can only touch that vendor's own orders, passes the same checks, and shows in the same history and portal log marked as entered by "EDI connection".
// This module is the exchange and its rules; carrying the documents (an HTTPS call from the vendor's system, as built here) is the transport. AS2 or SFTP are not built.
import { queryAllAsync, queryOneAsync, runAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { randomToken, sha256 } from "../../crypto.js";
import { HttpError } from "../../validation.js";
import { writeAuditAsync } from "../audit.js";
import { invalidProcurement, procurementConflict, procurementNotFound } from "../mes-core/errors.js";
import { vendorRow } from "../mes-core/procurement.js";
import { assertRateLimitAsync } from "../ratelimit.js";
import * as Portal from "./portal.js";
import { build997, isX12, parseDocument } from "./edi-x12.js";
import { nextControl, orderDocument, partnerOf, queueOrder } from "./edi-out.js";

const bad = (message, details) => invalidProcurement(message, details);
const MAX_DOC_BYTES = 1024 * 1024;
export { MAX_DOC_BYTES };

const partnerOut = (p, vendor, key = null) => ({
  vendor: vendor.code, vendor_name: vendor.name, format: p.format, our_id: p.our_id, their_id: p.their_id, status: p.status, send_orders: p.send_orders === true,
  key_prefix: `${p.key_prefix}…`, last_used_at: p.last_used_at || null, created_at: p.created_at, ...(key ? { key } : {}),
});
const newKey = () => { const key = `edi_${randomToken(24)}`; return { key, hash: sha256(key), prefix: key.slice(0, 8) }; };
const ID = /^[A-Za-z0-9 ._\-/]{0,15}$/;

function checkSettings(body, base = {}) {
  const out = { ...base };
  if (body.format !== undefined) {
    const f = String(body.format).toUpperCase();
    if (!["X12", "JSON"].includes(f)) throw bad("format must be X12 or JSON");
    out.format = f;
  }
  for (const f of ["our_id", "their_id"]) {
    if (body[f] === undefined) continue;
    const text = String(body[f]).trim();
    if (!ID.test(text)) throw bad(`${f} may have up to 15 letters, digits and . _ - /`);
    out[f] = text;
  }
  if (body.send_orders !== undefined) out.send_orders = body.send_orders === true || body.send_orders === "true";
  if (body.status !== undefined) {
    const s = String(body.status).toUpperCase();
    if (!["ACTIVE", "DISABLED"].includes(s)) throw bad("status must be ACTIVE or DISABLED");
    out.status = s;
  }
  return out;
}

export async function getPartner(db, tenantId, vendorRef) {
  const vendor = await vendorRow(db, Number(tenantId), vendorRef);
  const p = await partnerOf(db, Number(tenantId), vendor.id);
  return p ? partnerOut(p, vendor) : { vendor: vendor.code, vendor_name: vendor.name, configured: false };
}

export async function listPartners(db, tenantId) {
  const rows = await queryAllAsync(db, "SELECT p.*, vd.code AS vendor_code, vd.name AS vendor_name FROM proc_edi_partners p JOIN mes_vendors vd ON vd.id = p.vendor_id WHERE p.tenant_id = ? ORDER BY vd.code", [Number(tenantId)]);
  return { items: rows.map((p) => partnerOut(p, { code: p.vendor_code, name: p.vendor_name })) };
}

/** Sets up or changes the partner record. The first call creates it and returns the key (the only time it is shown). */
export async function savePartner(db, tenantId, vendorRef, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const vendor = await vendorRow(db, tenant, vendorRef);
  const existing = await partnerOf(db, tenant, vendor.id);
  const settings = checkSettings(body, { format: "X12", our_id: "", their_id: "", send_orders: true, status: "ACTIVE", ...(existing || {}) });
  let created = null;
  if (!existing) {
    const email = `edi.${vendor.code.toLowerCase()}@edi.invalid`;
    let user = await queryOneAsync(db, "SELECT id FROM proc_vendor_users WHERE email = ?", [email]);
    if (!user) {
      const made = await runAsync(db, "INSERT INTO proc_vendor_users (tenant_id, vendor_id, email, display_name, role, status, invited_by_user_id) VALUES (?, ?, ?, 'EDI connection', 'USER', 'ACTIVE', ?)", [tenant, vendor.id, email, actor?.id ?? null]);
      user = { id: Number(made.lastInsertId) };
    }
    created = newKey();
    await runAsync(db, "INSERT INTO proc_edi_partners (tenant_id, vendor_id, vendor_user_id, format, our_id, their_id, key_hash, key_prefix, status, send_orders) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [tenant, vendor.id, user.id, settings.format, settings.our_id, settings.their_id, created.hash, created.prefix, settings.status, settings.send_orders]);
  } else {
    await runAsync(db, "UPDATE proc_edi_partners SET format = ?, our_id = ?, their_id = ?, status = ?, send_orders = ? WHERE id = ?", [settings.format, settings.our_id, settings.their_id, settings.status, settings.send_orders, existing.id]);
    await runAsync(db, "UPDATE proc_vendor_users SET status = ?, updated_at = ? WHERE id = ?", [settings.status === "ACTIVE" ? "ACTIVE" : "DISABLED", nowIso(), existing.vendor_user_id]);
  }
  await writeAuditAsync(db, { actor, action: existing ? "procurement.edi.partner.update" : "procurement.edi.partner.create", resourceType: "mes_vendor", resourceId: vendor.id, ip, details: { vendor: vendor.code, format: settings.format, status: settings.status } });
  return partnerOut(await partnerOf(db, tenant, vendor.id), vendor, created?.key);
}

/** A new key for the vendor's system; the old one stops working at once. */
export async function rotateKey(db, tenantId, vendorRef, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const vendor = await vendorRow(db, tenant, vendorRef);
  const p = await partnerOf(db, tenant, vendor.id);
  if (!p) throw procurementNotFound("EDI partner", vendorRef);
  const k = newKey();
  await runAsync(db, "UPDATE proc_edi_partners SET key_hash = ?, key_prefix = ? WHERE id = ?", [k.hash, k.prefix, p.id]);
  await writeAuditAsync(db, { actor, action: "procurement.edi.key.rotate", resourceType: "mes_vendor", resourceId: vendor.id, ip, details: { vendor: vendor.code } });
  return partnerOut(await partnerOf(db, tenant, vendor.id), vendor, k.key);
}

/** The buyer's list of documents, newest first (without their content). */
export async function listDocuments(db, tenantId, { vendor, direction, status, limit = 100 } = {}) {
  const clauses = ["d.tenant_id = ?"];
  const params = [Number(tenantId)];
  if (vendor) { clauses.push("vd.code = ?"); params.push(String(vendor).trim().toUpperCase()); }
  if (direction) { clauses.push("d.direction = ?"); params.push(String(direction).toUpperCase()); }
  if (status) { clauses.push("d.status = ?"); params.push(String(status).toUpperCase()); }
  const rows = await queryAllAsync(db, `SELECT d.id, d.direction, d.doc_type, d.format, d.control_number, d.record_ref, d.status, d.error, d.created_at, vd.code AS vendor_code FROM proc_edi_documents d JOIN mes_vendors vd ON vd.id = d.vendor_id WHERE ${clauses.join(" AND ")} ORDER BY d.id DESC LIMIT ?`, [...params, Math.min(500, Math.max(1, Number(limit) || 100))]);
  return { items: rows.map((d) => ({ id: Number(d.id), vendor: d.vendor_code, direction: d.direction, type: d.doc_type, format: d.format, control_number: Number(d.control_number), record: d.record_ref, status: d.status, error: d.error || "", created_at: d.created_at })) };
}

export async function getDocument(db, tenantId, id) {
  const d = await queryOneAsync(db, "SELECT d.*, vd.code AS vendor_code FROM proc_edi_documents d JOIN mes_vendors vd ON vd.id = d.vendor_id WHERE d.id = ? AND d.tenant_id = ?", [Number(id), Number(tenantId)]);
  if (!d) throw procurementNotFound("EDI document", id);
  return { id: Number(d.id), vendor: d.vendor_code, direction: d.direction, type: d.doc_type, format: d.format, control_number: Number(d.control_number), record: d.record_ref, status: d.status, error: d.error || "", created_at: d.created_at, content: d.content };
}

/** Makes (or makes again) the order document for a sent order, for the buyer who wants to re-issue it. */
export async function generateForOrder(db, tenantId, orderRef, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const order = await queryOneAsync(db, "SELECT id, number, sent_at, vendor_id FROM proc_orders WHERE tenant_id = ? AND number = ?", [tenant, String(orderRef).trim().toUpperCase()]);
  if (!order) throw procurementNotFound("Purchase order", orderRef);
  if (!order.sent_at) throw procurementConflict(`Purchase order ${order.number} has not been sent yet`);
  const doc = await queueOrder(db, tenant, order.id, { force: true });
  if (!doc) throw procurementConflict("The vendor has no active EDI partner record");
  await writeAuditAsync(db, { actor, action: "procurement.edi.generate", resourceType: "proc_order", resourceId: order.id, ip, details: { order: order.number, document: Number(doc.id) } });
  return getDocument(db, tenant, doc.id);
}

// ── The vendor's system ───────────────────────────────────────────────────────

/** Finds the partner by key. Wrong keys are counted per address like wrong passwords. */
export async function authenticateKey(db, key, ip = null) {
  const text = String(key ?? "").trim();
  const row = text.startsWith("edi_") ? await queryOneAsync(db, "SELECT p.*, vd.code AS vendor_code, vd.name AS vendor_name, u.display_name, u.status AS user_status FROM proc_edi_partners p JOIN mes_vendors vd ON vd.id = p.vendor_id JOIN proc_vendor_users u ON u.id = p.vendor_user_id WHERE p.key_hash = ?", [sha256(text)]) : null;
  if (!row || row.status !== "ACTIVE" || row.user_status !== "ACTIVE") {
    await assertRateLimitAsync(db, { ip, action: "edi-key", principal: "key" });
    throw new HttpError(401, "The EDI key is not valid");
  }
  await runAsync(db, "UPDATE proc_edi_partners SET last_used_at = ? WHERE id = ?", [nowIso(), row.id]);
  const ctx = { tenantId: Number(row.tenant_id), vendorId: Number(row.vendor_id), vendorCode: row.vendor_code, vendorName: row.vendor_name, mustEnrol: false, user: { id: Number(row.vendor_user_id), email: "", display_name: row.display_name, role: "USER" } };
  return { partner: row, ctx };
}

/** Orders waiting for the vendor's system. They are marked collected when read; `all` lists what was collected before as well. */
export async function outbox(db, auth, { all = false } = {}) {
  const rows = await queryAllAsync(db, `SELECT id, doc_type, format, control_number, record_ref, status, content, created_at FROM proc_edi_documents WHERE tenant_id = ? AND vendor_id = ? AND direction = 'OUT' ${all ? "" : "AND status = 'GENERATED'"} ORDER BY id LIMIT 100`, [auth.ctx.tenantId, auth.ctx.vendorId]);
  for (const d of rows) if (d.status === "GENERATED") await runAsync(db, "UPDATE proc_edi_documents SET status = 'FETCHED' WHERE id = ?", [d.id]);
  return { items: rows.map((d) => ({ id: Number(d.id), type: d.doc_type, format: d.format, control_number: Number(d.control_number), record: d.record_ref, created_at: d.created_at, content: d.content })) };
}

function readInbound(text) {
  if (isX12(text)) return { ...parseDocument(text), format: "X12" };
  let body;
  try { body = JSON.parse(text); } catch { throw bad("The document is neither an X12 interchange nor JSON"); }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw bad("A JSON document must be an object with a type of ack, asn or invoice");
  return { header: { set: { ack: "855", asn: "856", invoice: "810" }[body.type] || "", sender: "", receiver: "", control: String(body.control ?? ""), group: "" }, doc: body, format: "JSON" };
}

async function apply(db, ctx, doc, ip) {
  if (doc.type === "ack") {
    const order = await Portal.acknowledgeOrder(db, ctx, doc.order, { confirmations: doc.confirmations || [], note: "Acknowledged by EDI" }, ip);
    return { record: order.number };
  }
  if (doc.type === "asn") {
    const order = await Portal.sendShippingNotice(db, ctx, doc.order, { asn_number: doc.asn_number, shipped_on: doc.shipped_on, lines: doc.lines }, ip);
    return { record: order.number };
  }
  if (doc.type === "invoice") {
    const invoice = await Portal.enterInvoice(db, ctx, { vendor_invoice_number: doc.vendor_invoice_number, invoice_date: doc.invoice_date, currency: doc.currency, stated_total_minor: doc.stated_total_minor, stated_total: doc.stated_total, lines: doc.lines }, ip);
    return { record: invoice.number };
  }
  throw bad(`Document type ${doc.type ?? "(none)"} is not accepted: send ack, asn or invoice (X12 855, 856, 810)`);
}

/** Takes in one document. Always keeps what arrived and the outcome; answers with a 997 for X12. A refused document is a 422 whose body says why. */
export async function receive(db, auth, text, ip = null) {
  const { ctx, partner } = auth;
  const raw = String(text ?? "");
  if (!raw.trim()) throw bad("The request body is empty");
  if (Buffer.byteLength(raw) > MAX_DOC_BYTES) throw new HttpError(413, "The document is larger than 1 MB");
  const ids = { sender: partner.our_id || "CUSTOMER", receiver: partner.their_id || ctx.vendorCode };
  const control = await nextControl(db, ctx.tenantId);
  let parsed = null;
  let outcome;
  try {
    parsed = readInbound(raw);
    if (parsed.format === "X12" && partner.their_id && parsed.header.sender !== partner.their_id) throw bad(`The interchange sender ${parsed.header.sender || "(none)"} is not this partner's id`);
    outcome = await apply(db, ctx, parsed.doc, ip);
  } catch (error) {
    const reason = String(error.message || error).slice(0, 500);
    const made = await runAsync(db, "INSERT INTO proc_edi_documents (tenant_id, vendor_id, direction, doc_type, format, control_number, record_ref, status, error, content) VALUES (?, ?, 'IN', ?, ?, ?, ?, 'REJECTED', ?, ?)", [ctx.tenantId, ctx.vendorId, parsed?.header.set || "", parsed?.format || (isX12(raw) ? "X12" : "JSON"), control, "", reason, raw]);
    const status = Number(error.status) >= 400 && Number(error.status) < 600 ? Number(error.status) : 422;
    const answer = parsed?.format === "X12" ? build997(parsed.header, false, ids, control + 1, reason) : null;
    throw Object.assign(new HttpError(status, reason, { document_id: Number(made.lastInsertId), ...(answer ? { acknowledgement: answer } : {}) }), { cause: error });
  }
  const made = await runAsync(db, "INSERT INTO proc_edi_documents (tenant_id, vendor_id, direction, doc_type, format, control_number, record_ref, status, content) VALUES (?, ?, 'IN', ?, ?, ?, ?, 'APPLIED', ?)", [ctx.tenantId, ctx.vendorId, parsed.header.set, parsed.format, control, outcome.record, raw]);
  return { status: "applied", document_id: Number(made.lastInsertId), type: parsed.header.set, record: outcome.record, ...(parsed.format === "X12" ? { acknowledgement: build997(parsed.header, true, ids, control + 1) } : {}) };
}

export { orderDocument };
