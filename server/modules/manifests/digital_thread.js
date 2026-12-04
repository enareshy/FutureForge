import { THREAD_RESOURCES, THREAD_EVENT_TYPES, SEARCH_OBJECT_TYPES } from "../../services/thread/constants.js";
import { TRACEABILITY_RESOURCES } from "../../services/traceability/constants.js";

export default {
  code: "digital_thread",
  name: "Digital thread",
  description: "Cross-domain traceability, impact analysis and path finding.",
  resourcePrefix: "iam.thread",
  dependsOn: [],
  permissionResources: [...new Set([...Object.values(THREAD_RESOURCES), ...Object.values(TRACEABILITY_RESOURCES)])],
  navigation: [{ to: "/digital-thread", label: "Digital thread" }, { to: "/traceability", label: "Traceability engine" }],
  searchTypes: SEARCH_OBJECT_TYPES.map((t) => t.code),
  eventTypes: THREAD_EVENT_TYPES.map((t) => t.code),
  recordTables: ["thread_definitions", "thread_snapshots", "thread_baselines"],
};
