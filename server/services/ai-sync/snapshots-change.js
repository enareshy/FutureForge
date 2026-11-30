// Snapshots for change management and quality issues (allowlisted fields only; references resolved
// on the enterprise side, see resolve.js). Shared by the live handler and the backfill.
import { queryOne } from "../../db.js";
import { getRequestRow } from "../change/requests.js";
import { getOrderRow } from "../change/orders.js";
import { getActionRow, getInspectionRow, getIssueRow } from "../manufacturing-quality/quality.js";
import { resolveAffectedTarget, resolveItemRef } from "./resolve.js";

const REQUEST_EVENTS = new Set(["ChangeRequestCreated", "ChangeRequestSubmitted", "ChangeRequestScreened", "ChangeRequestPromoted"]);
const ORDER_EVENTS = new Set([
  "ChangeOrderCreated", "ChangeOrderSubmitted", "ChangeOrderApproved", "ChangeOrderRejected",
  "ChangeOrderReturned", "ChangeOrderReleased", "ChangeOrderCancelled",
]);
const AFFECTED_EVENTS = new Set(["ChangeAffectedItemAdded", "ChangeAffectedItemRemoved"]);
const ISSUE_EVENTS = new Set(["QualityIssueCreated", "QualityIssueStatusChanged"]);
const ACTION_EVENTS = new Set(["CorrectiveActionChanged"]);
const INSPECTION_EVENTS = new Set(["QualityInspectionRecorded", "QualityInspectionStatusChanged"]);

const MAX_EVIDENCE = 50; // evidence is attachments metadata; the AI side keeps a bounded list

export function changeRequestSnapshot(row) {
  return {
    id: row.id,
    organization_id: row.organization_id ?? null,
    request_ref: row.request_ref || "",
    request_number: row.request_number,
    title: row.title || "",
    description: row.description || "",
    category: row.category,
    priority: row.priority,
    status: row.status,
    reason: row.reason || "",
    version: row.version,
    updated_at: row.updated_at,
  };
}

export function changeOrderSnapshot(row, request = null) {
  return {
    id: row.id,
    organization_id: row.organization_id ?? null,
    order_ref: row.order_ref || "",
    order_number: row.order_number,
    title: row.title || "",
    description: row.description || "",
    status: row.status,
    request_number: request?.request_number ?? null,
    effective_strategy: row.effective_strategy,
    released_at: row.released_at ?? null,
    version: row.version,
    updated_at: row.updated_at,
  };
}

export function affectedItemSnapshot(order, affected, target, { removed = false } = {}) {
  return {
    removed,
    order_number: order.order_number,
    order_ref: order.order_ref || "",
    order_status: order.status,
    object_type: affected.object_type,
    object_id: affected.object_id,
    object_label: affected.object_label || "",
    disposition: affected.disposition || "",
    target, // {kind: "item"|"bom", ...} or null when the object is not a PDM item / BOM
  };
}

export function qualityIssueSnapshot(row, { product, component }) {
  return {
    id: row.id,
    organization_id: row.organization_id ?? null,
    issue_ref: row.issue_ref || "",
    code: row.code,
    title: row.title || "",
    description: row.description || "",
    issue_type: row.issue_type,
    severity: row.severity,
    status: row.status,
    disposition: row.disposition || "",
    detected_at: row.detected_at ?? null,
    source_ref: row.source_ref || "",
    product_item: product,
    component_item: component,
    version: row.version,
    updated_at: row.updated_at,
  };
}

function parseJson(text, fallback) {
  try {
    const value = JSON.parse(text);
    return value ?? fallback;
  } catch {
    return fallback;
  }
}

export function correctiveActionSnapshot(row, { issueCode, owner }) {
  const evidence = parseJson(row.evidence_json, []);
  return {
    id: row.id,
    organization_id: row.organization_id ?? null,
    action_ref: row.action_ref || "",
    code: row.code,
    title: row.title || "",
    description: row.description || "",
    action_type: row.action_type,
    status: row.status,
    effectiveness: row.effectiveness || "",
    due_at: row.due_at ?? null,
    owner: owner ?? null, // username, resolved here: the AI side holds no enterprise user ids
    issue_code: issueCode ?? null,
    evidence: Array.isArray(evidence) ? evidence.slice(0, MAX_EVIDENCE) : [],
    version: row.version,
    updated_at: row.updated_at,
  };
}

export function inspectionSnapshot(row, { product, component, issueCode, performer }) {
  const result = parseJson(row.result_json, {});
  return {
    id: row.id,
    inspection_ref: row.inspection_ref || "",
    code: row.code,
    title: row.title || "",
    requirement_text: row.requirement_text || "",
    inspection_type: row.inspection_type,
    status: row.status,
    characteristic: row.characteristic_ref || "",
    sample_size: row.sample_size ?? null,
    passed_count: row.passed_count ?? null,
    failed_count: row.failed_count ?? null,
    performed_at: row.performed_at ?? null,
    performed_by: performer ?? null,
    result: result && typeof result === "object" && !Array.isArray(result) ? result : {},
    product_item: product,
    component_item: component,
    issue_code: issueCode ?? null,
    version: row.version,
    updated_at: row.updated_at,
  };
}

function usernameOf(db, userId) {
  return userId == null ? null : queryOne(db, "SELECT username FROM users WHERE id = ?", [userId])?.username ?? null;
}

function issueCodeOf(db, tenantId, issueId) {
  return issueId == null ? null : queryOne(db, "SELECT code FROM quality_issues WHERE id = ? AND tenant_id = ?", [issueId, Number(tenantId)])?.code ?? null;
}

export function actionSnapshotOf(db, tenantId, row) {
  return correctiveActionSnapshot(row, { issueCode: issueCodeOf(db, tenantId, row.quality_issue_id), owner: usernameOf(db, row.owner_user_id) });
}

export function inspectionSnapshotOf(db, tenantId, row) {
  return inspectionSnapshot(row, {
    product: row.product_object_id == null ? null : resolveItemRef(db, tenantId, row.product_object_id),
    component: row.component_object_id == null ? null : resolveItemRef(db, tenantId, row.component_object_id),
    issueCode: issueCodeOf(db, tenantId, row.quality_issue_id),
    performer: usernameOf(db, row.performed_by),
  });
}

function requestOf(db, tenantId, order) {
  return order.change_request_id == null ? null : queryOne(db, "SELECT request_number FROM change_requests WHERE id = ? AND tenant_id = ?", [order.change_request_id, Number(tenantId)]);
}

function issueSnapshotOf(db, tenantId, row) {
  return qualityIssueSnapshot(row, {
    product: row.product_object_id == null ? null : resolveItemRef(db, tenantId, row.product_object_id),
    component: row.component_object_id == null ? null : resolveItemRef(db, tenantId, row.component_object_id),
  });
}

export function changeQualitySnapshotFor(db, event, payload = {}) {
  const type = event.event_type_code;
  const tenantId = event.tenant_id;
  if (REQUEST_EVENTS.has(type)) {
    const row = getRequestRow(db, tenantId, event.source_object_id);
    return row ? changeRequestSnapshot(row) : null;
  }
  if (ORDER_EVENTS.has(type)) {
    const row = getOrderRow(db, tenantId, event.source_object_id);
    return row ? changeOrderSnapshot(row, requestOf(db, tenantId, row)) : null;
  }
  if (AFFECTED_EVENTS.has(type)) {
    // The event is on the order; the affected object is named in the payload (and may already be gone).
    const order = getOrderRow(db, tenantId, event.source_object_id);
    if (!order || payload.object_id == null) return null;
    const removed = type === "ChangeAffectedItemRemoved";
    const stored = removed
      ? null
      : queryOne(db, "SELECT object_type, object_id, object_label, disposition FROM change_affected_items WHERE change_order_id = ? AND object_type = ? AND object_id = ?", [order.id, payload.object_type, payload.object_id]);
    const affected = stored || { object_type: payload.object_type, object_id: payload.object_id };
    return affectedItemSnapshot(order, affected, resolveAffectedTarget(db, tenantId, affected.object_type, affected.object_id), { removed });
  }
  if (ISSUE_EVENTS.has(type)) {
    const row = getIssueRow(db, tenantId, event.source_object_id);
    return row ? issueSnapshotOf(db, tenantId, row) : null;
  }
  if (ACTION_EVENTS.has(type)) {
    const row = getActionRow(db, tenantId, event.source_object_id);
    return row ? actionSnapshotOf(db, tenantId, row) : null;
  }
  if (INSPECTION_EVENTS.has(type)) {
    const row = getInspectionRow(db, tenantId, event.source_object_id);
    return row ? inspectionSnapshotOf(db, tenantId, row) : null;
  }
  return null;
}

export { issueSnapshotOf as qualityIssueSnapshotOf };
