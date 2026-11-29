// Presentation logic for the Manufacturing and Quality workspaces.
//
// Everything here is derived from what the existing APIs return. No metric is computed from
// anything that isn't in a response, and no relationship is assumed: a record links to another
// only when the response carries the id that joins them.
//
// Verified sources (server/services):
//   manufacturing-quality   issues, inspections, corrective actions, readiness, metrics
//                           issue.{product_object_id, operation_object_id}, inspection.quality_issue_id,
//                           corrective_action.quality_issue_id
//   requirement-manufacturing  coverage {requirements:{COVERED,PARTIAL,GAP,UNALLOCATED,requirements,coverage_pct},
//                              ctq:{...}} and gaps {summary:{total,by_rule,by_severity}}

// Statuses as defined by the quality module itself.
export const ACTIVE_ISSUE_STATUSES = ["OPEN", "INVESTIGATING", "CONTAINED"];
export const OPEN_ACTION_STATUSES = ["OPEN", "IN_PROGRESS"];
export const SEVERE = ["HIGH", "CRITICAL"];

/** Capabilities come from GET /api/workspace (server-decided from permissions and edition). */
export function canQuality(caps) {
  return Boolean(caps && (caps.mfq || caps.mfq_metrics || caps.mfq_issues || caps.mfq_inspections || caps.mfq_actions));
}
export function canManufacturing(caps) {
  return Boolean(caps && caps.requirement_manufacturing);
}

export function titleCase(code) {
  return String(code || "")
    .toLowerCase()
    .replace(/_/g, " ")
    .replace(/^\w/, (c) => c.toUpperCase());
}

/** In-app link to a business object, or null when the record has no such reference. */
export function objectPath(id) {
  return id === null || id === undefined || id === "" ? null : `/objects/${encodeURIComponent(id)}`;
}

export const sum = (obj, keys) => keys.reduce((n, k) => n + (Number(obj?.[k]) || 0), 0);

/** Active issues from the metrics response, or null when the metrics didn't include statuses. */
export function activeIssueCount(metrics) {
  if (!metrics?.issues_by_status) return null;
  return sum(metrics.issues_by_status, ACTIVE_ISSUE_STATUSES);
}

export function isOverdue(action, now = Date.now()) {
  if (!action || !OPEN_ACTION_STATUSES.includes(action.status) || !action.due_at) return false;
  const due = new Date(String(action.due_at).replace(" ", "T")).getTime();
  return Number.isFinite(due) && due < now;
}

/** Records that deserve a look, taken straight from the lists (no scoring). */
export function qualityAttention({ issues, actions, now = Date.now() }) {
  return {
    severeIssues: (issues || []).filter((i) => ACTIVE_ISSUE_STATUSES.includes(i.status) && SEVERE.includes(i.severity)),
    overdueActions: (actions || []).filter((a) => isOverdue(a, now)),
  };
}

/** id -> issue, so an inspection or action can name the issue it belongs to. */
export function issueIndex(issues) {
  return new Map((issues || []).map((i) => [i.id, i]));
}

/** Active quality issues that name a manufacturing operation - the genuine Manufacturing link. */
export function manufacturingIssues(issues) {
  return (issues || []).filter((i) => ACTIVE_ISSUE_STATUSES.includes(i.status) && i.operation_object_id != null);
}

/** Count lists fetched with a page limit honestly: "showing the first N" when there may be more. */
export function truncated(list, total) {
  return Number.isFinite(total) && total > (list || []).length;
}
