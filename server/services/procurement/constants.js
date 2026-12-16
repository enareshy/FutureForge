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
  orders: "iam.procurement.orders",
  orderApproval: "iam.procurement.order-approval",
  inspection: "iam.procurement.inspection",
  returns: "iam.procurement.returns",
  invoices: "iam.procurement.invoices",
  invoiceSite: "iam.procurement.invoice-site",
  analytics: "iam.procurement.analytics",
  vendorPortal: "iam.procurement.vendor-portal",
});

// Record tables the module owns (usage metering counts them). The first four are the FR-036 tables, extended in place.
export const PROCUREMENT_RECORD_TABLES = ["mes_vendors", "mes_sourcing_events", "mes_purchase_agreements", "mes_purchase_receipts", "proc_vendor_documents", "proc_vendor_items", "proc_requisitions", "proc_orders", "proc_returns", "proc_invoices"];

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
  { code: "ProcOrderChanged", description: "A purchase order was created, sent, revised, cancelled or reminded (the ERP or an EDI adapter acts on it)" },
  { code: "ProcOrderApproved", description: "A purchase order was approved (all approval stages passed)" },
  { code: "ProcOrderAcknowledged", description: "The vendor acknowledged a purchase order and confirmed dates" },
  { code: "ProcOrderReceived", description: "Goods were received against a purchase order line" },
  { code: "ProcStockReceived", description: "Received goods are on the shelf: accepted into stock, so planning, stores and the shop floor can use them (stock.received)" },
  { code: "ProcOrderStepTaken", description: "A step of the customer's purchase order workflow was taken" },
  { code: "ProcOrderImported", description: "A purchase order issued by the ERP was imported or updated" },
  { code: "ProcInvoiceRouted", description: "A vendor invoice was captured and routed to finance and to the receiving plant" },
  { code: "ProcInvoiceChanged", description: "An invoice was held, released, disputed, resolved, confirmed by the plant, matched or cancelled" },
  { code: "ProcInvoiceHandedOff", description: "An invoice was handed to the finance system with its order and receipts" },
  { code: "ProcInvoicePaid", description: "The finance system reported an invoice paid" },
  { code: "ProcReceiptInspected", description: "Goods received against a purchase order were inspected (accepted, accepted with a deviation or rejected)" },
  { code: "ProcReturnChanged", description: "A return of goods to a vendor was made, shipped, closed or cancelled" },
  { code: "ProcOutsideSent", description: "Material was sent to a vendor for an operation of a work order" },
  { code: "ProcPortalRequest", description: "A vendor asked, through the supplier portal, for a change to its profile or documents" },
  { code: "ProcPortalInvited", description: "A vendor user was invited to the supplier portal (the invitation link is given to the buyer, not mailed by the platform)" },
  { code: "ProcOutsideReturned", description: "Processed parts came back from a vendor for an operation of a work order" },
];

export const REQUISITION_OBJECT = "proc_requisition";
export const ORDER_OBJECT = "proc_order";
export const INVOICE_OBJECT = "proc_invoice";

// { code, name, description } each. Also register the search type in access-control/registry.js for protected records.
export const SEARCH_OBJECT_TYPES = [];
