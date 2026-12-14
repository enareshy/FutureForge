// Numbered, forward-only SQL migrations and the small runner that applies them.
// See docs/MIGRATIONS.md for the guide.
//
// This file only uses TypeScript syntax that Node can strip (annotations, interfaces, `import type`), so it runs
// directly with no build step. Keep it that way: no enums, no parameter properties, no namespaces.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface Migration {
  number: number;
  name: string;
  file: string;
  sql: string;
  checksum: string;
}

/** What the runner needs from a database connection: a `pg` Client or PoolClient fits. */
export interface Queryable {
  query(text: string, params?: unknown[]): Promise<{ rows: any[]; rowCount: number | null }>;
}

export interface LegacyBaseline {
  /** The old ledger table the pre-migration code kept (`schema_migrations`). */
  table: string;
  /** The name that old ledger carries once the baseline schema is in place (`postgres_069`). */
  name: string;
}

export interface ApplyOptions {
  ledgerTable?: string;
  /** A database that already has the baseline schema, installed by the old code, is adopted instead of re-run. */
  legacyBaseline?: LegacyBaseline | null;
  /** Idempotent SQL run in the same transaction after the migrations (the startup sentinel rows). */
  afterSql?: string;
  /** Held for the duration of the run so two processes starting together cannot race. */
  lockKey?: number;
}

export interface ApplyResult {
  applied: number[];
  adopted: number[];
  current: number;
}

export const DEFAULT_LEDGER_TABLE = "schema_migration_files";
export const DEFAULT_LOCK_KEY = 771289;

const FILE_PATTERN = /^(\d{4})_([a-z0-9]+(?:_[a-z0-9]+)*)\.sql$/;
const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

/** Raised for every refusal, so callers can tell a deliberate stop from an unexpected failure. */
export class MigrationError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "MigrationError";
    this.code = code;
  }
}

/** SHA-256 of the file text with line endings normalised, so Windows and Linux checkouts agree. */
export function checksumOf(sql: string): string {
  return createHash("sha256").update(sql.replace(/\r\n/g, "\n")).digest("hex");
}

/**
 * Reads and validates the migration files in `dir`: `NNNN_name.sql`, numbered 1, 2, 3 ... with no gap and no
 * duplicate. Any other `.sql` file in the folder is an error, so a misnamed migration is never silently ignored.
 */
export function loadMigrations(dir: string): Migration[] {
  const migrations: Migration[] = [];
  for (const file of readdirSync(dir).filter((f) => f.toLowerCase().endsWith(".sql")).sort()) {
    const match = FILE_PATTERN.exec(file);
    if (!match) throw new MigrationError("MIGRATION_FILE_NAME", `Migration file "${file}" must be named NNNN_name.sql (four digits, lower-case words joined by underscores)`);
    const sql = readFileSync(join(dir, file), "utf8");
    migrations.push({ number: Number(match[1]), name: match[2], file, sql, checksum: checksumOf(sql) });
  }
  migrations.forEach((m, index) => {
    if (m.number !== index + 1) {
      throw new MigrationError("MIGRATION_SEQUENCE", `Migration numbers must run 1, 2, 3 ... without a gap or a duplicate; expected ${String(index + 1).padStart(4, "0")} but found "${m.file}"`);
    }
  });
  return migrations;
}

/** A short token that changes whenever any migration file is added or changed; names the test templates. */
export function migrationsToken(migrations: Migration[]): string {
  const last = migrations.length ? String(migrations[migrations.length - 1].number).padStart(4, "0") : "0000";
  const all = createHash("sha256").update(migrations.map((m) => `${m.number}:${m.checksum}`).join("\n")).digest("hex");
  return `m${last}_${all.slice(0, 8)}`;
}

interface LedgerRow {
  number: number;
  name: string;
  checksum: string;
}

/**
 * Brings the database up to date with `migrations`, under an advisory lock held for the whole run.
 *
 * Each migration file is applied in its own transaction: a failing file leaves the database exactly as it was before
 * that file (earlier files of the same run stay applied and recorded, so the next run resumes where this one stopped).
 * One transaction per file also keeps a very large change (such as converting every timestamp column) from needing
 * more locks than a single transaction is allowed to hold.
 *
 * Refuses, before applying anything, when the ledger and the files disagree:
 *   MIGRATION_CHANGED  an applied migration's file differs from what was applied
 *   MIGRATION_MISSING  an applied migration has no file any more
 *   MIGRATION_ORDER    a lower-numbered migration is unapplied while a higher one is applied
 */
export async function applyMigrations(client: Queryable, migrations: Migration[], options: ApplyOptions = {}): Promise<ApplyResult> {
  const ledger = options.ledgerTable ?? DEFAULT_LEDGER_TABLE;
  if (!IDENTIFIER.test(ledger)) throw new MigrationError("MIGRATION_LEDGER_NAME", `Invalid ledger table name: ${ledger}`);
  const result: ApplyResult = { applied: [], adopted: [], current: 0 };
  const lockKey = options.lockKey ?? DEFAULT_LOCK_KEY;
  let failing: Migration | null = null;

  const rollback = async () => {
    try {
      await client.query("ROLLBACK");
    } catch {
      /* the connection is unusable; the caller discards it */
    }
  };

  await client.query("SELECT pg_advisory_lock($1)", [lockKey]);
  try {
    await client.query("BEGIN");
    let pending: Migration[];
    let adoptable = false;
    try {
      await client.query("SET LOCAL statement_timeout = 0");
      await client.query(
        `CREATE TABLE IF NOT EXISTS ${ledger} (
           number integer PRIMARY KEY CHECK (number > 0),
           name text NOT NULL,
           checksum text NOT NULL,
           adopted boolean NOT NULL DEFAULT false,
           applied_at timestamptz NOT NULL DEFAULT now()
         )`
      );
      const recorded: LedgerRow[] = (await client.query(`SELECT number, name, checksum FROM ${ledger} ORDER BY number`)).rows;
      const byNumber = new Map(migrations.map((m) => [m.number, m]));

      for (const row of recorded) {
        const file = byNumber.get(row.number);
        if (!file) throw new MigrationError("MIGRATION_MISSING", `Migration ${String(row.number).padStart(4, "0")}_${row.name} was applied to this database but its file is missing`);
        if (file.checksum !== row.checksum || file.name !== row.name) {
          throw new MigrationError(
            "MIGRATION_CHANGED",
            `Migration ${file.file} was changed after it was applied (recorded checksum ${row.checksum.slice(0, 12)}, file checksum ${file.checksum.slice(0, 12)}). ` +
              "Applied migrations are never edited; put the change in a new migration."
          );
        }
      }
      const appliedNumbers = new Set(recorded.map((r) => r.number));
      const highest = recorded.length ? recorded[recorded.length - 1].number : 0;
      for (const m of migrations) {
        if (m.number < highest && !appliedNumbers.has(m.number)) {
          throw new MigrationError("MIGRATION_ORDER", `Migration ${m.file} is not applied but a later one is; migrations are applied strictly in order`);
        }
      }

      const first = migrations[0];
      if (first && recorded.length === 0 && options.legacyBaseline) {
        const legacy = options.legacyBaseline;
        if (!IDENTIFIER.test(legacy.table)) throw new MigrationError("MIGRATION_LEDGER_NAME", `Invalid legacy ledger table name: ${legacy.table}`);
        const present = (await client.query("SELECT to_regclass($1) AS r", [legacy.table])).rows[0].r;
        if (present) adoptable = (await client.query(`SELECT 1 FROM ${legacy.table} WHERE name = $1`, [legacy.name])).rows.length > 0;
      }
      pending = migrations.filter((m) => !appliedNumbers.has(m.number));
      await client.query("COMMIT");
    } catch (err) {
      await rollback();
      throw err;
    }

    for (const m of pending) {
      failing = m;
      await client.query("BEGIN");
      try {
        await client.query("SET LOCAL statement_timeout = 0");
        if (m.number === 1 && adoptable) {
          await client.query(`INSERT INTO ${ledger} (number, name, checksum, adopted) VALUES ($1, $2, $3, true)`, [m.number, m.name, m.checksum]);
          result.adopted.push(m.number);
        } else {
          await client.query(m.sql);
          await client.query(`INSERT INTO ${ledger} (number, name, checksum) VALUES ($1, $2, $3)`, [m.number, m.name, m.checksum]);
          result.applied.push(m.number);
        }
        await client.query("COMMIT");
      } catch (err) {
        await rollback();
        throw err;
      }
      failing = null;
    }
    if (options.afterSql) {
      await client.query("BEGIN");
      try {
        await client.query(options.afterSql);
        await client.query("COMMIT");
      } catch (err) {
        await rollback();
        throw err;
      }
    }
    result.current = migrations.length ? migrations[migrations.length - 1].number : 0;
    return result;
  } catch (err) {
    if (err instanceof MigrationError) throw err;
    const where = failing ? `Migration ${(failing as Migration).file} failed and was rolled back: ` : "";
    const wrapped = new MigrationError("MIGRATION_FAILED", `${where}${(err as Error).message}`);
    (wrapped as Error & { cause?: unknown }).cause = err;
    throw wrapped;
  } finally {
    try {
      await client.query("SELECT pg_advisory_unlock($1)", [lockKey]);
    } catch {
      /* the session is gone, which releases the lock */
    }
  }
}
