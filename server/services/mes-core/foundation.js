// Boot-time set-up of MES core. Idempotent; never blocks application start (app.js wraps it).
import { ensureMesCoreEventTypes } from "./events.js";
import { ensureMesCoreSearch, registerMesCoreSources } from "./search.js";

export function ensureMesCoreFoundation(db) {
  const event_types = ensureMesCoreEventTypes(db);
  registerMesCoreSources();
  const search = ensureMesCoreSearch(db).created || 0;
  return { event_types, search };
}
