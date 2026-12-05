// Domain events of the procurement module: registration at boot (idempotent) and best-effort publishing.
import { emitDomainEventAsync } from "../events/emit.js";
import { createEventType, getEventTypeRow } from "../events/registry.js";
import { getObjectType, registerObjectType as registerSecurityObjectType } from "../security/repository.js";
import { tenantIds } from "../search/registry.js";
import { PROCUREMENT_EVENT_TYPES, PROCUREMENT_RESOURCES, SOURCE_MODULE } from "./constants.js";

export function ensureProcurementEventTypes(db) {
  let created = 0;
  for (const type of PROCUREMENT_EVENT_TYPES) {
    if (getEventTypeRow(db, type.code)) continue;
    createEventType(db, { code: type.code, name: type.code, description: type.description, category: "procurement", source_module: SOURCE_MODULE, system: true, status: "active", enabled: true }, null, null);
    created += 1;
  }
  return created;
}

// Requisitions, orders and invoices are digital-thread nodes (provider-mes.js). The thread shows a node only to a caller who may read its record, which needs the type
// registered with the security layer, for every customer. Idempotent.
const THREAD_TYPES = [["proc_requisition", PROCUREMENT_RESOURCES.requisitions], ["proc_order", PROCUREMENT_RESOURCES.orders], ["proc_invoice", PROCUREMENT_RESOURCES.invoices]];
export function ensureProcurementThreadTypes(db) {
  let created = 0;
  for (const tenantId of tenantIds(db)) {
    for (const [objectType, resource] of THREAD_TYPES) {
      if (getObjectType(db, tenantId, objectType)) continue;
      registerSecurityObjectType(db, { object_type: objectType, enforcement: "tenant", permission_resource: resource }, null, tenantId);
      created += 1;
    }
  }
  return created;
}

export async function publishProcurementEvent(db, { eventType, objectType, objectId, tenantId, organizationId = null, payload = {} }, actor = null) {
  try {
    return await emitDomainEventAsync(
      db,
      { source_module: SOURCE_MODULE, source_object_type: objectType, source_object_id: objectId != null ? String(objectId) : null, tenant_id: tenantId ?? null, organization_id: organizationId ?? null, event_type_code: eventType, payload },
      actor
    );
  } catch {
    return null;
  }
}
