// Inspection read path (INC-21, stage 2): retrieval by reference, organization-scoped listing and status history.
//
// Authorization is decided from the PERSISTED record, never from an organization named in the request:
//  - one record: `read` is checked at the inspection's own organization_id (a record with no organization is checked
//    at the tenant root, organization 0). A record that does not exist, belongs to another tenant, or sits in an
//    organization the caller cannot read answers the same 404, so existence is not disclosed.
//  - the list: the organizations the caller may read are worked out with the ordinary permission check (the same
//    ancestor-based, deny-wins evaluation every other guard uses), once per DISTINCT organization present in the
//    tenant's inspections, and the result is applied inside the SQL query, so rows, `total` and pagination all
//    describe the authorized set. No client-provided organization is used as evidence.
// Platform and IAM administrators get no bypass: they pass only through the grants they hold.
import { queryAllAsync, queryOneAsync } from "../../db-async.js";
import { HttpError } from "../../validation.js";
import { paginate } from "../data-lifecycle/validation.js";
import { effectiveAccessAsync } from "../access.js";
import { writeAuditAsync } from "../audit.js";
import { MANUFACTURING_QUALITY_RESOURCES as RES, DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE, SOURCE_MODULE } from "./constants.js";
import { inspectionNotFound } from "./errors.js";
import { decorateInspectionsAsync } from "./inspection-authz.js";
import { qualityPermissions } from "./governance.js";
import { getInspectionRowAsync, listInspectionsAsync, publicInspection } from "./quality.js";

const MAX_REF_LENGTH = 200;

/** True when the caller holds `read` on inspections at this organization (0 = tenant root). Fails closed. */
async function canReadAt(db, actor, organizationId) {
  if (!actor?.id) return false;
  try {
    return (await qualityPermissions.async(db, actor.id, RES.inspections, "read", { organizationId: organizationId || 0 })).allowed === true;
  } catch {
    return false;
  }
}

/**
 * The organizations in which the caller may read inspections.
 * Candidates are: the tenant root (0, which also covers records without an organization), every distinct organization
 * that holds an inspection of this tenant, and every organization where the caller has a role assignment (so a
 * plant-scoped user with no inspections yet is still recognised as having access). Each candidate is judged by the
 * ordinary permission check.
 * @returns {{ids:number[], includeUnassigned:boolean, any:boolean}}
 */
export async function readableInspectionScopeAsync(db, tenantId, actor) {
  const candidates = new Set([0]);
  const present = await queryAllAsync(db, "SELECT DISTINCT organization_id FROM quality_inspections WHERE tenant_id = ? AND organization_id IS NOT NULL", [Number(tenantId)]);
  for (const r of present) candidates.add(Number(r.organization_id));
  try {
    const access = await effectiveAccessAsync(db, actor.id);
    for (const role of access.roles || []) if (Number.isInteger(Number(role.organizationId))) candidates.add(Number(role.organizationId));
  } catch {
    /* without the assignment list only the record-derived candidates are probed; access is never widened */
  }
  const ids = [];
  let includeUnassigned = false;
  for (const org of candidates) {
    if (!(await canReadAt(db, actor, org))) continue;
    if (org === 0) includeUnassigned = true;
    else ids.push(org);
  }
  return { ids, includeUnassigned, any: includeUnassigned || ids.length > 0 };
}

async function denyAll(db, actor, ip) {
  try {
    await writeAuditAsync(db, { actor, action: "authz.deny", resourceType: "authorization", resourceId: RES.inspections, details: { permission: "read", reason: "unmatched" }, ip });
  } catch {
    /* auditing the refusal must not change the answer */
  }
  return new HttpError(403, "Forbidden", { reason: "unmatched", resource: RES.inspections, action: "read" });
}

/** Lists the inspections the caller may read, with filters, pagination and `total` restricted to that set. */
export async function listReadableInspectionsAsync(db, tenantId, actor, filters = {}, ip = null) {
  if (!actor?.id) throw new HttpError(401, "Authentication required");
  const scope = await readableInspectionScopeAsync(db, tenantId, actor);
  if (!scope.any) throw await denyAll(db, actor, ip);
  const page = await listInspectionsAsync(db, { ...filters, tenantId, organizationScope: scope });
  return { ...page, items: await decorateInspectionsAsync(db, actor, page.items) };
}

const validRef = (ref) => (typeof ref === "string" || typeof ref === "number") && String(ref).trim() !== "" && String(ref).length <= MAX_REF_LENGTH;

/**
 * Resolves an inspection the caller may read, or throws the same 404 for a missing, other-tenant or unreadable one.
 * @returns the persisted row
 */
export async function requireReadableInspectionAsync(db, tenantId, actor, ref) {
  if (!actor?.id) throw new HttpError(401, "Authentication required");
  if (!validRef(ref)) throw inspectionNotFound(String(ref ?? "").slice(0, 50));
  const row = await getInspectionRowAsync(db, tenantId, String(ref).trim());
  if (!row || Number(row.tenant_id) !== Number(tenantId) || !(await canReadAt(db, actor, row.organization_id))) {
    throw inspectionNotFound(String(ref).slice(0, 50));
  }
  return row;
}

export async function getReadableInspectionAsync(db, tenantId, actor, ref) {
  const record = publicInspection(await requireReadableInspectionAsync(db, tenantId, actor, ref));
  return (await decorateInspectionsAsync(db, actor, [record]))[0];
}

function parseDetail(text) {
  try {
    const v = JSON.parse(text || "{}");
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

export function publicInspectionHistory(row) {
  return {
    id: row.id,
    entity_type: row.entity_type,
    entity_id: row.entity_id,
    inspection_ref: row.entity_ref,
    action: row.action,
    from_status: row.from_status,
    to_status: row.to_status,
    reason: row.reason || "",
    detail: parseDetail(row.detail_json),
    version_before: row.version_before,
    version_after: row.version_after,
    actor_user_id: row.actor_user_id ?? null,
    actor_username: row.actor_username || "",
    created_at: row.created_at,
  };
}

/** The status history of one readable inspection, oldest first. Read-only: nothing here writes. */
export async function listInspectionHistoryAsync(db, tenantId, actor, ref, opts = {}) {
  const row = await requireReadableInspectionAsync(db, tenantId, actor, ref);
  const { limit, offset, page } = paginate({ page: opts.page, pageSize: opts.pageSize }, { defaultPageSize: DEFAULT_PAGE_SIZE, maxPageSize: MAX_PAGE_SIZE });
  const where = "WHERE tenant_id = ? AND entity_type = 'quality_inspection' AND entity_id = ?";
  const params = [Number(tenantId), Number(row.id)];
  const total = Number((await queryOneAsync(db, `SELECT COUNT(*) AS c FROM quality_status_history ${where}`, params))?.c || 0);
  const rows = await queryAllAsync(db, `SELECT * FROM quality_status_history ${where} ORDER BY id ASC LIMIT ? OFFSET ?`, [...params, limit, offset]);
  return { inspection_ref: row.inspection_ref, items: rows.map(publicInspectionHistory), total, page, page_size: limit, source_module: SOURCE_MODULE };
}
