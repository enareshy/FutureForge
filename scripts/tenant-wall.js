// Tenant wall and owner backfill, for operators.
//
//   node scripts/tenant-wall.js status            how many tenant tables carry the row-level policy
//   node scripts/tenant-wall.js enable            install the policies (then run the API with DB_TENANT_RLS=on)
//   node scripts/tenant-wall.js disable           remove them
//   node scripts/tenant-wall.js backfill [--apply]  give ownerless protected records the customer's root organization
//
// The policies only bite for a database role without superuser / BYPASSRLS; see docs/ACCESS_MANAGEMENT.md.
import "../server/secrets-init.js";
import { openDatabase } from "../server/db.js";
import { enableTenantWall, disableTenantWall, tenantWallStatus } from "../server/services/tenant-wall.js";
import { backfillOwners } from "../server/services/access-control/backfill.js";

const [command = "status", ...flags] = process.argv.slice(2);
const db = openDatabase();
try {
  if (command === "enable") console.log(`policies installed on ${(await enableTenantWall(db)).length} tables`);
  else if (command === "disable") console.log(`policies removed from ${(await disableTenantWall(db)).length} tables`);
  else if (command === "backfill") console.table(await backfillOwners(db, { apply: flags.includes("--apply") }));
  else console.log(await tenantWallStatus(db));
} finally {
  db.close();
}
