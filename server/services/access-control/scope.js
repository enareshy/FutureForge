// Pure scope arithmetic for the access layer (no database access, unit-testable).
//
// A grant says "this subject may <action> on <resource>" and is limited in two independent ways, mirroring the
// existing authorization engine (services/authorization.js):
//
//   * the GRANT organization G: where the permission itself is granted (role_permissions.organization_id, or the
//     scope of a direct user grant), and
//   * the ASSIGNMENT organization B: where the subject holds the role (user_roles / group_roles.organization_id).
//
// Organization 0 means "everywhere in the tenant". A grant applies to a record owned by organization X exactly when
// G and B are both ancestors-or-self of X, i.e. X lies inside the subtree of the DEEPER of the two (when they are
// nested; unrelated organizations never match). A grant at a parent organization therefore reaches every
// department below it, and never reaches a sibling.

/** Index over one tenant's organization tree. */
export function buildOrgIndex(rows) {
  const parent = new Map();
  const children = new Map();
  for (const row of rows) {
    const id = Number(row.id);
    const parentId = row.parent_id == null ? 0 : Number(row.parent_id);
    parent.set(id, parentId);
    if (!children.has(parentId)) children.set(parentId, []);
    children.get(parentId).push(id);
  }
  const ancestorCache = new Map();
  const subtreeCache = new Map();

  // [self, parent, grandparent, ...] without the virtual root 0.
  function ancestorsAndSelf(id) {
    id = Number(id) || 0;
    if (!id) return [];
    if (ancestorCache.has(id)) return ancestorCache.get(id);
    const out = [];
    const seen = new Set();
    let current = id;
    while (current && !seen.has(current)) {
      seen.add(current);
      out.push(current);
      current = parent.get(current) || 0;
    }
    ancestorCache.set(id, out);
    return out;
  }

  function subtree(id) {
    id = Number(id) || 0;
    if (subtreeCache.has(id)) return subtreeCache.get(id);
    const out = new Set();
    const queue = [id];
    while (queue.length) {
      const current = queue.shift();
      if (out.has(current)) continue;
      out.add(current);
      for (const child of children.get(current) || []) queue.push(child);
    }
    subtreeCache.set(id, out);
    return out;
  }

  const isAncestorOrSelf = (candidate, of) => ancestorsAndSelf(of).includes(Number(candidate));
  return { ancestorsAndSelf, subtree, isAncestorOrSelf, size: parent.size, knows: (id) => parent.has(Number(id)) };
}

/**
 * The organization at which a grant (G) and an assignment (B) both hold, i.e. the root of the subtree they cover.
 * Returns 0 for "everywhere", a positive id for a subtree, or null when the two never overlap.
 * `assignmentOrg === null` means the grant is not tied to a role assignment (a direct user grant).
 */
export function effectiveRoot(grantOrg, assignmentOrg, index) {
  const g = Number(grantOrg) || 0;
  if (assignmentOrg === null || assignmentOrg === undefined) return g;
  const b = Number(assignmentOrg) || 0;
  if (g === 0) return b;
  if (b === 0) return g;
  if (index.isAncestorOrSelf(g, b)) return b;
  if (index.isAncestorOrSelf(b, g)) return g;
  return null;
}

/**
 * Fold grant matches into one scope: which owner organizations are allowed and which are denied.
 * `matches`: [{ effect: "allow"|"deny", grantOrg, assignmentOrg }].
 */
export function scopeFromMatches(matches, index) {
  const scope = { allowAll: false, denyAll: false, allowOrgs: new Set(), denyOrgs: new Set() };
  for (const match of matches) {
    const root = effectiveRoot(match.grantOrg, match.assignmentOrg, index);
    if (root === null) continue;
    const deny = match.effect === "deny";
    if (root === 0) {
      if (deny) scope.denyAll = true;
      else scope.allowAll = true;
      continue;
    }
    const target = deny ? scope.denyOrgs : scope.allowOrgs;
    for (const id of index.subtree(root)) target.add(id);
  }
  return scope;
}

/** Does the scope let the user act on a record owned by `ownerOrg` (0/null = no owning organization)? */
export function scopeDecision(scope, ownerOrg) {
  const org = Number(ownerOrg) || 0;
  if (scope.denyAll || (org && scope.denyOrgs.has(org))) return "deny";
  if (scope.allowAll || (org && scope.allowOrgs.has(org))) return "allow";
  return "none";
}

export const scopeIsEmpty = (scope) => !scope.allowAll && scope.allowOrgs.size === 0;

/** Share level for a permission action. Anything that is not a plain read/delete counts as a modification. */
export function shareLevelFor(action) {
  if (action === "read") return "can_view";
  if (action === "delete") return "can_delete";
  return "can_modify";
}

/** Combine the organization scope and the record shares into the final decision for one record. */
export function decideRecord({ scope, ownerOrg, shareDecision }) {
  const byScope = scopeDecision(scope, ownerOrg);
  // Deny wins everywhere: an explicit deny from the organization scope or from a share cannot be overridden.
  if (byScope === "deny" || shareDecision === "deny") return { allowed: false, via: byScope === "deny" ? "scope-deny" : "share-deny" };
  if (byScope === "allow") return { allowed: true, via: "scope" };
  if (shareDecision === "allow") return { allowed: true, via: "share" };
  return { allowed: false, via: "none" };
}
