// One-time copy of the grants on the MES procurement resources to the procurement module's own resources.
// Before the module existed, vendors, sourcing and agreements were guarded by iam.mes-core.procurement (and -approval). A role or user
// that could use them keeps the same access on the matching new resources. Marked in proc_migrations so it runs once: an administrator
// who later removes a copied grant does not see it come back at the next start. Grants on the old resources are left in place.
import { queryOne, run } from "../../db.js";
import { LEGACY_GRANT_MAP } from "./constants.js";

const MIGRATION = "grants-from-mes-core-v1";
const ROOTS = [["iam.mes-core", "iam.procurement"]];

function copyPermissions(db, fromResource, toResource) {
  const from = queryOne(db, "SELECT id FROM resources WHERE code = ?", [fromResource]);
  const to = queryOne(db, "SELECT id FROM resources WHERE code = ?", [toResource]);
  if (!from || !to) return;
  // Both resources carry the same five actions, so permissions are matched by action.
  run(
    db,
    `INSERT INTO role_permissions (role_id, permission_id, effect, organization_id)
       SELECT rp.role_id, np.id, rp.effect, rp.organization_id
         FROM role_permissions rp
         JOIN permissions op ON op.id = rp.permission_id AND op.resource_id = ?
         JOIN permissions np ON np.resource_id = ? AND np.action = op.action
       ON CONFLICT DO NOTHING`,
    [from.id, to.id]
  );
  run(
    db,
    `INSERT INTO access_user_grants (tenant_id, user_id, permission_id, organization_id, effect, valid_from, valid_to, reason, granted_by)
       SELECT g.tenant_id, g.user_id, np.id, g.organization_id, g.effect, g.valid_from, g.valid_to, 'Copied from ' || ?::text, g.granted_by
         FROM access_user_grants g
         JOIN permissions op ON op.id = g.permission_id AND op.resource_id = ?
         JOIN permissions np ON np.resource_id = ? AND np.action = op.action
       ON CONFLICT DO NOTHING`,
    [fromResource, from.id, to.id]
  );
}

// Returns true when the copy ran now.
export function migrateProcurementGrants(db) {
  if (queryOne(db, "SELECT name FROM proc_migrations WHERE name = ?", [MIGRATION])) return false;
  // The new resources must exist (ensureModuleResources creates them); otherwise wait for the next start.
  if (!queryOne(db, "SELECT id FROM resources WHERE code = 'iam.procurement.vendors'")) return false;
  for (const [from, to] of ROOTS) copyPermissions(db, from, to);
  for (const [from, targets] of LEGACY_GRANT_MAP) for (const to of targets) copyPermissions(db, from, to);
  run(db, "INSERT INTO proc_migrations (name) VALUES (?) ON CONFLICT DO NOTHING", [MIGRATION]);
  return true;
}
