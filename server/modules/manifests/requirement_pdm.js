import { REQUIREMENT_PDM_RESOURCES, REQUIREMENT_PDM_EVENT_TYPES } from "../../services/requirement-pdm/constants.js";

export default {
  code: "requirement_pdm",
  name: "Requirement / PDM",
  description: "Allocation of requirements to products, impact and change initiation.",
  resourcePrefix: "iam.requirement-pdm",
  dependsOn: ["requirements", "pdm"],
  permissionResources: [...new Set(Object.values(REQUIREMENT_PDM_RESOURCES))],
  navigation: [{ to: "/requirement-pdm", label: "Requirement / PDM" }],
  eventTypes: REQUIREMENT_PDM_EVENT_TYPES.map((t) => t.code),
};
