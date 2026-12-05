// Procurement: resources, events and search types. Keep this file free of imports so manifests and tests can read it.
export const SOURCE_MODULE = "procurement";

export const PROCUREMENT_RESOURCES = Object.freeze({
  module: "iam.procurement",
  overview: "iam.procurement.overview",
  admin: "iam.procurement.admin",
  vendors: "iam.procurement.vendors",
  vendorApproval: "iam.procurement.vendor-approval",
  sourcing: "iam.procurement.sourcing",
  sourcingApproval: "iam.procurement.sourcing-approval",
  agreements: "iam.procurement.agreements",
  receipts: "iam.procurement.receipts",
  requisitions: "iam.procurement.requisitions",
  requisitionApproval: "iam.procurement.requisition-approval",
});

// Record tables the module owns (usage metering counts them). The first four are the FR-036 tables, extended in place.
export const PROCUREMENT_RECORD_TABLES = ["mes_vendors", "mes_sourcing_events", "mes_purchase_agreements", "mes_purchase_receipts", "proc_vendor_documents", "proc_vendor_items", "proc_requisitions"];

// Resources the module took over from MES core: [old, new...]. The one-time grant copy reads this.
export const LEGACY_GRANT_MAP = Object.freeze([
  ["iam.mes-core.procurement", ["iam.procurement.vendors", "iam.procurement.sourcing", "iam.procurement.agreements", "iam.procurement.receipts"]],
  ["iam.mes-core.procurement-approval", ["iam.procurement.vendor-approval", "iam.procurement.sourcing-approval"]],
]);

// { code, description } each. Register them with the event framework when the module publishes events.
export const PROCUREMENT_EVENT_TYPES = [
  { code: "ProcRequisitionSubmitted", description: "A purchase requisition was submitted for approval" },
  { code: "ProcRequisitionApproved", description: "A purchase requisition was approved (all approval stages passed)" },
  { code: "ProcRequisitionDecided", description: "A purchase requisition was returned, rejected or cancelled" },
  { code: "ProcRequisitionStepTaken", description: "A step of the customer's requisition workflow was taken" },
];

export const REQUISITION_OBJECT = "proc_requisition";

// { code, name, description } each. Also register the search type in access-control/registry.js for protected records.
export const SEARCH_OBJECT_TYPES = [];
