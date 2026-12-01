import { PDM_RESOURCES, PDM_EVENT_TYPES, SEARCH_OBJECT_TYPES } from "../../services/pdm/constants.js";
import { AI_SYNC_EVENT_TYPES } from "../../services/ai-sync/event-types.js";

export default {
  code: "pdm",
  name: "Product data management",
  description: "Items, revisions, datasets, CAD associations and product structure.",
  resourcePrefix: "iam.pdm",
  permissionResources: Object.values(PDM_RESOURCES),
  navigation: [{ to: "/pdm", label: "Product data (PDM)" }],
  searchTypes: SEARCH_OBJECT_TYPES.map((t) => t.code),
  eventTypes: PDM_EVENT_TYPES.map((t) => t.code),
  accessObjectTypes: ["pdm_item", "pdm_dataset", "pdm_representation", "pdm_design_data", "pdm_cad_association", "pdm_baseline"],
  aiSyncTypes: AI_SYNC_EVENT_TYPES.filter((c) => c.startsWith("Pdm")),
};
