// Returns to the vendor (docs/PROCUREMENT_PHASE6.md): goods that were received and must go back, with the reason, what is expected (a credit or a replacement),
// the stock leaving, and the close-out when the credit note or the replacement has come. Numbers RTV-000001.
//   DRAFT -> SHIPPED -> CLOSED   (a draft can be cancelled)
// Shipping takes the stock out (a stock adjustment that names the return). When a replacement is expected the quantity comes off what the order line has
// received, so the order shows what is still owed; a credit leaves the line as received. Returning more than was received only warns.
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { writeAuditAsync } from "../audit.js";
import { listFilter } from "../access-control/engine.js";
import { invalidProcurement, procurementConflict, procurementNotFound } from "../mes-core/errors.js";
import { adjustStock } from "../mes-core/inventory.js";
import * as v from "../mes-core/validation.js";
import { PROCUREMENT_RESOURCES as PR, ORDER_OBJECT } from "./constants.js";
import { publishProcurementEvent } from "./events.js";
import { loadLines, recordHistory, requireRow as requireOrder } from "./orders.js";
import { nextNumber } from "./requisitions.js";

const bad = (message, details) => invalidProcurement(message, details);
const conflict = (message, details) => procurementConflict(message, details);
const round4 = (n) => Math.round(Number(n) * 10000) / 10000;

const SELECT_RETURN = "SELECT r.*, o.number AS order_number, vd.code AS vendor_code, vd.name AS vendor_name FROM proc_returns r JOIN proc_orders o ON o.id = r.order_id JOIN mes_vendors vd ON vd.id = r.vendor_id";

async function returnOut(db, id) {
  const r = await queryOneAsync(db, `${SELECT_RETURN} WHERE r.id = ?`, [Number(id)]);
  const lines = await queryAllAsync(db, "SELECT rl.*, l.line_no, i.item_number FROM proc_return_lines rl JOIN proc_order_lines l ON l.id = rl.order_line_id JOIN pdm_items i ON i.id = rl.item_id WHERE rl.return_id = ? ORDER BY rl.id", [r.id]);
  return {
    id: Number(r.id), number: r.number, status: r.status, order: r.order_number, vendor: r.vendor_code, vendor_name: r.vendor_name, reason: r.reason, expectation: r.expectation, inspection_id: r.inspection_id == null ? null : Number(r.inspection_id),
    credit_reference: r.credit_reference || "", outcome_note: r.outcome_note || "", shipped_at: r.shipped_at || null, closed_at: r.closed_at || null, created_at: r.created_at,
    lines: lines.map((l) => ({ id: Number(l.id), line_no: Number(l.line_no), item: l.item_number, lot_number: l.lot_number, quantity: Number(l.quantity), location: l.location_code })),
  };
}

async function returnRow(db, tenant, ref, action = "read") {
  const key = String(ref ?? "").trim();
  const row = /^[0-9]+$/.test(key) ? await queryOneAsync(db, "SELECT * FROM proc_returns WHERE id = ? AND tenant_id = ?", [Number(key), tenant]) : await queryOneAsync(db, "SELECT * FROM proc_returns WHERE number = ? AND tenant_id = ?", [key.toUpperCase(), tenant]);
  if (!row) throw procurementNotFound("Return", ref);
  const order = await requireOrder(db, tenant, row.order_id, { action, resource: PR.returns });
  return { row, order };
}

export async function listReturns(db, tenantId, { status } = {}) {
  const tenant = Number(tenantId);
  const clauses = ["r.tenant_id = ?"];
  const params = [tenant];
  if (status) {
    clauses.push("r.status = ?");
    params.push(v.oneOf(status, ["DRAFT", "SHIPPED", "CLOSED", "CANCELLED"], { label: "status", fail: bad }));
  }
  const access = await listFilter(db, { tenantId: tenant, resource: PR.returns, objectType: ORDER_OBJECT, orgColumn: "o.organization_id", idColumn: "o.id" });
  if (access) {
    clauses.push(access.sql);
    params.push(...access.params);
  }
  const rows = await queryAllAsync(db, `${SELECT_RETURN} WHERE ${clauses.join(" AND ")} ORDER BY r.id DESC LIMIT 500`, params);
  const items = [];
  for (const r of rows) items.push(await returnOut(db, r.id));
  return { items };
}

export async function getReturn(db, tenantId, ref) {
  const { row } = await returnRow(db, Number(tenantId), ref);
  return returnOut(db, row.id);
}

/** A return of received goods: lines [{ line (order line), lot_number, quantity, location }], a reason and what is expected. From an inspection, its order and reason are the defaults. */
export async function createReturn(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  if (!actor?.id) throw bad("A user must be signed in");
  let inspection = null;
  if (body.inspection_id != null && body.inspection_id !== "") {
    inspection = await queryOneAsync(db, "SELECT * FROM proc_receipt_inspections WHERE id = ? AND tenant_id = ?", [Number(body.inspection_id), tenant]);
    if (!inspection) throw bad(`Inspection ${body.inspection_id} does not exist`);
  }
  const order = await requireOrder(db, tenant, body.order ?? inspection?.order_id, { action: "update", resource: PR.returns });
  const reason = v.text(body.reason ?? inspection?.reject_reason, { max: 1000, label: "reason", required: true, fail: bad });
  const expectation = v.oneOf(body.expectation || "CREDIT", ["CREDIT", "REPLACEMENT"], { label: "expectation", fail: bad });
  const orderLines = await loadLines(db, order.id);
  const given = Array.isArray(body.lines) && body.lines.length ? body.lines : inspection ? [{ line: orderLines.find((l) => Number(l.id) === Number(inspection.order_line_id))?.line_no, lot_number: inspection.lot_number, quantity: inspection.quantity, location: body.location }] : [];
  if (!given.length) throw bad("lines is required: [{ line, lot_number, quantity, location }]");
  const warnings = [];
  const lines = given.map((l, i) => {
    const at = `Line ${i + 1}`;
    const ol = orderLines.find((x) => x.line_no === Number(l.line));
    if (!ol) throw bad(`${at}: line ${l.line} is not on order ${order.number}`);
    if (!ol.item_id || !ol.item_number) throw bad(`${at}: a service line has nothing to return`);
    const q = Number(l.quantity);
    if (!(q > 0)) throw bad(`${at}: quantity must be above zero`);
    if (q > ol.received_quantity + 1e-9) warnings.push(`${at}: ${q} returned, but only ${ol.received_quantity} were received on the line`);
    return { order_line_id: ol.id, item_id: ol.item_id, lot_number: v.text(l.lot_number, { max: 100, label: `${at} lot_number`, fail: bad }), quantity: round4(q), location: v.text(l.location, { max: 100, label: `${at} location`, required: true, fail: bad }) };
  });
  const id = await transactionAsync(db, async () => {
    const number = await nextNumber(db, tenant, "return", "RTV");
    const made = await runAsync(db, "INSERT INTO proc_returns (tenant_id, organization_id, number, order_id, vendor_id, inspection_id, status, reason, expectation, created_by) VALUES (?, ?, ?, ?, ?, ?, 'DRAFT', ?, ?, ?)", [tenant, order.organization_id, number, order.id, order.vendor_id, inspection?.id ?? null, reason, expectation, actor.id]);
    const returnId = Number(made.lastInsertId);
    for (const l of lines) await runAsync(db, "INSERT INTO proc_return_lines (tenant_id, return_id, order_line_id, item_id, lot_number, quantity, location_code) VALUES (?, ?, ?, ?, ?, ?, ?)", [tenant, returnId, l.order_line_id, l.item_id, l.lot_number, l.quantity, l.location]);
    await recordHistory(db, { tenantId: tenant, entityId: order.id, entityRef: order.number, action: "RETURN_CREATED", status: order.status, actor, ip, details: { return: number, expectation, reason, warnings } });
    return returnId;
  });
  return { ...(await returnOut(db, id)), warnings };
}

/** The goods leave: stock comes off the named locations; with a replacement expected, the order line is open again for that quantity. */
export async function shipReturn(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const { row, order } = await returnRow(db, tenant, ref, "update");
  if (row.status !== "DRAFT") throw conflict(`A ${row.status.toLowerCase()} return cannot be shipped`, { status: row.status });
  const lines = await queryAllAsync(db, "SELECT rl.*, i.item_number FROM proc_return_lines rl JOIN pdm_items i ON i.id = rl.item_id WHERE rl.return_id = ?", [row.id]);
  await transactionAsync(db, async () => {
    for (const l of lines) {
      await adjustStock(db, tenant, { item: l.item_number, lot_number: l.lot_number || undefined, location: l.location_code, quantity: -Number(l.quantity), reason: `Returned to ${order.vendor_code} on ${row.number} (${order.number})` }, actor, ip);
      if (row.expectation === "REPLACEMENT") {
        await runAsync(db, "UPDATE proc_order_lines SET received_quantity = GREATEST(0, received_quantity - ?) WHERE id = ?", [Number(l.quantity), l.order_line_id]);
        let left = Number(l.quantity);
        const schedules = await queryAllAsync(db, "SELECT id, received_quantity FROM proc_order_schedules WHERE order_line_id = ? ORDER BY due_date DESC, id DESC", [l.order_line_id]);
        for (const s of schedules) {
          if (left <= 0) break;
          const take = Math.min(left, Number(s.received_quantity));
          if (take > 0) {
            await runAsync(db, "UPDATE proc_order_schedules SET received_quantity = received_quantity - ? WHERE id = ?", [take, s.id]);
            left -= take;
          }
        }
      }
    }
    await runAsync(db, "UPDATE proc_returns SET status = 'SHIPPED', shipped_at = ? WHERE id = ?", [nowIso(), row.id]);
    await recordHistory(db, { tenantId: tenant, entityId: order.id, entityRef: order.number, action: "RETURN_SHIPPED", status: order.status, actor, ip, details: { return: row.number, expectation: row.expectation, note: v.text(body.note, { max: 500, label: "note", fail: bad }) } });
  });
  await publishProcurementEvent(db, { eventType: "ProcReturnChanged", objectType: ORDER_OBJECT, objectId: order.id, tenantId: tenant, organizationId: order.organization_id, payload: { number: row.number, order: order.number, vendor: order.vendor_code, status: "SHIPPED", expectation: row.expectation } }, actor);
  return returnOut(db, row.id);
}

/** The credit note or the replacement has come: say which, and close the return. */
export async function closeReturn(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const { row, order } = await returnRow(db, tenant, ref, "update");
  if (row.status !== "SHIPPED") throw conflict(`Only a shipped return can be closed; this one is ${row.status.toLowerCase()}`, { status: row.status });
  const note = v.text(body.outcome_note, { max: 1000, label: "outcome_note", required: true, fail: bad });
  await runAsync(db, "UPDATE proc_returns SET status = 'CLOSED', closed_at = ?, credit_reference = ?, outcome_note = ? WHERE id = ?", [nowIso(), v.text(body.credit_reference, { max: 200, label: "credit_reference", fail: bad }), note, row.id]);
  await recordHistory(db, { tenantId: tenant, entityId: order.id, entityRef: order.number, action: "RETURN_CLOSED", status: order.status, actor, ip, details: { return: row.number, outcome: note } });
  await publishProcurementEvent(db, { eventType: "ProcReturnChanged", objectType: ORDER_OBJECT, objectId: order.id, tenantId: tenant, organizationId: order.organization_id, payload: { number: row.number, order: order.number, vendor: order.vendor_code, status: "CLOSED" } }, actor);
  return returnOut(db, row.id);
}

export async function cancelReturn(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const { row, order } = await returnRow(db, tenant, ref, "update");
  if (row.status !== "DRAFT") throw conflict(`Only a draft return can be cancelled; this one is ${row.status.toLowerCase()}`, { status: row.status });
  const reason = v.text(body.reason, { max: 500, label: "reason", required: true, fail: bad });
  await runAsync(db, "UPDATE proc_returns SET status = 'CANCELLED', outcome_note = ? WHERE id = ?", [reason, row.id]);
  await writeAuditAsync(db, { actor, action: "procurement.return.cancel", resourceType: ORDER_OBJECT, resourceId: order.id, ip, details: { return: row.number, reason } });
  await publishProcurementEvent(db, { eventType: "ProcReturnChanged", objectType: ORDER_OBJECT, objectId: order.id, tenantId: tenant, organizationId: order.organization_id, payload: { number: row.number, order: order.number, status: "CANCELLED" } }, actor);
  return returnOut(db, row.id);
}
