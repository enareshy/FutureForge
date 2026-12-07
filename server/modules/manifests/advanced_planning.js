import { ADVANCED_PLANNING_RESOURCES, ADVANCED_PLANNING_EVENT_TYPES, SEARCH_OBJECT_TYPES } from "../../services/advanced-planning/constants.js";

export default {
  code: "advanced_planning",
  name: "Advanced Planning",
  description: "Demand, planning workbench, planned orders and MRP",
  resourcePrefix: "iam.advanced-planning",
  licensing: "licensed",
  dependsOn: ["mes_core", "pdm"],
  permissionResources: Object.values(ADVANCED_PLANNING_RESOURCES),
  navigation: [],
  searchTypes: SEARCH_OBJECT_TYPES.map((t) => t.code),
  eventTypes: ADVANCED_PLANNING_EVENT_TYPES.map((t) => t.code),
  accessObjectTypes: ["ap_demand", "ap_planned_order", "ap_forecast"],
};
