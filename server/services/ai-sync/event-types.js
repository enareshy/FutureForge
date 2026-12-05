// Event codes the AI platform consumes (PDM, BOM, change, quality, MES core). Requirements and
// verification & validation are a later phase. BOM baselines, transformations, validations,
// comparisons and roll-ups are deliberately not forwarded: the AI model has no baselines and
// computes the others itself (see NOT_APPLICABLE in ai_api/domain/sync_projection.py).
export const AI_SYNC_EVENT_TYPES = Object.freeze([
  "PdmItemCreated", "PdmItemUpdated", "PdmItemDeleted", "PdmItemStatusChanged",
  "PdmRevisionCreated", "PdmRevisionRevised", "PdmRevisionReleased", "PdmRevisionStatusChanged",
  "BomCreated", "BomUpdated", "BomRevisionCreated", "BomRevisionRevised", "BomRevisionReleased",
  "BomRevisionStatusChanged", "BomLineAdded", "BomLineUpdated", "BomLineRemoved",
  "BomSubstituteAdded", "BomSubstituteRemoved",
  "ChangeRequestCreated", "ChangeRequestSubmitted", "ChangeRequestScreened", "ChangeRequestPromoted",
  "ChangeOrderCreated", "ChangeOrderSubmitted", "ChangeOrderApproved", "ChangeOrderRejected",
  "ChangeOrderReturned", "ChangeOrderReleased", "ChangeOrderCancelled",
  "ChangeAffectedItemAdded", "ChangeAffectedItemRemoved",
  "QualityIssueCreated", "QualityIssueStatusChanged", "QualityInspectionRecorded",
  "QualityInspectionStatusChanged", "CorrectiveActionChanged",
  // MES core (docs/MES_CORE.md): factory nodes, resources, process plans and work orders. Calendars and hand-made bookings stay out: they
  // are planning detail the AI does not model; what a work order books is part of the work order's own snapshot.
  "MesFactoryNodeCreated", "MesFactoryNodeUpdated", "MesFactoryNodeDeleted",
  "MesResourceCreated", "MesResourceUpdated", "MesResourceStatusChanged", "MesResourceDeleted",
  "MesProcessPlanCreated", "MesProcessPlanUpdated", "MesProcessPlanReleased", "MesProcessPlanRevised", "MesProcessPlanObsoleted",
  "MesProcessPlanDeleted", "MesOperationChanged",
  "MesWorkOrderCreated", "MesWorkOrderUpdated", "MesWorkOrderReleased", "MesWorkOrderCancelled", "MesWorkOrderDeleted",
  "MesOperationScheduled", "MesOperationUnscheduled",
  // A work order moving through execution changes its status (and its operations'): the AI copy follows. The executions themselves
  // (who, when, how many) are not synced until genealogy (docs/MES_EXECUTION_PROPOSAL.md, step E3).
  "MesWorkOrderStarted", "MesWorkOrderCompleted", "MesOperationCompleted",
  // Genealogy: lots, serials and the executions that made and used them. Pauses, measurements, stock movements, material requests and
  // quality books stay out for now (docs/MES_CORE.md); machine events are telemetry, not records the AI answers from.
  "MesLotCreated", "MesLotUpdated", "MesLotSplit", "MesSerialCreated", "MesSerialUpdated", "MesSerialRenumbered",
  "MesExecutionStarted", "MesExecutionEnded", "MesExecutionSigned", "MesExecutionAmended", "MesMaterialConsumed",
  // Service and maintenance: a request on a unit in the field and the parts it put in and took out.
  "MesServiceRequestCreated", "MesServiceRequestChanged", "MesServiceActionRecorded",
  // Dispatch lists of finished goods, and procurement: vendors, sourcing events (with their bids) and purchase agreements.
  "MesDispatchListChanged", "MesVendorChanged", "MesSourcingEventChanged", "MesSourcingBidReceived", "MesPurchaseAgreementChanged",
  // Purchasing: requisitions, purchase orders and vendor invoices (the vendor portal and the payment side stay out).
  "ProcRequisitionSubmitted", "ProcRequisitionApproved", "ProcRequisitionDecided", "ProcRequisitionStepTaken",
  "ProcOrderChanged", "ProcOrderApproved", "ProcOrderAcknowledged", "ProcOrderReceived", "ProcOrderStepTaken", "ProcOrderImported",
  "ProcInvoiceRouted", "ProcInvoiceChanged", "ProcInvoiceHandedOff", "ProcInvoicePaid",
]);
