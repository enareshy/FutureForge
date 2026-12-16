import { SALES_RESOURCES, SALES_EVENT_TYPES, SEARCH_OBJECT_TYPES } from "../../services/sales/constants.js";

export default {
  code: "sales",
  name: "Sales quotes",
  description: "Configure a model, cost it, promise a date, approve and turn it into a customer order",
  resourcePrefix: "iam.sales",
  licensing: "licensed",
  dependsOn: ["advanced_planning", "mes_core", "pdm", "bom"],
  permissionResources: Object.values(SALES_RESOURCES),
  navigation: [{ to: "/quotes", label: "Quotes" }],
  searchTypes: SEARCH_OBJECT_TYPES.map((t) => t.code),
  eventTypes: SALES_EVENT_TYPES.map((t) => t.code),
  accessObjectTypes: [],
  recordTables: ["sales_models", "sales_quotes", "sales_quote_lines"],
};
