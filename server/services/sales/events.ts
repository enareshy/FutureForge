// Domain events of the sales quotes. Registration is idempotent and runs at every boot; publishing is best-effort (the event reaches the outbox in the
// caller's transaction when one is open), so an event problem never fails a quote.
import { emitDomainEventAsync } from "../events/emit.js";
import { createEventType, getEventTypeRow } from "../events/registry.js";
import { SALES_EVENT_TYPES, SOURCE_MODULE } from "./constants.js";

type Db = any;

export function ensureSalesEventTypes(db: Db): number {
  let created = 0;
  for (const type of SALES_EVENT_TYPES) {
    if (getEventTypeRow(db, type.code)) continue;
    createEventType(db, { code: type.code, name: type.code, description: type.description, category: "sales", source_module: SOURCE_MODULE, system: true, status: "active", enabled: true }, null, null);
    created += 1;
  }
  return created;
}

export async function publishSalesEvent(db: Db, { eventType, id, tenantId, payload = {} }: { eventType: string; id: number; tenantId: number; payload?: Record<string, unknown> }, actor: any = null) {
  try {
    return await emitDomainEventAsync(db, { source_module: SOURCE_MODULE, source_object_type: "sales_quote", source_object_id: String(id), tenant_id: tenantId ?? null, organization_id: null, event_type_code: eventType, payload }, actor);
  } catch {
    return null;
  }
}
