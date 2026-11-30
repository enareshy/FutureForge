// Record types the access layer can protect and share.
//
// Each module registers the table that holds its records, the permission resource that governs them and the column
// that names the owning organization. A new module only has to add an entry here (and call the guards from its
// service); nothing else in the access layer changes.

const TYPES = new Map();

export function registerObjectType(type, info) {
  TYPES.set(type, {
    type,
    idColumn: "id",
    tenantColumn: "tenant_id",
    orgColumn: "organization_id",
    ...info,
  });
}

export function objectTypeInfo(type) {
  return TYPES.get(String(type)) || null;
}

export function listObjectTypes() {
  return [...TYPES.values()].map(({ type, label, resource, table }) => ({ type, label, resource, table }));
}

// Modules.
registerObjectType("pdm_item", { table: "pdm_items", resource: "iam.pdm.items", label: "PDM item" });
registerObjectType("bom_header", { table: "bom_headers", resource: "iam.bom.boms", label: "Bill of materials" });
registerObjectType("change_request", { table: "change_requests", resource: "iam.change.requests", label: "Change request (ECR)" });
registerObjectType("change_order", { table: "change_orders", resource: "iam.change.orders", label: "Change order (ECO)" });
registerObjectType("change_notice", { table: "change_notices", resource: "iam.change.notices", label: "Change notice (ECN)" });
registerObjectType("quality_issue", { table: "quality_issues", resource: "iam.manufacturing-quality.issues", label: "Quality issue" });
registerObjectType("quality_action", { table: "quality_corrective_actions", resource: "iam.manufacturing-quality.corrective-actions", label: "Corrective action" });
registerObjectType("requirement", { table: "requirements", resource: "iam.requirements.items", label: "Requirement" });
