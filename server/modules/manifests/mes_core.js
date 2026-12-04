import { AI_SYNC_EVENT_TYPES } from "../../services/ai-sync/event-types.js";
import { MES_CORE_RESOURCES, MES_CORE_EVENT_TYPES, OBJECT_TYPES, SEARCH_OBJECT_TYPES } from "../../services/mes-core/constants.js";

const PROCUREMENT_TYPES = [OBJECT_TYPES.vendor, OBJECT_TYPES.sourcingEvent, OBJECT_TYPES.purchaseAgreement];

export default {
  code: "mes_core",
  name: "MES core",
  description: "Factory structure, resources, process plans, work orders and scheduling",
  resourcePrefix: "iam.mes-core",
  licensing: "licensed",
  dependsOn: ["bom"],
  permissionResources: Object.values(MES_CORE_RESOURCES),
  navigation: [],
  searchTypes: SEARCH_OBJECT_TYPES.map((t) => t.code),
  eventTypes: MES_CORE_EVENT_TYPES.map((t) => t.code),
  // Vendors, sourcing events and purchase agreements are guarded by the procurement module's resources now.
  accessObjectTypes: Object.values(OBJECT_TYPES).filter((t) => !PROCUREMENT_TYPES.includes(t)),
  aiSyncTypes: AI_SYNC_EVENT_TYPES.filter((c) => c.startsWith("Mes")),
};
