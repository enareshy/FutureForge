import { checkPermissionAsync, effectivePermissionsAsync } from "./authorization.js";
import { effectiveAccessAsync } from "./access.js";
import { queryAllAsync } from "../db-async.js";
import { nowIso } from "../db.js";
import * as deployment from "./deployment/index.js";

// What the signed-in user can actually do, for the role-aware home page.
//
// This is a capability resolver, not a data service. It answers one question per
// entry ("would the permission engine allow this user to read X?") with the same
// engine and the same global-scope context the real routes use, and it applies
// the deployment edition (entitlements). It reports yes/no only: no counts, no
// records. The home page then loads data from the existing module APIs, which
// authorize and tenant-scope every request again on the server.
//
// It uses the plain permission check (not the guard middleware), so evaluating
// capabilities the user lacks does not write a "denied" audit event per entry.
//
// Nothing here defines a role or a permission: every entry names a permission
// that already exists and is already enforced by the route that serves the data.
//
// AI features are deliberately not listed. The AI service applies its own rules
// (wildcards and a configured superuser permission) to the same identity, so the
// home page asks the AI service what is available instead of guessing here.

// key: [resource, action, entitlement feature code or null]
export const CAPABILITIES = {
  // My work
  tasks: ["iam.workflow.tasks", "read", "workflow"],
  tasks_complete: ["iam.workflow.tasks", "execute", "workflow"],
  workflow_instances: ["iam.workflow.instances", "read", "workflow"],
  workflow_approvals: ["iam.workflow.approvals", "read", "workflow"],
  workflow_approvals_decide: ["iam.workflow.approvals", "execute", "workflow"],
  lifecycle_approvals: ["iam.lifecycle.approvals", "read", null],
  lifecycle_approvals_decide: ["iam.lifecycle.approvals", "execute", null],
  change_ccb: ["iam.change.ccb", "execute", "change_management"],
  reference_approvals: ["iam.reference.approvals", "execute", null],
  notifications: ["iam.notifications.inbox", "read", "notifications"],
  // Records
  objects: ["iam.objects", "read", "objects"],
  search: ["iam.search.global", "read", "search"],
  files: ["iam.files.browser", "read", "files"],
  // Engineering / PLM
  pdm: ["iam.pdm", "read", "pdm"],
  pdm_metrics: ["iam.pdm.metrics", "read", "pdm"],
  bom: ["iam.bom", "read", "bom"],
  bom_metrics: ["iam.bom.metrics", "read", "bom"],
  change: ["iam.change", "read", "change_management"],
  verification: ["iam.verification-validation", "read", "verification_validation"],
  requirement_manufacturing: ["iam.requirement-manufacturing", "read", "requirement_manufacturing"],
  // Manufacturing and quality
  mfq: ["iam.manufacturing-quality", "read", "manufacturing_quality"],
  mfq_metrics: ["iam.manufacturing-quality.metrics", "read", "manufacturing_quality"],
  mfq_issues: ["iam.manufacturing-quality.issues", "read", "manufacturing_quality"],
  mfq_inspections: ["iam.manufacturing-quality.inspections", "read", "manufacturing_quality"],
  mfq_actions: ["iam.manufacturing-quality.corrective-actions", "read", "manufacturing_quality"],
  sales_quotes: ["iam.sales.quotes", "read", "sales"],
  predictive: ["iam.predictive-intelligence", "read", "predictive_intelligence"],
  reporting: ["iam.reporting", "read", "reporting"],
  // Administration
  platform_admin: ["iam.platform", "read", null],
  users: ["iam.users", "read", null],
  groups: ["iam.groups", "read", null],
  roles: ["iam.roles", "read", null],
  organizations: ["iam.organizations", "read", null],
  config_update: ["iam.config", "update", null],
  audit: ["iam.audit", "read", null],
};

export async function resolveCapabilities(db, actor, tenantId = actor?.tenant_id ?? null) {
  const capabilities = await deployment.Features.resolveCapabilitiesAsync(db);
  const features = capabilities?.features || {};
  const entries = await Promise.all(
    Object.entries(CAPABILITIES).map(async ([key, [resource, action, feature]]) => {
      // An edition that does not include the module switches it off for everyone.
      // Modules whose routes enforce the entitlement are judged exactly as the routes
      // judge them (strictly: not provably entitled means not available); the rest
      // keep the lenient rule, as their routes do not enforce it.
      if (feature) {
        const enforced = deployment.Constants.ENFORCED_MODULE_FEATURES.includes(feature);
        if (enforced ? features[feature] !== true : features[feature] === false) return [key, false];
        // A customer whose licence excludes the module does not see it either.
        const licence = await deployment.ModuleLicenses.moduleLicenseDecision(db, tenantId, feature);
        if (!licence.allowed) return [key, false];
      }
      const result = await checkPermissionAsync(db, actor.id, resource, action, { organizationId: 0 });
      return [key, Boolean(result?.allowed)];
    })
  );
  return Object.fromEntries(entries);
}

// Which of the named resources the signed-in user can read, for the menus (GET /api/workspace/readable). A resource counts when one of the user's
// grants (through a role, a group's role, or a grant made to the user, for any department) allows reading it, a module above it (a grant on a module
// covers what is inside), or something inside it: someone allowed only purchase orders still finds the Procurement menu. Resources this installation
// does not have are left out of the answer, so the menu does not hide what it cannot judge. It only decides what the menus offer: every page and API
// still checks the permission itself, with its own scope and any denial.
const RESOURCE_CODE = /^[a-z][a-z0-9_.-]{0,119}$/;
export async function readableResources(db, actor, codes, tenantId = actor?.tenant_id ?? null) {
  const wanted = [...new Set((codes || []).map((c) => String(c).trim()).filter((c) => RESOURCE_CODE.test(c)))].slice(0, 200);
  if (!wanted.length) return {};
  const tree = await queryAllAsync(db, "SELECT id, code, parent_id FROM resources");
  const byCode = new Map(tree.map((r) => [r.code, r]));
  const byId = new Map(tree.map((r) => [r.id, r]));
  const roleIds = [...new Set(((await effectiveAccessAsync(db, actor.id))?.roles || []).map((r) => Number(r.id)))];
  const granted = new Set();
  if (roleIds.length) {
    const rows = await queryAllAsync(
      db,
      `SELECT DISTINCT p.resource_id FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id
        WHERE rp.role_id IN (${roleIds.map(() => "?").join(",")}) AND p.action = 'read' AND rp.effect = 'allow'`,
      roleIds
    );
    for (const r of rows) granted.add(Number(r.resource_id));
  }
  if (tenantId) {
    const now = nowIso();
    const rows = await queryAllAsync(
      db,
      `SELECT DISTINCT p.resource_id FROM access_user_grants g JOIN permissions p ON p.id = g.permission_id
        WHERE g.user_id = ? AND g.tenant_id = ? AND p.action = 'read' AND g.effect = 'allow'
          AND (g.valid_from IS NULL OR g.valid_from <= ?) AND (g.valid_to IS NULL OR g.valid_to > ?)`,
      [actor.id, Number(tenantId), now, now]
    );
    for (const r of rows) granted.add(Number(r.resource_id));
  }
  // each resource and the ones above it, at most 50 levels
  const chain = (id) => {
    const out = [];
    for (let r = byId.get(id); r && out.length < 50; r = byId.get(r.parent_id)) out.push(r.id);
    return out;
  };
  // every resource that holds something the user may read: each granted resource and all the resources above it
  const holds = new Set([...granted].flatMap(chain));
  const out = {};
  for (const code of wanted) {
    const target = byCode.get(code);
    if (!target) continue;
    out[code] = holds.has(target.id) || chain(target.id).some((id) => granted.has(id));
  }
  return out;
}

// Which of the named permissions ("ai.chat:execute") the signed-in user holds, judged by the AI service's own rule (ai-api security/policies.py), so
// the AI menu offers only the pages the AI service would serve. The AI service reads the same global permission list (GET
// /api/authorization/effective) and counts: the exact permission, "<resource>:*", "*:*", or the platform-administrator permission (its
// AI_ADMIN_PERMISSIONS default, iam.platform:read), which allows everything. The AI service still checks every request itself.
const PERMISSION_CODE = /^[a-z][a-z0-9_.-]{0,119}:[a-z*]{1,20}$/;
const AI_ADMIN_PERMISSIONS = String(process.env.AI_ADMIN_PERMISSIONS || "iam.platform:read").split(",").map((p) => p.trim()).filter(Boolean);
export async function heldPermissions(db, actor, codes) {
  const wanted = [...new Set((codes || []).map((c) => String(c).trim()).filter((c) => PERMISSION_CODE.test(c)))].slice(0, 200);
  if (!wanted.length) return {};
  const held = new Set(((await effectivePermissionsAsync(db, actor.id, { organizationId: 0 }))?.permissions || []).map((p) => p.code));
  const everything = held.has("*:*") || AI_ADMIN_PERMISSIONS.some((p) => held.has(p));
  return Object.fromEntries(wanted.map((code) => [code, everything || held.has(code) || held.has(`${code.split(":")[0]}:*`)]));
}
