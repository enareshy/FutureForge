// Domain events of the game layer (D15 to D23). Only the game's own records write them (quest snoozes, rewards, levels, event runs); they never stand in for
// a business record's own event. Registration is idempotent and runs at every boot; publishing is best-effort, so an event problem never fails a write.
import { emitDomainEventAsync } from "../events/emit.js";
import { createEventType, getEventTypeRow } from "../events/registry.js";

type Db = any;
export const GAME_SOURCE_MODULE = "game";
export const GAME_EVENT_TYPES = [
  { code: "GameQuestSnoozed", description: "A person put a quest aside until a later day (Not now)" },
  { code: "GameEventRunSaved", description: "The simulation of an event's moves was saved for the event" },
  { code: "GameRewardEarned", description: "Points were earned for work a person or a department cleared" },
  { code: "GameLevelChanged", description: "A person reached a new level in their role" },
  { code: "GameViewModeChosen", description: "A person chose the factory view or the classic view" },
];

export function ensureGameEventTypes(db: Db): number {
  let created = 0;
  for (const type of GAME_EVENT_TYPES) {
    if (getEventTypeRow(db, type.code)) continue;
    createEventType(db, { code: type.code, name: type.code, description: type.description, category: "game", source_module: GAME_SOURCE_MODULE, system: true, status: "active", enabled: true }, null, null);
    created += 1;
  }
  return created;
}

export async function publishGameEvent(db: Db, { eventType, objectType, objectId, tenantId, payload = {} }: { eventType: string; objectType: string; objectId: string | number; tenantId: number; payload?: Record<string, unknown> }, actor: any = null) {
  try {
    return await emitDomainEventAsync(db, { source_module: GAME_SOURCE_MODULE, source_object_type: objectType, source_object_id: String(objectId), tenant_id: tenantId ?? null, organization_id: null, event_type_code: eventType, payload }, actor);
  } catch {
    return null;
  }
}
