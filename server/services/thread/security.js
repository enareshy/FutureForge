// Data Security & Entitlement integration for the Digital Thread domain.
//
// Thread traversals read across every business domain, so every node and every
// listed object is authorized through the centralized Data Security model with a
// platform-IAM fallback. Decisions are memoized per object type for the life of
// one query so a large traversal does not repeat the same check.
import { buildSecurityContext, buildSecurityContextAsync } from "../security/context.js";
import { authorizeRequest, authorizeRequestAsync } from "../security/index.js";
import { getObjectType, getObjectTypeAsync } from "../security/repository.js";
import { checkPermission, checkPermissionAsync } from "../authorization.js";
import { filterSearchHits } from "../access-control/engine.js";
import { searchTypeInfo } from "../access-control/registry.js";
import { runWithRequestContext, setRequestValue, getRequestValue } from "../../request-context.js";
import { securityBlocked } from "./errors.js";

// Department and record-level access (access-control engine), applied to the nodes of a traversal.
// A node of a protected record type (item, BOM, requirement and their parts) is shown only if the caller could open
// that record: department scope, user grants, record shares and denies. Other node types are not protected records and
// pass through, governed by the type-level check above. Outside a request (no actor) the engine does not filter.
const NODE_TYPE_TO_SEARCH_TYPE = { bom_header: "bom" };

const searchTypeOf = (node) => NODE_TYPE_TO_SEARCH_TYPE[node.object_type] || node.object_type;

/** Is this node a protected record (or a part of one)? Those are judged by the record rules, not by the type check. */
export const isProtectedRecordNode = (node) => Boolean(node && searchTypeInfo(searchTypeOf(node)));

// The record rules read the acting user from the request context. A traversal may be run for a user that is not the
// ambient one (a service called directly, a background job on someone's behalf), so run the check as the actor the
// authorizer was built for. With no actor the check keeps its system-context behaviour (unfiltered).
export function asActor(actor, fn) {
  if (!actor?.id) return fn();
  const ambient = getRequestValue("actor");
  if (ambient && Number(ambient.id) === Number(actor.id)) return fn();
  const wall = getRequestValue("tenant_wall");
  return new Promise((resolve, reject) =>
    runWithRequestContext(() => {
      setRequestValue("actor", actor);
      if (wall !== undefined) setRequestValue("tenant_wall", wall);
      Promise.resolve().then(fn).then(resolve, reject);
    })
  );
}

export async function filterNodesByRecordAccess(db, nodes, { tenantId, actor = null }) {
  const list = nodes || [];
  if (!list.length) return list;
  const rows = list.map((node) => ({
    object_type: searchTypeOf(node),
    object_id: node.object_id,
    organization_id: node.organization_id ?? null,
    node,
  }));
  const kept = new Set(await asActor(actor, () => filterSearchHits(db, rows, { tenantId: Number(tenantId) })));
  return rows.filter((row) => kept.has(row)).map((row) => row.node);
}

const DEFAULT_OBJECT_RESOURCE = "iam.objects.instances";
const IAM_ACTIONS = { create: "create", read: "read", update: "update", delete: "delete", execute: "execute" };

export function buildThreadContext(db, actor, { tenantId, organizationId = null, ip = null, correlationId = null } = {}) {
  return buildSecurityContext(db, actor, { tenantId, organizationId, ip, correlationId });
}

export function authorizeThreadAction(db, actor, { resource, action, tenantId, organizationId = null }) {
  if (!actor?.id) return { allowed: false, reason: "NO_ACTOR" };
  try {
    return checkPermission(db, { id: actor.id }, resource, action, { organizationId: organizationId || 0 });
  } catch (error) {
    return { allowed: false, reason: "ERROR", message: error.message };
  }
}

export function assertThreadAction(db, actor, options) {
  const decision = authorizeThreadAction(db, actor, options);
  if (!decision.allowed) throw securityBlocked({ action: options.action, resource: options.resource, reason: decision.reason });
  return decision;
}

// Per-query memoized node authorization. A node is allowed when the Data
// Security engine permits it, or (for object types not yet onboarded) when the
// caller holds the mapped IAM action on the type's permission resource.
export function createNodeAuthorizer(db, actor, { tenantId, organizationId = null, ip = null, action = "read", context = null } = {}) {
  const cache = new Map();
  const securityContext = context || buildThreadContext(db, actor, { tenantId, organizationId, ip });

  const allowsType = (objectType, nodeOrgId = null) => {
    const key = `${String(objectType).toLowerCase()}|${nodeOrgId ?? organizationId ?? 0}`;
    if (cache.has(key)) return cache.get(key);
    let allowed = false;
    try {
      const decision = authorizeRequest(db, actor, {
        action,
        resource: { type: objectType, id: null, organization_id: nodeOrgId ?? organizationId, classification: "" },
        options: { tenantId, organizationId: nodeOrgId ?? organizationId, ip, context: securityContext, audit: false },
      });
      allowed = Boolean(decision.allowed);
      if (!allowed) allowed = fallbackAllows(db, actor, { objectType, action, tenantId, organizationId: nodeOrgId ?? organizationId });
    } catch {
      allowed = fallbackAllows(db, actor, { objectType, action, tenantId, organizationId: nodeOrgId ?? organizationId });
    }
    cache.set(key, allowed);
    return allowed;
  };

  return {
    allowsType,
    allowsNode(node) {
      if (!node) return false;
      return allowsType(node.object_type, node.organization_id ?? null);
    },
    filter(nodes) {
      return (nodes || []).filter((node) => this.allowsNode(node));
    },
    decisions: cache,
  };
}

function fallbackAllows(db, actor, { objectType, action, tenantId, organizationId }) {
  if (!actor?.id) return false;
  const registration = getObjectType(db, Number(tenantId), objectType);
  const resourceCode = registration?.permission_resource || DEFAULT_OBJECT_RESOURCE;
  const iamAction = IAM_ACTIONS[String(action).toLowerCase()] || "read";
  try {
    return Boolean(checkPermission(db, { id: actor.id }, resourceCode, iamAction, { organizationId: organizationId || 0 })?.allowed);
  } catch {
    return false;
  }
}

export async function buildThreadContextAsync(db, actor, { tenantId, organizationId = null, ip = null, correlationId = null } = {}) {
  return buildSecurityContextAsync(db, actor, { tenantId, organizationId, ip, correlationId });
}

export async function authorizeThreadActionAsync(db, actor, { resource, action, tenantId, organizationId = null }) {
  if (!actor?.id) return { allowed: false, reason: "NO_ACTOR" };
  try {
    return await checkPermissionAsync(db, { id: actor.id }, resource, action, { organizationId: organizationId || 0 });
  } catch (error) {
    return { allowed: false, reason: "ERROR", message: error.message };
  }
}

export async function assertThreadActionAsync(db, actor, options) {
  const decision = await authorizeThreadActionAsync(db, actor, options);
  if (!decision.allowed) throw securityBlocked({ action: options.action, resource: options.resource, reason: decision.reason });
  return decision;
}

// Async twin of `createNodeAuthorizer`. The per-query decision cache is shared,
// but lookups go through the async Data Security engine so a large traversal
// does not block the event loop.
export async function createNodeAuthorizerAsync(db, actor, { tenantId, organizationId = null, ip = null, action = "read", context = null } = {}) {
  const cache = new Map();
  const securityContext = context || (await buildThreadContextAsync(db, actor, { tenantId, organizationId, ip }));

  const allowsTypeAsync = async (objectType, nodeOrgId = null) => {
    const key = `${String(objectType).toLowerCase()}|${nodeOrgId ?? organizationId ?? 0}`;
    if (cache.has(key)) return cache.get(key);
    let allowed = false;
    try {
      const decision = await authorizeRequestAsync(db, actor, {
        action,
        resource: { type: objectType, id: null, organization_id: nodeOrgId ?? organizationId, classification: "" },
        options: { tenantId, organizationId: nodeOrgId ?? organizationId, ip, context: securityContext, audit: false },
      });
      allowed = Boolean(decision.allowed);
      if (!allowed) allowed = await fallbackAllowsAsync(db, actor, { objectType, action, tenantId, organizationId: nodeOrgId ?? organizationId });
    } catch {
      allowed = await fallbackAllowsAsync(db, actor, { objectType, action, tenantId, organizationId: nodeOrgId ?? organizationId });
    }
    cache.set(key, allowed);
    return allowed;
  };

  return {
    allowsTypeAsync,
    async allowsNodeAsync(node) {
      if (!node) return false;
      // A protected record is judged by the record rules (department scope, grants, shares, denies), which already
      // include the permission on the record's own resource. Everything else keeps the type-level check.
      if (isProtectedRecordNode(node)) return (await filterNodesByRecordAccess(db, [node], { tenantId, actor })).length === 1;
      return allowsTypeAsync(node.object_type, node.organization_id ?? null);
    },
    async filterAsync(nodes) {
      const list = nodes || [];
      const protectedNodes = list.filter(isProtectedRecordNode);
      const others = [];
      for (const node of list) {
        if (!isProtectedRecordNode(node) && (await allowsTypeAsync(node.object_type, node.organization_id ?? null))) others.push(node);
      }
      const visible = new Set([...(await filterNodesByRecordAccess(db, protectedNodes, { tenantId, actor })), ...others]);
      return list.filter((node) => visible.has(node));
    },
    decisions: cache,
  };
}

async function fallbackAllowsAsync(db, actor, { objectType, action, tenantId, organizationId }) {
  if (!actor?.id) return false;
  const registration = await getObjectTypeAsync(db, Number(tenantId), objectType);
  const resourceCode = registration?.permission_resource || DEFAULT_OBJECT_RESOURCE;
  const iamAction = IAM_ACTIONS[String(action).toLowerCase()] || "read";
  try {
    return Boolean((await checkPermissionAsync(db, { id: actor.id }, resourceCode, iamAction, { organizationId: organizationId || 0 }))?.allowed);
  } catch {
    return false;
  }
}
