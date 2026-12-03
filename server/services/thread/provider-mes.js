// MES core provider for digital thread traversal.
//
// Factory nodes, resources, process plans and work orders are thread nodes, so a part can be followed through its MBOM to the process
// plan that builds it, the work centres and resources that plan uses, and the work orders that execute it. Edges are normalized
// source -> target like the BOM provider's, so the engine's direction filter works unchanged:
//
//   mes.node.contains           factory node  -> child node
//   mes.resource.located-at     resource      -> factory node
//   mes.plan.builds             process plan  -> BOM revision (the MBOM it builds)
//   mes.plan.follows-bop        process plan  -> BOM header (the BOP it belongs to)
//   mes.plan.performed-at       process plan  -> factory node (work centres of its operations)
//   mes.plan.requires-resource  process plan  -> resource (named in an operation)
//   mes.work-order.executes     work order    -> process plan (the frozen revision)
//   mes.work-order.books        work order    -> resource (booked by a scheduled operation)
//   mes.work-order.produces     work order    -> lot or serial it made
//   mes.execution.performs      execution     -> work order it belongs to
//   mes.execution.produces      execution     -> lot or serial made at its End
//   mes.execution.consumes      execution     -> lot or serial it used up (genealogy)
//   mes.lot.of-item / mes.serial.of-item   lot or serial -> PDM item
//   mes.lot.split-from          lot           -> the lot it was split off
//   mes.service.services        service request -> the serial (unit in the field) it is for
//   mes.service.installs        service request -> lot or serial put into the unit
//   mes.service.removes         service request -> lot or serial taken out of the unit
//
// The provider also answers for BOM revisions and BOP headers so that a walk that arrives from the BOM side finds the plans built
// on them. Every node is a protected record (access registry), so the engine shows a node only to a caller who could open the record.
// Async only: the request path never uses the synchronous traversal.
import { queryAllAsync } from "../../db-async.js";
import { nodeRef } from "./providers.js";
import { domainForType } from "./domains.js";
import { PROVIDERS } from "./constants.js";
import { bomProvider } from "./provider-bom.js";
import { pdmProvider } from "./provider-pdm.js";

const OWN_TYPES = ["mes_factory_node", "mes_resource", "mes_process_plan", "mes_work_order", "mes_lot", "mes_serial", "mes_operation_execution", "mes_service_request"];
const BRIDGE_TYPES = ["bom_revision", "bom_header"];
const ITEM_TYPE = "pdm_item"; // asked for its lots and serials; the PDM provider owns the node
const INACTIVE = { mes_factory_node: ["INACTIVE"], mes_resource: ["RETIRED"], mes_process_plan: ["OBSOLETE"], mes_work_order: ["CANCELLED"], mes_lot: ["SCRAPPED"], mes_serial: ["SCRAPPED"], mes_operation_execution: [], mes_service_request: ["CANCELLED"] };

const parseJson = (raw, fallback) => {
  try {
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
};

const base = (type, row) => ({
  node_ref: nodeRef(type, row.id),
  object_type: type,
  object_id: String(row.id),
  source_object_type: type,
  source_object_id: String(row.id),
  source_object_revision_id: "",
  organization_id: row.organization_id ?? null,
  site: "",
  node_type: type,
});

function nodeOfFactoryNode(row, definition) {
  return {
    ...base("mes_factory_node", row),
    domain: domainForType("mes_factory_node", definition),
    display_name: row.name || row.code,
    number: row.code,
    revision: "",
    lifecycle_state: row.status || "",
    metadata: { node_type: row.node_type, parent_id: row.parent_id == null ? null : Number(row.parent_id), time_zone: row.time_zone || "" },
  };
}

function nodeOfResource(row, definition) {
  return {
    ...base("mes_resource", row),
    domain: domainForType("mes_resource", definition),
    display_name: row.name || row.code,
    number: row.code,
    revision: "",
    lifecycle_state: row.status || "",
    metadata: { resource_type: row.resource_type, node_id: row.node_id == null ? null : Number(row.node_id), skills: parseJson(row.skills_json, []) },
  };
}

function nodeOfPlan(row, definition) {
  return {
    ...base("mes_process_plan", row),
    domain: domainForType("mes_process_plan", definition),
    display_name: row.name || row.code,
    number: row.code,
    revision: String(row.revision),
    lifecycle_state: row.status || "",
    metadata: { mbom_revision_id: row.mbom_revision_id == null ? null : Number(row.mbom_revision_id), bop_bom_id: row.bop_bom_id == null ? null : Number(row.bop_bom_id) },
  };
}

function nodeOfWorkOrder(row, definition) {
  return {
    ...base("mes_work_order", row),
    domain: domainForType("mes_work_order", definition),
    display_name: row.name || row.number,
    number: row.number,
    revision: "",
    lifecycle_state: row.status || "",
    metadata: { plan_id: Number(row.plan_id), quantity: Number(row.quantity), uom: row.uom, priority: Number(row.priority), due_date: row.due_date || null },
  };
}

function nodeOfLot(row, definition) {
  return {
    ...base("mes_lot", row),
    domain: domainForType("mes_lot", definition),
    display_name: `Lot ${row.lot_number}`,
    number: row.lot_number,
    revision: "",
    lifecycle_state: row.status || "",
    metadata: { item_id: Number(row.item_id), source: row.source, quantity_remaining: Number(row.quantity_remaining), quantity_initial: Number(row.quantity_initial), uom: row.uom, expires_on: row.expires_on || null },
  };
}

function nodeOfSerial(row, definition) {
  return {
    ...base("mes_serial", row),
    domain: domainForType("mes_serial", definition),
    display_name: `Serial ${row.serial_number}`,
    number: row.serial_number,
    revision: "",
    lifecycle_state: row.status || "",
    metadata: { item_id: Number(row.item_id), work_order_id: row.work_order_id == null ? null : Number(row.work_order_id) },
  };
}

function nodeOfExecution(row, definition) {
  return {
    ...base("mes_operation_execution", row),
    domain: domainForType("mes_operation_execution", definition),
    display_name: `Execution ${row.id}`,
    number: String(row.id),
    revision: "",
    lifecycle_state: row.status || "",
    // No operator in the node: who did the work is shown by the execution record itself, to those who may open it.
    metadata: { work_order_id: Number(row.work_order_id), kind: row.kind, qty_accepted: row.qty_accepted == null ? null : Number(row.qty_accepted), qty_rejected: row.qty_rejected == null ? null : Number(row.qty_rejected), started_at: row.started_at, ended_at: row.ended_at || null },
  };
}

function nodeOfServiceRequest(row, definition) {
  return {
    ...base("mes_service_request", row),
    domain: domainForType("mes_service_request", definition),
    display_name: row.title,
    number: row.number,
    revision: "",
    lifecycle_state: row.status || "",
    metadata: { serial_id: Number(row.serial_id), priority: Number(row.priority), started_at: row.started_at || null, completed_at: row.completed_at || null },
  };
}

const TABLES = {
  mes_factory_node: { table: "mes_factory_nodes", build: nodeOfFactoryNode },
  mes_resource: { table: "mes_resources", build: nodeOfResource },
  mes_process_plan: { table: "mes_process_plans", build: nodeOfPlan },
  mes_work_order: { table: "mes_work_orders", build: nodeOfWorkOrder },
  mes_lot: { table: "mes_lots", build: nodeOfLot },
  mes_serial: { table: "mes_serials", build: nodeOfSerial },
  mes_operation_execution: { table: "mes_operation_executions", build: nodeOfExecution },
  mes_service_request: { table: "mes_service_requests", build: nodeOfServiceRequest },
};

function edge(type, sourceType, sourceId, targetType, targetId, id, extra = {}) {
  return {
    source_node_ref: nodeRef(sourceType, sourceId),
    target_node_ref: nodeRef(targetType, targetId),
    relationship_type: type,
    relationship_id: String(id),
    relationship_direction: "OUT",
    source_revision: "",
    target_revision: extra.target_revision || "",
    effectivity: {},
    configuration: {},
    lifecycle_context: extra.lifecycle_context || "",
    confidence: null,
    metadata: { provider: PROVIDERS.MES_CORE },
  };
}

const idsOf = (refs, type) => refs.filter((r) => String(r.objectType || "").toLowerCase() === type && /^\d+$/.test(String(r.objectId))).map((r) => Number(r.objectId));
const marks = (ids) => ids.map(() => "?").join(",");

export const mesCoreProvider = {
  code: PROVIDERS.MES_CORE,
  name: "MES core",
  builtin: true,
  object_types: [...OWN_TYPES],
  accepts(ref) {
    const type = String(ref?.objectType || "").toLowerCase();
    return OWN_TYPES.includes(type) || BRIDGE_TYPES.includes(type) || type === ITEM_TYPE;
  },

  // The synchronous traversal (CLI, seeders) predates MES and calls this without checking it exists; MES objects are walked through
  // the async path only, which is the one every request uses.
  neighbors() {
    return [];
  },

  async resolveManyAsync(db, tenantId, refs, context = {}) {
    const includeInactive = context.includeInactive ?? true;
    const nodes = [];
    for (const type of OWN_TYPES) {
      const ids = idsOf(refs, type);
      if (!ids.length) continue;
      const { table, build } = TABLES[type];
      const rows = await queryAllAsync(db, `SELECT * FROM ${table} WHERE tenant_id = ? AND id IN (${marks(ids)})`, [Number(tenantId), ...ids]);
      for (const row of rows) {
        if (!includeInactive && INACTIVE[type].includes(String(row.status).toUpperCase())) continue;
        nodes.push(build(row, context.definition));
      }
    }
    // BOM revisions and BOP headers are also asked of this provider (it adds edges to them); the BOM provider owns their nodes.
    const bridged = refs.filter((r) => BRIDGE_TYPES.includes(String(r.objectType || "").toLowerCase()));
    if (bridged.length) nodes.push(...((await bomProvider.resolveManyAsync(db, tenantId, bridged, context)) || []));
    const items = refs.filter((r) => String(r.objectType || "").toLowerCase() === ITEM_TYPE);
    if (items.length) nodes.push(...((await pdmProvider.resolveManyAsync(db, tenantId, items, context)) || []));
    return nodes;
  },
  async resolveAsync(db, tenantId, ref, context = {}) {
    return (await this.resolveManyAsync(db, tenantId, [ref], context))[0] || null;
  },

  async neighborsAsync(db, tenantId, refs) {
    const tenant = Number(tenantId);
    const out = [];
    const nodeIds = idsOf(refs, "mes_factory_node");
    const resourceIds = idsOf(refs, "mes_resource");
    const planIds = idsOf(refs, "mes_process_plan");
    const orderIds = idsOf(refs, "mes_work_order");
    const revisionIds = idsOf(refs, "bom_revision");
    const headerIds = idsOf(refs, "bom_header");
    const lotIds = idsOf(refs, "mes_lot");
    const serialIds = idsOf(refs, "mes_serial");
    const executionIds = idsOf(refs, "mes_operation_execution");
    const itemIds = idsOf(refs, ITEM_TYPE);
    const serviceIds = idsOf(refs, "mes_service_request");

    if (nodeIds.length) {
      const rows = await queryAllAsync(db, `SELECT id, parent_id FROM mes_factory_nodes WHERE tenant_id = ? AND parent_id IS NOT NULL AND (parent_id IN (${marks(nodeIds)}) OR id IN (${marks(nodeIds)}))`, [tenant, ...nodeIds, ...nodeIds]);
      for (const r of rows) out.push(edge("mes.node.contains", "mes_factory_node", r.parent_id, "mes_factory_node", r.id, r.id));
      const located = await queryAllAsync(db, `SELECT id, node_id FROM mes_resources WHERE tenant_id = ? AND node_id IN (${marks(nodeIds)})`, [tenant, ...nodeIds]);
      for (const r of located) out.push(edge("mes.resource.located-at", "mes_resource", r.id, "mes_factory_node", r.node_id, r.id));
    }

    if (resourceIds.length) {
      const placed = await queryAllAsync(db, `SELECT id, node_id FROM mes_resources WHERE tenant_id = ? AND node_id IS NOT NULL AND id IN (${marks(resourceIds)})`, [tenant, ...resourceIds]);
      for (const r of placed) out.push(edge("mes.resource.located-at", "mes_resource", r.id, "mes_factory_node", r.node_id, r.id));
      const plans = await queryAllAsync(
        db,
        `SELECT DISTINCT o.plan_id, n.resource_id FROM mes_operation_resources n JOIN mes_operations o ON o.id = n.operation_id WHERE n.tenant_id = ? AND n.resource_id IN (${marks(resourceIds)})`,
        [tenant, ...resourceIds]
      );
      for (const r of plans) out.push(edge("mes.plan.requires-resource", "mes_process_plan", r.plan_id, "mes_resource", r.resource_id, `${r.plan_id}-${r.resource_id}`));
      const booked = await queryAllAsync(
        db,
        `SELECT DISTINCT w.work_order_id, b.resource_id FROM mes_resource_bookings b JOIN mes_work_order_operations w ON w.id = b.work_order_operation_id
         WHERE b.tenant_id = ? AND b.kind = 'JOB' AND b.resource_id IN (${marks(resourceIds)})`,
        [tenant, ...resourceIds]
      );
      for (const r of booked) out.push(edge("mes.work-order.books", "mes_work_order", r.work_order_id, "mes_resource", r.resource_id, `${r.work_order_id}-${r.resource_id}`));
    }

    if (planIds.length) {
      const plans = await queryAllAsync(db, `SELECT id, revision, mbom_revision_id, bop_bom_id, status FROM mes_process_plans WHERE tenant_id = ? AND id IN (${marks(planIds)})`, [tenant, ...planIds]);
      for (const p of plans) {
        if (p.mbom_revision_id != null) out.push(edge("mes.plan.builds", "mes_process_plan", p.id, "bom_revision", p.mbom_revision_id, p.id, { lifecycle_context: p.status }));
        if (p.bop_bom_id != null) out.push(edge("mes.plan.follows-bop", "mes_process_plan", p.id, "bom_header", p.bop_bom_id, p.id, { lifecycle_context: p.status }));
      }
      const centres = await queryAllAsync(db, `SELECT DISTINCT plan_id, node_id FROM mes_operations WHERE tenant_id = ? AND node_id IS NOT NULL AND plan_id IN (${marks(planIds)})`, [tenant, ...planIds]);
      for (const r of centres) out.push(edge("mes.plan.performed-at", "mes_process_plan", r.plan_id, "mes_factory_node", r.node_id, `${r.plan_id}-${r.node_id}`));
      const named = await queryAllAsync(
        db,
        `SELECT DISTINCT o.plan_id, n.resource_id FROM mes_operation_resources n JOIN mes_operations o ON o.id = n.operation_id
         WHERE n.tenant_id = ? AND n.resource_id IS NOT NULL AND o.plan_id IN (${marks(planIds)})`,
        [tenant, ...planIds]
      );
      for (const r of named) out.push(edge("mes.plan.requires-resource", "mes_process_plan", r.plan_id, "mes_resource", r.resource_id, `${r.plan_id}-${r.resource_id}`));
      const orders = await queryAllAsync(db, `SELECT id, plan_id, status FROM mes_work_orders WHERE tenant_id = ? AND plan_id IN (${marks(planIds)})`, [tenant, ...planIds]);
      for (const r of orders) out.push(edge("mes.work-order.executes", "mes_work_order", r.id, "mes_process_plan", r.plan_id, r.id, { lifecycle_context: r.status }));
    }

    if (orderIds.length) {
      const orders = await queryAllAsync(db, `SELECT id, plan_id, status FROM mes_work_orders WHERE tenant_id = ? AND id IN (${marks(orderIds)})`, [tenant, ...orderIds]);
      for (const r of orders) out.push(edge("mes.work-order.executes", "mes_work_order", r.id, "mes_process_plan", r.plan_id, r.id, { lifecycle_context: r.status }));
      const booked = await queryAllAsync(
        db,
        `SELECT DISTINCT w.work_order_id, b.resource_id FROM mes_resource_bookings b JOIN mes_work_order_operations w ON w.id = b.work_order_operation_id
         WHERE b.tenant_id = ? AND b.kind = 'JOB' AND w.work_order_id IN (${marks(orderIds)})`,
        [tenant, ...orderIds]
      );
      for (const r of booked) out.push(edge("mes.work-order.books", "mes_work_order", r.work_order_id, "mes_resource", r.resource_id, `${r.work_order_id}-${r.resource_id}`));
    }

    // What a work order made, and the executions that did it.
    if (orderIds.length) {
      const made = await queryAllAsync(db, `SELECT id, work_order_id, 'mes_lot' AS kind FROM mes_lots WHERE tenant_id = ? AND work_order_id IN (${marks(orderIds)}) AND source = 'PRODUCED'
        UNION ALL SELECT id, work_order_id, 'mes_serial' AS kind FROM mes_serials WHERE tenant_id = ? AND work_order_id IN (${marks(orderIds)})`, [tenant, ...orderIds, tenant, ...orderIds]);
      for (const r of made) out.push(edge("mes.work-order.produces", "mes_work_order", r.work_order_id, r.kind, r.id, `${r.work_order_id}-${r.kind}-${r.id}`));
      const executions = await queryAllAsync(db, `SELECT id, work_order_id, status FROM mes_operation_executions WHERE tenant_id = ? AND work_order_id IN (${marks(orderIds)})`, [tenant, ...orderIds]);
      for (const r of executions) out.push(edge("mes.execution.performs", "mes_operation_execution", r.id, "mes_work_order", r.work_order_id, r.id, { lifecycle_context: r.status }));
    }

    if (executionIds.length) {
      const own = await queryAllAsync(db, `SELECT id, work_order_id, status FROM mes_operation_executions WHERE tenant_id = ? AND id IN (${marks(executionIds)})`, [tenant, ...executionIds]);
      for (const r of own) out.push(edge("mes.execution.performs", "mes_operation_execution", r.id, "mes_work_order", r.work_order_id, r.id, { lifecycle_context: r.status }));
    }
    if (executionIds.length || lotIds.length || serialIds.length) {
      // Consumption (what an execution used up) and production (what its End made), from whichever end the walk arrives at.
      const used = await queryAllAsync(
        db,
        `SELECT id, execution_id, lot_id, serial_id FROM mes_consumptions WHERE tenant_id = ? AND (
           ${executionIds.length ? `execution_id IN (${marks(executionIds)})` : "1 = 0"} OR ${lotIds.length ? `lot_id IN (${marks(lotIds)})` : "1 = 0"} OR ${serialIds.length ? `serial_id IN (${marks(serialIds)})` : "1 = 0"})`,
        [tenant, ...executionIds, ...lotIds, ...serialIds]
      );
      for (const r of used) out.push(edge("mes.execution.consumes", "mes_operation_execution", r.execution_id, r.lot_id != null ? "mes_lot" : "mes_serial", r.lot_id ?? r.serial_id, r.id));
      const madeBy = await queryAllAsync(
        db,
        `SELECT id, produced_by_execution_id, 'mes_lot' AS kind FROM mes_lots WHERE tenant_id = ? AND produced_by_execution_id IS NOT NULL AND (
           ${executionIds.length ? `produced_by_execution_id IN (${marks(executionIds)})` : "1 = 0"} OR ${lotIds.length ? `id IN (${marks(lotIds)})` : "1 = 0"})
         UNION ALL SELECT id, produced_by_execution_id, 'mes_serial' AS kind FROM mes_serials WHERE tenant_id = ? AND produced_by_execution_id IS NOT NULL AND (
           ${executionIds.length ? `produced_by_execution_id IN (${marks(executionIds)})` : "1 = 0"} OR ${serialIds.length ? `id IN (${marks(serialIds)})` : "1 = 0"})`,
        [tenant, ...executionIds, ...lotIds, tenant, ...executionIds, ...serialIds]
      );
      for (const r of madeBy) out.push(edge("mes.execution.produces", "mes_operation_execution", r.produced_by_execution_id, r.kind, r.id, `${r.produced_by_execution_id}-${r.kind}-${r.id}`));
    }

    if (lotIds.length) {
      const lots = await queryAllAsync(db, `SELECT id, item_id, work_order_id, split_from_lot_id, source FROM mes_lots WHERE tenant_id = ? AND (id IN (${marks(lotIds)}) OR split_from_lot_id IN (${marks(lotIds)}))`, [tenant, ...lotIds, ...lotIds]);
      for (const r of lots) {
        out.push(edge("mes.lot.of-item", "mes_lot", r.id, ITEM_TYPE, r.item_id, r.id));
        if (r.split_from_lot_id != null) out.push(edge("mes.lot.split-from", "mes_lot", r.id, "mes_lot", r.split_from_lot_id, r.id));
        if (r.work_order_id != null && r.source === "PRODUCED") out.push(edge("mes.work-order.produces", "mes_work_order", r.work_order_id, "mes_lot", r.id, `${r.work_order_id}-mes_lot-${r.id}`));
      }
    }
    if (serialIds.length) {
      const serials = await queryAllAsync(db, `SELECT id, item_id, work_order_id FROM mes_serials WHERE tenant_id = ? AND id IN (${marks(serialIds)})`, [tenant, ...serialIds]);
      for (const r of serials) {
        out.push(edge("mes.serial.of-item", "mes_serial", r.id, ITEM_TYPE, r.item_id, r.id));
        if (r.work_order_id != null) out.push(edge("mes.work-order.produces", "mes_work_order", r.work_order_id, "mes_serial", r.id, `${r.work_order_id}-mes_serial-${r.id}`));
      }
    }
    if (itemIds.length) {
      const lots = await queryAllAsync(db, `SELECT id, item_id FROM mes_lots WHERE tenant_id = ? AND item_id IN (${marks(itemIds)}) ORDER BY id DESC LIMIT 500`, [tenant, ...itemIds]);
      for (const r of lots) out.push(edge("mes.lot.of-item", "mes_lot", r.id, ITEM_TYPE, r.item_id, r.id));
      const serials = await queryAllAsync(db, `SELECT id, item_id FROM mes_serials WHERE tenant_id = ? AND item_id IN (${marks(itemIds)}) ORDER BY id DESC LIMIT 500`, [tenant, ...itemIds]);
      for (const r of serials) out.push(edge("mes.serial.of-item", "mes_serial", r.id, ITEM_TYPE, r.item_id, r.id));
    }

    // Service: a request leads to the unit it is for and to the parts it put in and took out; a serial or lot leads back to the requests that touched it.
    if (serviceIds.length || serialIds.length || lotIds.length) {
      const marksOf = (ids) => (ids.length ? marks(ids) : "NULL");
      const touched = await queryAllAsync(
        db,
        `SELECT r.id AS request_id, r.serial_id, a.id AS action_id, a.installed_lot_id, a.installed_serial_id, a.removed_lot_id, a.removed_serial_id
         FROM mes_service_requests r LEFT JOIN mes_service_actions a ON a.request_id = r.id
         WHERE r.tenant_id = ? AND (r.id IN (${marksOf(serviceIds)}) OR r.serial_id IN (${marksOf(serialIds)})
           OR a.installed_lot_id IN (${marksOf(lotIds)}) OR a.removed_lot_id IN (${marksOf(lotIds)})
           OR a.installed_serial_id IN (${marksOf(serialIds)}) OR a.removed_serial_id IN (${marksOf(serialIds)}))`,
        [tenant, ...serviceIds, ...serialIds, ...lotIds, ...lotIds, ...serialIds, ...serialIds]
      );
      const seen = new Set();
      const once = (type, from, to, id) => {
        const k = `${type}:${from}:${to}`;
        if (seen.has(k)) return;
        seen.add(k);
        return type;
      };
      for (const r of touched) {
        if (once("s", r.request_id, `mes_serial:${r.serial_id}`)) out.push(edge("mes.service.services", "mes_service_request", r.request_id, "mes_serial", r.serial_id, r.request_id));
        const part = (kind, lot, serial) => {
          if (lot != null && once(kind, r.request_id, `lot:${lot}`)) out.push(edge(`mes.service.${kind}`, "mes_service_request", r.request_id, "mes_lot", lot, `${r.action_id}-lot-${lot}`));
          if (serial != null && once(kind, r.request_id, `serial:${serial}`)) out.push(edge(`mes.service.${kind}`, "mes_service_request", r.request_id, "mes_serial", serial, `${r.action_id}-serial-${serial}`));
        };
        part("installs", r.installed_lot_id, r.installed_serial_id);
        part("removes", r.removed_lot_id, r.removed_serial_id);
      }
    }

    // Seen from the BOM side: the plans built on an MBOM revision, or following a BOP.
    if (revisionIds.length) {
      const plans = await queryAllAsync(db, `SELECT id, mbom_revision_id, status FROM mes_process_plans WHERE tenant_id = ? AND mbom_revision_id IN (${marks(revisionIds)})`, [tenant, ...revisionIds]);
      for (const p of plans) out.push(edge("mes.plan.builds", "mes_process_plan", p.id, "bom_revision", p.mbom_revision_id, p.id, { lifecycle_context: p.status }));
    }
    if (headerIds.length) {
      const plans = await queryAllAsync(db, `SELECT id, bop_bom_id, status FROM mes_process_plans WHERE tenant_id = ? AND bop_bom_id IN (${marks(headerIds)})`, [tenant, ...headerIds]);
      for (const p of plans) out.push(edge("mes.plan.follows-bop", "mes_process_plan", p.id, "bom_header", p.bop_bom_id, p.id, { lifecycle_context: p.status }));
    }
    return out;
  },
};
