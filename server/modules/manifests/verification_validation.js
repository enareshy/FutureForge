import { VV_RESOURCES, VV_EVENT_TYPES, NUMBERING_OBJECT_TYPES, SEARCH_OBJECT_TYPES } from "../../services/verification-validation/constants.js";

export default {
  code: "verification_validation",
  name: "Verification & validation",
  description: "Test cases, procedures, executions, evidence and waivers.",
  resourcePrefix: "iam.verification-validation",
  dependsOn: ["requirements"],
  permissionResources: [...new Set(Object.values(VV_RESOURCES).filter((r) => r === "iam.verification-validation" || r.startsWith("iam.verification-validation.")))],
  navigation: [{ to: "/verification-validation", label: "Verification & validation" }],
  searchTypes: SEARCH_OBJECT_TYPES.map((t) => t.code),
  eventTypes: VV_EVENT_TYPES.map((t) => t.code),
  numberingTypes: Object.values(NUMBERING_OBJECT_TYPES),
  recordTables: ["vv_test_cases", "vv_executions", "vv_results", "vv_waivers"],
};
