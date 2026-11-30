// Managing and explaining access: direct user grants, record shares and "why can this user do this?".
//
// Everything here is limited to the caller's tenant. Who may manage access is itself governed by the permission
// resources iam.access.grants / iam.access.shares / iam.access.explain, held by the customer's administrators, and a
// caller can only grant within the part of the organization tree their own access covers and never more than they
// hold themselves.
import { queryAllAsync, queryOneAsync, runAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { HttpError } from "../../validation.js";
import { writeAuditAsync } from "../audit.js";
import { decide, grantMatches, guardCreate, guardRecord, orgIndex, resolveScope, shareDecision, subjectContext } from "./engine.js";
import { listObjectTypes, objectTypeInfo } from "./registry.js";
import { scopeDecision, scopeFromMatches } from "./scope.js";

const ACTIONS = ["create", "read", "update", "delete", "execute"];
const SUBJECT_TYPES = ["user", "group", "role", "organization"];
const bool = (value) => (value === true || value === 1 || value === "1" || value === "true" ? 1 : 0);
const toId = (value, name) => {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, `${name} must be a positive integer`);
  return id;
};
const text = (value, max = 500) => String(value ?? "").trim().slice(0, max);
const timestamp = (value, name) => {
  if (value === undefined || value === null || value === "") return null;
  const parsed = new Date(String(value).replace(" ", "T") + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(value)) ? "" : "Z"));
  if (Number.isNaN(parsed.getTime())) throw new HttpError(400, `${name} is not a valid date`);
  return parsed.toISOString().slice(0, 19).replace("T", " ");
};

async function requireUser(db, tenantId, userId) {
  const user = await queryOneAsync(db, "SELECT id, username, display_name, organization_id, tenant_id, status FROM users WHERE id = ? AND tenant_id = ?", [userId, Number(tenantId)]);
  if (!user) throw new HttpError(404, "User not found in this tenant");
  return user;
}

async function requireOrganization(db, tenantId, organizationId) {
  if (!organizationId) return 0;
  const org = await queryOneAsync(db, "SELECT id FROM organizations WHERE id = ? AND tenant_id = ?", [organizationId, Number(tenantId)]);
  if (!org) throw new HttpError(404, "Organization not found in this tenant");
  return Number(organizationId);
}

async function resolvePermission(db, resourceCode, action) {
  if (!ACTIONS.includes(action)) throw new HttpError(400, `action must be one of ${ACTIONS.join(", ")}`);
  const permission = await queryOneAsync(
    db,
    `SELECT p.id, p.code FROM permissions p JOIN resources r ON r.id = p.resource_id WHERE r.code = ? AND p.action = ?`,
    [text(resourceCode, 200), action]
  );
  if (!permission) throw new HttpError(404, `Unknown permission ${resourceCode}:${action}`);
  return permission;
}

// ── Direct user grants ──────────────────────────────────────────────────────────────────────────────────────────

export async function listUserGrants(db, tenantId, { userId = null } = {}) {
  const params = [Number(tenantId)];
  let where = "g.tenant_id = ?";
  if (userId) {
    where += " AND g.user_id = ?";
    params.push(Number(userId));
  }
  const rows = await queryAllAsync(
    db,
    `SELECT g.id, g.user_id, u.username, g.organization_id, g.effect, g.valid_from, g.valid_to, g.reason, g.granted_by, g.created_at,
            p.code AS permission, p.action, r.code AS resource
       FROM access_user_grants g
       JOIN users u ON u.id = g.user_id
       JOIN permissions p ON p.id = g.permission_id
       JOIN resources r ON r.id = p.resource_id
      WHERE ${where} ORDER BY g.id DESC LIMIT 500`,
    params
  );
  return { items: rows, total: rows.length };
}

export async function createUserGrant(db, tenantId, actor, ip, body = {}) {
  const userId = toId(body.userId ?? body.user_id, "userId");
  const effect = body.effect === "deny" ? "deny" : body.effect === "allow" || body.effect === undefined ? "allow" : null;
  if (!effect) throw new HttpError(400, "effect must be allow or deny");
  const user = await requireUser(db, tenantId, userId);
  const permission = await resolvePermission(db, body.resource, body.action);
  const organizationId = await requireOrganization(db, tenantId, Number(body.organizationId ?? body.organization_id) || 0);

  // A caller may only grant inside the part of the tree their own access covers...
  await guardCreate(db, { tenantId, resource: "iam.access.grants", ownerOrg: organizationId });
  // ...and never something they could not do themselves.
  if (effect === "allow") {
    const own = await resolveScope(db, actor, tenantId, text(body.resource, 200), body.action);
    if (scopeDecision(own, organizationId) !== "allow") throw new HttpError(403, "You cannot grant a permission you do not hold in that scope", { reason: "escalation" });
  }
  const validFrom = timestamp(body.validFrom ?? body.valid_from, "validFrom");
  const validTo = timestamp(body.validTo ?? body.valid_to, "validTo");
  if (validFrom && validTo && validTo <= validFrom) throw new HttpError(400, "validTo must be after validFrom");

  const duplicate = await queryOneAsync(db, "SELECT id FROM access_user_grants WHERE user_id = ? AND permission_id = ? AND organization_id = ? AND effect = ?", [userId, permission.id, organizationId, effect]);
  if (duplicate) throw new HttpError(409, "That grant already exists", { id: duplicate.id });
  const result = await runAsync(
    db,
    `INSERT INTO access_user_grants (tenant_id, user_id, permission_id, organization_id, effect, valid_from, valid_to, reason, granted_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [Number(tenantId), userId, permission.id, organizationId, effect, validFrom, validTo, text(body.reason), actor.id]
  );
  await writeAuditAsync(db, { actor, action: "access.grant.create", resourceType: "access_user_grant", resourceId: result.lastInsertId, ip, details: { user: user.username, permission: permission.code, organizationId, effect, validFrom, validTo } });
  return { id: result.lastInsertId, user_id: userId, permission: permission.code, organization_id: organizationId, effect, valid_from: validFrom, valid_to: validTo };
}

export async function deleteUserGrant(db, tenantId, actor, ip, id) {
  const grant = await queryOneAsync(db, "SELECT id, user_id, permission_id, organization_id, effect FROM access_user_grants WHERE id = ? AND tenant_id = ?", [toId(id, "id"), Number(tenantId)]);
  if (!grant) throw new HttpError(404, "Grant not found");
  await guardCreate(db, { tenantId, resource: "iam.access.grants", ownerOrg: grant.organization_id });
  await runAsync(db, "DELETE FROM access_user_grants WHERE id = ?", [grant.id]);
  await writeAuditAsync(db, { actor, action: "access.grant.delete", resourceType: "access_user_grant", resourceId: grant.id, ip, details: { userId: grant.user_id, permissionId: grant.permission_id, organizationId: grant.organization_id, effect: grant.effect } });
  return { deleted: true, id: grant.id };
}

// ── Record shares ───────────────────────────────────────────────────────────────────────────────────────────────

async function requireRecord(db, tenantId, objectType, objectId) {
  const info = objectTypeInfo(objectType);
  if (!info) throw new HttpError(400, `Unknown object type ${objectType}`, { allowed: listObjectTypes().map((t) => t.type) });
  const row = await queryOneAsync(db, `SELECT * FROM ${info.table} WHERE ${info.idColumn} = ? AND ${info.tenantColumn} = ?`, [objectId, Number(tenantId)]);
  if (!row) throw new HttpError(404, "Record not found");
  return { info, row };
}

async function requireSubject(db, tenantId, type, id) {
  const lookups = {
    user: ["SELECT id FROM users WHERE id = ? AND tenant_id = ?", [id, Number(tenantId)]],
    group: ["SELECT id FROM groups WHERE id = ? AND tenant_id = ?", [id, Number(tenantId)]],
    role: ["SELECT id FROM roles WHERE id = ?", [id]],
    organization: ["SELECT id FROM organizations WHERE id = ? AND tenant_id = ?", [id, Number(tenantId)]],
  };
  const [sql, params] = lookups[type];
  if (!(await queryOneAsync(db, sql, params))) throw new HttpError(404, `${type} not found in this tenant`);
}

export async function listShares(db, tenantId, { objectType, objectId }) {
  const { info } = await requireRecord(db, tenantId, objectType, toId(objectId, "objectId"));
  const rows = await queryAllAsync(
    db,
    `SELECT s.id, s.object_type, s.object_id, s.subject_type, s.subject_id, s.include_descendants, s.effect, s.can_view, s.can_modify, s.can_delete,
            s.valid_from, s.valid_to, s.reason, s.granted_by, s.created_at,
            CASE s.subject_type
              WHEN 'user' THEN (SELECT username FROM users WHERE id = s.subject_id)
              WHEN 'group' THEN (SELECT name FROM groups WHERE id = s.subject_id)
              WHEN 'role' THEN (SELECT name FROM roles WHERE id = s.subject_id)
              ELSE (SELECT name FROM organizations WHERE id = s.subject_id) END AS subject_name
       FROM access_record_shares s WHERE s.tenant_id = ? AND s.object_type = ? AND s.object_id = ? ORDER BY s.id`,
    [Number(tenantId), info.type, Number(objectId)]
  );
  return { items: rows, total: rows.length };
}

export async function createShare(db, tenantId, actor, ip, body = {}) {
  const objectType = text(body.objectType ?? body.object_type, 64);
  const objectId = toId(body.objectId ?? body.object_id, "objectId");
  const { info, row } = await requireRecord(db, tenantId, objectType, objectId);
  // To share a record you must be able to change it.
  await guardRecord(db, { tenantId, resource: info.resource, action: "update", objectType, row });

  const subjectType = text(body.subjectType ?? body.subject_type, 20);
  if (!SUBJECT_TYPES.includes(subjectType)) throw new HttpError(400, `subjectType must be one of ${SUBJECT_TYPES.join(", ")}`);
  const subjectId = toId(body.subjectId ?? body.subject_id, "subjectId");
  await requireSubject(db, tenantId, subjectType, subjectId);

  const effect = body.effect === "deny" ? "deny" : "allow";
  const canView = bool(body.canView ?? body.can_view);
  const canModify = bool(body.canModify ?? body.can_modify);
  const canDelete = bool(body.canDelete ?? body.can_delete);
  if (!canView && !canModify && !canDelete) throw new HttpError(400, "Choose at least one of view, modify or delete");
  const includeDescendants = body.includeDescendants === undefined && body.include_descendants === undefined ? 1 : bool(body.includeDescendants ?? body.include_descendants);
  const validFrom = timestamp(body.validFrom ?? body.valid_from, "validFrom");
  const validTo = timestamp(body.validTo ?? body.valid_to, "validTo");
  if (validFrom && validTo && validTo <= validFrom) throw new HttpError(400, "validTo must be after validFrom");

  const duplicate = await queryOneAsync(
    db,
    "SELECT id FROM access_record_shares WHERE object_type = ? AND object_id = ? AND subject_type = ? AND subject_id = ? AND effect = ?",
    [objectType, objectId, subjectType, subjectId, effect]
  );
  if (duplicate) throw new HttpError(409, "That share already exists; revoke it first to change it", { id: duplicate.id });
  const result = await runAsync(
    db,
    `INSERT INTO access_record_shares (tenant_id, object_type, object_id, subject_type, subject_id, include_descendants, effect, can_view, can_modify, can_delete, valid_from, valid_to, reason, granted_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [Number(tenantId), objectType, objectId, subjectType, subjectId, includeDescendants, effect, canView, canModify, canDelete, validFrom, validTo, text(body.reason), actor.id]
  );
  await writeAuditAsync(db, { actor, action: "access.share.create", resourceType: objectType, resourceId: objectId, ip, details: { shareId: result.lastInsertId, subjectType, subjectId, effect, canView, canModify, canDelete, includeDescendants, validFrom, validTo } });
  return { id: result.lastInsertId, object_type: objectType, object_id: objectId, subject_type: subjectType, subject_id: subjectId, effect, can_view: canView, can_modify: canModify, can_delete: canDelete, include_descendants: includeDescendants, valid_from: validFrom, valid_to: validTo };
}

export async function deleteShare(db, tenantId, actor, ip, id) {
  const share = await queryOneAsync(db, "SELECT * FROM access_record_shares WHERE id = ? AND tenant_id = ?", [toId(id, "id"), Number(tenantId)]);
  if (!share) throw new HttpError(404, "Share not found");
  const { info, row } = await requireRecord(db, tenantId, share.object_type, share.object_id);
  await guardRecord(db, { tenantId, resource: info.resource, action: "update", objectType: share.object_type, row });
  await runAsync(db, "DELETE FROM access_record_shares WHERE id = ?", [share.id]);
  await writeAuditAsync(db, { actor, action: "access.share.delete", resourceType: share.object_type, resourceId: share.object_id, ip, details: { shareId: share.id, subjectType: share.subject_type, subjectId: share.subject_id, effect: share.effect } });
  return { deleted: true, id: share.id };
}

// ── Explain ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** Why can (or can't) this user perform `action` on `resource` (optionally on one record)? Built from the same data the decision uses. */
export async function explain(db, tenantId, { userId, resource, action, objectType = null, objectId = null }) {
  const user = await requireUser(db, tenantId, toId(userId, "userId"));
  if (!ACTIONS.includes(action)) throw new HttpError(400, `action must be one of ${ACTIONS.join(", ")}`);
  const index = await orgIndex(db, tenantId);
  const matches = await grantMatches(db, user, tenantId, text(resource, 200), action);
  const scope = scopeFromMatches(matches, index);

  let record = null;
  let decision = null;
  let shares = [];
  if (objectType && objectId) {
    const found = await requireRecord(db, tenantId, objectType, toId(objectId, "objectId"));
    const ownerOrg = found.row[found.info.orgColumn];
    const share = await shareDecision(db, user, tenantId, objectType, found.row[found.info.idColumn], action);
    decision = await decide(db, user, { tenantId, resource, action, objectType, objectId: found.row[found.info.idColumn], ownerOrg });
    const all = await listShares(db, tenantId, { objectType, objectId });
    const ctx = await subjectContext(db, user, tenantId);
    shares = all.items.filter(
      (s) =>
        (s.subject_type === "user" && Number(s.subject_id) === ctx.userId) ||
        (s.subject_type === "group" && ctx.groupIds.includes(Number(s.subject_id))) ||
        (s.subject_type === "role" && ctx.roleIds.includes(Number(s.subject_id))) ||
        (s.subject_type === "organization" && (Number(s.include_descendants) === 1 ? ctx.orgAndAncestorIds : ctx.orgIds).includes(Number(s.subject_id)))
    );
    record = { type: objectType, id: Number(objectId), owner_organization_id: ownerOrg ?? null, share_decision: share };
  }
  return {
    user: { id: user.id, username: user.username, display_name: user.display_name, organization_id: user.organization_id },
    resource,
    action,
    decision: decision ? { allowed: decision.allowed, via: decision.via } : null,
    record,
    scope: {
      allow_everywhere: scope.allowAll,
      deny_everywhere: scope.denyAll,
      allow_organizations: [...scope.allowOrgs].sort((a, b) => a - b),
      deny_organizations: [...scope.denyOrgs].sort((a, b) => a - b),
    },
    matches: matches.map((m) => ({ effect: m.effect, source: m.source, role: m.roleCode || null, permission: m.permission, grant_organization_id: m.grantOrg, assignment_organization_id: m.assignmentOrg })),
    shares,
    evaluated_at: nowIso(),
  };
}

export { listObjectTypes };
