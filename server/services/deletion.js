import { queryOneAsync } from "../db-async.js";
import { HttpError } from "../validation.js";
import { getOrganizationAsync } from "./orgs.js";
import { getGroupAsync } from "./groups.js";
import { getRoleAsync } from "./roles.js";

// Impact of deleting an organization, group or role.
//
// One source of truth for three consumers: the confirmation dialog (what will be
// affected), the 409 returned when a dependency blocks the delete, and the audit
// record of the delete. All counts are read from authoritative tables, never
// inferred by the client. Deletion of all three kinds is permanent: there is no
// soft-delete, archive or restore for them, so `reversible` is always false.

// The roles the console and middleware key authorization on. Deleting them would
// lock administrators out, so they are never deletable through the API.
export const PROTECTED_ROLE_CODES = ["platform.admin", "iam.admin"];

// Permission resource that guards the delete of each kind.
export const DELETE_RESOURCE = {
  organization: "iam.organizations",
  group: "iam.groups",
  role: "iam.roles",
};

async function count(db, sql, params) {
  const row = await queryOneAsync(db, sql, params);
  return Number(row?.c || 0);
}

export async function organizationImpact(db, id, scope = {}) {
  const org = await getOrganizationAsync(db, id, scope);
  const [children, users, groups, members] = await Promise.all([
    count(db, "SELECT COUNT(*) AS c FROM organizations WHERE parent_id = ?", [id]),
    count(db, "SELECT COUNT(*) AS c FROM users WHERE organization_id = ?", [id]),
    count(db, "SELECT COUNT(*) AS c FROM groups WHERE organization_id = ?", [id]),
    count(db, "SELECT COUNT(*) AS c FROM organization_members WHERE organization_id = ?", [id]),
  ]);
  const blockers = [];
  if (org.kind === "tenant") blockers.push("This is a tenant. Tenants are deleted from Tenants, not Organizations.");
  if (children) blockers.push(`${children} child organization${children === 1 ? "" : "s"}`);
  if (users) blockers.push(`${users} user${users === 1 ? "" : "s"}`);
  if (groups) blockers.push(`${groups} group${groups === 1 ? "" : "s"}`);
  if (members) blockers.push(`${members} member${members === 1 ? "" : "s"}`);
  return {
    kind: "organization",
    target: { id: Number(org.id), code: org.code, name: org.name, type: org.kind },
    counts: { children, users, groups, members },
    blockers,
    can_delete: blockers.length === 0,
    reversible: false,
    recovery: "none",
  };
}

export async function groupImpact(db, id, scope = {}) {
  const group = await getGroupAsync(db, id, scope);
  const [members, roles, childGroups] = await Promise.all([
    count(db, "SELECT COUNT(*) AS c FROM group_members WHERE group_id = ?", [id]),
    count(db, "SELECT COUNT(*) AS c FROM group_roles WHERE group_id = ?", [id]),
    count(db, "SELECT COUNT(*) AS c FROM groups WHERE parent_id = ?", [id]),
  ]);
  const blockers = [];
  if (childGroups) blockers.push(`${childGroups} child group${childGroups === 1 ? "" : "s"}`);
  return {
    kind: "group",
    target: { id: Number(group.id), code: group.code, name: group.name },
    counts: { members, roles, child_groups: childGroups },
    blockers,
    can_delete: blockers.length === 0,
    reversible: false,
    recovery: "none",
  };
}

export async function roleImpact(db, id) {
  const role = await getRoleAsync(db, id);
  const [userAssignments, groupAssignments, permissions, childRoles] = await Promise.all([
    count(db, "SELECT COUNT(*) AS c FROM user_roles WHERE role_id = ?", [id]),
    count(db, "SELECT COUNT(*) AS c FROM group_roles WHERE role_id = ?", [id]),
    count(db, "SELECT COUNT(*) AS c FROM role_permissions WHERE role_id = ?", [id]),
    count(db, "SELECT COUNT(*) AS c FROM roles WHERE parent_id = ?", [id]),
  ]);
  const blockers = [];
  if (PROTECTED_ROLE_CODES.includes(role.code)) blockers.push("Built-in administrator role");
  if (childRoles) blockers.push(`${childRoles} child role${childRoles === 1 ? "" : "s"}`);
  return {
    kind: "role",
    target: { id: Number(role.id), code: role.code, name: role.name },
    counts: { user_assignments: userAssignments, group_assignments: groupAssignments, permissions, child_roles: childRoles },
    blockers,
    can_delete: blockers.length === 0,
    reversible: false,
    recovery: "none",
  };
}

export async function deletionImpact(db, kind, id, scope = {}) {
  if (kind === "organization") return organizationImpact(db, id, scope);
  if (kind === "group") return groupImpact(db, id, scope);
  if (kind === "role") return roleImpact(db, id);
  throw new HttpError(404, "Unknown deletion target");
}

// Audit detail for a completed delete: who/what was removed and what it took with it.
export function auditDetails(impact) {
  return { ...impact.target, counts: impact.counts, reversible: false };
}
