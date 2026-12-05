// The two reserved requisition sources, built on the owner's rules (docs/PROCUREMENT_PENDING_ROUND.md). Nothing here creates a record by itself: a person asks
// for the proposals, looks at them, and turns the ones they want into one requisition.
//   REORDER: each item may have a reorder point and an "order up to" quantity. Available = on hand + on order + waiting on a requisition. At or below the point, the
//            item is proposed for (order up to - available).
//   CHANGE:  a released change order's affected items with the disposition "new revision" that nothing covers (no stock, no order, no requisition) are proposed; the
//            buyer enters the quantity, and the requisition carries the change number. The change order records which parts change, not how many are needed, so
//            "quantity rises" is not derived: the buyer decides the quantity.
import { queryAllAsync, queryOneAsync, runAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { writeAuditAsync } from "../audit.js";
import { loadWorkflowAsync, statusKind } from "../change/process.js";
import { invalidProcurement, procurementConflict, procurementNotFound } from "../mes-core/errors.js";
import * as v from "../mes-core/validation.js";
import { createRequisition } from "./requisitions.js";

const bad = (message, details) => invalidProcurement(message, details);
const conflict = (message, details) => procurementConflict(message, details);
const num = (x) => Math.round(Number(x) * 10000) / 10000;

async function itemRow(db, tenant, ref) {
  const row = await queryOneAsync(db, "SELECT id, item_number, name FROM pdm_items WHERE tenant_id = ? AND lower(item_number) = lower(?)", [tenant, String(ref ?? "").trim()]);
  if (!row) throw procurementNotFound("Item", ref);
  return row;
}

const pointOut = (r) => ({ id: Number(r.id), item: r.item_number, name: r.name, reorder_point: num(r.reorder_point), order_up_to: num(r.order_up_to), preferred_vendor: r.vendor_code || null, active: r.active === true, updated_at: r.updated_at });
const SELECT_POINT = "SELECT p.*, i.item_number, i.name, vd.code AS vendor_code FROM proc_reorder_points p JOIN pdm_items i ON i.id = p.item_id LEFT JOIN mes_vendors vd ON vd.id = p.preferred_vendor_id";

export async function listReorderPoints(db, tenantId) {
  return { items: (await queryAllAsync(db, `${SELECT_POINT} WHERE p.tenant_id = ? ORDER BY i.item_number`, [Number(tenantId)])).map(pointOut) };
}

export async function saveReorderPoint(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const item = await itemRow(db, tenant, body.item);
  const point = Number(body.reorder_point);
  const upTo = Number(body.order_up_to);
  if (!Number.isFinite(point) || point < 0 || point > 1e9) throw bad("reorder_point must be a number from zero");
  if (!Number.isFinite(upTo) || upTo <= point || upTo > 1e9) throw bad("order_up_to must be a number above the reorder point");
  let vendorId = null;
  if (body.preferred_vendor) {
    const vendor = await queryOneAsync(db, "SELECT id FROM mes_vendors WHERE tenant_id = ? AND code = ?", [tenant, String(body.preferred_vendor).trim().toUpperCase()]);
    if (!vendor) throw procurementNotFound("Vendor", body.preferred_vendor);
    vendorId = Number(vendor.id);
  }
  const active = body.active === undefined ? true : body.active === true || body.active === "true";
  await runAsync(
    db,
    "INSERT INTO proc_reorder_points (tenant_id, item_id, reorder_point, order_up_to, preferred_vendor_id, active, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (tenant_id, item_id) DO UPDATE SET reorder_point = EXCLUDED.reorder_point, order_up_to = EXCLUDED.order_up_to, preferred_vendor_id = EXCLUDED.preferred_vendor_id, active = EXCLUDED.active, updated_at = EXCLUDED.updated_at",
    [tenant, item.id, point, upTo, vendorId, active, nowIso()]
  );
  await writeAuditAsync(db, { actor, action: "procurement.reorder_point.save", resourceType: "proc_reorder_point", resourceId: item.id, ip, details: { item: item.item_number, reorder_point: point, order_up_to: upTo } });
  return pointOut(await queryOneAsync(db, `${SELECT_POINT} WHERE p.tenant_id = ? AND p.item_id = ?`, [tenant, item.id]));
}

export async function deleteReorderPoint(db, tenantId, itemRef, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const item = await itemRow(db, tenant, itemRef);
  const done = await runAsync(db, "DELETE FROM proc_reorder_points WHERE tenant_id = ? AND item_id = ?", [tenant, item.id]);
  if (!done.changes) throw procurementNotFound("Reorder point", itemRef);
  await writeAuditAsync(db, { actor, action: "procurement.reorder_point.delete", resourceType: "proc_reorder_point", resourceId: item.id, ip, details: { item: item.item_number } });
  return { deleted: true };
}

/** What covers an item now: stock, quantity still to arrive on sent orders, and quantity waiting on a requisition that no order line has taken up yet. */
async function coverage(db, tenant, itemIds) {
  const out = new Map(itemIds.map((id) => [Number(id), { on_hand: 0, on_order: 0, on_requisition: 0 }]));
  if (!itemIds.length) return out;
  const marks = itemIds.map(() => "?").join(",");
  for (const r of await queryAllAsync(db, `SELECT item_id, COALESCE(SUM(quantity), 0) AS q FROM mes_stock_movements WHERE tenant_id = ? AND item_id IN (${marks}) GROUP BY item_id`, [tenant, ...itemIds])) out.get(Number(r.item_id)).on_hand = num(r.q);
  const orders = await queryAllAsync(
    db,
    `SELECT l.item_id, o.status, o.workflow_id, SUM(l.quantity - l.received_quantity) AS open
       FROM proc_order_lines l JOIN proc_orders o ON o.id = l.order_id
      WHERE o.tenant_id = ? AND o.sent_at IS NOT NULL AND o.closed_at IS NULL AND l.item_id IN (${marks}) GROUP BY l.item_id, o.status, o.workflow_id`,
    [tenant, ...itemIds]
  );
  const workflows = new Map();
  const dead = async (workflowId, status) => {
    if (workflowId == null) return false;
    if (!workflows.has(workflowId)) workflows.set(workflowId, await loadWorkflowAsync(db, tenant, workflowId));
    const wf = workflows.get(workflowId);
    return Boolean(wf) && ["closed-negative", "done"].includes(statusKind(wf, status));
  };
  for (const r of orders) if (!(await dead(r.workflow_id, r.status)) && Number(r.open) > 0) out.get(Number(r.item_id)).on_order += num(r.open);
  const reqs = await queryAllAsync(
    db,
    `SELECT l.item_id, r.status, r.workflow_id, SUM(l.quantity) AS q
       FROM proc_requisition_lines l JOIN proc_requisitions r ON r.id = l.requisition_id
      WHERE r.tenant_id = ? AND r.is_template = false AND l.item_id IN (${marks}) AND NOT EXISTS (SELECT 1 FROM proc_order_lines ol WHERE ol.requisition_line_id = l.id)
      GROUP BY l.item_id, r.status, r.workflow_id`,
    [tenant, ...itemIds]
  );
  const rwf = new Map();
  for (const r of reqs) {
    if (r.workflow_id != null && !rwf.has(r.workflow_id)) rwf.set(r.workflow_id, await loadWorkflowAsync(db, tenant, r.workflow_id));
    const wf = rwf.get(r.workflow_id);
    if (wf && ["closed-negative", "done"].includes(statusKind(wf, r.status))) continue;
    out.get(Number(r.item_id)).on_requisition += num(r.q);
  }
  return out;
}

export async function reorderProposals(db, tenantId) {
  const tenant = Number(tenantId);
  const points = await queryAllAsync(db, `${SELECT_POINT} WHERE p.tenant_id = ? AND p.active = true ORDER BY i.item_number`, [tenant]);
  const cover = await coverage(db, tenant, points.map((p) => Number(p.item_id)));
  const items = [];
  for (const p of points) {
    const c = cover.get(Number(p.item_id));
    const available = num(c.on_hand + c.on_order + c.on_requisition);
    if (available > Number(p.reorder_point)) continue;
    items.push({ item: p.item_number, name: p.name, ...c, available, reorder_point: num(p.reorder_point), order_up_to: num(p.order_up_to), suggested_quantity: num(Number(p.order_up_to) - available), preferred_vendor: p.vendor_code || null });
  }
  return { as_of: nowIso().slice(0, 10), items, note: "Available = on hand + still to arrive on sent orders + waiting on a requisition. Stock committed to work orders is not subtracted." };
}

/** One requisition from the proposals the buyer picked ([{ item, quantity? }]; the quantity defaults to the suggestion). An item that is no longer at its reorder point is refused. */
export async function createReorderRequisition(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const picked = Array.isArray(body.items) ? body.items : [];
  if (!picked.length) throw bad("items is required: the proposals to order, [{ item, quantity? }]");
  const proposals = new Map((await reorderProposals(db, tenant)).items.map((p) => [p.item.toLowerCase(), p]));
  const lines = picked.map((x, i) => {
    const p = proposals.get(String(x.item ?? "").trim().toLowerCase());
    if (!p) throw conflict(`Row ${i + 1}: ${x.item} is not at its reorder point (it may already be covered by an order or a requisition)`, { item: x.item });
    return { item: p.item, quantity: x.quantity === undefined ? p.suggested_quantity : x.quantity, ...(p.preferred_vendor ? { suggested_vendor: p.preferred_vendor } : {}) };
  });
  return createRequisition(db, tenant, { title: body.title || `Reorder ${new Date().toISOString().slice(0, 10)}`, source_kind: "REORDER", source_ref: `reorder:${new Date().toISOString().slice(0, 10)}`, reason: "Stock at or below the reorder point", need_by: body.need_by, organization_id: body.organization_id, lines }, actor, ip);
}

/** Released change orders' affected items (new revision) that nothing covers and no requisition for that change has taken up. */
export async function changeProposals(db, tenantId, { days = 60 } = {}) {
  const tenant = Number(tenantId);
  const since = new Date(Date.now() - v.wholeNumber(days, { label: "days", min: 1, max: 730, fail: bad }) * 86400000).toISOString().slice(0, 19).replace("T", " ");
  const rows = await queryAllAsync(
    db,
    `SELECT o.order_number, o.title, o.released_at, i.id AS item_id, i.item_number, i.name
       FROM change_orders o JOIN change_affected_items a ON a.change_order_id = o.id AND a.object_type = 'pdm_item' AND a.disposition = 'NEW_REVISION'
       JOIN pdm_items i ON i.tenant_id = o.tenant_id AND lower(i.item_number) = lower(a.object_id)
      WHERE o.tenant_id = ? AND o.released_at IS NOT NULL AND o.released_at >= ? ORDER BY o.released_at DESC, i.item_number`,
    [tenant, since]
  );
  const taken = new Set(
    (await queryAllAsync(db, "SELECT r.source_ref, l.item_id FROM proc_requisitions r JOIN proc_requisition_lines l ON l.requisition_id = r.id WHERE r.tenant_id = ? AND r.source_kind = 'CHANGE'", [tenant])).map((r) => `${r.source_ref}|${r.item_id}`)
  );
  const cover = await coverage(db, tenant, [...new Set(rows.map((r) => Number(r.item_id)))]);
  const items = [];
  const covered = [];
  for (const r of rows) {
    if (taken.has(`${r.order_number}|${r.item_id}`)) continue;
    const c = cover.get(Number(r.item_id));
    const row = { change: r.order_number, change_title: r.title, released_at: r.released_at, item: r.item_number, name: r.name, ...c };
    if (c.on_hand + c.on_order + c.on_requisition > 0) covered.push(row); else items.push(row);
  }
  return { since: since.slice(0, 10), items, covered, note: "Items the change makes new revisions of and that no stock, order or requisition covers. The quantity needed is not recorded on a change order: enter it when you make the requisition." };
}

export async function createChangeRequisition(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const change = String(body.change ?? "").trim();
  const picked = Array.isArray(body.lines) ? body.lines : [];
  if (!change) throw bad("change is required: the change order number");
  if (!picked.length) throw bad("lines is required: [{ item, quantity }]");
  const order = await queryOneAsync(db, "SELECT order_number, released_at FROM change_orders WHERE tenant_id = ? AND upper(order_number) = upper(?)", [tenant, change]);
  if (!order) throw procurementNotFound("Change order", change);
  if (!order.released_at) throw conflict(`Change order ${order.order_number} has not been released`);
  const affected = new Set((await queryAllAsync(db, "SELECT lower(a.object_id) AS item FROM change_affected_items a JOIN change_orders o ON o.id = a.change_order_id WHERE o.tenant_id = ? AND o.order_number = ? AND a.object_type = 'pdm_item'", [tenant, order.order_number])).map((r) => r.item));
  const lines = picked.map((l, i) => {
    if (!affected.has(String(l.item ?? "").trim().toLowerCase())) throw bad(`Row ${i + 1}: ${l.item} is not an affected item of ${order.order_number}`);
    return { item: l.item, quantity: l.quantity, ...(l.suggested_vendor ? { suggested_vendor: l.suggested_vendor } : {}) };
  });
  return createRequisition(db, tenant, { title: body.title || `Material for change ${order.order_number}`, source_kind: "CHANGE", source_ref: order.order_number, reason: `Released change order ${order.order_number}`, need_by: body.need_by, organization_id: body.organization_id, lines }, actor, ip);
}
