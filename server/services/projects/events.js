// Domain events of projects. Registration is idempotent and runs at every boot; publishing is best-effort (the event reaches the outbox in the
// caller's transaction when one is open), so an event problem never fails the project.
import { emitDomainEventAsync } from "../events/emit.js";
import { createEventType, getEventTypeRow } from "../events/registry.js";
import { emitObjectIndexChangeAsync } from "../search/hooks.js";
import { PROJECT_OBJECT, PROJECTS_EVENT_TYPES, SOURCE_MODULE } from "./constants.js";

export function ensureProjectsEventTypes(db) {
  let created = 0;
  for (const type of PROJECTS_EVENT_TYPES) {
    if (getEventTypeRow(db, type.code)) continue;
    createEventType(db, { code: type.code, name: type.code, description: type.description, category: "projects", source_module: SOURCE_MODULE, system: true, status: "active", enabled: true }, null, null);
    created += 1;
  }
  return created;
}

export async function publishProjectEvent(db, { eventType, id, tenantId, organizationId = null, payload = {} }, actor = null) {
  // every change keeps the project's search entry current (best-effort, like the event)
  try { await emitObjectIndexChangeAsync(db, { tenantId, objectType: PROJECT_OBJECT, objectId: id, operation: "upsert", reason: eventType }); } catch { /* the index catches up on the next reindex */ }
  try {
    return await emitDomainEventAsync(db, { source_module: SOURCE_MODULE, source_object_type: PROJECT_OBJECT, source_object_id: String(id), tenant_id: tenantId ?? null, organization_id: organizationId, event_type_code: eventType, payload }, actor);
  } catch {
    return null;
  }
}
