import { PREDICTIVE_RESOURCES, PREDICTIVE_EVENT_TYPES } from "../../services/predictive-intelligence/constants.js";

export default {
  code: "predictive_intelligence",
  name: "Predictive intelligence",
  description: "Predictions, recommendations, explanations and monitoring.",
  resourcePrefix: "iam.predictive-intelligence",
  dependsOn: [],
  permissionResources: [...new Set(Object.values(PREDICTIVE_RESOURCES))],
  navigation: [{ to: "/predictive-intelligence", label: "Predictive intelligence" }],
  eventTypes: PREDICTIVE_EVENT_TYPES.map((t) => t.code),
  recordTables: ["pred_predictions", "pred_recommendations"],
};
