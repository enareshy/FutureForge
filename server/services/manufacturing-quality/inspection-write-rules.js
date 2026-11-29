// Inspection creation and routine-update rules (INC-21, stage 3).
//
// PURE, like inspection-transitions.js: no database, no request object, no clock. The service layer
// (quality.js createInspection[Async], inspection-write.js updateInspectionAsync) loads what is needed, calls these
// functions and persists. Nothing here reads identity or time from the caller: every server-owned field is either
// dropped or, when it contradicts the stored record, refused.
//
// Creation business rules (initial status, count validation) are NOT repeated here: they come from the Stage 1
// planner `planInspectionCreation`. This module adds only what the planner does not know about: the shape of the
// organization reference, forged tenant/organization hints, and the removal of server-owned fields.
import { INSPECTION_REFUSAL, planInspectionCreation } from "./inspection-transitions.js";
import { QualityRefusal, REFUSAL } from "./transitions.js";

export const WRITE_REFUSAL = Object.freeze({
  ORGANIZATION_INVALID: "organization_invalid",
  FORGED_SCOPE: "forged_scope",
  PROTECTED_FIELD: "protected_field",
});

const refuse = (status, message, reason, details) => new QualityRefusal(status, message, reason, details);
const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const blank = (v) => v === undefined || v === null || v === "";
const COUNT_KEYS = ["sample_size", "passed_count", "failed_count"];

/** An organization reference as a positive safe integer; absent means the tenant root (null). Never guesses. */
export function parseOrganizationId(raw) {
  if (blank(raw)) return null;
  const n = typeof raw === "number" ? raw : typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  if (!Number.isSafeInteger(n) || n < 1) {
    throw refuse(400, "organization_id must be the id of an organization", WRITE_REFUSAL.ORGANIZATION_INVALID, { field: "organization_id" });
  }
  return n;
}

function requireBody(body, { allowEmpty = true } = {}) {
  if (allowEmpty && (body === undefined || body === null)) return {};
  if (!isPlainObject(body)) throw refuse(400, "The request body must be an object", INSPECTION_REFUSAL.INVALID_INPUT, { field: "body" });
  return body;
}

function assertTenantHint(body, tenantId) {
  for (const key of ["tenant_id", "tenantId"]) {
    if (!blank(body[key]) && Number(body[key]) !== Number(tenantId)) {
      throw refuse(400, "The tenant is taken from your session and cannot be set in the request", WRITE_REFUSAL.FORGED_SCOPE, { field: key });
    }
  }
}

/** The organization named by the request: `organization_id`, or its `organizationId` alias; a contradiction is refused. */
function requestedOrganization(body) {
  const main = parseOrganizationId(body.organization_id);
  const alias = parseOrganizationId(body.organizationId);
  if (main !== null && alias !== null && main !== alias) {
    throw refuse(400, "organization_id and organizationId disagree", WRITE_REFUSAL.FORGED_SCOPE, { field: "organizationId" });
  }
  return main ?? alias;
}

const CREATION_SERVER_FIELDS = ["status", "performed_by", "performed_at", "created_by", "updated_by", "version", "expected_version", "tenant_id", "tenantId", "organizationId"];

/**
 * Prepares the body of a new inspection. The result never carries status, inspector, completion time, audit identity
 * or version: the service stamps those. The organization is only syntactically valid here; the service checks that it
 * exists in the caller's tenant and that the caller may create there.
 * @returns {{body:object, organizationId:?number}}
 */
export function prepareInspectionCreation(raw, { tenantId } = {}) {
  const input = { ...requireBody(raw) };
  assertTenantHint(input, tenantId);
  const organizationId = requestedOrganization(input);
  for (const key of COUNT_KEYS) if (input[key] === "") delete input[key];
  planInspectionCreation({ input }); // initial status and count rules (Stage 1)
  for (const key of CREATION_SERVER_FIELDS) delete input[key];
  input.organization_id = organizationId;
  return { body: input, organizationId };
}

// ── Routine updates ──────────────────────────────────────────────────────────────────────────────

/** Columns a routine update may change, per status (approved design, section 6). Other statuses allow none. */
export const INSPECTION_EDITABLE = Object.freeze({
  PLANNED: Object.freeze([
    "inspection_type", "title", "requirement_text", "characteristic_ref",
    "product_object_id", "product_revision", "operation_object_id", "component_object_id",
    "quality_issue_id", "sample_size", "passed_count", "failed_count", "result_json", "metadata_json",
  ]),
  IN_PROGRESS: Object.freeze(["title", "requirement_text", "quality_issue_id", "sample_size", "passed_count", "failed_count", "result_json", "metadata_json"]),
});
export const EDITABLE_COLUMNS = INSPECTION_EDITABLE.PLANNED;

// Fields the client may echo back unchanged (a GET payload round trip) but may never change. value: how to find the
// stored value to compare with.
const PROTECTED = {
  id: "id", inspection_ref: "inspection_ref", code: "code", organization_id: "organization_id", organizationId: "organization_id",
  tenant_id: "tenant_id", tenantId: "tenant_id", performed_by: "performed_by", performed_at: "performed_at", created_by: "created_by", updated_by: "updated_by",
};
// Derived timestamps are always rewritten by the server; an echoed value is simply dropped.
const DERIVED = ["created_at", "updated_at"];

function sameValue(a, b) {
  if (blank(a) && blank(b)) return true;
  if (blank(a) || blank(b)) return false;
  if (String(a) === String(b)) return true;
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  return Number.isFinite(ta) && Number.isFinite(tb) && ta === tb;
}

function textField(body, key, max, { required = false } = {}) {
  if (!Object.hasOwn(body, key) || body[key] === undefined || body[key] === null) return;
  if (typeof body[key] !== "string") throw refuse(400, `${key} must be text`, INSPECTION_REFUSAL.INVALID_INPUT, { field: key });
  const text = body[key].trim();
  if (required && !text) throw refuse(400, `${key} cannot be empty`, INSPECTION_REFUSAL.INVALID_INPUT, { field: key });
  if (text.length > max) throw refuse(400, `${key} is longer than ${max} characters`, INSPECTION_REFUSAL.INVALID_INPUT, { field: key, max });
}

function objectField(body, key) {
  if (!Object.hasOwn(body, key) || body[key] === undefined) return;
  if (!isPlainObject(body[key])) throw refuse(400, `${key} must be an object`, INSPECTION_REFUSAL.INVALID_INPUT, { field: key });
}

/**
 * Validates a routine update request against the stored record and returns the cleaned body and expected version.
 * Order: record state, status/server-owned fields, version, field validation.
 * @returns {{version:number, body:object}} body without server-owned, derived or concurrency keys
 */
export function prepareInspectionUpdate({ row, body: raw } = {}) {
  const body = { ...requireBody(raw, { allowEmpty: false }) };
  if (!isPlainObject(row) || typeof row.status !== "string") {
    throw refuse(409, "This inspection has an unrecognised status", REFUSAL.INVALID_STATE, { current: null });
  }
  if (!Object.hasOwn(INSPECTION_EDITABLE, row.status)) {
    if (["PASSED", "FAILED", "WAIVED", "CANCELLED"].includes(row.status)) {
      throw refuse(409, `A ${row.status} inspection cannot be edited`, REFUSAL.IMMUTABLE, { status: row.status });
    }
    throw refuse(409, "This inspection has an unrecognised status", REFUSAL.INVALID_STATE, { current: row.status });
  }

  // Lifecycle: an ordinary update never moves the status.
  if (Object.hasOwn(body, "action") && !blank(body.action)) {
    throw refuse(409, "A status change is not an ordinary update", REFUSAL.INVALID_STATE, { current: row.status });
  }
  delete body.action;
  if (Object.hasOwn(body, "status") && !blank(body.status)) {
    const wanted = typeof body.status === "string" ? body.status.trim().toUpperCase() : null;
    if (wanted !== row.status) throw refuse(409, "The status cannot be changed by an ordinary update", REFUSAL.INVALID_STATE, { current: row.status });
  }
  delete body.status;

  // Server-owned identity: echoing the stored value is harmless, changing it is refused.
  const changed = [];
  for (const [key, column] of Object.entries(PROTECTED)) {
    if (!Object.hasOwn(body, key)) continue;
    if (!sameValue(body[key], row[column])) changed.push(key);
    delete body[key];
  }
  if (changed.length) throw refuse(400, "Server-controlled fields cannot be changed", WRITE_REFUSAL.PROTECTED_FIELD, { fields: changed });
  for (const key of DERIVED) delete body[key];

  const rawVersion = body.version ?? body.expected_version;
  const version = Number(rawVersion);
  if (blank(rawVersion) || !Number.isInteger(version) || version < 1) {
    throw refuse(400, "The current version is required to update an inspection", REFUSAL.VERSION_REQUIRED, { field: "version" });
  }
  delete body.version;
  delete body.expected_version;

  textField(body, "title", 300, { required: true });
  textField(body, "requirement_text", 4000);
  textField(body, "characteristic_ref", 120);
  textField(body, "product_revision", 60);
  objectField(body, "result");
  objectField(body, "metadata");

  if (COUNT_KEYS.some((k) => Object.hasOwn(body, k))) {
    const merged = {};
    for (const k of COUNT_KEYS) {
      const supplied = Object.hasOwn(body, k) ? body[k] : row[k];
      merged[k] = supplied === "" ? null : supplied;
    }
    planInspectionCreation({ input: merged }); // the same count rules as creation (Stage 1)
  }
  return { version, body };
}

const JSON_COLUMNS = new Set(["result_json", "metadata_json"]);
function normalizedJson(text) {
  try {
    return JSON.stringify(JSON.parse(text || "{}"));
  } catch {
    return String(text);
  }
}

/** The editable columns whose normalized value differs from the stored row. */
export function changedColumns(row, input) {
  return EDITABLE_COLUMNS.filter((col) => {
    if (!Object.hasOwn(input, col)) return false;
    return JSON_COLUMNS.has(col) ? normalizedJson(input[col]) !== normalizedJson(row[col]) : !sameValue(input[col], row[col]);
  });
}

/** Refuses (409) a change to a column the record's current status does not allow. */
export function assertChangesAllowed(row, changed) {
  const allowed = INSPECTION_EDITABLE[row.status] || [];
  const blocked = changed.filter((col) => !allowed.includes(col));
  if (blocked.length) {
    throw refuse(409, `${blocked.join(", ")} cannot be changed while the inspection is ${row.status}`, REFUSAL.IMMUTABLE, { status: row.status, fields: blocked });
  }
}
