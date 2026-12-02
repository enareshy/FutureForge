// Boot-time set-up of MES core. Idempotent; never blocks application start (app.js wraps it).
import { ensureMesCoreEventTypes } from "./events.js";
import { registerKafkaBus } from "../events/bus-kafka.js";
import { ensureMesCoreSearch, registerMesCoreSources } from "./search.js";

export function ensureMesCoreFoundation(db) {
  const event_types = ensureMesCoreEventTypes(db);
  registerMesCoreSources();
  registerKafkaBus(); // `provider: "kafka"` resolves once a broker is configured (KAFKA_BROKERS)
  const search = ensureMesCoreSearch(db).created || 0;
  return { event_types, search };
}
