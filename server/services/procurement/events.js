// Domain events of the procurement module: registration at boot (idempotent) and best-effort publishing.
import { emitDomainEventAsync } from "../events/emit.js";
import { createEventType, getEventTypeRow } from "../events/registry.js";
import { PROCUREMENT_EVENT_TYPES, SOURCE_MODULE } from "./constants.js";

export function ensureProcurementEventTypes(db) {
  let created = 0;
  for (const type of PROCUREMENT_EVENT_TYPES) {
    if (getEventTypeRow(db, type.code)) continue;
    createEventType(db, { code: type.code, name: type.code, description: type.description, category: "procurement", source_module: SOURCE_MODULE, system: true, status: "active", enabled: true }, null, null);
    created += 1;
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
