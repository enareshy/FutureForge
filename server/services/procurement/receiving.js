// Checks made when goods arrive against an order line (docs/PROCUREMENT_PHASE6.md): the customer's over- and under-delivery tolerance, the advance
// shipping notice, the certificate an inspected item needs, and the inspection plan that holds a lot in quarantine until it is decided.
// Everything here records and warns; nothing refuses a delivery that is physically at the door (a receipt outside the tolerance is kept and put
// on the review list). This file imports no order code, so orders.js can call it while a receipt is being written.
import { queryAllAsync, queryOneAsync, runAsync } from "../../db-async.js";
import { getSettings } from "./master.js";

const EPS = 1e-6;
const round4 = (n) => Math.round(Number(n) * 10000) / 10000;
const json = (raw, fallback) => {
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
};

/** The limits that apply to an item from a vendor: item and vendor together, then the item, then the vendor, then the customer's defaults. */
export async function toleranceFor(db, tenant, itemId, vendorId, settings = null) {
  const s = settings || (await getSettings(db, tenant));
  const rows = await queryAllAsync(db, "SELECT * FROM proc_tolerances WHERE tenant_id = ? AND (item_id = ? OR item_id IS NULL) AND (vendor_id = ? OR vendor_id IS NULL)", [tenant, itemId, vendorId]);
  const rank = (r) => (r.item_id != null && r.vendor_id != null ? 3 : r.item_id != null ? 2 : 1);
  const best = [...rows].sort((a, b) => rank(b) - rank(a))[0];
  if (best) return { over: Number(best.over_percent), under: Number(best.under_percent), source: rank(best) === 3 ? "item and vendor" : rank(best) === 2 ? "item" : "vendor" };
  return { over: Number(s.default_over_percent), under: Number(s.default_under_percent), source: "customer default" };
}

/** The inspection plan for an item from a vendor: the vendor's own, else the item's. */
export async function planFor(db, tenant, itemId, vendorId) {
  const rows = await queryAllAsync(db, "SELECT * FROM proc_inspection_plans WHERE tenant_id = ? AND item_id = ? AND active = true AND (vendor_id = ? OR vendor_id IS NULL)", [tenant, itemId, vendorId]);
  return rows.find((r) => r.vendor_id != null) || rows[0] || null;
}

/**
 * Called inside the receipt's transaction, after the lot, the stock and the receipt are written. Records the delivery note and certificate, compares
 * the delivery with the tolerance and the advance shipping notice, and puts the lot in quarantine with a pending inspection when a plan applies.
 */
export async function afterReceipt(db, tenant, { order, line, receiptId, lot, quantity, body, actor }) {
  const warnings = [];
  const settings = await getSettings(db, tenant);
  const itemId = line.item_id;
  const plan = await planFor(db, tenant, itemId, order.vendor_id);
  const note = String(body.delivery_note || "").trim().slice(0, 100);
  const certificate = String(body.certificate || body.certificate_ref || "").trim().slice(0, 300);
  if (plan?.certificate_required && !certificate) warnings.push(`${line.item_number} needs a certificate of conformance and none was given`);

  // Tolerance: what has arrived on the line, with this delivery, against what was ordered.
  const total = round4(Number(line.received_quantity) + Number(quantity));
  const tol = await toleranceFor(db, tenant, itemId, order.vendor_id, settings);
  const overPercent = Number(line.quantity) > 0 ? ((total - Number(line.quantity)) / Number(line.quantity)) * 100 : 0;
  const outside = overPercent > tol.over + EPS;
  const toleranceNote = outside ? `${total} received against ${Number(line.quantity)} ordered: ${Math.round(overPercent * 10) / 10}% over, the limit is ${tol.over}% (${tol.source})` : "";
  if (outside) warnings.push(`${line.item_number}: ${toleranceNote}. It is kept and put on the review list`);

  // The advance shipping notice, if the vendor sent one for this line.
  let asnId = null;
  const asns = await queryAllAsync(db, "SELECT * FROM proc_asns WHERE order_id = ? AND status = 'OPEN' ORDER BY id", [order.id]);
  for (const asn of asns) {
    const entry = json(asn.lines_json, []).find((e) => Number(e.line_no) === Number(line.line_no));
    if (!entry) continue;
    asnId = Number(asn.id);
    const prior = Number((await queryOneAsync(db, "SELECT COALESCE(SUM(quantity), 0) AS q FROM mes_purchase_receipts WHERE asn_id = ? AND order_line_id = ?", [asn.id, line.id])).q);
    const expected = Number(entry.quantity);
    if (prior + Number(quantity) > expected + EPS) warnings.push(`The advance shipping notice ${asn.asn_number || asn.id} said ${expected} for line ${line.line_no}; ${round4(prior + Number(quantity))} have arrived`);
    if (entry.lot_number && body.lot_number && String(entry.lot_number) !== String(body.lot_number)) warnings.push(`The advance shipping notice named lot ${entry.lot_number}; lot ${body.lot_number} arrived`);
    break;
  }

  await runAsync(db, "UPDATE mes_purchase_receipts SET delivery_note = ?, certificate_ref = ?, outside_tolerance = ?, tolerance_note = ?, review_state = ?, asn_id = ? WHERE id = ?", [note, certificate, outside, toleranceNote, outside ? "PENDING" : "", asnId, receiptId]);
  if (asnId) {
    const asn = await queryOneAsync(db, "SELECT * FROM proc_asns WHERE id = ?", [asnId]);
    const entries = json(asn.lines_json, []);
    let done = true;
    for (const e of entries) {
      const l = await queryOneAsync(db, "SELECT id FROM proc_order_lines WHERE order_id = ? AND line_no = ?", [order.id, Number(e.line_no)]);
      const got = Number((await queryOneAsync(db, "SELECT COALESCE(SUM(quantity), 0) AS q FROM mes_purchase_receipts WHERE asn_id = ? AND order_line_id = ?", [asnId, l?.id ?? 0])).q);
      if (got < Number(e.quantity) - EPS) done = false;
    }
    if (done) await runAsync(db, "UPDATE proc_asns SET status = 'MATCHED' WHERE id = ?", [asnId]);
  }

  // Incoming inspection: the lot is held until someone decides.
  let inspectionId = null;
  if (plan) {
    await runAsync(db, "UPDATE mes_lots SET status = 'QUARANTINED', updated_at = ? WHERE id = ? AND status = 'AVAILABLE'", [new Date().toISOString().replace("T", " ").slice(0, 19), lot.id]);
    const sample = Math.min(Number(quantity), Math.max(1, Math.ceil((Number(quantity) * Number(plan.sample_percent)) / 100)));
    const made = await runAsync(
      db,
      "INSERT INTO proc_receipt_inspections (tenant_id, order_id, order_line_id, receipt_id, item_id, lot_number, quantity, plan_id, sample_size, warnings_json, received_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [tenant, order.id, line.id, receiptId, itemId, lot.lot_number, quantity, plan.id, sample, JSON.stringify(warnings), actor?.id ?? null]
    );
    inspectionId = Number(made.lastInsertId);
    warnings.push(`Lot ${lot.lot_number} is held in quarantine until inspection ${inspectionId} is decided (sample ${sample})`);
  }
  return { warnings, inspectionId, outsideTolerance: outside };
}
