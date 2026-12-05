import { OBJECT_TYPES } from "../../services/mes-core/constants.js";
import { PROCUREMENT_RESOURCES, PROCUREMENT_EVENT_TYPES, PROCUREMENT_RECORD_TABLES, SEARCH_OBJECT_TYPES, REQUISITION_OBJECT, ORDER_OBJECT, INVOICE_OBJECT } from "../../services/procurement/constants.js";

export default {
  code: "procurement",
  name: "Procurement",
  description: "Requisitions, sourcing, purchase orders, receiving and invoices",
  resourcePrefix: "iam.procurement",
  licensing: "licensed",
  dependsOn: [],
  permissionResources: Object.values(PROCUREMENT_RESOURCES),
  navigation: [{ to: "/procurement", label: "Procurement" }, { to: "/procurement/requisitions", label: "Requisitions" }, { to: "/procurement/proposals", label: "Reorders & changes" }, { to: "/procurement/orders", label: "Purchase orders" }, { to: "/procurement/receiving", label: "Receiving & inspection" }, { to: "/procurement/invoices", label: "Invoices" }, { to: "/procurement/analytics", label: "Analytics & scorecards" }, { to: "/procurement/contracts", label: "Contracts & catalogue" }, { to: "/procurement/vendors", label: "Vendors" }, { to: "/procurement/portal", label: "Supplier portal" }, { to: "/procurement/approval-setup", label: "Approval setup" }, { to: "/procurement/settings", label: "Procurement settings" }],
  searchTypes: SEARCH_OBJECT_TYPES.map((t) => t.code),
  eventTypes: PROCUREMENT_EVENT_TYPES.map((t) => t.code),
  // The FR-036 record types keep their legacy codes (docs/PROCUREMENT_DESIGN.md section 2).
  accessObjectTypes: [OBJECT_TYPES.vendor, OBJECT_TYPES.sourcingEvent, OBJECT_TYPES.purchaseAgreement, REQUISITION_OBJECT, ORDER_OBJECT, INVOICE_OBJECT],
  recordTables: PROCUREMENT_RECORD_TABLES,
};
