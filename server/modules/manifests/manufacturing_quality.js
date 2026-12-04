import { MANUFACTURING_QUALITY_RESOURCES, MANUFACTURING_QUALITY_EVENT_TYPES } from "../../services/manufacturing-quality/constants.js";

export default {
  code: "manufacturing_quality",
  name: "Manufacturing quality",
  description: "Quality issues, inspections, corrective actions and readiness.",
  resourcePrefix: "iam.manufacturing-quality",
  dependsOn: [],
  permissionResources: [...new Set(Object.values(MANUFACTURING_QUALITY_RESOURCES))],
  navigation: [{ to: "/manufacturing-quality", label: "Manufacturing & quality" }, { to: "/quality", label: "Quality workspace" }],
  eventTypes: MANUFACTURING_QUALITY_EVENT_TYPES.map((t) => t.code),
  accessObjectTypes: ["quality_issue", "quality_action"],
};
