import { PROJECTS_RESOURCES, PROJECTS_EVENT_TYPES, SEARCH_OBJECT_TYPES } from "../../services/projects/constants.js";

export default {
  code: "projects",
  name: "Projects",
  description: "Customer contracts: everything made for a contract, its graph, cost and margin",
  resourcePrefix: "iam.projects",
  licensing: "licensed",
  dependsOn: [],
  permissionResources: Object.values(PROJECTS_RESOURCES),
  navigation: [{ to: "/projects", label: "Projects" }],
  searchTypes: SEARCH_OBJECT_TYPES.map((t) => t.code),
  eventTypes: PROJECTS_EVENT_TYPES.map((t) => t.code),
  accessObjectTypes: ["project"],
  // tables with a tenant_id, counted for usage (members and products used belong to a customer through their project)
  recordTables: ["projects", "project_expenses", "project_allocations"],
};
