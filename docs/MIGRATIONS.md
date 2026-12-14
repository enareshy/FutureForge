# Database migrations

The database schema is a set of numbered SQL files in [server/migrations/](../server/migrations/). A small runner
([runner.ts](../server/migrations/runner.ts)) applies the ones a database has not seen and records each in a ledger.
Every deployment (SaaS, dedicated, air-gapped) runs the same files in the same order.

## The rules

1. **Forward-only.** There is no "down". To undo a change, write a new migration that does it.
2. **Never edit an applied migration.** Once a file has merged to `main`, it is frozen. The runner stores a checksum of
   every applied file and **refuses to start** if one differs. Fix mistakes with a new migration.
3. **Expand, then contract.** Add the new column, table or index in one migration and ship code that works with both
   shapes. Remove the old one in a later migration, after nothing reads it.
4. **One file, one number.** Files are named `NNNN_what_it_does.sql`: four digits, then lower-case words joined by
   underscores (`0002_add_record_header.sql`). Numbers run 1, 2, 3 with no gap and no duplicate; a misnamed `.sql` file
   in the folder is an error, so it can never be silently skipped.
5. **Plain SQL, one transaction per file.** Each pending file is applied in its own transaction, recorded in the ledger in
   that same transaction, under one advisory lock for the whole run. A failing file leaves the database as it was before
   that file; files already applied in the same run stay applied, and the next run resumes at the failed one. Keep each
   file small enough to be one logical change; very wide changes (such as converting every timestamp column) are split
   across several files so no single transaction needs more locks than PostgreSQL allows. Statements PostgreSQL cannot run
   inside a transaction (`CREATE INDEX CONCURRENTLY`, `VACUUM`) do not work in a migration yet. Do not use them; raise it
   if you need one.

## Adding a migration

1. Create `server/migrations/000N_short_description.sql` with the next number. Write idempotent-safe, plain SQL.
2. Run the server tests. The test databases are rebuilt automatically when the migration files change.
3. Commit the file with the change that needs it. Never reuse or renumber a number that is on `main`.

If two branches both add `0002`, the second one to merge renumbers its file to `0003` **before** it merges. A number is
only final once it is on `main`.

## What the runner does

At server, worker and script start-up (`migrate(db)` in [db.js](../server/db.js)), and when the test harness builds its
template databases, the runner:

1. Takes an advisory lock, so any number of processes can start together; the first applies, the rest find nothing to do.
2. Creates the ledger table `schema_migration_files` if it is missing: `number`, `name`, `checksum`, `adopted`, `applied_at`.
3. **Checks the ledger against the files** and stops with a `MigrationError` before touching anything if:
   - `MIGRATION_CHANGED`: an applied file's checksum differs from the one recorded (or its name differs);
   - `MIGRATION_MISSING`: an applied migration's file is gone;
   - `MIGRATION_ORDER`: a lower-numbered migration is unapplied while a higher one is applied.
4. Applies each pending file in order and records its checksum, then runs the start-up sentinel rows, then commits.
   If any file fails, everything rolls back and the error names the file (`MIGRATION_FAILED`).

The checksum is a SHA-256 of the file with `\r\n` changed to `\n`, so a Windows checkout and a Linux checkout agree.

A refused start looks like this and the process exits:

```
Migration 0001_baseline.sql was changed after it was applied (recorded checksum 3f2a..., file checksum 91bc...).
Applied migrations are never edited; put the change in a new migration.
```

## Migration 0001 and databases that already exist

`0001_baseline.sql` is the whole schema exactly as it stood before numbered migrations existed (the old `schema.sql`,
`schema-indexes.sql` and `schema-search-indexes.sql`, joined). It is written to be re-runnable, as it always was.

- **Empty database:** 0001 runs and builds the schema.
- **Database built by the old code at the last old version (`postgres_069`):** it already has that schema. The runner
  records 0001 as `adopted = true` without running it.
- **Database from an older version:** 0001 runs over it, as the old code did on every version bump, and brings it up to
  the baseline.

The old ledger table `schema_migrations` and its start-up rows are kept as they were, because backups and tools read
them. The constant `LEGACY_BASELINE_VERSION` in `db.js` is frozen at `postgres_069` for this; do not change it.

## Checking a schema

[server/tests/schema-snapshot.js](../server/tests/schema-snapshot.js) reads the catalogue and produces one line per
object (`kind`, `name`, hash of the definition), so two schemas can be compared and a difference names the exact
object. The committed baseline
[schema-baseline-postgres_069.snapshot](../server/tests/fixtures/schema-baseline-postgres_069.snapshot) was captured from
a database built by the old code; `migrations-schema.test.js` proves that an empty database plus the migrations has no
difference from it. The only table not in the comparison is the runner's own ledger.

To snapshot any database by hand:

```
PGHOST=... PGPORT=... PGUSER=... PGPASSWORD=... node scripts/schema-snapshot.js <database> <output-file> [excluded-table ...]
```

## Looking at what is applied

```sql
SELECT number, name, adopted, applied_at, left(checksum, 12) AS checksum FROM schema_migration_files ORDER BY number;
```

## Tests

| File | What it proves |
|---|---|
| `server/tests/migrations-runner.test.js` | file loading and naming rules; ordering; per-file rollback and resume; a changed or missing file is refused; adoption; two processes at once |
| `server/tests/migrations-schema.test.js` | empty database + migrations = the baseline schema; a changed migration stops a real start-up |

## Timestamps (data model phase 1, step 3b)

Migrations 0002-0008 turned every `*_at` TEXT column (1,344 of them) into `timestamptz`. 0002 only checks: it scans every
value and stops with the list of offending `table.column` names if any cannot be read as a timestamp, before anything is
changed. 0003-0008 convert the tables in alphabetical ranges, one transaction each (one transaction cannot hold the locks
for the whole schema). A value without a zone is read as UTC, which is how it was written; an empty string becomes NULL;
a text default becomes `now()`; a CHECK across several converted columns is set aside and put back unchanged.

What the application sees did not change: the database driver returns a timestamp as UTC text, `YYYY-MM-DD HH:MM:SS`
(`server/pg-types.js`), every session runs in UTC, and a parameter in that form or in ISO-8601 compares correctly. Rules for new
code: use `now()` in SQL, never `to_char(now()...)`; bucket by day with `to_char(col AT TIME ZONE 'UTC', 'YYYY-MM-DD')`,
never `left(col, 10)`; never compare a timestamp column with `''`.


## JSON columns (data model phase 1, step 3c)

Migrations 0009-0015 turned every `*_json` TEXT column (670) into `jsonb`. 0009 only checks: every value must be valid
JSON or it stops, naming each `table.column` and how many values, before anything is changed. 0010-0015 convert in table
ranges, one transaction each. An empty string becomes NULL where the column allows it and the JSON value `null` where it does not; a text
default becomes the same JSON value. A trigram search index (`gin_trgm_ops`) cannot index jsonb, so it is rebuilt on the
text form: search with `column::text ILIKE ?` (and `lower(column::text)`).

What the application sees is still text: the driver returns jsonb unparsed (`server/pg-types.js`) and every caller
`JSON.parse`s it as before. Two things differ from stored TEXT: PostgreSQL writes the JSON normalised (a space after `:` and
`,`, keys in its own order, duplicate keys collapsed), so never match JSON by its text (use `column @> '{"k": true}'`), and
never rely on key order.
