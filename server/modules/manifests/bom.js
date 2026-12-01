import { BOM_RESOURCES, BOM_EVENT_TYPES, SEARCH_OBJECT_TYPES } from "../../services/bom/constants.js";
import { AI_SYNC_EVENT_TYPES } from "../../services/ai-sync/event-types.js";

export default {
  code: "bom",
  name: "BOM engine",
  description: "Bill-of-materials headers, revisions, structure, rollup and where-used.",
  resourcePrefix: "iam.bom",
  dependsOn: ["pdm"],
  permissionResources: Object.values(BOM_RESOURCES),
  navigation: [{ to: "/bom", label: "Bill of materials" }],
  searchTypes: SEARCH_OBJECT_TYPES.map((t) => t.code),
  eventTypes: BOM_EVENT_TYPES.map((t) => t.code),
  accessObjectTypes: ["bom_header", "bom_baseline", "bom_substitute"],
  aiSyncTypes: AI_SYNC_EVENT_TYPES.filter((c) => c.startsWith("Bom")),
};
