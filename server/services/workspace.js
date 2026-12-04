import { checkPermissionAsync } from "./authorization.js";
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
