// Initial / repair backfill: sends the current PDM items and revisions of a tenant to the AI platform
// through the same signed endpoint as live events, so the AI copy can be built (or rebuilt) without
// waiting for every object to change.
//
// Safe to re-run: each synthetic event has a deterministic `event_ref` (tenant, object, version), so the
// AI inbox treats an unchanged object as a duplicate and a changed object as a new, later event.
// Order: PDM items, PDM revisions, BOM headers, BOM revisions, BOM lines, BOM substitutes, change requests, change
// orders, affected items, quality issues, corrective actions, inspections, so the AI projects parents first.
import { requisitionSnapshot, purchaseOrderSnapshot, vendorInvoiceSnapshot } from "./snapshots-procurement.js";
import { queryAll, queryOne } from "../../db.js";
import { AFFECTED_ITEM_OBJECT_TYPE, affectedItemObjectId, forwardEvent } from "./forward.js";
import { resolveAffectedTarget, resolveBomRef } from "./resolve.js";
import {
  affectedItemSnapshot, changeOrderSnapshot, changeRequestSnapshot, correctiveActionSnapshot, inspectionSnapshot, qualityIssueSnapshot,
} from "./snapshots-change.js";
import { dispatchListSnapshot, executionSnapshot, lotSnapshot, nodeSnapshot, planSnapshot, purchaseAgreementSnapshot, resourceSnapshot, serialSnapshot, serviceRequestSnapshot, sourcingEventSnapshot, vendorSnapshot, workOrderSnapshot } from "./snapshots-mes.js";
import {
  bomLineSnapshot, bomRevisionSnapshot, bomSnapshot, bomSubstituteSnapshot, itemSnapshot, resolveItemRef, revisionSnapshot,
} from "./snapshots.js";

const MAX_CONSECUTIVE_FAILURES = 5; // the AI platform is probably down; stop instead of grinding through everything

function readPage(db, table, tenantId, afterId, limit) {
  return queryAll(db, `SELECT * FROM ${table} WHERE tenant_id = ? AND id > ? ORDER BY id LIMIT ?`, [
    Number(tenantId),
    Number(afterId),
    Number(limit),
  ]);
}

function syntheticEvent({ tenantId, kind, row, eventType, objectType, module = "pdm", refresh = "" }) {
  // Rows without a version column (substitutes) are versioned by their last update, so a change is a new event.
  const version = row.version ?? String(row.updated_at || "1").replace(/\s+/g, "T");
  return {
    // `refresh` is an operator-chosen tag that makes every event new once (see `--refresh`): the same tag twice is a no-op.
    event_ref: `backfill:${tenantId}:${kind}:${row.id}:v${version}${refresh ? `:r-${refresh}` : ""}`,
    event_type_code: eventType,
    event_version: 1,
    tenant_id: tenantId,
    source_module: module,
    source_object_type: objectType,
    source_object_id: row.id,
    occurred_at: row.updated_at || row.created_at || null,
    correlation_id: "ai-sync-backfill",
  };
}

// `send(event, snapshot)` defaults to the real signed POST; tests inject a fake. `read` is injectable too.
export async function backfillTenant(
  db,
  tenantId,
  { config, pageSize = 200, dryRun = false, refresh = "", send, read = readPage, resolveItem, resolveBom, resolveUser, onProgress = () => {} } = {}
) {
  const deliver = send || ((event, snapshot) => forwardEvent(event, {}, config, { snapshot }));
  const summary = {
    items: 0, revisions: 0, boms: 0, bom_revisions: 0, bom_lines: 0, bom_substitutes: 0,
    change_requests: 0, change_orders: 0, change_affected: 0, quality_issues: 0, quality_actions: 0, quality_inspections: 0,
    mes_nodes: 0, mes_resources: 0, mes_plans: 0, mes_work_orders: 0, mes_lots: 0, mes_serials: 0, mes_executions: 0, mes_service_requests: 0, mes_dispatch_lists: 0, mes_vendors: 0, mes_sourcing_events: 0, mes_purchase_agreements: 0, proc_requisitions: 0, proc_orders: 0, proc_invoices: 0,
    sent: 0, duplicates: 0, failed: 0, aborted: false, errors: [],
  };
  const refCache = new Map(); // object/item references repeat heavily across lines
  const resolve = (ref) => {
    if (ref == null || ref === "") return null;
    const key = String(ref);
    if (!refCache.has(key)) refCache.set(key, (resolveItem || ((r) => resolveItemRef(db, tenantId, r)))(ref));
    return refCache.get(key);
  };
  const userCache = new Map();
  const userName = (id) => {
    if (id == null) return null;
    if (!userCache.has(id)) userCache.set(id, (resolveUser || ((u) => queryOne(db, "SELECT username FROM users WHERE id = ?", [u])?.username ?? null))(id));
    return userCache.get(id);
  };
  const bomCache = new Map();
  const resolveBomCached = (ref) => {
    const key = String(ref ?? "");
    if (!bomCache.has(key)) bomCache.set(key, (resolveBom || ((r) => resolveBomRef(db, tenantId, r)))(ref));
    return bomCache.get(key);
  };
  let consecutiveFailures = 0;

  async function push(event, snapshot, counter) {
    summary[counter] += 1;
    if (dryRun) return true;
    try {
      const result = await deliver(event, snapshot);
      summary.sent += 1;
      if (result?.duplicate) summary.duplicates += 1;
      consecutiveFailures = 0;
      return true;
    } catch (error) {
      summary.failed += 1;
      consecutiveFailures += 1;
      if (summary.errors.length < 10) summary.errors.push(`${event.event_ref}: ${error.message}`);
      if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) summary.aborted = true;
      return !summary.aborted;
    }
  }

  const items = new Map(); // id -> row, so revisions can name their item without a second query per row
  let afterId = 0;
  for (;;) {
    const page = read(db, "pdm_items", tenantId, afterId, pageSize);
    if (!page.length) break;
    for (const row of page) {
      items.set(row.id, row);
      const event = syntheticEvent({ refresh, tenantId, kind: "item", row, eventType: "PdmItemUpdated", objectType: "pdm_item" });
      if (!(await push(event, itemSnapshot(row), "items"))) return summary;
      afterId = row.id;
    }
    onProgress({ ...summary });
  }

  afterId = 0;
  for (;;) {
    const page = read(db, "pdm_item_revisions", tenantId, afterId, pageSize);
    if (!page.length) break;
    for (const row of page) {
      afterId = row.id;
      const item = items.get(row.item_id);
      if (!item) continue; // orphaned revision: nothing sensible to project
      const event = syntheticEvent({
        refresh,
        tenantId,
        kind: "revision",
        row,
        eventType: "PdmRevisionRevised",
        objectType: "pdm_item_revision",
      });
      if (!(await push(event, revisionSnapshot(row, item), "revisions"))) return summary;
    }
    onProgress({ ...summary });
  }

  // BOM headers -> BOM revisions -> BOM lines.
  const headers = new Map();
  afterId = 0;
  for (;;) {
    const page = read(db, "bom_headers", tenantId, afterId, pageSize);
    if (!page.length) break;
    for (const row of page) {
      afterId = row.id;
      headers.set(row.id, row);
      const event = syntheticEvent({ refresh, tenantId, kind: "bom", row, eventType: "BomUpdated", objectType: "bom", module: "bom" });
      if (!(await push(event, bomSnapshot(row), "boms"))) return summary;
    }
    onProgress({ ...summary });
  }

  const bomRevisions = new Map();
  afterId = 0;
  for (;;) {
    const page = read(db, "bom_revisions", tenantId, afterId, pageSize);
    if (!page.length) break;
    for (const row of page) {
      afterId = row.id;
      const header = headers.get(row.bom_id);
      if (!header) continue;
      const rootItem = resolve(row.object_id);
      bomRevisions.set(row.id, { row, header, rootItem });
      const event = syntheticEvent({ refresh, tenantId, kind: "bomrev", row, eventType: "BomRevisionRevised", objectType: "bom_revision", module: "bom" });
      if (!(await push(event, bomRevisionSnapshot(row, header, rootItem), "bom_revisions"))) return summary;
    }
    onProgress({ ...summary });
  }

  const lines = new Map();
  afterId = 0;
  for (;;) {
    const page = read(db, "bom_lines", tenantId, afterId, pageSize);
    if (!page.length) break;
    for (const row of page) {
      afterId = row.id;
      lines.set(row.id, row);
      const context = bomRevisions.get(row.bom_revision_id);
      if (!context) continue;
      const snapshot = bomLineSnapshot(row, context.row, context.header, {
        rootItem: context.rootItem,
        parent: resolve(row.parent_object_id),
        child: resolve(row.child_object_id),
      });
      const event = syntheticEvent({ refresh, tenantId, kind: "bomline", row, eventType: "BomLineUpdated", objectType: "bom_line", module: "bom" });
      if (!(await push(event, snapshot, "bom_lines"))) return summary;
    }
    onProgress({ ...summary });
  }

  // BOM substitutes (alternate lines in the AI model).
  afterId = 0;
  for (;;) {
    const page = read(db, "bom_substitutes", tenantId, afterId, pageSize);
    if (!page.length) break;
    for (const row of page) {
      afterId = row.id;
      const context = bomRevisions.get(row.bom_revision_id);
      if (!context) continue;
      const line = row.line_id == null ? null : lines.get(row.line_id);
      const snapshot = bomSubstituteSnapshot(row, context.row, context.header, {
        rootItem: context.rootItem,
        parent: line?.parent_object_id ? resolve(line.parent_object_id) : null,
        primary: line ? resolve(line.child_object_id) : resolve(row.primary_object_id),
        primaryRef: line ? line.child_object_id : row.primary_object_id,
        primaryLineRef: line?.line_ref ?? null,
        substitute: resolve(row.substitute_object_id),
      });
      const event = syntheticEvent({ refresh, tenantId, kind: "bomsub", row, eventType: "BomSubstituteAdded", objectType: "bom_substitute", module: "bom" });
      if (!(await push(event, snapshot, "bom_substitutes"))) return summary;
    }
    onProgress({ ...summary });
  }

  // Change requests -> change orders -> affected items.
  const requests = new Map();
  afterId = 0;
  for (;;) {
    const page = read(db, "change_requests", tenantId, afterId, pageSize);
    if (!page.length) break;
    for (const row of page) {
      afterId = row.id;
      requests.set(row.id, row);
      const event = syntheticEvent({ refresh, tenantId, kind: "chreq", row, eventType: "ChangeRequestCreated", objectType: "change_request", module: "change" });
      if (!(await push(event, changeRequestSnapshot(row), "change_requests"))) return summary;
    }
    onProgress({ ...summary });
  }

  const orders = new Map();
  afterId = 0;
  for (;;) {
    const page = read(db, "change_orders", tenantId, afterId, pageSize);
    if (!page.length) break;
    for (const row of page) {
      afterId = row.id;
      orders.set(row.id, row);
      const event = syntheticEvent({ refresh, tenantId, kind: "chord", row, eventType: "ChangeOrderCreated", objectType: "change_order", module: "change" });
      if (!(await push(event, changeOrderSnapshot(row, requests.get(row.change_request_id) || null), "change_orders"))) return summary;
    }
    onProgress({ ...summary });
  }

  afterId = 0;
  for (;;) {
    const page = read(db, "change_affected_items", tenantId, afterId, pageSize);
    if (!page.length) break;
    for (const row of page) {
      afterId = row.id;
      const order = orders.get(row.change_order_id);
      if (!order) continue;
      const target = resolveAffectedTarget(db, tenantId, row.object_type, row.object_id, {
        item: (d, t, ref) => resolve(ref),
        bom: (d, t, ref) => resolveBomCached(ref),
      });
      const event = syntheticEvent({ refresh, tenantId, kind: "chaff", row, eventType: "ChangeAffectedItemAdded", objectType: AFFECTED_ITEM_OBJECT_TYPE, module: "change" });
      event.source_object_id = affectedItemObjectId(order.id, row.object_type, row.object_id);
      if (!(await push(event, affectedItemSnapshot(order, row, target), "change_affected"))) return summary;
    }
    onProgress({ ...summary });
  }

  // Quality issues (after PDM items, so product/component references can be resolved).
  const issueCodes = new Map();
  afterId = 0;
  for (;;) {
    const page = read(db, "quality_issues", tenantId, afterId, pageSize);
    if (!page.length) break;
    for (const row of page) {
      afterId = row.id;
      issueCodes.set(row.id, row.code);
      const snapshot = qualityIssueSnapshot(row, {
        product: row.product_object_id == null ? null : resolve(row.product_object_id),
        component: row.component_object_id == null ? null : resolve(row.component_object_id),
      });
      const event = syntheticEvent({ refresh, tenantId, kind: "qissue", row, eventType: "QualityIssueStatusChanged", objectType: "quality_issue", module: "manufacturing-quality" });
      if (!(await push(event, snapshot, "quality_issues"))) return summary;
    }
    onProgress({ ...summary });
  }

  // Corrective actions, then inspections (both may point at an issue, which was sent above).
  afterId = 0;
  for (;;) {
    const page = read(db, "quality_corrective_actions", tenantId, afterId, pageSize);
    if (!page.length) break;
    for (const row of page) {
      afterId = row.id;
      const snapshot = correctiveActionSnapshot(row, { issueCode: issueCodes.get(row.quality_issue_id) ?? null, owner: userName(row.owner_user_id) });
      const event = syntheticEvent({ refresh, tenantId, kind: "qaction", row, eventType: "CorrectiveActionChanged", objectType: "quality_corrective_action", module: "manufacturing-quality" });
      if (!(await push(event, snapshot, "quality_actions"))) return summary;
    }
    onProgress({ ...summary });
  }

  afterId = 0;
  for (;;) {
    const page = read(db, "quality_inspections", tenantId, afterId, pageSize);
    if (!page.length) break;
    for (const row of page) {
      afterId = row.id;
      const snapshot = inspectionSnapshot(row, {
        product: row.product_object_id == null ? null : resolve(row.product_object_id),
        component: row.component_object_id == null ? null : resolve(row.component_object_id),
        issueCode: issueCodes.get(row.quality_issue_id) ?? null,
        performer: userName(row.performed_by),
      });
      const event = syntheticEvent({ refresh, tenantId, kind: "qinsp", row, eventType: "QualityInspectionStatusChanged", objectType: "quality_inspection", module: "manufacturing-quality" });
      if (!(await push(event, snapshot, "quality_inspections"))) return summary;
    }
    onProgress({ ...summary });
  }

  // MES core: factory nodes, resources, process plans, work orders (each refers to the ones before it, and plans to BOM headers sent above).
  const mes = [
    ["mes_factory_nodes", "mesnode", "MesFactoryNodeUpdated", "mes_factory_node", nodeSnapshot, "mes_nodes"],
    ["mes_resources", "mesres", "MesResourceUpdated", "mes_resource", resourceSnapshot, "mes_resources"],
    ["mes_process_plans", "mesplan", "MesProcessPlanUpdated", "mes_process_plan", planSnapshot, "mes_plans"],
    ["mes_work_orders", "meswo", "MesWorkOrderUpdated", "mes_work_order", workOrderSnapshot, "mes_work_orders"],
    // Genealogy: lots and serials before the executions that name them (a split lot after the lot it came from: ids rise with creation).
    ["mes_lots", "meslot", "MesLotUpdated", "mes_lot", lotSnapshot, "mes_lots"],
    ["mes_serials", "messerial", "MesSerialUpdated", "mes_serial", serialSnapshot, "mes_serials"],
    ["mes_operation_executions", "mesexec", "MesExecutionEnded", "mes_operation_execution", executionSnapshot, "mes_executions"],
    ["mes_service_requests", "messvc", "MesServiceRequestChanged", "mes_service_request", serviceRequestSnapshot, "mes_service_requests"],
    // Procurement (vendors, then the events that invite them, then the agreements awarded from those) and dispatch lists (after the lots, serials and orders they carry).
    ["mes_vendors", "mesvendor", "MesVendorChanged", "mes_vendor", vendorSnapshot, "mes_vendors"],
    ["mes_sourcing_events", "messrc", "MesSourcingEventChanged", "mes_sourcing_event", sourcingEventSnapshot, "mes_sourcing_events"],
    ["mes_purchase_agreements", "mespa", "MesPurchaseAgreementChanged", "mes_purchase_agreement", purchaseAgreementSnapshot, "mes_purchase_agreements"],
    ["mes_dispatch_lists", "mesdsp", "MesDispatchListChanged", "mes_dispatch_list", dispatchListSnapshot, "mes_dispatch_lists"],
  ];
  for (const [table, kind, eventType, objectType, build, counter] of mes) {
    afterId = 0;
    for (;;) {
      const page = read(db, table, tenantId, afterId, pageSize);
      if (!page.length) break;
      for (const row of page) {
        afterId = row.id;
        const event = syntheticEvent({ refresh, tenantId, kind, row, eventType, objectType, module: "mes_core" });
        if (!(await push(event, build(db, row), counter))) return summary;
      }
      onProgress({ ...summary });
    }
  }
  // Purchasing: requisitions first, then the orders that fulfil them, then the invoices that bill the orders (ids rise with creation). Templates are not records.
  const purchasing = [
    ["proc_requisitions", "procreq", "ProcRequisitionApproved", "proc_requisition", requisitionSnapshot, "proc_requisitions"],
    ["proc_orders", "procpo", "ProcOrderChanged", "proc_order", purchaseOrderSnapshot, "proc_orders"],
    ["proc_invoices", "procinv", "ProcInvoiceRouted", "proc_invoice", vendorInvoiceSnapshot, "proc_invoices"],
  ];
  for (const [table, kind, eventType, objectType, build, counter] of purchasing) {
    afterId = 0;
    for (;;) {
      const page = read(db, table, tenantId, afterId, pageSize);
      if (!page.length) break;
      for (const row of page) {
        afterId = row.id;
        if (table === "proc_requisitions" && row.is_template === true) continue;
        const event = syntheticEvent({ refresh, tenantId, kind, row, eventType, objectType, module: "procurement" });
        if (!(await push(event, build(db, row), counter))) return summary;
      }
      onProgress({ ...summary });
    }
  }
  return summary;
}
