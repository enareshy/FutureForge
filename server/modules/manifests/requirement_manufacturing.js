import { REQUIREMENT_MANUFACTURING_RESOURCES, REQUIREMENT_MANUFACTURING_EVENT_TYPES } from "../../services/requirement-manufacturing/constants.js";

export default {
  code: "requirement_manufacturing",
  name: "Requirement / Manufacturing",
  description: "Allocation of requirements to operations, characteristics and work centres.",
  resourcePrefix: "iam.requirement-manufacturing",
  dependsOn: ["requirements"],
  permissionResources: [...new Set(Object.values(REQUIREMENT_MANUFACTURING_RESOURCES))],
  navigation: [{ to: "/requirement-manufacturing", label: "Requirement / Manufacturing" }, { to: "/manufacturing", label: "Manufacturing workspace" }],
  eventTypes: REQUIREMENT_MANUFACTURING_EVENT_TYPES.map((t) => t.code),
};
