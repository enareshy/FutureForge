// Documents on a work order (FR-007 / FR-008): the drawings and specifications that belong to an order, as links to PDM items of type DOCUMENT, so a document
// is versioned, released and found where it already lives and is never copied. Whoever may read the work order sees the links; changing them is changing the
// work order. A document that is no longer a document (retyped or removed) is shown as missing, not dropped.
import { queryAllAsync, queryOneAsync, runAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { writeAuditAsync } from "../audit.js";
import { guardRecord } from "../access-control/engine.js";
import { EVENT_CODES, MES_CORE_RESOURCES as R, OBJECT_TYPES, SOURCE_MODULE } from "./constants.js";
import { publishMesEvent } from "./events.js";
import { workOrderConflict, workOrderNotFound, invalidWorkOrder } from "./errors.js";
import { getWorkOrderRow } from "./work-orders.js";
import * as v from "./validation.js";

const KINDS = ["DRAWING", "SPECIFICATION", "OTHER"];
const isId = (ref) => /^[0-9]+$/.test(String(ref).trim());
const bad = (message, details) => invalidWorkOrder(message, details);

async function order(db, tenantId, ref, action) {
  const wo = await getWorkOrderRow(db, tenantId, ref);
  if (!wo) throw workOrderNotFound(ref);
  await guardRecord(db, { tenantId, resource: R.workOrders, action, objectType: OBJECT_TYPES.workOrder, row: wo });
  return wo;
}

const SELECT = `SELECT d.id, d.kind, d.note, d.linked_at, i.id AS item_id, i.item_number, i.name, i.status, i.item_type, u.display_name AS linked_by_name,
    (SELECT r.revision_number FROM pdm_item_revisions r WHERE r.item_id = i.id AND r.status = 'RELEASED' ORDER BY r.revision_sequence DESC LIMIT 1) AS released_revision,
    (SELECT r.revision_number FROM pdm_item_revisions r WHERE r.item_id = i.id AND r.status <> 'OBSOLETE' ORDER BY r.revision_sequence DESC LIMIT 1) AS latest_revision
  FROM mes_work_order_documents d JOIN pdm_items i ON i.id = d.document_item_id LEFT JOIN users u ON u.id = d.linked_by`;

const publicDocument = (r) => ({
  id: Number(r.id),
  item_number: r.item_number,
  name: r.name,
  status: r.status,
  kind: r.kind,
  note: r.note || null,
  linked_by: r.linked_by_name ?? null,
  linked_at: r.linked_at,
  // The document is linked, never copied: these follow the PDM item as it is revised (the released revision is what the floor should use).
  released_revision: r.released_revision ?? null,
  latest_revision: r.latest_revision ?? null,
  missing: String(r.item_type).toUpperCase() !== "DOCUMENT",
});

export async function listDocuments(db, tenantId, woRef) {
  const wo = await order(db, tenantId, woRef, "read");
  const rows = await queryAllAsync(db, `${SELECT} WHERE d.work_order_id = ? ORDER BY d.kind, i.item_number`, [wo.id]);
  return { work_order: wo.number, items: rows.map(publicDocument), total: rows.length, source_module: SOURCE_MODULE };
}

export async function addDocument(db, tenantId, woRef, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const wo = await order(db, tenant, woRef, "update");
  if (wo.status === "CANCELLED") throw workOrderConflict("Documents cannot be added to a cancelled work order", { status: wo.status });
  const key = String(body.document ?? body.item ?? "").trim();
  if (!key) throw bad("document is required (the item number of a document)");
  const item = isId(key)
    ? await queryOneAsync(db, "SELECT id, item_number, item_type FROM pdm_items WHERE id = ? AND tenant_id = ?", [Number(key), tenant])
    : await queryOneAsync(db, "SELECT id, item_number, item_type FROM pdm_items WHERE tenant_id = ? AND lower(item_number) = lower(?)", [tenant, key]);
  if (!item) throw bad(`Document ${key} was not found`);
  if (String(item.item_type).toUpperCase() !== "DOCUMENT") throw bad(`${item.item_number} is not a document (its type is ${item.item_type})`);
  const kind = v.oneOf(body.kind ?? "OTHER", KINDS, { label: "kind", fail: bad });
  if (await queryOneAsync(db, "SELECT id FROM mes_work_order_documents WHERE work_order_id = ? AND document_item_id = ?", [wo.id, item.id])) throw workOrderConflict(`${item.item_number} is already attached to ${wo.number}`);
  const created = await runAsync(db, "INSERT INTO mes_work_order_documents (tenant_id, work_order_id, document_item_id, kind, note, linked_by, linked_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [tenant, wo.id, item.id, kind, v.text(body.note, { max: 500, label: "note", fail: bad }), actor?.id ?? null, nowIso()]);
  await writeAuditAsync(db, { actor, action: "mes.work_order.document_add", resourceType: OBJECT_TYPES.workOrder, resourceId: wo.id, ip, details: { number: wo.number, document: item.item_number, kind } });
  // The AI copy of the order lists its documents: publish the order again so it follows.
  await publishMesEvent(db, { eventType: EVENT_CODES.WORK_ORDER_UPDATED, objectType: OBJECT_TYPES.workOrder, objectId: wo.id, tenantId: tenant, organizationId: wo.organization_id, payload: { number: wo.number, documents: true } }, actor);
  return publicDocument(await queryOneAsync(db, `${SELECT} WHERE d.id = ?`, [Number(created.lastInsertId)]));
}

export async function removeDocument(db, tenantId, woRef, id, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const wo = await order(db, tenant, woRef, "update");
  const row = await queryOneAsync(db, `${SELECT} WHERE d.id = ? AND d.work_order_id = ?`, [Number(id), wo.id]);
  if (!row) throw bad(`Document link ${id} was not found on ${wo.number}`);
  await runAsync(db, "DELETE FROM mes_work_order_documents WHERE id = ?", [row.id]);
  await writeAuditAsync(db, { actor, action: "mes.work_order.document_remove", resourceType: OBJECT_TYPES.workOrder, resourceId: wo.id, ip, details: { number: wo.number, document: row.item_number } });
  await publishMesEvent(db, { eventType: EVENT_CODES.WORK_ORDER_UPDATED, objectType: OBJECT_TYPES.workOrder, objectId: wo.id, tenantId: tenant, organizationId: wo.organization_id, payload: { number: wo.number, documents: true } }, actor);
  return { removed: true, id: Number(row.id) };
}
