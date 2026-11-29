// Record-level authorization for inspection writes (INC-21, stage 3).
//
// The organization checked is always the one PERSISTED on the record (update) or the one validated against the
// caller's tenant (create) - never an organization, organizationId or tenant_id taken from the request. The checks use
// the ordinary permission evaluator (`qualityPermissions`, ancestor-based, explicit deny wins). Platform and IAM
// administrators receive no bypass: they pass only through the grants they hold.
import { writeAudit, writeAuditAsync } from "../audit.js";
import { HttpError } from "../../validation.js";
import { MANUFACTURING_QUALITY_RESOURCES as RES } from "./constants.js";
import { qualityPermissions } from "./governance.js";
import { allowedInspectionTransitions } from "./inspection-transitions.js";
import { GOVERNED, QualityRefusal, REFUSAL } from "./transitions.js";

const forbidden = () => new QualityRefusal(403, "You are not allowed to do that", REFUSAL.PERMISSION);

function requireActor(actor) {
  if (!actor?.id) throw new HttpError(401, "Authentication required");
}

/** True when the permission is allowed at this organization (0 = tenant root). Fails closed. */
export async function inspectionAllowedAsync(db, actor, permission, organizationId) {
  if (!actor?.id) return false;
  try {
    return (await qualityPermissions.async(db, actor.id, RES.inspections, permission, { organizationId: organizationId || 0 })).allowed === true;
  } catch {
    return false;
  }
}

function inspectionAllowed(db, actor, permission, organizationId) {
  if (!actor?.id) return false;
  try {
    return qualityPermissions.sync(db, actor.id, RES.inspections, permission, { organizationId: organizationId || 0 }).allowed === true;
  } catch {
    return false;
  }
}

/** Creation needs `create` at the (already validated) target organization. */
export function authorizeCreateInspection(db, organizationId, actor) {
  requireActor(actor);
  if (!inspectionAllowed(db, actor, "create", organizationId)) throw forbidden();
}

export async function authorizeCreateInspectionAsync(db, organizationId, actor) {
  requireActor(actor);
  if (!(await inspectionAllowedAsync(db, actor, "create", organizationId))) throw forbidden();
}

const denialEntry = (actor, row, action, reason, ip) => ({
  actor,
  action: "manufacturing-quality.inspection.transition.denied",
  resourceType: "quality_inspection",
  resourceId: row.inspection_ref,
  details: { action, reason, from: row.status },
  ip,
});

export function auditInspectionDenial(db, actor, row, action, reason, ip) {
  writeAudit(db, denialEntry(actor, row, action, reason, ip));
}

export async function auditInspectionDenialAsync(db, actor, row, action, reason, ip) {
  await writeAuditAsync(db, denialEntry(actor, row, action, reason, ip));
}

/**
 * Adds `allowed_transitions` to public inspections: what the caller could attempt on each one, from the existing Stage 1
 * planner and the existing permission check, evaluated at the inspection's PERSISTED organization (0 = tenant root).
 * Nothing about the request, the role names or the frontend is consulted. The caller must already have been allowed to
 * read each item. `update` and `execute` are checked once per distinct organization in the call, however many items
 * share it. Guidance only: the transition service still checks every action itself.
 */
export async function decorateInspectionsAsync(db, actor, items) {
  const byOrganization = new Map();
  const permissionsAt = async (organizationId) => {
    const key = organizationId ?? 0;
    if (!byOrganization.has(key)) {
      byOrganization.set(key, {
        canUpdate: await inspectionAllowedAsync(db, actor, "update", key),
        canExecute: await inspectionAllowedAsync(db, actor, GOVERNED, key),
      });
    }
    return byOrganization.get(key);
  };
  const out = [];
  for (const item of items) {
    out.push(item ? { ...item, allowed_transitions: allowedInspectionTransitions(item, await permissionsAt(item.organization_id)) } : item);
  }
  return out;
}

export { forbidden as inspectionForbidden };
