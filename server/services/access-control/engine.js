// Record-level access decisions.
//
// One rule, used for a single record, for a list query and for a batch of already-loaded rows, so the three can never
// disagree:
//
//   1. Tenant wall: callers always filter by tenant; nothing here crosses it.
//   2. Deny wins: an explicit deny from a role, a group, a direct user grant or a record share is final.
//   3. Otherwise a record is reachable when the user's scope covers its owning organization (role / group / user
//      grants, limited by where they were granted and where the role is held, reaching down the tree), or when a
//      record share gives the user, one of their groups or roles, or their organization that level of access.
//   4. Everything else is denied.
//
// The actor comes from the request context, so a route cannot forget the check: inside a request it is enforced,
// outside one (jobs, CLI, seeders, tests calling services directly) it is a system context and is not.
import { queryAllAsync, queryOneAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { memoizeAsync, getRequestValue } from "../../request-context.js";
import { HttpError } from "../../validation.js";
import { effectiveAccessAsync } from "../access.js";
import { ancestorResourcesAsync, findResourceAsync } from "../catalog.js";
import { groupsForUserAsync } from "../groups.js";
import { listObjectTypes, objectTypeInfo, searchTypeInfo } from "./registry.js";
import { buildOrgIndex, decideRecord, scopeDecision, scopeFromMatches, scopeIsEmpty, shareLevelFor } from "./scope.js";

export const currentActor = () => getRequestValue("actor") || null;

const placeholders = (values) => values.map(() => "?").join(",");
const inList = (column, values) => (values.length ? { sql: `${column} IN (${placeholders(values)})`, params: [...values] } : { sql: "1 = 0", params: [] });

export function orgIndex(db, tenantId) {
  return memoizeAsync(`acl:orgs:${tenantId}`, async () =>
    buildOrgIndex(await queryAllAsync(db, "SELECT id, parent_id FROM organizations WHERE tenant_id = ?", [Number(tenantId)]))
  );
}

/** Who the user "is" for sharing purposes: themselves, their groups, their roles and their organizations. */
export function subjectContext(db, actor, tenantId) {
  return memoizeAsync(`acl:subject:${actor.id}`, async () => {
    const [groups, access, members, index] = await Promise.all([
      groupsForUserAsync(db, actor.id),
      effectiveAccessAsync(db, actor.id),
      queryAllAsync(db, "SELECT organization_id FROM organization_members WHERE user_id = ?", [actor.id]),
      orgIndex(db, tenantId),
    ]);
    const orgs = new Set();
    if (actor.organization_id) orgs.add(Number(actor.organization_id));
    for (const member of members) orgs.add(Number(member.organization_id));
    for (const role of access.roles) if (role.organizationId) orgs.add(Number(role.organizationId));
    const ancestors = new Set();
    for (const org of orgs) for (const id of index.ancestorsAndSelf(org)) ancestors.add(id);
    return {
      userId: Number(actor.id),
      groupIds: groups.map((g) => Number(g.id)),
      roleIds: [...new Set(access.roles.map((r) => Number(r.id)))],
      orgIds: [...orgs],
      orgAndAncestorIds: [...ancestors],
    };
  });
}

/** Every grant (role, group via role, direct user) that matches `action` on `resource`, as scope-ready matches. */
export function grantMatches(db, actor, tenantId, resourceCode, action) {
  return memoizeAsync(`acl:matches:${actor.id}:${resourceCode}:${action}`, async () => {
    const target = await findResourceAsync(db, resourceCode);
    if (!target) return [];
    const ancestry = (await ancestorResourcesAsync(db, target.id)).map((r) => r.id);
    const access = await effectiveAccessAsync(db, actor.id);
    const matches = [];

    const roleIds = [...new Set(access.roles.map((r) => r.id))];
    if (roleIds.length && ancestry.length) {
      const grants = await queryAllAsync(
        db,
        `SELECT rp.role_id, rp.effect, rp.organization_id AS grant_organization_id, p.code AS permission_code
           FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id
          WHERE rp.role_id IN (${placeholders(roleIds)}) AND p.action = ? AND p.resource_id IN (${placeholders(ancestry)})`,
        [...roleIds, action, ...ancestry]
      );
      const bindings = new Map();
      for (const role of access.roles) {
        if (!bindings.has(role.id)) bindings.set(role.id, []);
        bindings.get(role.id).push(role);
      }
      for (const grant of grants) {
        for (const binding of bindings.get(grant.role_id) || []) {
          matches.push({
            effect: grant.effect,
            grantOrg: grant.grant_organization_id,
            assignmentOrg: binding.organizationId,
            source: "role",
            roleCode: binding.code,
            permission: grant.permission_code,
            via: (binding.sources || []).map((s) => s.type),
          });
        }
      }
    }

    if (ancestry.length) {
      const now = nowIso();
      const direct = await queryAllAsync(
        db,
        `SELECT g.id, g.effect, g.organization_id, p.code AS permission_code
           FROM access_user_grants g JOIN permissions p ON p.id = g.permission_id
          WHERE g.user_id = ? AND g.tenant_id = ? AND p.action = ? AND p.resource_id IN (${placeholders(ancestry)})
            AND (g.valid_from IS NULL OR g.valid_from <= ?) AND (g.valid_to IS NULL OR g.valid_to > ?)`,
        [actor.id, Number(tenantId), action, ...ancestry, now, now]
      );
      for (const grant of direct) {
        matches.push({ effect: grant.effect, grantOrg: grant.organization_id, assignmentOrg: null, source: "user", grantId: grant.id, permission: grant.permission_code });
      }
    }
    return matches;
  });
}

export function resolveScope(db, actor, tenantId, resourceCode, action) {
  return memoizeAsync(`acl:scope:${actor.id}:${resourceCode}:${action}`, async () => {
    const [matches, index] = await Promise.all([grantMatches(db, actor, tenantId, resourceCode, action), orgIndex(db, tenantId)]);
    return scopeFromMatches(matches, index);
  });
}

// ── Record shares ───────────────────────────────────────────────────────────────────────────────────────────────

/** SQL that is true for share rows (alias `s`) addressed to this user, their groups, roles or organizations. */
function subjectSql(ctx) {
  const group = inList("s.subject_id", ctx.groupIds);
  const role = inList("s.subject_id", ctx.roleIds);
  const withDescendants = inList("s.subject_id", ctx.orgAndAncestorIds);
  const exact = inList("s.subject_id", ctx.orgIds);
  return {
    sql:
      "((s.subject_type = 'user' AND s.subject_id = ?)" +
      ` OR (s.subject_type = 'group' AND ${group.sql})` +
      ` OR (s.subject_type = 'role' AND ${role.sql})` +
      ` OR (s.subject_type = 'organization' AND ((s.include_descendants = 1 AND ${withDescendants.sql}) OR (s.include_descendants = 0 AND ${exact.sql}))))`,
    params: [ctx.userId, ...group.params, ...role.params, ...withDescendants.params, ...exact.params],
  };
}

const validitySql = "(s.valid_from IS NULL OR s.valid_from <= ?) AND (s.valid_to IS NULL OR s.valid_to > ?)";

// Does this share row apply to `level` ("can_view" | "can_modify" | "can_delete")?
function shareCovers(row, level, effect) {
  if (effect === "deny") return Number(row.can_view) === 1 || Number(row[level]) === 1; // hiding a record hides it for every level
  if (level === "can_view") return Number(row.can_view) === 1 || Number(row.can_modify) === 1 || Number(row.can_delete) === 1;
  return Number(row[level]) === 1;
}

export async function shareDecision(db, actor, tenantId, objectType, objectId, action) {
  const ctx = await subjectContext(db, actor, tenantId);
  const subject = subjectSql(ctx);
  const now = nowIso();
  const rows = await queryAllAsync(
    db,
    `SELECT s.effect, s.can_view, s.can_modify, s.can_delete FROM access_record_shares s
      WHERE s.tenant_id = ? AND s.object_type = ? AND s.object_id = ? AND ${validitySql} AND ${subject.sql}`,
    [Number(tenantId), objectType, Number(objectId), now, now, ...subject.params]
  );
  const level = shareLevelFor(action);
  if (rows.some((r) => r.effect === "deny" && shareCovers(r, level, "deny"))) return "deny";
  if (rows.some((r) => r.effect === "allow" && shareCovers(r, level, "allow"))) return "allow";
  return null;
}

// ── Decisions ───────────────────────────────────────────────────────────────────────────────────────────────────

export async function decide(db, actor, { tenantId, resource, action, objectType, objectId, ownerOrg }) {
  const scope = await resolveScope(db, actor, tenantId, resource, action);
  const share = objectType && objectId != null ? await shareDecision(db, actor, tenantId, objectType, objectId, action) : null;
  return decideRecord({ scope, ownerOrg, shareDecision: share });
}

function deniedError(action, details) {
  return action === "read" ? new HttpError(404, "Not found", details) : new HttpError(403, "Forbidden", { reason: "record_access", ...details });
}

/**
 * Enforce record access for the current request. Reads that are denied look like "not found" (so the existence of a
 * record in another department is not revealed); writes that are denied are a 403. A no-op outside a request.
 */
export async function guardRecord(db, { tenantId, resource, action, objectType, row }) {
  const actor = currentActor();
  if (!actor || !row) return { allowed: true, via: "system" };
  const info = objectTypeInfo(objectType);
  const decision = await decide(db, actor, {
    tenantId,
    resource,
    action,
    objectType,
    objectId: row[info?.idColumn || "id"],
    ownerOrg: row[info?.orgColumn || "organization_id"],
  });
  if (!decision.allowed) {
    // Do not reveal that a record the user cannot even see exists: a denied change to an invisible record is a 404.
    if (action !== "read") {
      const visible = await decide(db, actor, { tenantId, resource, action: "read", objectType, objectId: row[info?.idColumn || "id"], ownerOrg: row[info?.orgColumn || "organization_id"] });
      if (!visible.allowed) throw deniedError("read", { resource, action, objectType });
    }
    throw deniedError(action, { resource, action, objectType });
  }
  return decision;
}

/** May the current user create a record owned by `ownerOrg`? A no-op outside a request. */
export async function guardCreate(db, { tenantId, resource, ownerOrg }) {
  const actor = currentActor();
  if (!actor) return { allowed: true, via: "system" };
  const scope = await resolveScope(db, actor, tenantId, resource, "create");
  const verdict = scopeDecision(scope, ownerOrg);
  if (verdict !== "allow") throw new HttpError(403, "Forbidden", { reason: "record_access", resource, action: "create", ownerOrganizationId: Number(ownerOrg) || null });
  return { allowed: true, via: "scope" };
}

/** The organization that should own a new record when the caller does not say. */
export const defaultOwnerOrg = (requested) => {
  if (requested !== undefined && requested !== null && requested !== "") return Number(requested);
  const actor = currentActor();
  return actor?.organization_id ? Number(actor.organization_id) : null;
};

/**
 * SQL for list queries: `{ sql, params }` to AND into a WHERE clause, or null in a system context. `column` names are
 * qualified by the caller (for example "i.organization_id").
 */
export async function listFilter(db, { tenantId, resource, objectType, action = "read", orgColumn = "organization_id", idColumn = "id" }) {
  const actor = currentActor();
  if (!actor) return null;
  const [scope, index, ctx] = await Promise.all([resolveScope(db, actor, tenantId, resource, action), orgIndex(db, tenantId), subjectContext(db, actor, tenantId)]);
  if (scope.denyAll) return { sql: "1 = 0", params: [] };

  const level = shareLevelFor(action);
  const subject = subjectSql(ctx);
  const now = nowIso();
  const shareIds = (effect) => {
    const covers =
      effect === "deny"
        ? `(s.can_view = 1 OR s.${level} = 1)`
        : level === "can_view"
          ? "(s.can_view = 1 OR s.can_modify = 1 OR s.can_delete = 1)"
          : `s.${level} = 1`;
    return {
      sql: `SELECT s.object_id FROM access_record_shares s WHERE s.tenant_id = ? AND s.object_type = ? AND s.effect = '${effect}' AND ${covers} AND ${validitySql} AND ${subject.sql}`,
      params: [Number(tenantId), objectType, now, now, ...subject.params],
    };
  };

  const allow = [];
  const params = [];
  if (scope.allowAll) {
    allow.push("1 = 1");
  } else {
    if (scope.allowOrgs.size >= index.size && index.size > 0) {
      allow.push(`${orgColumn} IS NOT NULL`);
    } else if (scope.allowOrgs.size) {
      const list = inList(orgColumn, [...scope.allowOrgs]);
      allow.push(list.sql);
      params.push(...list.params);
    }
    const shared = shareIds("allow");
    allow.push(`${idColumn} IN (${shared.sql})`);
    params.push(...shared.params);
  }

  const clauses = [`(${allow.join(" OR ")})`];
  const deny = [];
  if (scope.denyOrgs.size) {
    const list = inList(orgColumn, [...scope.denyOrgs]);
    deny.push(`(${orgColumn} IS NULL OR NOT (${list.sql}))`);
    params.push(...list.params);
  }
  const denied = shareIds("deny");
  deny.push(`${idColumn} NOT IN (${denied.sql})`);
  params.push(...denied.params);
  return { sql: [...clauses, ...deny].join(" AND "), params };
}

/** Filter rows that were already loaded (search hits, where-used parents, structure children...). */
export async function filterRows(db, rows, { tenantId, resource, objectType, action = "read", orgColumn = "organization_id", idColumn = "id" }) {
  const actor = currentActor();
  if (!actor || !rows.length) return rows;
  const scope = await resolveScope(db, actor, tenantId, resource, action);
  if (scope.denyAll) return [];
  const ctx = await subjectContext(db, actor, tenantId);
  const subject = subjectSql(ctx);
  const now = nowIso();
  const ids = rows.map((r) => Number(r[idColumn]));
  const shareRows = await queryAllAsync(
    db,
    `SELECT s.object_id, s.effect, s.can_view, s.can_modify, s.can_delete FROM access_record_shares s
      WHERE s.tenant_id = ? AND s.object_type = ? AND s.object_id IN (${placeholders(ids)}) AND ${validitySql} AND ${subject.sql}`,
    [Number(tenantId), objectType, ...ids, now, now, ...subject.params]
  );
  const level = shareLevelFor(action);
  const verdict = new Map();
  for (const share of shareRows) {
    const id = Number(share.object_id);
    if (share.effect === "deny" && shareCovers(share, level, "deny")) verdict.set(id, "deny");
    else if (share.effect === "allow" && shareCovers(share, level, "allow") && verdict.get(id) !== "deny") verdict.set(id, "allow");
  }
  return rows.filter((row) => decideRecord({ scope, ownerOrg: row[orgColumn], shareDecision: verdict.get(Number(row[idColumn])) || null }).allowed);
}

/** Can the user reach this kind of record at all (scope or any share)? Used by route guards, not by data access. */
export async function hasAnyAccess(db, actor, { tenantId, resource, objectType, action }) {
  const scope = await resolveScope(db, actor, tenantId, resource, action);
  if (scope.denyAll) return false;
  if (!scopeIsEmpty(scope)) return true;
  if (!objectType) return false;
  const ctx = await subjectContext(db, actor, tenantId);
  const subject = subjectSql(ctx);
  const now = nowIso();
  const row = await queryOneAsync(
    db,
    `SELECT 1 AS x FROM access_record_shares s WHERE s.tenant_id = ? AND s.object_type = ? AND s.effect = 'allow' AND ${validitySql} AND ${subject.sql} LIMIT 1`,
    [Number(tenantId), objectType, now, now, ...subject.params]
  );
  return Boolean(row);
}

// ── Generic helpers for modules (so each module needs only a few lines) ──────────────────────────────────────────

/** Load a registered record by id and require access; `notFound(id)` builds the module's own "not found" error. */
export async function requireRecordById(db, { tenantId, objectType, id, resource, action = "read", notFound }) {
  const info = objectTypeInfo(objectType);
  if (!info) throw new Error(`unregistered access-controlled type ${objectType}`);
  const row = await queryOneAsync(db, `SELECT * FROM ${info.table} WHERE ${info.idColumn} = ? AND ${info.tenantColumn} = ?`, [Number(id), Number(tenantId)]);
  if (!row) throw notFound ? notFound(id) : new HttpError(404, "Not found");
  await guardRecord(db, { tenantId, resource, action, objectType, row });
  return row;
}

/** `{ sql, params }` selecting the ids of records of this type the current user may `action`, or null in a system context. */
export async function accessibleIds(db, { tenantId, objectType, resource, action = "read" }) {
  const info = objectTypeInfo(objectType);
  const filter = await listFilter(db, { tenantId, resource, objectType, action, orgColumn: info.orgColumn, idColumn: info.idColumn });
  if (!filter) return null;
  return { sql: `SELECT ${info.idColumn} FROM ${info.table} WHERE ${info.tenantColumn} = ? AND ${filter.sql}`, params: [Number(tenantId), ...filter.params] };
}

/** Can the current user read this already-loaded record? Never throws for access reasons (traversals use it). */
export async function canReadRecord(db, { tenantId, objectType, resource, row }) {
  try {
    await guardRecord(db, { tenantId, resource, action: "read", objectType, row });
    return true;
  } catch (error) {
    if (error?.status === 404 || error?.status === 403) return false;
    throw error;
  }
}

/**
 * Drop search hits the current user could not open. Hits of types that are not protected records pass through
 * (they stay governed by the search layer's own permission check). No actor = system context = unfiltered.
 */
export async function filterSearchHits(db, rows, { tenantId }) {
  if (!currentActor() || !rows.length) return rows;
  const byType = new Map();
  for (const row of rows) {
    const info = searchTypeInfo(row.object_type);
    if (!info) continue;
    if (!byType.has(row.object_type)) byType.set(row.object_type, []);
    byType.get(row.object_type).push(row);
  }
  const hidden = new Set();
  for (const [searchType, hits] of byType) {
    const info = searchTypeInfo(searchType);
    const owner = objectTypeInfo(info.objectType || info.resourceOf);
    if (!owner) continue;
    const visible = await filterRows(db, hits, {
      tenantId,
      resource: owner.resource,
      objectType: info.objectType ? owner.type : "__part__",
      idColumn: "object_id",
    });
    const keep = new Set(visible);
    for (const hit of hits) if (!keep.has(hit)) hidden.add(hit);
  }
  return rows.filter((row) => !hidden.has(row));
}

/**
 * The caller's effective read scope per protected record type, for consumers that enforce access themselves (the AI
 * platform): organizations whose records they may read / are denied, plus individually shared / hidden record ids.
 * `types` lists only record types whose permission the caller holds in some scope or through a share. Id lists are
 * capped; `truncated` tells the consumer that some shared ids were left out (it must then not widen access).
 */
export async function effectiveReadScope(db, actor, tenantId, { cap = 5000 } = {}) {
  const [index, ctx] = await Promise.all([orgIndex(db, tenantId), subjectContext(db, actor, tenantId)]);
  const subject = subjectSql(ctx);
  const now = nowIso();
  const types = {};
  for (const info of listObjectTypes()) {
    const type = info.type;
    const scope = await resolveScope(db, actor, tenantId, info.resource, "read");
    const shareRows = await queryAllAsync(
      db,
      `SELECT s.object_id, s.effect, s.can_view, s.can_modify, s.can_delete FROM access_record_shares s
        WHERE s.tenant_id = ? AND s.object_type = ? AND ${validitySql} AND ${subject.sql}`,
      [Number(tenantId), type, now, now, ...subject.params]
    );
    const allow = new Set();
    const deny = new Set();
    for (const row of shareRows) {
      if (row.effect === "deny" && shareCovers(row, "can_view", "deny")) deny.add(Number(row.object_id));
      else if (row.effect === "allow" && shareCovers(row, "can_view", "allow")) allow.add(Number(row.object_id));
    }
    const everywhere = scope.allowAll || (index.size > 0 && scope.allowOrgs.size >= index.size);
    const holds = scope.allowAll || scope.allowOrgs.size > 0 || allow.size > 0;
    if (!holds || scope.denyAll) continue;
    const allowIds = [...allow].filter((id) => !deny.has(id));
    types[type] = {
      allow_all: Boolean(everywhere),
      allow_orgs: everywhere ? [] : [...scope.allowOrgs].map(Number).sort((a, b) => a - b),
      deny_orgs: [...scope.denyOrgs].map(Number).sort((a, b) => a - b),
      allow_ids: allowIds.slice(0, cap),
      deny_ids: [...deny].slice(0, cap),
      truncated: allowIds.length > cap || deny.size > cap,
    };
  }
  return { user_id: actor.id, tenant_id: Number(tenantId), types };
}
