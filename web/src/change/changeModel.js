import { localStamp } from "../ui/time.ts";
// Words, views and record kinds for the change screens (requests, orders, notices).

export const VIEWS = [
  { key: "requests", label: "Requests" },
  { key: "orders", label: "Orders" },
  { key: "notices", label: "Notices" },
  { key: "workflows", label: "Workflows" },
  { key: "settings", label: "Settings" },
];
export const LIST_VIEWS = ["requests", "orders", "notices"];

// What each kind is called, which address key opens one, and where its number and reference are.
export const KINDS = {
  request: { view: "requests", param: "ecr", noun: "change request", plural: "Change requests", short: "ECR", number: (e) => e.request_number, ref: (e) => e.request_ref },
  order: { view: "orders", param: "eco", noun: "change order", plural: "Change orders", short: "ECO", number: (e) => e.order_number, ref: (e) => e.order_ref },
  notice: { view: "notices", param: "ecn", noun: "change notice", plural: "Change notices", short: "ECN", number: (e) => e.notice_number, ref: (e) => e.notice_ref },
};
export const kindOfView = (view) => Object.keys(KINDS).find((k) => KINDS[k].view === view) || "request";

// Colour comes from the kind of the status (start, approved, ...), not from the names a customer chose.
const KIND_TONE = { start: "neutral", working: "info", decision: "attention", approved: "good", released: "good", done: "good", "closed-negative": "alert" };
export const toneOfKind = (kind) => KIND_TONE[kind] || "neutral";
const PRIORITY_TONE = { LOW: "neutral", NORMAL: "neutral", HIGH: "attention", URGENT: "alert" };
export const toneOfPriority = (p) => PRIORITY_TONE[p] || "neutral";

/** "NEW_REVISION" -> "New revision". */
export const words = (s) => (s ? String(s).charAt(0) + String(s).slice(1).toLowerCase().replace(/_/g, " ") : "");
const OBJECT_TYPE = { pdm_item: "Product data item", document: "Document", bom: "Bill of materials" };
export const objectType = (t) => OBJECT_TYPE[t] || words(t);
export const when = (v) => (v ? localStamp(v) : "");

export const OPEN_KINDS = ["start", "working", "decision"];
// Finished records: hidden from the "Open" list.
export const CLOSED_KINDS = ["done", "released", "closed-negative"];

export const EMPTY_REQUEST = { title: "", category: "OTHER", priority: "NORMAL", description: "", reason: "" };
export const EMPTY_ORDER = { title: "", description: "", effective_strategy: "DATE" };
export const EMPTY_NOTICE = { change_order_id: "", title: "", distribution: "" };
export const EMPTY_AFFECTED = { object_type: "pdm_item", object_id: "", object_label: "", disposition: "NEW_REVISION", notes: "" };

export const DEFAULT_VOCAB = {
  request_categories: ["DESIGN", "PROCESS", "DOCUMENTATION", "SUPPLIER", "QUALITY", "OTHER"],
  request_priorities: ["LOW", "NORMAL", "HIGH", "URGENT"],
  effective_strategies: ["DATE", "IMMEDIATE", "SERIAL"],
  affected_item_dispositions: ["NEW_REVISION", "OBSOLETE", "NO_CHANGE", "SUPERSEDED"],
};

/**
 * The record's path through its workflow, for the header: the statuses in order, those before the current one done.
 * A negative end (rejected, withdrawn) is shown only when the record is in it.
 */
export function pathOf(statuses, current) {
  if (!statuses?.length) return [];
  const shown = statuses.filter((s) => s.kind !== "closed-negative" || s.code === current);
  const at = shown.findIndex((s) => s.code === current);
  return shown.map((s, i) => ({ label: s.label || words(s.code), state: at < 0 ? "todo" : i < at ? "done" : i === at ? "current" : "todo" }));
}
