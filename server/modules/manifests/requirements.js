import { REQUIREMENTS_RESOURCES, REQUIREMENT_EVENT_TYPES, NUMBERING_OBJECT_TYPES, SEARCH_OBJECT_TYPES } from "../../services/requirements/constants.js";

export default {
  code: "requirements",
  name: "Requirements manager",
  description: "Requirements, hierarchy, reviews and baselines.",
  resourcePrefix: "iam.requirements",
  dependsOn: [],
  permissionResources: [...new Set(Object.values(REQUIREMENTS_RESOURCES))],
  navigation: [{ to: "/requirements", label: "Requirements manager" }],
  searchTypes: SEARCH_OBJECT_TYPES.map((t) => t.code),
  eventTypes: REQUIREMENT_EVENT_TYPES.map((t) => t.code),
  numberingTypes: Object.values(NUMBERING_OBJECT_TYPES),
  accessObjectTypes: ["requirement"],
};
