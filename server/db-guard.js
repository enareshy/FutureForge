// Safety guard for the PostgreSQL test harness.
//
// The harness creates, drops and truncates databases. Pointed at the wrong server or given the wrong name, that
// would destroy someone else's data, so every destructive operation validates its own target here, before any SQL
// is sent, and fails closed. Nothing in this module opens a connection: the operations take an already-open
// `admin` client / `pool` and only ever call `.query(sql)` after the checks pass, which also makes them testable
// with a scripted driver.
//
// The rule: a database the harness may create or destroy must be named `helix_test_<something>`, using only
// letters, digits and underscores, and must not be the maintenance database or a system database.

export const TEST_DB_PREFIX = "helix_test_";
const NAME = /^helix_test_[A-Za-z0-9_]+$/;
const MAX_IDENTIFIER = 63; // PostgreSQL truncates longer identifiers, which could turn one name into another
const MAX_BASE = 32; // the harness shortens the base to this length when deriving names
const SYSTEM = new Set(["postgres", "template0", "template1"]);

export class UnsafeDatabaseTarget extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "UnsafeDatabaseTarget";
    this.details = details;
  }
}

const show = (v) => (typeof v === "string" ? JSON.stringify(v.slice(0, 80)) : String(v));

/** True when `name` is inside the approved test namespace. Pure. */
export function isTestDatabaseName(name) {
  return typeof name === "string" && name.length <= MAX_IDENTIFIER && NAME.test(name) && !SYSTEM.has(name);
}

/** The base name from HELIX_TEST_DB. It must already be well formed; nothing is repaired silently. */
export function assertTestBaseName(base) {
  if (typeof base !== "string" || base.length === 0) {
    throw new UnsafeDatabaseTarget(`HELIX_TEST_DB must be set to a name starting with ${TEST_DB_PREFIX}`, { name: show(base) });
  }
  if (base.length > MAX_BASE) {
    throw new UnsafeDatabaseTarget(`HELIX_TEST_DB must be at most ${MAX_BASE} characters`, { name: show(base) });
  }
  if (!isTestDatabaseName(base)) {
    throw new UnsafeDatabaseTarget(`HELIX_TEST_DB must match ${TEST_DB_PREFIX}<letters, digits, underscores>`, { name: show(base) });
  }
  return base;
}

/** A database the harness is about to create, clone from or drop. */
export function assertTestDatabase(name, { role = "database", maintenanceDatabase = null } = {}) {
  if (!isTestDatabaseName(name)) {
    throw new UnsafeDatabaseTarget(`Refusing to use ${role} ${show(name)}: it is outside the ${TEST_DB_PREFIX}* test namespace`, { role, name: show(name) });
  }
  if (maintenanceDatabase && name === maintenanceDatabase) {
    throw new UnsafeDatabaseTarget(`Refusing to use ${role} ${show(name)}: it is the maintenance database`, { role, name: show(name) });
  }
  return name;
}

// ── Server identity ─────────────────────────────────────────────────────────────────────────────
// A correct name is not enough: the same name on a shared server would still be destroyed. The server must be
// positively identified as a FutureForge test server. A custom setting (read with the SQL setting-lookup function) is NOT used for
// this: clients can set such custom parameters for their own session, so it proves nothing. Instead the maintenance
// database carries a protected table that the infrastructure owner creates and owns, and that the test role can
// only read. The schema, table and expected value are constants here on purpose: no environment variable or
// request can redefine what counts as a test server.

export const SERVER_IDENTITY_SCHEMA = "futureforge_guard";
export const SERVER_IDENTITY_TABLE = "environment_identity";
export const SERVER_IDENTITY_COLUMN = "environment_name";
export const SERVER_IDENTITY_VALUE = "futureforge_test";
// Fully qualified, so a same-named table earlier on the search_path cannot shadow it.
export const SERVER_IDENTITY_SQL = `SELECT ${SERVER_IDENTITY_COLUMN} FROM ${SERVER_IDENTITY_SCHEMA}.${SERVER_IDENTITY_TABLE}`;
const NOT_VERIFIED =
  "The PostgreSQL server is not verified as a FutureForge test environment; refusing a destructive test database operation";

/**
 * Throws unless `client` (a connection to the MAINTENANCE database) shows exactly one identity row with the
 * required value. Anything else - no client, missing schema or table, no row, several rows, a wrong or malformed
 * value, a failing query, no permission to read - refuses (fail closed).
 */
export async function assertTestServer(client) {
  if (!client || typeof client.query !== "function") {
    throw new UnsafeDatabaseTarget(NOT_VERIFIED, { reason: "no maintenance connection" });
  }
  let rows;
  try {
    rows = (await client.query(SERVER_IDENTITY_SQL))?.rows;
  } catch {
    throw new UnsafeDatabaseTarget(NOT_VERIFIED, { reason: "identity check failed" });
  }
  if (!Array.isArray(rows) || rows.length === 0) throw new UnsafeDatabaseTarget(NOT_VERIFIED, { reason: "identity missing" });
  if (rows.length !== 1) throw new UnsafeDatabaseTarget(NOT_VERIFIED, { reason: "identity ambiguous" });
  const value = rows[0]?.[SERVER_IDENTITY_COLUMN];
  if (typeof value !== "string" || value !== SERVER_IDENTITY_VALUE) {
    throw new UnsafeDatabaseTarget(NOT_VERIFIED, { reason: "identity mismatch" });
  }
}

// ── Guarded operations ──────────────────────────────────────────────────────────────────────────
// Each validates all of its own targets first, independently of any earlier check by the caller.

const quote = (name) => `"${name}"`; // safe: assertTestDatabase allows only [A-Za-z0-9_]

/** DROP (force) then CREATE `database` from `template`. */
export async function dropAndCloneDatabase(admin, { database, template, maintenanceDatabase = null, attempts = 4, wait = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  assertTestDatabase(database, { role: "target database", maintenanceDatabase });
  assertTestDatabase(template, { role: "template database", maintenanceDatabase });
  if (database === template) throw new UnsafeDatabaseTarget("Cannot refresh a template from itself", { name: show(database) });
  await assertTestServer(admin);
  // `WITH (FORCE)` normally severs lingering sessions in one shot. Very rarely a session that is still shutting
  // down makes it raise 42501; retry briefly rather than failing the whole test.
  let dropError = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${quote(database)} WITH (FORCE)`);
      dropError = null;
      break;
    } catch (err) {
      dropError = err;
      await wait(200 * (attempt + 1));
    }
  }
  if (dropError) throw dropError;
  await admin.query(`CREATE DATABASE ${quote(database)} TEMPLATE ${quote(template)}`);
}

/** CREATE `database` (optionally from `cloneFrom`) if it does not exist yet. */
export async function createDatabaseIfMissing(admin, { database, cloneFrom = null, maintenanceDatabase = null }) {
  assertTestDatabase(database, { role: "database to create", maintenanceDatabase });
  if (cloneFrom !== null && cloneFrom !== undefined) assertTestDatabase(cloneFrom, { role: "template database", maintenanceDatabase });
  await assertTestServer(admin);
  const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [database]);
  if (exists.rowCount) return false;
  await admin.query(cloneFrom ? `CREATE DATABASE ${quote(database)} TEMPLATE ${quote(cloneFrom)}` : `CREATE DATABASE ${quote(database)}`);
  return true;
}

/**
 * TRUNCATE every table except the migrations registry, only if the database the pool is ACTUALLY connected to is
 * a test database. The connected name is asked of the server (not taken from configuration or a caller flag).
 */
export async function truncateTestDatabase(pool, { configuredDatabase, migrationsTable = null, identityClient = null }) {
  assertTestDatabase(configuredDatabase, { role: "configured database" });
  // The identity table lives in the maintenance database, which is not the database being truncated.
  await assertTestServer(identityClient);
  const actual = await pool.query("SELECT current_database() AS name");
  const connected = actual?.rows?.[0]?.name;
  assertTestDatabase(connected, { role: "connected database" });
  if (connected !== configuredDatabase) {
    throw new UnsafeDatabaseTarget("Refusing to truncate: the connected database differs from the configured one", {
      connected: show(connected),
      configured: show(configuredDatabase),
    });
  }
  const r = await pool.query("SELECT tablename FROM pg_tables WHERE schemaname = current_schema()");
  const tables = r.rows.map((row) => row.tablename).filter((name) => name !== migrationsTable);
  if (!tables.length) return 0;
  if (!tables.every((t) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(t))) {
    throw new UnsafeDatabaseTarget("Refusing to truncate: unexpected table name");
  }
  await pool.query(`TRUNCATE TABLE ${tables.map((t) => `"${t}"`).join(", ")} RESTART IDENTITY CASCADE`);
  return tables.length;
}
