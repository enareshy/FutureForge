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
registerObjectType("file", { table: "files", resource: "iam.files.details", label: "File" });
registerObjectType("workflow_instance", { table: "workflow_instances", resource: "iam.workflow.instances", label: "Workflow instance" });
registerObjectType("workflow_task", { table: "workflow_tasks", resource: "iam.workflow.tasks", label: "Workflow task" });
registerObjectType("workflow_approval", { table: "workflow_approvals", resource: "iam.workflow.approvals", label: "Workflow approval" });
registerObjectType("pdm_dataset", { table: "pdm_datasets", resource: "iam.pdm.datasets", label: "PDM dataset" });
registerObjectType("pdm_representation", { table: "pdm_representations", resource: "iam.pdm.representations", label: "PDM representation" });
registerObjectType("pdm_design_data", { table: "pdm_design_data", resource: "iam.pdm.design-data", label: "PDM design data" });
registerObjectType("pdm_cad_association", { table: "pdm_cad_associations", resource: "iam.pdm.cad", label: "PDM CAD association" });
registerObjectType("pdm_baseline", { table: "pdm_baselines", resource: "iam.pdm.baselines", label: "PDM baseline" });
registerObjectType("bom_baseline", { table: "bom_baselines", resource: "iam.bom.baseline", label: "BOM baseline" });
registerObjectType("bom_substitute", { table: "bom_substitutes", resource: "iam.bom.lines", label: "BOM substitute" });
registerObjectType("mes_factory_node", { table: "mes_factory_nodes", resource: "iam.mes-core.factory", label: "Factory node" });
registerObjectType("mes_process_plan", { table: "mes_process_plans", resource: "iam.mes-core.plans", label: "Process plan" });
registerObjectType("mes_work_order", { table: "mes_work_orders", resource: "iam.mes-core.work-orders", label: "Work order" });
registerObjectType("mes_operation_execution", { table: "mes_operation_executions", resource: "iam.mes-core.execution", label: "Operation execution" });
registerObjectType("mes_lot", { table: "mes_lots", resource: "iam.mes-core.identities", label: "Lot" });
registerObjectType("mes_serial", { table: "mes_serials", resource: "iam.mes-core.identities", label: "Serial" });
registerObjectType("mes_stock_location", { table: "mes_stock_locations", resource: "iam.mes-core.inventory", label: "Stock location" });
registerObjectType("mes_material_request", { table: "mes_material_requests", resource: "iam.mes-core.material-requests", label: "Material request" });
registerObjectType("mes_quality_book", { table: "mes_quality_books", resource: "iam.mes-core.quality-book", label: "Inspection report" });
registerObjectType("mes_service_request", { table: "mes_service_requests", resource: "iam.mes-core.service", label: "Service request" });
registerObjectType("mes_vendor", { table: "mes_vendors", resource: "iam.procurement.vendors", label: "Vendor" });
registerObjectType("mes_sourcing_event", { table: "mes_sourcing_events", resource: "iam.procurement.sourcing", label: "Sourcing event" });
registerObjectType("mes_purchase_agreement", { table: "mes_purchase_agreements", resource: "iam.procurement.agreements", label: "Purchase agreement" });
registerObjectType("proc_requisition", { table: "proc_requisitions", resource: "iam.procurement.requisitions", label: "Purchase requisition" });
registerObjectType("proc_order", { table: "proc_orders", resource: "iam.procurement.orders", label: "Purchase order" });
registerObjectType("project", { table: "projects", resource: "iam.projects.projects", label: "Project" });
registerObjectType("proc_invoice", { table: "proc_invoices", resource: "iam.procurement.invoices", label: "Vendor invoice" });
registerObjectType("mes_dispatch_list", { table: "mes_dispatch_lists", resource: "iam.mes-core.dispatch", label: "Dispatch list" });
registerObjectType("mes_factory_layout", { table: "factory_layouts", resource: "iam.mes-core.layout", label: "Factory layout" });
registerObjectType("ap_demand", { table: "ap_demand", resource: "iam.advanced-planning.demand", label: "Demand line" });
registerObjectType("ap_forecast", { table: "ap_forecast", resource: "iam.advanced-planning.demand", label: "Forecast line" });
registerObjectType("ap_planned_order", { table: "ap_planned_orders", resource: "iam.advanced-planning.runs", label: "Planned order" });
registerObjectType("mes_resource", { table: "mes_resources", resource: "iam.mes-core.resources", label: "MES resource" });
registerObjectType("requirement", { table: "requirements", resource: "iam.requirements.items", label: "Requirement" });

// Search. Index documents carry their owning organization; a hit is shown only if the caller could open the record.
// `objectType` = the hit is itself a protected record (record shares apply); `resourceOf` = a part of a protected
// record, which follows the organization of its owner (shares are not looked up for parts).
const SEARCH_TYPES = new Map();
export function registerSearchType(searchType, info) {
  SEARCH_TYPES.set(searchType, info);
}
export function searchTypeInfo(searchType) {
  return SEARCH_TYPES.get(String(searchType)) || null;
}
registerSearchType("pdm_item", { objectType: "pdm_item" });
registerSearchType("bom", { objectType: "bom_header" });
registerSearchType("project", { objectType: "project" });
registerSearchType("requirement", { objectType: "requirement" });
registerSearchType("pdm_revision", { resourceOf: "pdm_item" });
for (const type of ["mes_factory_node", "mes_resource", "mes_process_plan", "mes_work_order", "mes_lot", "mes_serial", "mes_operation_execution", "mes_service_request", "mes_vendor", "mes_sourcing_event", "mes_purchase_agreement", "mes_dispatch_list"]) registerSearchType(type, { objectType: type });
registerSearchType("bom_revision", { resourceOf: "bom_header" });
registerSearchType("bom_line", { resourceOf: "bom_header" });
