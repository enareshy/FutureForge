// Numbered migrations: the schema they build is today's schema, and start-up refuses a changed migration
// (data-model phase 1, step 2). See docs/MIGRATIONS.md.
//
// The test database is built by the same runner as production: the schema template is created from an EMPTY database by
// applying every migration. Its catalogue is compared, object by object, with a snapshot captured from a database built
// by the old "re-apply schema.sql" code (server/tests/fixtures/schema-baseline-postgres_069.snapshot).
// REQUIRES the dedicated PostgreSQL test instance (openTestDatabase refuses anything else).
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import pg from "pg";
import { openTestDatabase, queryOne, queryAll } from "../db.js";
import { databaseConfig } from "../db-config.js";
import { loadMigrations } from "../migrations/runner.ts";
import { snapshotSchema, diffSnapshots } from "./schema-snapshot.js";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const BASELINE = fileURLToPath(new URL("./fixtures/schema-baseline-postgres_069.snapshot", import.meta.url));
// The runner's own ledger is the one table migration 0001 does not (and cannot) contain.
const RUNNER_OWNED = ["schema_migration_files"];

describe("migration 0001 reproduces today's schema", () => {
  let db;
  let client;

  before(async () => {
    db = openTestDatabase();
    const name = queryOne(db, "SELECT current_database() AS d").d;
    client = new pg.Client(databaseConfig(name));
    await client.connect();
  });

  after(async () => {
    await client?.end();
    db?.close();
  });

  test("an empty database plus all migrations differs from the baseline only by later migrations' deliberate changes", async () => {
    const expected = readFileSync(BASELINE, "utf8").split(/\r?\n/).filter((line) => line && !line.startsWith("#"));
    const actual = await snapshotSchema(client, { excludeTables: RUNNER_OWNED });
    const differences = diffSnapshots(expected, actual);
    // Migrations 0002-0015 turn every "*_at" TEXT column into timestamptz and every "*_json" into jsonb (data model phase 1, steps 3b and 3c); nothing else may differ.
    // Migrations 0016 and 0017 (steps 5 and 6) add the meta-model registry (registry_*) and records, relations, BOM lines and the outbox (record*): every object they add is named that way and nothing existing changes. Migration 0024 (D1) adds the personas tables (persona*). Migration 0025 (D3) adds the sales quote tables (sales_*). Migration 0026 (D4) adds the plan preview tables (plan_*). Migration 0028 (D6) adds the in-transit columns of order schedules (shipped_at, carrier, tracking_ref, expected_at, shipped_by). Migration 0029 (D7) adds the step outcome and quality-check columns and the dispatch form values. Migration 0030 (D8) adds floor_plan_images (named for the plan: it matches plan_). Migrations 0034 to 0036 (D15, D18, D21) add the game's own tables: quest_snoozes, event_runs, reward_events, person_levels and reward_cursors; migration 0037 adds user_view_modes. Migration 0038 lets a service request name a machine instead of a serial: serial_id may be empty, and resource_id with its key, check and index are added. Migration 0039 adds projects and its tables (project_*), and a project_id column with its key and index on the eight project-owned tables. Migration 0040 adds the reminder columns of sales_quotes (named sales_: last_reminded_at, last_reminded_by with its key, reminder_count); migration 0041 adds its resend columns (resend_note, resent_at, resent_by, rejected_for, rejected_by, with their keys).
    const unexpected = differences.filter((d) => !/^changed: column \S+\.[a-z0-9_]*_(at|json)$|^changed: column mes_service_requests\.serial_id$|^changed: index \S+\.idx_trgm_\w*json\w*$|^extra: .*(registry_|record|persona|sales_|plan_|mission_days|factory_layout|layout_|quest_snooze|event_runs|reward_|person_levels|user_view_modes)|^extra: +(column|constraint) proc_order_schedules\.(shipped_at|carrier|tracking_ref|expected_on|shipped_by|proc_order_schedules_shipped_by_fkey)|^extra: +(column|constraint) (mes_operation_steps\.quality_check|mes_execution_steps\.(outcome|reason|mes_execution_steps_outcome_check)|mes_dispatch_lists\.form_values)|^extra: +(column|constraint|index) mes_service_requests\.(resource_id|mes_service_requests_one_subject|mes_service_requests_resource_id_fkey|mes_service_requests_resource_idx)$|^extra: +\S+ (projects|project_members|project_products|project_expenses|project_allocations)($|\.)|^extra: +sequence (projects|project_expenses|project_allocations)_id_seq$|^extra: +(column|constraint|index) (sales_quotes|ap_demand|requirements|pdm_items|mes_work_orders|quality_issues|mes_dispatch_lists|mes_service_requests)\.(project_id|(sales_quotes|ap_demand|requirements|pdm_items|mes_work_orders|quality_issues|mes_dispatch_lists|mes_service_requests)_project_id_fkey|(sales_quotes|ap_demand|requirements|pdm_items|mes_work_orders|quality_issues|mes_dispatch_lists|mes_service_requests)_project_idx)$/.test(d));
    assert.deepEqual(unexpected.slice(0, 20), [], `${unexpected.length} unexpected schema difference(s) from the baseline`);
    const added = differences.filter((d) => /^extra: .*(registry_|record|persona|sales_|plan_|mission_days|factory_layout|layout_|quest_snooze|event_runs|reward_|person_levels|user_view_modes)|^extra: +(column|constraint) proc_order_schedules\.(shipped_at|carrier|tracking_ref|expected_on|shipped_by|proc_order_schedules_shipped_by_fkey)|^extra: +(column|constraint) (mes_operation_steps\.quality_check|mes_execution_steps\.(outcome|reason|mes_execution_steps_outcome_check)|mes_dispatch_lists\.form_values)|^extra: +(column|constraint|index) mes_service_requests\.(resource_id|mes_service_requests_one_subject|mes_service_requests_resource_id_fkey|mes_service_requests_resource_idx)$|^extra: +\S+ (projects|project_members|project_products|project_expenses|project_allocations)($|\.)|^extra: +sequence (projects|project_expenses|project_allocations)_id_seq$|^extra: +(column|constraint|index) (sales_quotes|ap_demand|requirements|pdm_items|mes_work_orders|quality_issues|mes_dispatch_lists|mes_service_requests)\.(project_id|(sales_quotes|ap_demand|requirements|pdm_items|mes_work_orders|quality_issues|mes_dispatch_lists|mes_service_requests)_project_id_fkey|(sales_quotes|ap_demand|requirements|pdm_items|mes_work_orders|quality_issues|mes_dispatch_lists|mes_service_requests)_project_idx)$/.test(d)).length;
    assert.ok(added > 0);
    assert.equal(actual.length, expected.length + added);
  });

  test("the runner recorded every migration file with its checksum", () => {
    const files = loadMigrations(fileURLToPath(new URL("../migrations/", import.meta.url)));
    const rows = queryAll(db, "SELECT number, name, checksum, adopted FROM schema_migration_files ORDER BY number");
    assert.deepEqual(rows.map((r) => [r.number, r.name, r.checksum]), files.map((m) => [m.number, m.name, m.checksum]));
    assert.equal(rows[0].adopted, false, "a database built from empty runs 0001; it does not adopt it");
  });

  test("the legacy ledger and start-up sentinels are still in place for backups and tools", () => {
    assert.ok(queryOne(db, "SELECT 1 AS ok FROM schema_migrations WHERE name = 'postgres_069'"));
    assert.equal(queryOne(db, "SELECT count(*)::int AS c FROM password_policy").c, 1);
  });

  test("the baseline snapshot itself is not empty or truncated", () => {
    const text = readFileSync(BASELINE, "utf8");
    assert.match(text, /^# schema snapshot \(PostgreSQL \d+\)/);
    const lines = text.split(/\r?\n/).filter((line) => line && !line.startsWith("#"));
    assert.ok(lines.length > 18000, `only ${lines.length} objects`);
    assert.ok(lines.some((l) => l.startsWith("table\tpdm_items\t")));
    assert.ok(lines.some((l) => l.startsWith("table\tbom_lines\t")));
  });
});

describe("start-up refuses a changed migration", () => {
  let db;
  let name;
  let admin;

  before(async () => {
    db = openTestDatabase();
    name = queryOne(db, "SELECT current_database() AS d").d;
    admin = new pg.Client(databaseConfig(name));
    await admin.connect();
  });

  after(async () => {
    await admin?.query("UPDATE schema_migration_files SET checksum = $1 WHERE number = 1", [loadMigrations(fileURLToPath(new URL("../migrations/", import.meta.url)))[0].checksum]).catch(() => {});
    await admin?.end();
    db?.close();
  });

  // The same two calls the server makes on start-up (server/index.js bootstrap), in a separate process pointed at the clone.
  // A script file, not `node -e`: the database worker thread does not start under eval.
  const scriptDir = mkdtempSync(join(tmpdir(), "ff-startup-"));
  const script = join(scriptDir, "start.mjs");
  writeFileSync(
    script,
    [
      `import { openDatabase, migrate } from ${JSON.stringify(pathToFileURL(join(ROOT, "server", "db.js")).href)};`,
      'const db = openDatabase(); migrate(db); console.log("STARTED"); db.close();',
    ].join("\n")
  );
  after(() => rmSync(scriptDir, { recursive: true, force: true }));
  const start = () =>
    spawnSync(process.execPath, [script], { cwd: ROOT, env: { ...process.env, PGDATABASE: name, FILE_STORAGE_PROVIDER: "memory" }, encoding: "utf8", timeout: 120000 });

  test("an untouched database starts", () => {
    const result = start();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /STARTED/);
  });

  test("a database whose applied 0001 was recorded with a different checksum does not start", async () => {
    await admin.query("UPDATE schema_migration_files SET checksum = 'tampered' WHERE number = 1");
    const result = start();
    assert.notEqual(result.status, 0, "start-up must fail");
    assert.doesNotMatch(result.stdout, /STARTED/);
    assert.match(result.stderr, /0001_baseline\.sql was changed after it was applied/);
  });
});
