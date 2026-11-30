// Tenant wall: database row-level security as a second line of defence for "one customer never sees another's data".
//
// The application already filters every query by tenant_id. This adds a database-enforced backstop: every table that
// has a tenant_id column gets a policy that hides rows of other tenants whenever the session carries `app.tenant_id`
// (set per request by db-async.js when DB_TENANT_RLS=on). With no tenant on the session (jobs, scripts, seeders, the
// login lookup) the policy lets everything through, so background work keeps working.
//
//   * rows whose tenant_id is NULL are shared (catalogues, tenant root organizations are handled below) and stay visible;
//   * `organizations` is special: a tenant sees its own root (id = tenant) and the organizations below it;
//   * the policy only bites for a database role that does not bypass row-level security. Superusers and roles with
//     BYPASSRLS ignore it, so a production deployment must connect as an ordinary application role (see
//     docs/ACCESS_MANAGEMENT.md, "Tenant wall").
import { queryAllAsync, execAsync } from "../db-async.js";

const POLICY = "tenant_wall";
const setting = "nullif(current_setting('app.tenant_id', true), '')";

const ident = (name) => `"${String(name).replace(/"/g, '""')}"`;

function predicate(table) {
  if (table === "organizations") {
    return `${setting} IS NULL OR id = ${setting}::bigint OR tenant_id = ${setting}::bigint`;
  }
  return `${setting} IS NULL OR tenant_id IS NULL OR tenant_id = ${setting}::bigint`;
}

/** Tables of the current schema that carry a tenant_id column. */
export async function tenantTables(db) {
  const rows = await queryAllAsync(
    db,
    `SELECT c.table_name FROM information_schema.columns c
       JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
      WHERE c.table_schema = current_schema() AND c.column_name = 'tenant_id'
      ORDER BY c.table_name`
  );
  return rows.map((r) => r.table_name);
}

/** Install (or refresh) the policies. Returns the tables covered. */
export async function enableTenantWall(db) {
  const tables = await tenantTables(db);
  for (const table of tables) {
    const t = ident(table);
    const rule = predicate(table);
    await execAsync(
      db,
      `ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY;
       ALTER TABLE ${t} FORCE ROW LEVEL SECURITY;
       DROP POLICY IF EXISTS ${POLICY} ON ${t};
       CREATE POLICY ${POLICY} ON ${t} USING (${rule}) WITH CHECK (${rule});`
    );
  }
  return tables;
}

/** Remove the policies and switch row-level security off again. */
export async function disableTenantWall(db) {
  const tables = await tenantTables(db);
  for (const table of tables) {
    const t = ident(table);
    await execAsync(db, `DROP POLICY IF EXISTS ${POLICY} ON ${t}; ALTER TABLE ${t} NO FORCE ROW LEVEL SECURITY; ALTER TABLE ${t} DISABLE ROW LEVEL SECURITY;`);
  }
  return tables;
}

/** Which tenant tables currently carry the policy. */
export async function tenantWallStatus(db) {
  const tables = await tenantTables(db);
  const covered = await queryAllAsync(
    db,
    `SELECT tablename FROM pg_policies WHERE schemaname = current_schema() AND policyname = '${POLICY}'`
  );
  const have = new Set(covered.map((r) => r.tablename));
  return { tables: tables.length, covered: tables.filter((t) => have.has(t)).length, missing: tables.filter((t) => !have.has(t)) };
}
