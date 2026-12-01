import { CHANGE_RESOURCES, CHANGE_EVENT_TYPES, NUMBERING_OBJECT_TYPES } from "../../services/change/constants.js";
import { AI_SYNC_EVENT_TYPES } from "../../services/ai-sync/event-types.js";

export default {
  code: "change_management",
  name: "Change management",
  description: "Engineering change requests, orders and notices (ECR/ECO/ECN).",
  resourcePrefix: "iam.change",
  dependsOn: ["pdm"],
  permissionResources: Object.values(CHANGE_RESOURCES),
  navigation: [{ to: "/change", label: "Change management (ECR/ECO/ECN)" }],
  eventTypes: CHANGE_EVENT_TYPES.map((t) => t.code),
  numberingTypes: Object.values(NUMBERING_OBJECT_TYPES),
  accessObjectTypes: ["change_request", "change_order", "change_notice"],
  aiSyncTypes: AI_SYNC_EVENT_TYPES.filter((c) => c.startsWith("Change")),
};
