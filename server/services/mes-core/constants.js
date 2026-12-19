// MES core: resources, vocabulary, events and search types. Keep this file free of imports so manifests and tests can read it.
export const SOURCE_MODULE = "mes_core";

export const MES_CORE_RESOURCES = Object.freeze({
  module: "iam.mes-core",
  overview: "iam.mes-core.overview",
  admin: "iam.mes-core.admin",
  factory: "iam.mes-core.factory",
  resources: "iam.mes-core.resources",
  plans: "iam.mes-core.plans",
  workOrders: "iam.mes-core.work-orders",
  execution: "iam.mes-core.execution",
  supervision: "iam.mes-core.supervision",
  expiryOverride: "iam.mes-core.expiry-override",
  inventory: "iam.mes-core.inventory",
  materialRequests: "iam.mes-core.material-requests",
  qualityBook: "iam.mes-core.quality-book",
  qualitySignoff: "iam.mes-core.quality-signoff",
  intake: "iam.mes-core.intake",
  tracking: "iam.mes-core.tracking",
  identities: "iam.mes-core.identities",
  service: "iam.mes-core.service",
  procurement: "iam.mes-core.procurement",
  procurementApproval: "iam.mes-core.procurement-approval",
  dispatch: "iam.mes-core.dispatch",
  planning: "iam.mes-core.planning",
  // D8: drawing the factory layout (the layout role). Reading a published layout is open to anyone who may see the plant.
  layout: "iam.mes-core.layout",
});

// Factory structure. A node's rank says where it may sit: a child always has a higher rank than its parent (so the
// tree cannot loop), and only a SITE is a root. Departments inside a factory are NOT nodes: they are the organizations
// of the platform (the PDM department model); a node names the organization that owns it.
export const NODE_TYPES = Object.freeze({
  SITE: 0, // a factory / plant
  AREA: 1, // a building, hall or department area
  FLOOR: 2, // a floor or bay
  LINE: 3, // a production line
  CELL: 4, // a work centre / cell
});
export const ROOT_NODE_TYPE = "SITE";
export const NODE_STATUSES = ["ACTIVE", "INACTIVE"];

// What a resource is. OPERATOR resources may point at a platform user.
export const RESOURCE_TYPES = ["MACHINE", "TOOL", "FIXTURE", "GAUGE", "OPERATOR", "OTHER"];
export const RESOURCE_STATUSES = ["ACTIVE", "MAINTENANCE", "OUT_OF_SERVICE", "RETIRED"];

// Process plans. Released plans are immutable: a change is a new revision (copy of the latest) that is released in its turn,
// which supersedes the previous released revision.
export const PLAN_STATUSES = ["DRAFT", "RELEASED", "SUPERSEDED", "OBSOLETE"];
// An operation is performed at a work centre: a line or a cell of the factory.
export const WORK_CENTRE_NODE_TYPES = ["LINE", "CELL"];

// Work orders: what to make, how many, by when, from which frozen plan revision. DRAFT and RELEASED (handed to the floor) are
// managed here; IN_PROGRESS and COMPLETED belong to production execution (a later phase) and are reserved in the schema.
export const WORK_ORDER_STATUSES = ["DRAFT", "RELEASED", "IN_PROGRESS", "COMPLETED", "CANCELLED"];
export const WORK_ORDER_OPERATION_STATUSES = ["PENDING", "IN_PROGRESS", "COMPLETED", "SKIPPED"];
export const WORK_ORDER_PRIORITIES = { min: 1, max: 5, default: 3 }; // 1 is the most urgent

// Scheduling. A booking holds a resource for a half-open time interval [start, end); touching bookings do not conflict.
export const BOOKING_KINDS = ["JOB", "MAINTENANCE", "UNAVAILABLE"];
export const MANUAL_BOOKING_KINDS = ["MAINTENANCE", "UNAVAILABLE"]; // JOB bookings are made only by scheduling an operation
export const MAX_RANGE_DAYS = 62;

// Execution (docs/MES_EXECUTION_PROPOSAL.md): an operator doing an operation from Start to End. NORMAL executions make the
// operation's quantity; REWORK executions work on what was rejected. An execution still OPEN after the limit is flagged for review.
export const EXECUTION_KINDS = ["NORMAL", "REWORK"];
export const EXECUTION_STATUSES = ["OPEN", "ENDED"];
export const EXECUTION_OPEN_LIMIT_HOURS = 12; // MES_EXECUTION_OPEN_LIMIT_HOURS overrides

export const PAUSE_KINDS = ["SETUP", "WAITING_MATERIAL", "WAITING_MACHINE", "BREAK", "MAINTENANCE", "OTHER"];

export const MACHINE_STATES = ["RUN", "IDLE", "SETUP", "STOP", "FAULT"];

// Tracking (step E2). An item is tracked by NONE, by a SERIAL number per unit, or by LOT (a quantity under one number).
export const TRACKING_MODES = ["NONE", "SERIAL", "LOT"];
export const LOT_STATUSES = ["AVAILABLE", "QUARANTINED", "SCRAPPED", "CONSUMED"];
export const LOT_SOURCES = ["RECEIVED", "PRODUCED"];
export const SERIAL_STATUSES = ["IN_PROCESS", "FINISHED", "CONSUMED", "SCRAPPED"];
// Tokens a serial pattern may use; {seq} is required, it is what keeps the numbers unique.
export const SERIAL_PATTERN_TOKENS = ["item", "yy", "yyyy", "wo", "seq"];

export const OBJECT_TYPES = Object.freeze({
  node: "mes_factory_node",
  resource: "mes_resource",
  plan: "mes_process_plan",
  workOrder: "mes_work_order",
  execution: "mes_operation_execution",
  lot: "mes_lot",
  serial: "mes_serial",
  stockLocation: "mes_stock_location",
  materialRequest: "mes_material_request",
  qualityBook: "mes_quality_book",
  serviceRequest: "mes_service_request",
  vendor: "mes_vendor",
  sourcingEvent: "mes_sourcing_event",
  purchaseAgreement: "mes_purchase_agreement",
  dispatchList: "mes_dispatch_list",
  layout: "mes_factory_layout",
});

export const EVENT_CODES = Object.freeze({
  NODE_CREATED: "MesFactoryNodeCreated",
  NODE_UPDATED: "MesFactoryNodeUpdated",
  NODE_DELETED: "MesFactoryNodeDeleted",
  RESOURCE_CREATED: "MesResourceCreated",
  RESOURCE_UPDATED: "MesResourceUpdated",
  RESOURCE_STATUS_CHANGED: "MesResourceStatusChanged",
  RESOURCE_DELETED: "MesResourceDeleted",
  PLAN_CREATED: "MesProcessPlanCreated",
  PLAN_UPDATED: "MesProcessPlanUpdated",
  PLAN_RELEASED: "MesProcessPlanReleased",
  PLAN_REVISED: "MesProcessPlanRevised",
  PLAN_OBSOLETED: "MesProcessPlanObsoleted",
  PLAN_DELETED: "MesProcessPlanDeleted",
  OPERATION_CHANGED: "MesOperationChanged",
  WORK_ORDER_CREATED: "MesWorkOrderCreated",
  WORK_ORDER_UPDATED: "MesWorkOrderUpdated",
  WORK_ORDER_RELEASED: "MesWorkOrderReleased",
  WORK_ORDER_CANCELLED: "MesWorkOrderCancelled",
  WORK_ORDER_DELETED: "MesWorkOrderDeleted",
  CALENDAR_CHANGED: "MesCalendarChanged",
  RESOURCE_BOOKED: "MesResourceBooked",
  RESOURCE_BOOKING_REMOVED: "MesResourceBookingRemoved",
  OPERATION_SCHEDULED: "MesOperationScheduled",
  OPERATION_UNSCHEDULED: "MesOperationUnscheduled",
  SCHEDULE_RUN_APPLIED: "MesScheduleRunApplied",
  EXECUTION_STARTED: "MesExecutionStarted",
  EXECUTION_ENDED: "MesExecutionEnded",
  OPERATION_COMPLETED: "MesOperationCompleted",
  OPERATION_STARTED: "MesOperationStarted",
  OPERATION_DONE: "MesOperationDone",
  OPERATION_BLOCKED: "MesOperationBlocked",
  WORK_ORDER_STARTED: "MesWorkOrderStarted",
  WORK_ORDER_COMPLETED: "MesWorkOrderCompleted",
  TRACKING_CHANGED: "MesItemTrackingChanged",
  LOT_CREATED: "MesLotCreated",
  LOT_UPDATED: "MesLotUpdated",
  SERIAL_CREATED: "MesSerialCreated",
  MATERIAL_CONSUMED: "MesMaterialConsumed",
  STOCK_MOVED: "MesStockMoved",
  MATERIAL_REQUESTED: "MesMaterialRequested",
  MATERIAL_REQUEST_DECIDED: "MesMaterialRequestDecided",
  MATERIAL_ISSUED: "MesMaterialIssued",
  MATERIAL_RETURNED: "MesMaterialReturned",
  SERIAL_RENUMBERED: "MesSerialRenumbered",
  SERIAL_UPDATED: "MesSerialUpdated",
  LOT_SPLIT: "MesLotSplit",
  MEASUREMENT_RECORDED: "MesMeasurementRecorded",
  QUALITY_BOOK_CREATED: "MesQualityBookCreated",
  ACTIVITY_KIND_CHANGED: "MesActivityKindChanged",
  EXECUTION_SIGNED: "MesExecutionSigned",
  EXECUTION_AMENDED: "MesExecutionAmended",
  NON_CONFORMANCE_RAISED: "MesNonConformanceRaised",
  EXECUTION_PAUSED: "MesExecutionPaused",
  EXECUTION_RESUMED: "MesExecutionResumed",
  SERVICE_REQUEST_CREATED: "MesServiceRequestCreated",
  SERVICE_REQUEST_CHANGED: "MesServiceRequestChanged",
  SERVICE_ACTION_RECORDED: "MesServiceActionRecorded",
  VENDOR_CHANGED: "MesVendorChanged",
  SOURCING_CHANGED: "MesSourcingEventChanged",
  SOURCING_BID_RECEIVED: "MesSourcingBidReceived",
  AGREEMENT_CHANGED: "MesPurchaseAgreementChanged",
  DISPATCH_LIST_CHANGED: "MesDispatchListChanged",
  LAYOUT_SAVED: "MesFactoryLayoutSaved",
  LAYOUT_PUBLISHED: "MesFactoryLayoutPublished",
  LAYOUT_LIBRARY_CHANGED: "MesLayoutLibraryChanged",
});

// { code, description } each.
export const MES_CORE_EVENT_TYPES = [
  { code: EVENT_CODES.LAYOUT_SAVED, description: "A draft factory layout was saved (a new version)." },
  { code: EVENT_CODES.LAYOUT_PUBLISHED, description: "A factory layout was published: it is now the layout of its site for the living factory and the simulation." },
  { code: EVENT_CODES.LAYOUT_LIBRARY_CHANGED, description: "A customer's own part was added to, or retired from, its layout library." },
  { code: EVENT_CODES.NODE_CREATED, description: "A factory node (site, area, floor, line or cell) was created." },
  { code: EVENT_CODES.NODE_UPDATED, description: "A factory node was changed or moved." },
  { code: EVENT_CODES.NODE_DELETED, description: "A factory node was deleted." },
  { code: EVENT_CODES.RESOURCE_CREATED, description: "A resource (machine, tool, fixture, gauge, operator) was created." },
  { code: EVENT_CODES.RESOURCE_UPDATED, description: "A resource was changed." },
  { code: EVENT_CODES.RESOURCE_STATUS_CHANGED, description: "A resource changed status (for example into maintenance)." },
  { code: EVENT_CODES.RESOURCE_DELETED, description: "A resource was deleted." },
  { code: EVENT_CODES.PLAN_CREATED, description: "A process plan (draft revision) was created." },
  { code: EVENT_CODES.PLAN_UPDATED, description: "A draft process plan was changed." },
  { code: EVENT_CODES.PLAN_RELEASED, description: "A process plan revision was released." },
  { code: EVENT_CODES.PLAN_REVISED, description: "A new draft revision of a process plan was created." },
  { code: EVENT_CODES.PLAN_OBSOLETED, description: "A process plan revision was made obsolete." },
  { code: EVENT_CODES.PLAN_DELETED, description: "A draft process plan was deleted." },
  { code: EVENT_CODES.OPERATION_CHANGED, description: "An operation of a draft process plan was added, changed or removed (including its resources and materials)." },
  { code: EVENT_CODES.WORK_ORDER_CREATED, description: "A work order was created from a released process plan." },
  { code: EVENT_CODES.WORK_ORDER_UPDATED, description: "A work order was changed." },
  { code: EVENT_CODES.WORK_ORDER_RELEASED, description: "A work order was released to the floor." },
  { code: EVENT_CODES.WORK_ORDER_CANCELLED, description: "A work order was cancelled." },
  { code: EVENT_CODES.WORK_ORDER_DELETED, description: "A draft work order was deleted." },
  { code: EVENT_CODES.CALENDAR_CHANGED, description: "A shift or a closed date of a factory node's calendar was added, changed or removed." },
  { code: EVENT_CODES.RESOURCE_BOOKED, description: "A resource was booked (a job, maintenance or unavailability)." },
  { code: EVENT_CODES.RESOURCE_BOOKING_REMOVED, description: "A maintenance or unavailability booking was removed." },
  { code: EVENT_CODES.OPERATION_SCHEDULED, description: "A work order operation was scheduled or moved." },
  { code: EVENT_CODES.OPERATION_UNSCHEDULED, description: "A work order operation was unscheduled." },
  { code: EVENT_CODES.SCHEDULE_RUN_APPLIED, description: "A planner applied an automatic schedule run." },
  { code: EVENT_CODES.EXECUTION_STARTED, description: "An operator started an operation." },
  { code: EVENT_CODES.EXECUTION_ENDED, description: "An operator ended an operation execution, with the quantities made and rejected." },
  { code: EVENT_CODES.OPERATION_COMPLETED, description: "All the quantity of a work order operation is accounted for." },
  { code: EVENT_CODES.OPERATION_STARTED, description: "Shop floor progress (operation.started): an operator started an operation, told live to planning and supervision." },
  { code: EVENT_CODES.OPERATION_DONE, description: "Shop floor progress (operation.done): an operation is finished, told live to planning and supervision." },
  { code: EVENT_CODES.OPERATION_BLOCKED, description: "Shop floor progress (operation.blocked): a step could not be done and the operation is held." },
  { code: EVENT_CODES.WORK_ORDER_STARTED, description: "The first operation of a work order was started." },
  { code: EVENT_CODES.WORK_ORDER_COMPLETED, description: "Every operation of a work order is completed." },
  { code: EVENT_CODES.TRACKING_CHANGED, description: "The way an item is tracked (none, serial, lot) was set or changed." },
  { code: EVENT_CODES.LOT_CREATED, description: "A lot was received or produced." },
  { code: EVENT_CODES.LOT_UPDATED, description: "A lot was changed (status, expiry, notes)." },
  { code: EVENT_CODES.SERIAL_CREATED, description: "A serial number was created for a produced unit." },
  { code: EVENT_CODES.MATERIAL_CONSUMED, description: "An execution consumed a lot (by quantity) or a serial." },
  { code: EVENT_CODES.STOCK_MOVED, description: "Stock was received into a location or adjusted." },
  { code: EVENT_CODES.MATERIAL_REQUESTED, description: "Material was requested for a work order." },
  { code: EVENT_CODES.MATERIAL_REQUEST_DECIDED, description: "A material request was approved, rejected or cancelled." },
  { code: EVENT_CODES.MATERIAL_ISSUED, description: "Material was issued from stock to a work order." },
  { code: EVENT_CODES.MATERIAL_RETURNED, description: "Issued material was returned to stock." },
  { code: EVENT_CODES.SERIAL_UPDATED, description: "A serial number changed status (finished with its work order, or used in another execution)." },
  { code: EVENT_CODES.SERIAL_RENUMBERED, description: "A finished unit was given a new serial number; the old one is kept." },
  { code: EVENT_CODES.LOT_SPLIT, description: "Part of a lot was split off into a new lot." },
  { code: EVENT_CODES.MEASUREMENT_RECORDED, description: "A measurement was recorded against an operation characteristic." },
  { code: EVENT_CODES.QUALITY_BOOK_CREATED, description: "An inspection report (quality book) was issued." },
  { code: EVENT_CODES.ACTIVITY_KIND_CHANGED, description: "An activity kind was created or changed." },
  { code: EVENT_CODES.EXECUTION_SIGNED, description: "An execution was signed off (buyoff) by the operator or by quality." },
  { code: EVENT_CODES.EXECUTION_AMENDED, description: "An ended execution was amended by a supervisor, with a reason." },
  { code: EVENT_CODES.NON_CONFORMANCE_RAISED, description: "A non-conformance was raised from an execution." },
  { code: EVENT_CODES.EXECUTION_PAUSED, description: "An operator paused an execution (setup, waiting, break ...)." },
  { code: EVENT_CODES.SERVICE_REQUEST_CREATED, description: "A service request was logged for a unit in the field." },
  { code: EVENT_CODES.SERVICE_REQUEST_CHANGED, description: "A service request was planned, started, completed or cancelled." },
  { code: EVENT_CODES.SERVICE_ACTION_RECORDED, description: "A part was replaced, added or removed, or a repair or inspection was recorded on a unit in service." },
  { code: EVENT_CODES.VENDOR_CHANGED, description: "A vendor was added, qualified, suspended or disqualified." },
  { code: EVENT_CODES.SOURCING_CHANGED, description: "A sourcing event was created or moved on: RFP issued, bidding closed, recommended, approved, returned, awarded or cancelled." },
  { code: EVENT_CODES.SOURCING_BID_RECEIVED, description: "A bid was recorded for a sourcing event." },
  { code: EVENT_CODES.AGREEMENT_CHANGED, description: "A purchase agreement was created, handed to the ERP, executed or cancelled." },
  { code: EVENT_CODES.DISPATCH_LIST_CHANGED, description: "A dispatch list of finished goods was created, changed, marked ready, dispatched, delivered or cancelled." },
  { code: EVENT_CODES.EXECUTION_RESUMED, description: "An operator resumed a paused execution." },
];

// { code, name, description } each. The search type code is the record type code (access registry), so a hit follows the department
// rules of its record. Registered per customer at boot (search.js).
export const SEARCH_OBJECT_TYPES = [
  { code: "mes_factory_node", name: "Factory nodes", description: "Sites, areas, floors, lines and cells of the factory." },
  { code: "mes_resource", name: "MES resources", description: "Machines, tools, fixtures, gauges and operators." },
  { code: "mes_process_plan", name: "Process plans", description: "Process plan revisions and their status." },
  { code: "mes_work_order", name: "Work orders", description: "Work orders with number, reference, plan, priority and status." },
  { code: "mes_lot", name: "Lots", description: "Lots of material received or produced, with item, quantity, status and expiry." },
  { code: "mes_serial", name: "Serial numbers", description: "Serial numbers of produced units, with item, status and work order." },
  { code: "mes_service_request", name: "Service requests", description: "Requests for work on units in the field: number, unit, title, customer reference and status." },
  { code: "mes_vendor", name: "Vendors", description: "Vendors with qualification status." },
  { code: "mes_sourcing_event", name: "Sourcing events", description: "Scope of work, bidders, bids and recommendation for something to buy." },
  { code: "mes_purchase_agreement", name: "Purchase agreements", description: "Purchase agreements awarded from a sourcing event, with the ERP reference." },
  { code: "mes_dispatch_list", name: "Dispatch lists", description: "Finished goods leaving for a customer: number, customer, reference, carrier, tracking and status." },
  { code: "mes_operation_execution", name: "Operation executions", description: "What an operator did on an operation: work order, operation, operator, quantities." },
];
