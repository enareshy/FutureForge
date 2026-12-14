// Numbered migrations: the runner's behaviour (data-model phase 1, step 2). See docs/MIGRATIONS.md.
//
// The runner is exercised with tiny throw-away migration sets against a scratch clone of the test database, each test
// with its own ledger table, so nothing here touches the real `schema_migration_files` ledger.
// REQUIRES the dedicated PostgreSQL test instance (openTestDatabase refuses anything else).
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { openTestDatabase, queryOne } from "../db.js";
import { databaseConfig } from "../db-config.js";
import { applyMigrations, checksumOf, loadMigrations, migrationsToken, MigrationError } from "../migrations/runner.ts";

const REAL_DIR = fileURLToPath(new URL("../migrations/", import.meta.url));

function folder(files) {
  const dir = mkdtempSync(join(tmpdir(), "ff-migrations-"));
  for (const [name, sql] of Object.entries(files)) writeFileSync(join(dir, name), sql);
  return dir;
}

describe("loading migration files", () => {
  const dirs = [];
  const make = (files) => {
    const dir = folder(files);
    dirs.push(dir);
    return dir;
  };
  after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

  test("the real migrations folder is a gap-free sequence that starts with the baseline", () => {
    const migrations = loadMigrations(REAL_DIR);
    assert.ok(migrations.length >= 1);
    assert.equal(migrations[0].file, "0001_baseline.sql");
    migrations.forEach((m, i) => assert.equal(m.number, i + 1));
  });

  test("files load in number order with a checksum", () => {
    const loaded = loadMigrations(make({ "0002_second.sql": "SELECT 2;", "0001_first.sql": "SELECT 1;" }));
    assert.deepEqual(loaded.map((m) => [m.number, m.name]), [[1, "first"], [2, "second"]]);
    assert.equal(loaded[0].checksum, checksumOf("SELECT 1;"));
  });

  test("a gap, a duplicate number or a misnamed file is refused", () => {
    assert.throws(() => loadMigrations(make({ "0001_a.sql": "x", "0003_c.sql": "x" })), (e) => e.code === "MIGRATION_SEQUENCE");
    assert.throws(() => loadMigrations(make({ "0001_a.sql": "x", "0001_b.sql": "x" })), (e) => e.code === "MIGRATION_SEQUENCE");
    assert.throws(() => loadMigrations(make({ "0001_a.sql": "x", "2_late.sql": "x" })), (e) => e.code === "MIGRATION_FILE_NAME");
    assert.throws(() => loadMigrations(make({ "0001_Bad Name.sql": "x" })), (e) => e.code === "MIGRATION_FILE_NAME");
  });

  test("the checksum ignores line endings, so Windows and Linux checkouts agree", () => {
    assert.equal(checksumOf("a\r\nb\r\n"), checksumOf("a\nb\n"));
    assert.notEqual(checksumOf("a\nb\n"), checksumOf("a\nB\n"));
  });

  test("the template token changes when any migration changes", () => {
    const one = migrationsToken(loadMigrations(make({ "0001_a.sql": "SELECT 1;" })));
    const changed = migrationsToken(loadMigrations(make({ "0001_a.sql": "SELECT 2;" })));
    const added = migrationsToken(loadMigrations(make({ "0001_a.sql": "SELECT 1;", "0002_b.sql": "SELECT 1;" })));
    assert.equal(new Set([one, changed, added]).size, 3);
  });
});

describe("applying migrations", () => {
  let db;
  let client;
  const dirs = [];
  let counter = 0;
  const ledger = () => `test_ledger_${process.pid}_${++counter}`;
  const make = (files) => {
    const dir = folder(files);
    dirs.push(dir);
    return loadMigrations(dir);
  };
  const exists = async (table) => (await client.query("SELECT to_regclass($1) AS r", [table])).rows[0].r !== null;

  before(async () => {
    db = openTestDatabase();
    const name = queryOne(db, "SELECT current_database() AS d").d;
    client = new pg.Client(databaseConfig(name));
    await client.connect();
  });

  after(async () => {
    await client?.end();
    db?.close();
    dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true }));
  });

  test("applies pending migrations in order, records each with its checksum, and does nothing the second time", async () => {
    const table = ledger();
    const t1 = `mig_t1_${table}`;
    const t2 = `mig_t2_${table}`;
    const migrations = make({ "0001_first.sql": `CREATE TABLE ${t1} (id int PRIMARY KEY);`, "0002_second.sql": `CREATE TABLE ${t2} (id int REFERENCES ${t1}(id));` });
    const first = await applyMigrations(client, migrations, { ledgerTable: table });
    assert.deepEqual(first, { applied: [1, 2], adopted: [], current: 2 });
    const rows = (await client.query(`SELECT number, name, checksum, adopted FROM ${table} ORDER BY number`)).rows;
    assert.deepEqual(rows.map((r) => [r.number, r.name, r.adopted]), [[1, "first", false], [2, "second", false]]);
    assert.deepEqual(rows.map((r) => r.checksum), migrations.map((m) => m.checksum));

    const again = await applyMigrations(client, migrations, { ledgerTable: table });
    assert.deepEqual(again, { applied: [], adopted: [], current: 2 });
  });

  test("a new migration added later is the only one applied", async () => {
    const table = ledger();
    const tableA = `mig_a_${table}`;
    const tableB = `mig_b_${table}`;
    await applyMigrations(client, make({ "0001_a.sql": `CREATE TABLE ${tableA} (id int);` }), { ledgerTable: table });
    const result = await applyMigrations(client, make({ "0001_a.sql": `CREATE TABLE ${tableA} (id int);`, "0002_b.sql": `CREATE TABLE ${tableB} (id int);` }), { ledgerTable: table });
    assert.deepEqual(result.applied, [2]);
    assert.ok(await exists(tableB));
  });

  test("REFUSES to run when an applied migration file has changed, and changes nothing", async () => {
    const table = ledger();
    const marker = `mig_changed_${table}`;
    await applyMigrations(client, make({ "0001_a.sql": `CREATE TABLE ${marker} (id int);` }), { ledgerTable: table });
    const edited = make({ "0001_a.sql": `CREATE TABLE ${marker} (id int, extra text);`, "0002_b.sql": `CREATE TABLE ${marker}_two (id int);` });
    await assert.rejects(applyMigrations(client, edited, { ledgerTable: table }), (err) => {
      assert.ok(err instanceof MigrationError);
      assert.equal(err.code, "MIGRATION_CHANGED");
      assert.match(err.message, /0001_a\.sql was changed after it was applied/);
      return true;
    });
    assert.equal(await exists(`${marker}_two`), false, "the later migration was not applied either");
    assert.equal((await client.query(`SELECT count(*)::int AS c FROM ${table}`)).rows[0].c, 1);
  });

  test("REFUSES to run when an applied migration's file is missing", async () => {
    const table = ledger();
    await applyMigrations(client, make({ "0001_a.sql": "SELECT 1;", "0002_b.sql": "SELECT 1;" }), { ledgerTable: table });
    await assert.rejects(applyMigrations(client, make({ "0001_a.sql": "SELECT 1;" }), { ledgerTable: table }), (err) => err.code === "MIGRATION_MISSING");
  });

  test("REFUSES to apply a migration that sits below one already applied", async () => {
    const table = ledger();
    const migrations = make({ "0001_a.sql": "SELECT 1;", "0002_b.sql": "SELECT 1;" });
    await applyMigrations(client, migrations, { ledgerTable: table });
    await client.query(`DELETE FROM ${table} WHERE number = 1`);
    await assert.rejects(applyMigrations(client, migrations, { ledgerTable: table }), (err) => err.code === "MIGRATION_ORDER");
  });

  test("a failing migration rolls back its own file, names it, and leaves earlier files applied so the run can resume", async () => {
    const table = ledger();
    const ok = `mig_ok_${table}`;
    const migrations = make({ "0001_ok.sql": `CREATE TABLE ${ok} (id int);`, "0002_broken.sql": "CREATE TABLE this_is (;" });
    await assert.rejects(applyMigrations(client, migrations, { ledgerTable: table }), (err) => {
      assert.equal(err.code, "MIGRATION_FAILED");
      assert.match(err.message, /0002_broken\.sql failed and was rolled back/);
      return true;
    });
    assert.equal(await exists(ok), true, "the first file was committed on its own");
    assert.deepEqual((await client.query(`SELECT number FROM ${table} ORDER BY number`)).rows.map((r) => r.number), [1], "only the first is recorded");
    // Fixed file: the next run applies just the one that failed.
    const fixed = make({ "0001_ok.sql": `CREATE TABLE ${ok} (id int);`, "0002_broken.sql": "SELECT 1;" });
    assert.deepEqual((await applyMigrations(client, fixed, { ledgerTable: table })).applied, [2]);
  });

  test("a database that already has the legacy baseline is adopted, not re-run", async () => {
    const table = ledger();
    const legacy = `legacy_${table}`;
    await client.query(`CREATE TABLE ${legacy} (name text)`);
    await client.query(`INSERT INTO ${legacy} VALUES ('postgres_069')`);
    const probe = `mig_probe_${table}`;
    const migrations = make({ "0001_baseline.sql": `CREATE TABLE ${probe} (id int);`, "0002_next.sql": `CREATE TABLE ${probe}_next (id int);` });
    const result = await applyMigrations(client, migrations, { ledgerTable: table, legacyBaseline: { table: legacy, name: "postgres_069" } });
    assert.deepEqual(result, { applied: [2], adopted: [1], current: 2 });
    assert.equal(await exists(probe), false, "0001 was recorded, not executed");
    assert.equal((await client.query(`SELECT adopted FROM ${table} WHERE number = 1`)).rows[0].adopted, true);
    // Once adopted, a later edit of 0001 is caught like any other.
    await assert.rejects(applyMigrations(client, make({ "0001_baseline.sql": "SELECT 1;", "0002_next.sql": `CREATE TABLE ${probe}_next (id int);` }), { ledgerTable: table }), (err) => err.code === "MIGRATION_CHANGED");
  });

  test("without the legacy marker, 0001 runs (empty database)", async () => {
    const table = ledger();
    const probe = `mig_empty_${table}`;
    const result = await applyMigrations(client, make({ "0001_baseline.sql": `CREATE TABLE ${probe} (id int);` }), {
      ledgerTable: table,
      legacyBaseline: { table: `no_such_legacy_${table}`, name: "postgres_069" },
    });
    assert.deepEqual(result, { applied: [1], adopted: [], current: 1 });
    assert.ok(await exists(probe));
  });

  test("two processes starting together apply each migration once", async () => {
    const table = ledger();
    const probe = `mig_race_${table}`;
    const migrations = make({ "0001_race.sql": `CREATE TABLE ${probe} (id int); SELECT pg_sleep(0.3);` });
    const other = new pg.Client(databaseConfig(queryOne(db, "SELECT current_database() AS d").d));
    await other.connect();
    try {
      const results = await Promise.all([
        applyMigrations(client, migrations, { ledgerTable: table }),
        applyMigrations(other, migrations, { ledgerTable: table }),
      ]);
      assert.deepEqual(results.map((r) => r.applied.length).sort(), [0, 1]);
      assert.equal((await client.query(`SELECT count(*)::int AS c FROM ${table}`)).rows[0].c, 1);
    } finally {
      await other.end();
    }
  });

  test("the after-SQL runs in the same transaction, and an invalid ledger name is refused", async () => {
    const table = ledger();
    const marker = `mig_after_${table}`;
    await client.query(`CREATE TABLE ${marker} (v int)`);
    await applyMigrations(client, make({ "0001_a.sql": "SELECT 1;" }), { ledgerTable: table, afterSql: `INSERT INTO ${marker} VALUES (7);` });
    assert.equal((await client.query(`SELECT v FROM ${marker}`)).rows[0].v, 7);
    await assert.rejects(applyMigrations(client, make({ "0001_a.sql": "SELECT 1;" }), { ledgerTable: "bad name; drop table x" }), (err) => err.code === "MIGRATION_LEDGER_NAME");
  });
});
