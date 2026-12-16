// Incoming inspection, tolerances, advance shipping notices and the receipt review list (docs/PROCUREMENT_PHASE6.md).
// A lot with an inspection plan is held in quarantine (the MES lot status, which already stops it being issued) until the inspection is decided:
//   ACCEPT                 the lot is released;
//   ACCEPT_WITH_DEVIATION  released as a deviation, with a reason, and a deviation raised in the quality module;
//   REJECT                 the lot stays in quarantine, with a reason, and a non-conformance is raised in the quality module (disposition return to supplier);
//                          a return to the vendor can then be made from it.
// A refused quality-module call (no permission, module off) never undoes the decision: the inspection records why no non-conformance was raised.
import { announceStockReceived } from "./stock-events.ts";
import { shipLines } from "./shipping.js";
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { writeAuditAsync } from "../audit.js";
import { listFilter } from "../access-control/engine.js";
import { createQualityIssueAsync } from "../manufacturing-quality/quality.js";
import { invalidProcurement, procurementConflict, procurementNotFound } from "../mes-core/errors.js";
import * as v from "../mes-core/validation.js";
import { PROCUREMENT_RESOURCES as PR, ORDER_OBJECT } from "./constants.js";
import { publishProcurementEvent } from "./events.js";
import { getOrder, recordHistory, requireRow as requireOrder } from "./orders.js";
import { getSettings } from "./master.js";
import { toleranceFor } from "./receiving.js";

const bad = (message, details) => invalidProcurement(message, details);
const conflict = (message, details) => procurementConflict(message, details);
const json = (raw, fallback) => {
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
};
const flag = (value) => value === true || value === "true" || value === 1 || value === "1";

async function own(db, tenant, table, ref, what, byCode = null) {
  if (ref == null || ref === "") return null;
  const key = String(ref).trim();
  const row = /^[0-9]+$/.test(key)
    ? await queryOneAsync(db, `SELECT id FROM ${table} WHERE id = ? AND tenant_id = ?`, [Number(key), tenant])
    : byCode ? await queryOneAsync(db, `SELECT id FROM ${table} WHERE ${byCode.sql} AND tenant_id = ?`, [byCode.value(key), tenant]) : null;
  if (!row) throw bad(`${what} ${key} does not exist`);
  return Number(row.id);
}
const itemId = (db, tenant, ref) => own(db, tenant, "pdm_items", ref, "Item", { sql: "lower(item_number) = lower(?)", value: (k) => k });
const vendorId = (db, tenant, ref) => own(db, tenant, "mes_vendors", ref, "Vendor", { sql: "code = ?", value: (k) => k.toUpperCase() });

// ── Inspection plans ──────────────────────────────────────────────────────────

const planOut = (r) => ({ id: Number(r.id), item_id: Number(r.item_id), item_number: r.item_number, vendor_id: r.vendor_id == null ? null : Number(r.vendor_id), vendor: r.vendor_code || null, name: r.name, sample_percent: Number(r.sample_percent), characteristics: json(r.characteristics_json, []), certificate_required: r.certificate_required === true, active: r.active === true });

export async function listPlans(db, tenantId) {
  const rows = await queryAllAsync(db, "SELECT p.*, i.item_number, vd.code AS vendor_code FROM proc_inspection_plans p JOIN pdm_items i ON i.id = p.item_id LEFT JOIN mes_vendors vd ON vd.id = p.vendor_id WHERE p.tenant_id = ? ORDER BY i.item_number, vd.code", [Number(tenantId)]);
  return { items: rows.map(planOut) };
}

export async function savePlan(db, tenantId, body = {}, actor = null, ip = null, id = null) {
  const tenant = Number(tenantId);
  const current = id == null ? null : await queryOneAsync(db, "SELECT * FROM proc_inspection_plans WHERE id = ? AND tenant_id = ?", [Number(id), tenant]);
  if (id != null && !current) throw procurementNotFound("Inspection plan", id);
  const item = current ? Number(current.item_id) : await itemId(db, tenant, body.item);
  if (!item) throw bad("item is required");
  const vendor = current ? current.vendor_id : await vendorId(db, tenant, body.vendor);
  const sample = body.sample_percent === undefined ? Number(current?.sample_percent ?? 100) : Number(body.sample_percent);
  if (!Number.isFinite(sample) || sample <= 0 || sample > 100) throw bad("sample_percent must be above 0 and at most 100");
  const characteristics = body.characteristics === undefined ? json(current?.characteristics_json, []) : body.characteristics;
  if (!Array.isArray(characteristics) || characteristics.length > 100) throw bad("characteristics must be a list of at most 100");
  const cleaned = characteristics.map((c, i) => ({ name: v.text(c?.name, { max: 120, label: `characteristic ${i + 1} name`, required: true, fail: bad }), spec: v.text(c?.spec, { max: 300, label: `characteristic ${i + 1} spec`, fail: bad }), method: v.text(c?.method, { max: 200, label: `characteristic ${i + 1} method`, fail: bad }) }));
  const name = v.text(body.name ?? current?.name, { max: 200, label: "name", fail: bad });
  const cert = body.certificate_required === undefined ? current?.certificate_required === true : flag(body.certificate_required);
  const active = body.active === undefined ? current?.active ?? true : flag(body.active);
  const ts = nowIso();
  let planId = id == null ? null : Number(id);
  if (current) await runAsync(db, "UPDATE proc_inspection_plans SET name = ?, sample_percent = ?, characteristics_json = ?, certificate_required = ?, active = ?, updated_at = ? WHERE id = ?", [name, sample, JSON.stringify(cleaned), cert, active, ts, current.id]);
  else {
    if (await queryOneAsync(db, "SELECT id FROM proc_inspection_plans WHERE tenant_id = ? AND item_id = ? AND COALESCE(vendor_id, 0) = ?", [tenant, item, vendor ?? 0])) throw conflict("There is already an inspection plan for this item and vendor");
    planId = Number((await runAsync(db, "INSERT INTO proc_inspection_plans (tenant_id, item_id, vendor_id, name, sample_percent, characteristics_json, certificate_required, active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [tenant, item, vendor, name, sample, JSON.stringify(cleaned), cert, active, ts, ts])).lastInsertId);
  }
  await writeAuditAsync(db, { actor, action: current ? "procurement.inspection_plan.update" : "procurement.inspection_plan.create", resourceType: "proc_inspection_plan", resourceId: planId, ip, details: { item, vendor } });
  return planOut(await queryOneAsync(db, "SELECT p.*, i.item_number, vd.code AS vendor_code FROM proc_inspection_plans p JOIN pdm_items i ON i.id = p.item_id LEFT JOIN mes_vendors vd ON vd.id = p.vendor_id WHERE p.id = ?", [planId]));
}

export async function deletePlan(db, tenantId, id, actor = null, ip = null) {
  const row = await queryOneAsync(db, "SELECT id FROM proc_inspection_plans WHERE id = ? AND tenant_id = ?", [Number(id), Number(tenantId)]);
  if (!row) throw procurementNotFound("Inspection plan", id);
  await runAsync(db, "DELETE FROM proc_inspection_plans WHERE id = ?", [row.id]);
  await writeAuditAsync(db, { actor, action: "procurement.inspection_plan.delete", resourceType: "proc_inspection_plan", resourceId: row.id, ip });
  return { deleted: true };
}

// ── Tolerances ────────────────────────────────────────────────────────────────

const tolOut = (r) => ({ id: Number(r.id), item: r.item_number || null, vendor: r.vendor_code || null, over_percent: Number(r.over_percent), under_percent: Number(r.under_percent) });

export async function listTolerances(db, tenantId) {
  const s = await getSettings(db, tenantId);
  const rows = await queryAllAsync(db, "SELECT t.*, i.item_number, vd.code AS vendor_code FROM proc_tolerances t LEFT JOIN pdm_items i ON i.id = t.item_id LEFT JOIN mes_vendors vd ON vd.id = t.vendor_id WHERE t.tenant_id = ? ORDER BY i.item_number, vd.code", [Number(tenantId)]);
  return { defaults: { over_percent: s.default_over_percent, under_percent: s.default_under_percent }, items: rows.map(tolOut) };
}

export async function saveTolerance(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const item = await itemId(db, tenant, body.item);
  const vendor = await vendorId(db, tenant, body.vendor);
  if (!item && !vendor) throw bad("Name an item, a vendor or both (the customer-wide limits are in the settings)");
  const over = Number(body.over_percent ?? 0);
  const under = Number(body.under_percent ?? 0);
  if (![over, under].every((n) => Number.isFinite(n) && n >= 0 && n <= 1000)) throw bad("over_percent and under_percent must be from 0 to 1000");
  await runAsync(db, "INSERT INTO proc_tolerances (tenant_id, item_id, vendor_id, over_percent, under_percent) VALUES (?, ?, ?, ?, ?) ON CONFLICT (tenant_id, COALESCE(item_id, 0), COALESCE(vendor_id, 0)) DO UPDATE SET over_percent = EXCLUDED.over_percent, under_percent = EXCLUDED.under_percent", [tenant, item, vendor, over, under]);
  await writeAuditAsync(db, { actor, action: "procurement.tolerance.save", resourceType: "proc_tolerance", resourceId: `${item || 0}/${vendor || 0}`, ip, details: { over, under } });
  return listTolerances(db, tenant);
}

export async function deleteTolerance(db, tenantId, id, actor = null, ip = null) {
  const done = await runAsync(db, "DELETE FROM proc_tolerances WHERE id = ? AND tenant_id = ?", [Number(id), Number(tenantId)]);
  if (!done.changes) throw procurementNotFound("Tolerance", id);
  await writeAuditAsync(db, { actor, action: "procurement.tolerance.delete", resourceType: "proc_tolerance", resourceId: id, ip });
  return listTolerances(db, tenantId);
}

// ── Advance shipping notices ──────────────────────────────────────────────────

const asnOut = (a) => ({ id: Number(a.id), asn_number: a.asn_number, shipped_on: a.shipped_on || null, expected_on: a.expected_on || null, lines: json(a.lines_json, []), status: a.status, note: a.note || "", file_reference: a.file_reference || "", created_at: a.created_at });

export async function listAsns(db, tenantId, ref) {
  const order = await requireOrder(db, tenantId, ref);
  return { items: (await queryAllAsync(db, "SELECT * FROM proc_asns WHERE order_id = ? ORDER BY id", [order.id])).map(asnOut) };
}

/** What the vendor says is on its way: [{ line_no, quantity, lot_number }]. The receiver is told when a delivery differs from it. */
export async function addAsn(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const order = await requireOrder(db, tenant, ref, { action: "update" });
  const lines = Array.isArray(body.lines) ? body.lines : [];
  if (!lines.length) throw bad("lines is required: [{ line_no, quantity, lot_number }]");
  const known = new Set((await queryAllAsync(db, "SELECT line_no FROM proc_order_lines WHERE order_id = ?", [order.id])).map((l) => Number(l.line_no)));
  const cleaned = lines.map((l, i) => {
    if (!known.has(Number(l.line_no))) throw bad(`Row ${i + 1}: line ${l.line_no} is not on this order`);
    const q = Number(l.quantity);
    if (!(q > 0)) throw bad(`Row ${i + 1}: quantity must be above zero`);
    return { line_no: Number(l.line_no), quantity: q, lot_number: v.text(l.lot_number, { max: 100, label: "lot_number", fail: bad }) };
  });
  const made = await runAsync(db, "INSERT INTO proc_asns (tenant_id, order_id, asn_number, shipped_on, expected_on, lines_json, note, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [tenant, order.id, v.text(body.asn_number, { max: 100, label: "asn_number", fail: bad }), v.dateText(body.shipped_on, { label: "shipped_on", fail: bad }) || null, v.dateText(body.expected_on, { label: "expected_on", fail: bad }) || null, JSON.stringify(cleaned), v.text(body.note, { max: 500, label: "note", fail: bad }), actor?.id ?? null]);
  // What the supplier says is on its way is in transit: the deliveries concerned are marked shipped, so planning counts them on the date the carrier is expected.
  await shipLines(db, tenant, order, cleaned.map((l) => ({ line_no: l.line_no, quantity: l.quantity })), { shipped_at: body.shipped_on ? `${String(body.shipped_on).slice(0, 10)}T00:00:00.000Z` : undefined, expected_at: body.expected_on ? String(body.expected_on).slice(0, 10) : undefined, carrier: body.carrier, tracking_ref: body.tracking_ref }, actor);
  await recordHistory(db, { tenantId: tenant, entityId: order.id, entityRef: order.number, action: "ASN_ADDED", status: order.status, actor, ip, details: { asn: Number(made.lastInsertId), lines: cleaned.length } });
  return listAsns(db, tenant, order.id);
}

// ── Inspections ───────────────────────────────────────────────────────────────

const inspectionOut = (r) => ({
  id: Number(r.id), order: r.order_number, vendor: r.vendor_code, line_no: Number(r.line_no), item: r.item_number, lot_number: r.lot_number, quantity: Number(r.quantity), sample_size: r.sample_size == null ? null : Number(r.sample_size),
  status: r.status, plan: r.plan_name || null, characteristics: json(r.characteristics_json, []), results: json(r.results_json, []), note: r.note || "", reject_reason: r.reject_reason || "", warnings: json(r.warnings_json, []),
  quality_issue_ref: r.quality_issue_ref || null, nc_error: r.nc_error || null, certificate_ref: r.certificate_ref || "", delivery_note: r.delivery_note || "", decided_at: r.decided_at || null, created_at: r.created_at,
});

const SELECT_INSPECTION = `SELECT x.*, o.number AS order_number, vd.code AS vendor_code, l.line_no, i.item_number, p.name AS plan_name, p.characteristics_json, rc.certificate_ref, rc.delivery_note
  FROM proc_receipt_inspections x JOIN proc_orders o ON o.id = x.order_id JOIN mes_vendors vd ON vd.id = o.vendor_id JOIN proc_order_lines l ON l.id = x.order_line_id JOIN pdm_items i ON i.id = x.item_id
  LEFT JOIN proc_inspection_plans p ON p.id = x.plan_id LEFT JOIN mes_purchase_receipts rc ON rc.id = x.receipt_id`;

export async function listInspections(db, tenantId, { status } = {}) {
  const tenant = Number(tenantId);
  const clauses = ["x.tenant_id = ?"];
  const params = [tenant];
  if (status) {
    clauses.push("x.status = ?");
    params.push(v.oneOf(status, ["PENDING", "ACCEPTED", "REJECTED", "ACCEPTED_WITH_DEVIATION"], { label: "status", fail: bad }));
  }
  const access = await listFilter(db, { tenantId: tenant, resource: PR.inspection, objectType: ORDER_OBJECT, orgColumn: "o.organization_id", idColumn: "o.id" });
  if (access) {
    clauses.push(access.sql);
    params.push(...access.params);
  }
  return { items: (await queryAllAsync(db, `${SELECT_INSPECTION} WHERE ${clauses.join(" AND ")} ORDER BY x.id DESC LIMIT 500`, params)).map(inspectionOut) };
}

async function inspectionRow(db, tenant, id, action = "read") {
  const row = await queryOneAsync(db, `${SELECT_INSPECTION} WHERE x.id = ? AND x.tenant_id = ?`, [Number(id), tenant]);
  if (!row) throw procurementNotFound("Inspection", id);
  await requireOrder(db, tenant, row.order_id, { action, resource: PR.inspection });
  return row;
}

export const getInspection = async (db, tenantId, id) => inspectionOut(await inspectionRow(db, Number(tenantId), id));

/** Decide a pending inspection. ACCEPT releases the lot; ACCEPT_WITH_DEVIATION and REJECT need a reason and raise a record in the quality module. */
export async function decideInspection(db, tenantId, id, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  if (!actor?.id) throw bad("A user must be signed in");
  const row = await inspectionRow(db, tenant, id, "execute");
  if (row.status !== "PENDING") throw conflict(`Inspection ${row.id} is already ${row.status.toLowerCase().replace(/_/g, " ")}`, { status: row.status });
  const decision = v.oneOf(body.decision, ["ACCEPT", "REJECT", "ACCEPT_WITH_DEVIATION"], { label: "decision", fail: bad });
  const reason = v.text(body.reason ?? body.reject_reason, { max: 1000, label: "reason", fail: bad });
  if (decision !== "ACCEPT" && reason.length < 3) throw bad(`${decision === "REJECT" ? "A rejection" : "Accepting with a deviation"} needs a reason`);
  const results = (Array.isArray(body.results) ? body.results : []).map((r, i) => ({ name: v.text(r?.name, { max: 120, label: `result ${i + 1} name`, required: true, fail: bad }), value: v.text(r?.value, { max: 200, label: `result ${i + 1} value`, fail: bad }), ok: r?.ok === undefined ? null : r.ok === true || r.ok === "true" }));
  const warnings = [];
  if (decision === "ACCEPT" && results.some((r) => r.ok === false)) warnings.push(`Accepted although ${results.filter((r) => r.ok === false).map((r) => r.name).join(", ")} did not meet the specification`);
  if (row.received_by != null && Number(row.received_by) === Number(actor.id)) warnings.push("Decided by the person who received the goods");
  const order = await queryOneAsync(db, "SELECT o.*, vd.code AS vendor_code FROM proc_orders o JOIN mes_vendors vd ON vd.id = o.vendor_id WHERE o.id = ?", [row.order_id]);
  const status = decision === "ACCEPT" ? "ACCEPTED" : decision === "REJECT" ? "REJECTED" : "ACCEPTED_WITH_DEVIATION";
  await transactionAsync(db, async () => {
    const done = await runAsync(db, "UPDATE proc_receipt_inspections SET status = ?, results_json = ?, note = ?, reject_reason = ?, decided_by = ?, decided_at = ? WHERE id = ? AND status = 'PENDING'", [status, JSON.stringify(results), v.text(body.note, { max: 1000, label: "note", fail: bad }), decision === "ACCEPT" ? "" : reason, actor.id, nowIso(), row.id]);
    if (!done.changes) throw conflict("Someone else has just decided this inspection");
    if (decision !== "REJECT") await runAsync(db, "UPDATE mes_lots SET status = 'AVAILABLE', updated_at = ? WHERE tenant_id = ? AND lot_number = ? AND item_id = ? AND status = 'QUARANTINED'", [nowIso(), tenant, row.lot_number, row.item_id]);
    await recordHistory(db, { tenantId: tenant, entityId: order.id, entityRef: order.number, action: `INSPECTION_${status}`, status: order.status, actor, ip, details: { inspection: Number(row.id), item: row.item_number, lot: row.lot_number, quantity: Number(row.quantity), reason, warnings } });
  });
  // Accepted (with or without a deviation): the lot is usable stock now. A rejected lot never reaches stock.
  if (decision !== "REJECT") await announceStockReceived(db, tenant, { orderId: order.id, organizationId: order.organization_id, order: order.number, vendor: order.vendor_code, item: row.item_number, lot: row.lot_number, quantity: Number(row.quantity), location: null, how: decision === "ACCEPT" ? "accepted" : "accepted_with_deviation" }, actor);
  let issueRef = "";
  let ncError = "";
  if (decision !== "ACCEPT" && body.raise_nc !== false) {
    try {
      const issue = await createQualityIssueAsync(db, tenant, {
        title: `${decision === "REJECT" ? "Incoming rejection" : "Incoming deviation"}: ${row.item_number} lot ${row.lot_number} from ${order.vendor_code}`,
        description: `${reason}\nPurchase order ${order.number}, line ${row.line_no}, ${Number(row.quantity)} received.`,
        issue_type: decision === "REJECT" ? "NONCONFORMANCE" : "DEVIATION", severity: ["LOW", "MEDIUM", "HIGH", "CRITICAL"].includes(String(body.severity || "").toUpperCase()) ? String(body.severity).toUpperCase() : "MEDIUM",
        disposition: decision === "REJECT" ? (["RETURN_TO_SUPPLIER", "SCRAP", "SORT", "REWORK", "USE_AS_IS"].includes(body.disposition) ? body.disposition : "RETURN_TO_SUPPLIER") : "USE_AS_IS",
        source_ref: `${order.number}/${row.lot_number}`, organization_id: order.organization_id, metadata: { purchase_order: order.number, vendor: order.vendor_code, lot: row.lot_number, inspection: Number(row.id) },
      }, actor, ip);
      issueRef = issue.issue_ref || issue.code || "";
    } catch (error) {
      ncError = error?.message || "The quality module refused it";
      warnings.push(`No non-conformance could be raised: ${ncError}`);
    }
    await runAsync(db, "UPDATE proc_receipt_inspections SET quality_issue_ref = ?, nc_error = ? WHERE id = ?", [issueRef, ncError, row.id]);
  }
  await publishProcurementEvent(db, { eventType: "ProcReceiptInspected", objectType: ORDER_OBJECT, objectId: order.id, tenantId: tenant, organizationId: order.organization_id, payload: { number: order.number, vendor: order.vendor_code, item: row.item_number, lot: row.lot_number, decision: status, quality_issue: issueRef || undefined } }, actor);
  return { ...inspectionOut(await inspectionRow(db, tenant, row.id)), decision_warnings: warnings, suggest_return: decision === "REJECT" };
}

// ── Receipts outside the tolerance, closed short ──────────────────────────────

/** Receipts kept although outside the over-delivery limit and not yet looked at, and orders closed with a line short by more than the under-delivery limit. */
export async function reviewList(db, tenantId) {
  const tenant = Number(tenantId);
  const access = await listFilter(db, { tenantId: tenant, resource: PR.receipts, objectType: ORDER_OBJECT, orgColumn: "o.organization_id", idColumn: "o.id" });
  const where = `rc.tenant_id = ? AND rc.review_state = 'PENDING'${access ? ` AND ${access.sql}` : ""}`;
  const over = await queryAllAsync(db, `SELECT rc.id, rc.quantity, rc.tolerance_note, rc.received_at, rc.delivery_note, o.number AS order_number, vd.code AS vendor_code, l.line_no, i.item_number FROM mes_purchase_receipts rc JOIN proc_orders o ON o.id = rc.order_id JOIN mes_vendors vd ON vd.id = o.vendor_id JOIN proc_order_lines l ON l.id = rc.order_line_id JOIN pdm_items i ON i.id = rc.item_id WHERE ${where} ORDER BY rc.id`, [tenant, ...(access ? access.params : [])]);
  const lines = await queryAllAsync(db, `SELECT o.number AS order_number, o.status, o.workflow_id, o.vendor_id, vd.code AS vendor_code, l.line_no, l.item_id, l.quantity, l.received_quantity, i.item_number FROM proc_orders o JOIN mes_vendors vd ON vd.id = o.vendor_id JOIN proc_order_lines l ON l.order_id = o.id JOIN pdm_items i ON i.id = l.item_id WHERE o.tenant_id = ? AND o.closed_at IS NOT NULL AND l.received_quantity < l.quantity${access ? ` AND ${access.sql}` : ""} LIMIT 500`, [tenant, ...(access ? access.params : [])]);
  const under = [];
  for (const l of lines) {
    const tol = await toleranceFor(db, tenant, Number(l.item_id), Number(l.vendor_id));
    const shortPercent = ((Number(l.quantity) - Number(l.received_quantity)) / Number(l.quantity)) * 100;
    if (shortPercent > tol.under + 1e-6) under.push({ order: l.order_number, vendor: l.vendor_code, line_no: Number(l.line_no), item: l.item_number, ordered: Number(l.quantity), received: Number(l.received_quantity), short_percent: Math.round(shortPercent * 10) / 10, limit_percent: tol.under });
  }
  return { over: over.map((r) => ({ receipt_id: Number(r.id), order: r.order_number, vendor: r.vendor_code, line_no: Number(r.line_no), item: r.item_number, quantity: Number(r.quantity), note: r.tolerance_note, delivery_note: r.delivery_note || "", received_at: r.received_at })), under };
}

export async function reviewReceipt(db, tenantId, receiptId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const rc = await queryOneAsync(db, "SELECT * FROM mes_purchase_receipts WHERE id = ? AND tenant_id = ? AND order_id IS NOT NULL", [Number(receiptId), tenant]);
  if (!rc) throw procurementNotFound("Receipt", receiptId);
  const order = await requireOrder(db, tenant, rc.order_id, { action: "execute", resource: PR.receipts });
  if (rc.review_state !== "PENDING") throw conflict("This receipt is not waiting for review", { review_state: rc.review_state });
  const note = v.text(body.note, { max: 500, label: "note", required: true, fail: bad });
  await runAsync(db, "UPDATE mes_purchase_receipts SET review_state = 'REVIEWED', reviewed_by = ?, reviewed_at = ?, review_note = ? WHERE id = ?", [actor?.id ?? null, nowIso(), note, rc.id]);
  await recordHistory(db, { tenantId: tenant, entityId: order.id, entityRef: order.number, action: "RECEIPT_REVIEWED", status: order.status, actor, ip, details: { receipt: Number(rc.id), note } });
  return reviewList(db, tenant);
}

export { getOrder };
