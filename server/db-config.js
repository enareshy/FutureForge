import { readFileSync } from "node:fs";
import { assertTestBaseName } from "./db-guard.js";

// PostgreSQL connection configuration.
//
// The application reads connection settings from the standard environment
// variables. `DATABASE_URL` takes precedence; otherwise the discrete PG*
// variables are used. The schema (namespace) defaults to `public` but can be
// overridden with HELIX_DB_SCHEMA for multi-tenant single-database installs.

// TLS to the database, in the vocabulary of libpq's sslmode:
//
//   disable      no TLS
//   require      TLS, certificate not checked (what 1, true and yes always meant here)
//   verify-ca    TLS, certificate must chain to a trusted CA (hostname not checked)
//   verify-full  TLS, certificate must chain to a trusted CA and match the host name
//
// PGSSLROOTCERT names a PEM file with the CA (for example the RDS bundle); without it the system CAs are used. `prefer` and
// `allow` mean "TLS if possible" in libpq, but the driver cannot fall back to plain text, so they are treated as `require`:
// a server without TLS needs an explicit `disable`. An unreadable CA file is an error: a verify mode must never silently
// verify nothing.
export const SSL_MODES = ["disable", "require", "verify-ca", "verify-full"];

export function sslMode(raw) {
  const value = String(raw ?? "").trim().toLowerCase();
  if (value === "" || value === "0" || value === "false" || value === "no" || value === "disable") return "disable";
  if (["1", "true", "yes", "require", "prefer", "allow"].includes(value)) return "require";
  if (value === "verify-ca" || value === "verify-full") return value;
  throw new Error(`Unsupported PGSSL / sslmode '${raw}'. Use one of: ${SSL_MODES.join(", ")}`);
}

export function sslOptions(mode, rootCertPath = "") {
  if (mode === "disable") return undefined;
  if (mode === "require") return { rejectUnauthorized: false };
  const options = { rejectUnauthorized: true };
  if (rootCertPath) {
    try {
      options.ca = readFileSync(rootCertPath, "utf8");
    } catch (error) {
      throw new Error(`PGSSLROOTCERT ${rootCertPath} cannot be read (${error.code || error.message})`);
    }
  }
  if (mode === "verify-ca") options.checkServerIdentity = () => undefined;
  return options;
}

function discrete(database) {
  return {
    host: process.env.PGHOST || "127.0.0.1",
    port: Number(process.env.PGPORT || 5432),
    user: process.env.PGUSER || "helix",
    password: process.env.PGPASSWORD || "helix",
    database,
    ssl: sslOptions(sslMode(process.env.PGSSL), process.env.PGSSLROOTCERT || ""),
  };
}

function fromUrl(url, overrideDatabase) {
  const parsed = new URL(url);
  return {
    host: parsed.hostname,
    port: Number(parsed.port || 5432),
    user: decodeURIComponent(parsed.username || ""),
    password: decodeURIComponent(parsed.password || ""),
    database: overrideDatabase || parsed.pathname.replace(/^\//, "") || "helix",
    // A URL without sslmode keeps its long-standing behaviour: TLS without certificate checks.
    ssl: sslOptions(
      parsed.searchParams.has("sslmode") ? sslMode(parsed.searchParams.get("sslmode")) : "require",
      parsed.searchParams.get("sslrootcert") || process.env.PGSSLROOTCERT || ""
    ),
  };
}

// Connection settings for a named database. `database` defaults to the
// configured primary database.
export function databaseConfig(database) {
  if (process.env.DATABASE_URL) {
    return fromUrl(process.env.DATABASE_URL, database || undefined);
  }
  return discrete(database || process.env.PGDATABASE || "helix");
}

// The namespace used for the primary schema. Validated so it can be safely
// interpolated into `search_path`.
export function databaseSchema() {
  const schema = process.env.HELIX_DB_SCHEMA || "public";
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(schema)) {
    throw new Error(`Invalid HELIX_DB_SCHEMA value: ${schema}`);
  }
  return schema;
}

// Database used by the automated test suite. The suite keeps a schema-only and
// a fully seeded template database, and hands each test a physical clone of the
// appropriate template, giving per-test isolation without rebuilding the
// 495-table schema or replaying the seed for every test.
export function testDatabaseName() {
  // An unset variable uses the default; a set one must be valid, even if empty, so a typo never falls back silently.
  const base = process.env.HELIX_TEST_DB === undefined ? "helix_test_shared" : process.env.HELIX_TEST_DB;
  return assertTestBaseName(base);
}

export function poolMax() {
  return Number(process.env.PG_POOL_MAX || 5);
}

function envMilliseconds(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

// Per-statement ceiling enforced by PostgreSQL (`statement_timeout`) for
// application queries. A runaway statement is cancelled by the server instead
// of pinning a worker connection — and, because the synchronous bridge blocks
// the main thread, instead of stalling the whole process. Bootstrap work
// (schema creation, migration, seeding) runs exempt. 0 disables the ceiling.
export function statementTimeout() {
  return envMilliseconds("PG_STATEMENT_TIMEOUT", 60000);
}

// Main-thread bridge wait. Kept just above the statement timeout so the
// database's own cancellation error is what normally surfaces; this is the
// last-resort guard when PostgreSQL itself stops responding. 0 waits forever.
export function bridgeTimeout() {
  const explicit = envMilliseconds("PG_BRIDGE_TIMEOUT", null);
  if (explicit !== null) return explicit;
  const statement = statementTimeout();
  return statement > 0 ? statement + 15000 : 120000;
}

// Schema/seed bootstrap is long-running by nature (the full 496-table schema is
// applied in one statement). These operations are exempt from the statement
// timeout and get a much larger bridge budget.
export function bootstrapTimeout() {
  return envMilliseconds("PG_BOOTSTRAP_TIMEOUT", 300000);
}
