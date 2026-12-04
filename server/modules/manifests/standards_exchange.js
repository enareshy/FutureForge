import { EXCHANGE_RESOURCES, EXCHANGE_EVENT_TYPES, SEARCH_OBJECT_TYPES } from "../../services/exchange/constants.js";

export default {
  code: "standards_exchange",
  name: "Standards & exchange",
  description: "Standards-based import and export formats and adapters.",
  resourcePrefix: "iam.exchange",
  dependsOn: [],
  permissionResources: [...new Set(Object.values(EXCHANGE_RESOURCES))],
  navigation: [{ to: "/standards-exchange", label: "Standards & exchange" }],
  searchTypes: SEARCH_OBJECT_TYPES.map((t) => t.code),
  eventTypes: EXCHANGE_EVENT_TYPES.map((t) => t.code),
  recordTables: ["exchange_definitions", "exchange_jobs"],
};
