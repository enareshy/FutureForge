// Domain events of MES core. Registration is idempotent and runs at every boot; publishing is best-effort through the
// shared event framework, so an event problem never fails a write.
import { emitDomainEventAsync } from "../events/emit.js";
import { createEventType, getEventTypeRow } from "../events/registry.js";
import { emitObjectIndexChangeAsync } from "../search/hooks.js";
import { MES_CORE_EVENT_TYPES, SOURCE_MODULE, OBJECT_TYPES } from "./constants.js";
import { mirrorProcessAsync } from "../records/legacy-processes.ts";

export function ensureMesCoreEventTypes(db) {
  let created = 0;
  for (const type of MES_CORE_EVENT_TYPES) {
    if (getEventTypeRow(db, type.code)) continue;
    createEventType(
      db,
      { code: type.code, name: type.code, description: type.description, category: "mes", source_module: SOURCE_MODULE, system: true, status: "active", enabled: true },
      null,
      null
    );
    created += 1;
  }
  return created;
}

// Every change to a record queues an index update for it (a delete removes it from the index). Best-effort, like the event.
async function touchIndex(db, { eventType, objectType, objectId, tenantId }) {
  await emitObjectIndexChangeAsync(db, { tenantId, objectType, objectId, operation: /Deleted$/.test(eventType) ? "delete" : "upsert", reason: eventType });
}

export async function publishMesEvent(db, { eventType, objectType, objectId, tenantId, organizationId = null, payload = {} }, actor = null) {
  await touchIndex(db, { eventType, objectType, objectId, tenantId });
  // Every process plan write passes here: keep the shared record header in step (it never fails the plan write).
  if (objectType === OBJECT_TYPES.plan && payload.code) await mirrorProcessAsync(db, Number(tenantId), String(payload.code), [Number(objectId)]);
  try {
    return await emitDomainEventAsync(
      db,
      {
        source_module: SOURCE_MODULE,
        source_object_type: objectType,
        source_object_id: objectId != null ? String(objectId) : null,
        tenant_id: tenantId ?? null,
        organization_id: organizationId ?? null,
        event_type_code: eventType,
        payload,
      },
      actor
    );
  } catch {
    return null;
  }
}
