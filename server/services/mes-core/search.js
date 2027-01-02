// Search & Discovery integration for MES core: factory nodes, resources, process plans and work orders are indexed as search object
// types, so they are found with the same facets, authorization and saved searches as every other module. A hit is shown only to a
// caller who could open the record (the access registry maps each search type to its protected record type).
//
// The index is kept current by `publishMesEvent` (events.js): every change queues an index update for the record it touched.
import { queryAll, queryOne } from "../../db.js";
import { queryAllAsync, queryOneAsync } from "../../db-async.js";
import { registerObjectType, registerObjectTypeAsync, tenantIds, tenantIdsAsync } from "../search/registry.js";
import { registerSourceResolver } from "../search/sources.js";
import {
  getObjectType,
  getObjectTypeAsync,
  registerObjectType as registerSecurityObjectType,
  registerObjectTypeAsync as registerSecurityObjectTypeAsync,
} from "../security/repository.js";
import { MES_CORE_RESOURCES, SEARCH_OBJECT_TYPES, SOURCE_MODULE } from "./constants.js";

const defFor = (code) => SEARCH_OBJECT_TYPES.find((entry) => entry.code === code);

const text = (parts) =>
  parts
    .filter((part) => part !== undefined && part !== null && String(part).trim() !== "")
    .map((part) => String(part))
    .join(" \n ")
    .toLowerCase();

const parseList = (raw) => {
  try {
    const value = JSON.parse(raw || "[]");
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
};

// One entry per searchable type: how to select a record (with what it is named after), and how to turn the row into an index document.
const TYPES = {
  mes_factory_node: {
    table: "mes_factory_nodes",
    select: "SELECT n.*, p.code AS parent_code FROM mes_factory_nodes n LEFT JOIN mes_factory_nodes p ON p.id = n.parent_id WHERE n.id = ?",
    resource: MES_CORE_RESOURCES.factory,
    registration: {
      title_attribute: "name",
      subtitle_attribute: "code",
      summary_attribute: "description",
      body_attributes: ["code", "name", "description", "node_type", "status"],
      facet_attributes: ["node_type", "status"],
      filter_attributes: ["node_type", "status", "organization_id", "parent_id"],
      display_order: 150,
    },
    document: (row) => ({
      code: row.code,
      title: row.name || row.code,
      subtitle: `${row.node_type.toLowerCase()} ${row.code}`,
      summary: row.description || "",
      searchableText: text([row.code, row.name, row.description, row.node_type, row.status, row.parent_code]),
      status: row.status,
      ownerId: row.created_by ?? null,
      tags: [row.node_type, row.status],
      attributes: { code: row.code, node_type: row.node_type, status: row.status, organization_id: row.organization_id ?? null, parent_id: row.parent_id ?? null },
    }),
  },
  mes_resource: {
    table: "mes_resources",
    select: "SELECT r.*, n.code AS node_code FROM mes_resources r LEFT JOIN mes_factory_nodes n ON n.id = r.node_id WHERE r.id = ?",
    resource: MES_CORE_RESOURCES.resources,
    registration: {
      title_attribute: "name",
      subtitle_attribute: "code",
      summary_attribute: "description",
      body_attributes: ["code", "name", "description", "resource_type", "status", "manufacturer", "model", "serial_number"],
      facet_attributes: ["resource_type", "status"],
      filter_attributes: ["resource_type", "status", "organization_id", "node_id"],
      display_order: 151,
    },
    document: (row) => ({
      code: row.code,
      title: row.name || row.code,
      subtitle: `${row.resource_type.toLowerCase()} ${row.code}`,
      summary: row.description || "",
      searchableText: text([row.code, row.name, row.description, row.resource_type, row.status, row.manufacturer, row.model, row.serial_number, row.node_code, ...parseList(row.skills_json)]),
      status: row.status,
      ownerId: row.created_by ?? null,
      tags: [row.resource_type, row.status],
      attributes: { code: row.code, resource_type: row.resource_type, status: row.status, organization_id: row.organization_id ?? null, node_id: row.node_id ?? null },
    }),
  },
  mes_process_plan: {
    table: "mes_process_plans",
    select: "SELECT * FROM mes_process_plans WHERE id = ?",
    resource: MES_CORE_RESOURCES.plans,
    registration: {
      title_attribute: "name",
      subtitle_attribute: "code",
      summary_attribute: "description",
      body_attributes: ["code", "name", "description", "status", "revision"],
      facet_attributes: ["status"],
      filter_attributes: ["status", "organization_id", "revision"],
      display_order: 152,
    },
    document: (row) => ({
      code: row.code,
      title: row.name || row.code,
      subtitle: `${row.code} rev ${row.revision}`,
      summary: row.description || "",
      searchableText: text([row.code, row.name, row.description, row.status, `rev ${row.revision}`]),
      status: row.status,
      ownerId: row.created_by ?? null,
      tags: [row.status],
      attributes: { code: row.code, revision: Number(row.revision), status: row.status, organization_id: row.organization_id ?? null },
    }),
  },
  mes_work_order: {
    table: "mes_work_orders",
    select: "SELECT w.*, p.code AS plan_code, p.revision AS plan_revision FROM mes_work_orders w JOIN mes_process_plans p ON p.id = w.plan_id WHERE w.id = ?",
    resource: MES_CORE_RESOURCES.workOrders,
    registration: {
      title_attribute: "name",
      subtitle_attribute: "number",
      summary_attribute: "description",
      body_attributes: ["number", "name", "description", "reference", "status"],
      facet_attributes: ["status", "priority"],
      filter_attributes: ["status", "priority", "organization_id", "due_date"],
      display_order: 153,
    },
    document: (row) => ({
      code: row.number,
      title: row.name || row.number,
      subtitle: row.number,
      summary: row.description || "",
      searchableText: text([row.number, row.name, row.description, row.reference, row.customer, row.status, row.plan_code, `priority ${row.priority}`]),
      status: row.status,
      ownerId: row.created_by ?? null,
      tags: [row.status, `P${row.priority}`],
      attributes: { number: row.number, status: row.status, priority: Number(row.priority), organization_id: row.organization_id ?? null, due_date: row.due_date || null, plan: row.plan_code },
    }),
  },
  mes_lot: {
    table: "mes_lots",
    select: "SELECT l.*, i.item_number, w.number AS wo_number FROM mes_lots l JOIN pdm_items i ON i.id = l.item_id LEFT JOIN mes_work_orders w ON w.id = l.work_order_id WHERE l.id = ?",
    resource: MES_CORE_RESOURCES.identities,
    registration: {
      title_attribute: "lot_number",
      subtitle_attribute: "item_number",
      summary_attribute: "supplier_ref",
      body_attributes: ["lot_number", "item_number", "supplier_ref", "status", "source", "work_order"],
      facet_attributes: ["status", "source"],
      filter_attributes: ["status", "source", "organization_id", "item_number", "expires_on"],
      display_order: 154,
    },
    document: (row) => ({
      code: row.lot_number,
      title: `Lot ${row.lot_number}`,
      subtitle: `${row.item_number} · ${Number(row.quantity_remaining)} of ${Number(row.quantity_initial)} ${row.uom}`,
      summary: row.supplier_ref || "",
      searchableText: text([row.lot_number, row.item_number, row.supplier_ref, row.status, row.source, row.wo_number, row.notes]),
      status: row.status,
      ownerId: row.created_by ?? null,
      tags: [row.status, row.source],
      attributes: { lot_number: row.lot_number, item_number: row.item_number, status: row.status, source: row.source, organization_id: row.organization_id ?? null, expires_on: row.expires_on || null, work_order: row.wo_number || null },
    }),
  },
  mes_serial: {
    table: "mes_serials",
    select: "SELECT s.*, i.item_number, w.number AS wo_number FROM mes_serials s JOIN pdm_items i ON i.id = s.item_id LEFT JOIN mes_work_orders w ON w.id = s.work_order_id WHERE s.id = ?",
    resource: MES_CORE_RESOURCES.identities,
    registration: {
      title_attribute: "serial_number",
      subtitle_attribute: "item_number",
      summary_attribute: "work_order",
      body_attributes: ["serial_number", "item_number", "status", "work_order"],
      facet_attributes: ["status"],
      filter_attributes: ["status", "organization_id", "item_number"],
      display_order: 155,
    },
    document: (row) => ({
      code: row.serial_number,
      title: `Serial ${row.serial_number}`,
      subtitle: row.item_number,
      summary: row.wo_number || "",
      searchableText: text([row.serial_number, row.item_number, row.status, row.wo_number]),
      status: row.status,
      ownerId: row.created_by ?? null,
      tags: [row.status],
      attributes: { serial_number: row.serial_number, item_number: row.item_number, status: row.status, organization_id: row.organization_id ?? null, work_order: row.wo_number || null },
    }),
  },
  mes_service_request: {
    table: "mes_service_requests",
    select: `SELECT q.*, s.serial_number, i.item_number, w.number AS wo_number, r.code AS machine FROM mes_service_requests q LEFT JOIN mes_serials s ON s.id = q.serial_id
             LEFT JOIN pdm_items i ON i.id = s.item_id LEFT JOIN mes_work_orders w ON w.id = s.work_order_id LEFT JOIN mes_resources r ON r.id = q.resource_id WHERE q.id = ?`,
    resource: MES_CORE_RESOURCES.service,
    registration: {
      title_attribute: "title",
      subtitle_attribute: "number",
      summary_attribute: "customer_ref",
      body_attributes: ["number", "title", "description", "customer_ref", "serial_number", "item_number", "status"],
      facet_attributes: ["status", "priority"],
      filter_attributes: ["status", "priority", "organization_id", "item_number"],
      display_order: 157,
    },
    document: (row) => ({
      code: row.number,
      title: row.title,
      subtitle: row.machine ? row.machine : `${row.item_number} ${row.serial_number}`,
      summary: row.customer_ref || "",
      searchableText: text([row.number, row.title, row.description, row.customer_ref, row.serial_number, row.item_number, row.wo_number, row.machine, row.status]),
      status: row.status,
      ownerId: row.requested_by ?? null,
      tags: [row.status, `P${row.priority}`],
      attributes: { number: row.number, status: row.status, priority: Number(row.priority), organization_id: row.organization_id ?? null, item_number: row.item_number ?? null, serial_number: row.serial_number ?? null, machine: row.machine ?? null },
    }),
  },
  mes_vendor: {
    table: "mes_vendors",
    select: "SELECT * FROM mes_vendors WHERE id = ?",
    resource: MES_CORE_RESOURCES.procurement,
    registration: {
      title_attribute: "name",
      subtitle_attribute: "code",
      summary_attribute: "contact",
      body_attributes: ["code", "name", "contact", "status"],
      facet_attributes: ["status"],
      filter_attributes: ["status", "organization_id"],
      display_order: 158,
    },
    document: (row) => ({
      code: row.code,
      title: row.name,
      subtitle: `${row.code} ${row.status.toLowerCase()}`,
      summary: row.contact || "",
      searchableText: text([row.code, row.name, row.contact, row.notes, row.status]),
      status: row.status,
      ownerId: row.created_by ?? null,
      tags: [row.status],
      attributes: { code: row.code, status: row.status, organization_id: row.organization_id ?? null },
    }),
  },
  mes_sourcing_event: {
    table: "mes_sourcing_events",
    select: "SELECT e.*, w.number AS wo_number FROM mes_sourcing_events e LEFT JOIN mes_work_orders w ON w.id = e.work_order_id WHERE e.id = ?",
    resource: MES_CORE_RESOURCES.procurement,
    registration: {
      title_attribute: "title",
      subtitle_attribute: "number",
      summary_attribute: "scope",
      body_attributes: ["number", "title", "scope", "status", "work_order"],
      facet_attributes: ["status"],
      filter_attributes: ["status", "organization_id"],
      display_order: 159,
    },
    document: (row) => ({
      code: row.number,
      title: row.title,
      subtitle: row.number,
      summary: row.scope || "",
      searchableText: text([row.number, row.title, row.scope, row.status, row.wo_number]),
      status: row.status,
      ownerId: row.created_by ?? null,
      tags: [row.status],
      attributes: { number: row.number, status: row.status, organization_id: row.organization_id ?? null, work_order: row.wo_number || null },
    }),
  },
  mes_purchase_agreement: {
    table: "mes_purchase_agreements",
    select: "SELECT a.*, v.code AS vendor_code, v.name AS vendor_name, e.number AS event_number FROM mes_purchase_agreements a JOIN mes_vendors v ON v.id = a.vendor_id JOIN mes_sourcing_events e ON e.id = a.event_id WHERE a.id = ?",
    resource: MES_CORE_RESOURCES.procurement,
    registration: {
      title_attribute: "number",
      subtitle_attribute: "vendor_name",
      summary_attribute: "erp_reference",
      body_attributes: ["number", "vendor_name", "erp_reference", "status", "event_number"],
      facet_attributes: ["status"],
      filter_attributes: ["status", "organization_id"],
      display_order: 160,
    },
    document: (row) => ({
      code: row.number,
      title: `${row.number} ${row.vendor_name}`,
      subtitle: `${row.event_number} · ${row.status.toLowerCase()}`,
      summary: row.erp_reference || "",
      searchableText: text([row.number, row.vendor_code, row.vendor_name, row.erp_reference, row.event_number, row.status, row.terms]),
      status: row.status,
      ownerId: row.created_by ?? null,
      tags: [row.status],
      attributes: { number: row.number, status: row.status, organization_id: row.organization_id ?? null, vendor: row.vendor_code, erp_reference: row.erp_reference || null },
    }),
  },
  mes_dispatch_list: {
    table: "mes_dispatch_lists",
    select: "SELECT d.* FROM mes_dispatch_lists d WHERE d.id = ?",
    resource: MES_CORE_RESOURCES.dispatch,
    registration: {
      title_attribute: "number",
      subtitle_attribute: "customer",
      summary_attribute: "customer_ref",
      body_attributes: ["number", "customer", "customer_ref", "tracking_ref", "carrier", "status"],
      facet_attributes: ["status"],
      filter_attributes: ["status", "organization_id"],
      display_order: 161,
    },
    document: (row) => ({
      code: row.number,
      title: `${row.number} ${row.customer}`,
      subtitle: row.status.toLowerCase(),
      summary: row.customer_ref || "",
      searchableText: text([row.number, row.customer, row.customer_ref, row.ship_to, row.carrier, row.tracking_ref, row.status]),
      status: row.status,
      ownerId: row.created_by ?? null,
      tags: [row.status],
      attributes: { number: row.number, status: row.status, organization_id: row.organization_id ?? null, customer: row.customer },
    }),
  },
  mes_operation_execution: {
    table: "mes_operation_executions",
    select: `SELECT e.*, w.number AS wo_number, o.code AS op_code, o.name AS op_name, u.display_name AS operator_name FROM mes_operation_executions e
             JOIN mes_work_orders w ON w.id = e.work_order_id JOIN mes_work_order_operations o ON o.id = e.work_order_operation_id JOIN users u ON u.id = e.operator_user_id WHERE e.id = ?`,
    resource: MES_CORE_RESOURCES.execution,
    registration: {
      title_attribute: "work_order",
      subtitle_attribute: "operation",
      summary_attribute: "operator",
      body_attributes: ["work_order", "operation", "operator", "status", "kind"],
      facet_attributes: ["status", "kind"],
      filter_attributes: ["status", "kind", "organization_id", "work_order"],
      display_order: 156,
    },
    document: (row) => ({
      code: `${row.wo_number}/${row.op_code}`,
      title: `${row.wo_number} ${row.op_code} ${row.op_name || ""}`.trim(),
      subtitle: `${row.kind.toLowerCase()} ${row.status.toLowerCase()}`,
      summary: row.operator_name || "",
      searchableText: text([row.wo_number, row.op_code, row.op_name, row.operator_name, row.status, row.kind, row.notes]),
      status: row.status,
      ownerId: row.operator_user_id ?? null,
      tags: [row.status, row.kind],
      attributes: { work_order: row.wo_number, operation: row.op_code, status: row.status, kind: row.kind, organization_id: row.organization_id ?? null },
    }),
  },
};

export const SEARCH_REGISTRATIONS = Object.keys(TYPES).map((code) => ({
  ...defFor(code),
  source_module: SOURCE_MODULE,
  source_table: TYPES[code].table,
  permission_resource: TYPES[code].resource,
  ...TYPES[code].registration,
}));

function toDocument(code, row, tenantId) {
  if (!row) return null;
  if (tenantId && Number(row.tenant_id) !== Number(tenantId)) return null;
  return {
    tenantId: row.tenant_id,
    organizationId: row.organization_id ?? null,
    objectType: code,
    objectId: String(row.id),
    classification: "internal",
    scoreWeight: 1,
    ...TYPES[code].document(row),
  };
}

export function registerMesCoreSources() {
  for (const code of Object.keys(TYPES)) {
    const { table, select } = TYPES[code];
    registerSourceResolver(code, {
      code,
      table,
      resolve: (db, objectId, { tenantId } = {}) => toDocument(code, queryOne(db, select, [Number(objectId)]), tenantId),
      listIds: (db, { tenantId, afterId = 0, limit = 200 } = {}) =>
        queryAll(db, `SELECT id, tenant_id FROM ${table} WHERE tenant_id = ? AND id > ? ORDER BY id LIMIT ?`, [Number(tenantId), Number(afterId), Number(limit)]),
      resolveAsync: async (db, objectId, { tenantId } = {}) => toDocument(code, await queryOneAsync(db, select, [Number(objectId)]), tenantId),
      listIdsAsync: (db, { tenantId, afterId = 0, limit = 200 } = {}) =>
        queryAllAsync(db, `SELECT id, tenant_id FROM ${table} WHERE tenant_id = ? AND id > ? ORDER BY id LIMIT ?`, [Number(tenantId), Number(afterId), Number(limit)]),
    });
  }
  return SEARCH_REGISTRATIONS.map((entry) => entry.code);
}

/** Register the search types for every customer that does not have them yet (idempotent, run at every boot). */
export function ensureMesCoreSearch(db) {
  let created = 0;
  for (const tenantId of tenantIds(db)) {
    for (const def of SEARCH_REGISTRATIONS) {
      if (!queryOne(db, "SELECT id FROM search_object_types WHERE code = ? AND tenant_id = ?", [def.code, Number(tenantId)])) {
        registerObjectType(db, def, null, tenantId, null);
        created += 1;
      }
      if (!getObjectType(db, tenantId, def.code)) {
        registerSecurityObjectType(db, { object_type: def.code, enforcement: "tenant", permission_resource: def.permission_resource }, null, tenantId);
      }
    }
  }
  return { created };
}

export async function ensureMesCoreSearchAsync(db) {
  let created = 0;
  for (const tenantId of await tenantIdsAsync(db)) {
    for (const def of SEARCH_REGISTRATIONS) {
      if (!(await queryOneAsync(db, "SELECT id FROM search_object_types WHERE code = ? AND tenant_id = ?", [def.code, Number(tenantId)]))) {
        await registerObjectTypeAsync(db, def, null, tenantId, null);
        created += 1;
      }
      if (!(await getObjectTypeAsync(db, tenantId, def.code))) {
        await registerSecurityObjectTypeAsync(db, { object_type: def.code, enforcement: "tenant", permission_resource: def.permission_resource }, null, tenantId);
      }
    }
  }
  return { created };
}
