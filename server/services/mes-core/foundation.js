// Boot-time set-up of MES core. Idempotent; never blocks application start (app.js wraps it).
import { ensureMesCoreEventTypes } from "./events.js";

export function ensureMesCoreFoundation(db) {
  return { event_types: ensureMesCoreEventTypes(db) };
}
