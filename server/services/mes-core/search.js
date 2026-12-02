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
      searchableText: text([row.number, row.name, row.description, row.reference, row.status, row.plan_code, `priority ${row.priority}`]),
      status: row.status,
      ownerId: row.created_by ?? null,
      tags: [row.status, `P${row.priority}`],
      attributes: { number: row.number, status: row.status, priority: Number(row.priority), organization_id: row.organization_id ?? null, due_date: row.due_date || null, plan: row.plan_code },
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
