// Every "*_at" column is a real timestamp (data-model phase 1, step 3b). See migrations 0002-0008.
//
// 1. The migrated schema has no TEXT column named *_at; each has a timestamptz type and, where it had a default, now().
// 2. The conversion itself, on data: values written in either historic format keep their instant, an empty string becomes
//    NULL, a CHECK across two columns survives, and one value that cannot be a timestamp stops the whole sequence with
//    the offending column named and nothing changed. This part runs the real migration files in a scratch schema.
// 3. The application still sees the UTC text it always saw ("YYYY-MM-DD HH:MM:SS").
// REQUIRES the dedicated PostgreSQL test instance (openTestDatabase refuses anything else).
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { openTestDatabase, queryOne, queryAll, run } from "../db.js";
import { databaseConfig } from "../db-config.js";
import { applyMigrations, loadMigrations } from "../migrations/runner.ts";

const REAL_DIR = fileURLToPath(new URL("../migrations/", import.meta.url));

describe("the migrated schema", () => {
  let db;
  before(() => {
    db = openTestDatabase();
  });
  after(() => db?.close());

  test("no column named *_at is TEXT", () => {
    const rows = queryAll(
      db,
      `SELECT table_name, column_name FROM information_schema.columns
       WHERE table_schema = current_schema() AND column_name LIKE '%\\_at' AND data_type = 'text'`
    );
    assert.deepEqual(rows, []);
  });

  test("every *_at column is timestamptz, and a default is now()", () => {
    const rows = queryAll(
      db,
      `SELECT table_name, column_name, data_type, column_default FROM information_schema.columns
       WHERE table_schema = current_schema() AND column_name LIKE '%\\_at'`
    );
    assert.ok(rows.length > 1000, `expected well over a thousand *_at columns, found ${rows.length}`);
    assert.deepEqual(rows.filter((r) => r.data_type !== "timestamp with time zone").map((r) => `${r.table_name}.${r.column_name}`), []);
    assert.deepEqual(rows.filter((r) => r.column_default !== null && r.column_default !== "now()").map((r) => `${r.table_name}.${r.column_name}: ${r.column_default}`), []);
  });

  test("the application reads a timestamp as the platform's UTC text and can compare it with the text it writes", () => {
    const row = queryOne(db, "SELECT applied_at FROM schema_migration_files WHERE number = 1");
    assert.equal(typeof row.applied_at, "string");
    assert.match(row.applied_at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    const newer = queryOne(db, "SELECT COUNT(*) AS c FROM schema_migration_files WHERE applied_at <= ?", [new Date(Date.now() + 60_000).toISOString().replace("T", " ").slice(0, 19)]);
    assert.ok(newer.c >= 1);
  });
});

describe("converting data", () => {
  let db;
  let client;
  let n = 0;
  const migrations = loadMigrations(REAL_DIR);

  before(async () => {
    db = openTestDatabase();
    const name = queryOne(db, "SELECT current_database() AS d").d;
    client = new pg.Client({ ...databaseConfig(name), options: "-c timezone=UTC" });
    await client.connect();
  });
  after(async () => {
    await client?.end();
    db?.close();
  });

  // A scratch schema at migration 0001, with one hand-made table per case, then the later migrations on top.
  async function scratch(setupSql) {
    const schema = `ts_${process.pid}_${(n += 1)}`;
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET search_path = ${schema}, public`);
    await applyMigrations(client, migrations.slice(0, 1), { ledgerTable: "ledger" });
    await client.query(setupSql);
    return schema;
  }
  const rest = () => applyMigrations(client, migrations, { ledgerTable: "ledger" });

  test("both historic text formats keep their instant, an empty string becomes NULL, a CHECK across two columns survives", async () => {
    await scratch(`
      CREATE TABLE scratch_events (
        id int PRIMARY KEY,
        started_at text,
        ended_at text,
        closed_at text,
        noted_at text NOT NULL DEFAULT (to_char(now() at time zone 'utc','YYYY-MM-DD HH24:MI:SS')),
        CHECK (ended_at IS NULL OR ended_at > started_at));
      INSERT INTO scratch_events (id, started_at, ended_at, closed_at, noted_at) VALUES
        (1, '2026-01-02 03:04:05', '2026-01-02T03:04:06.500Z', '2026-01-02 03:04:07', '2026-01-02 03:04:05'),
        (2, '2026-01-02T05:04:05+02:00', NULL, '', '2026-01-02T03:04:05Z'),
        (3, '2026-03-01', NULL, NULL, '2026-03-01 00:00:00');`);
    const result = await rest();
    assert.deepEqual(result.applied, migrations.slice(1).map((m) => m.number));

    const type = await client.query(`SELECT column_name, data_type, column_default FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'scratch_events' AND column_name LIKE '%\\_at' ORDER BY 1`);
    assert.deepEqual(type.rows.map((r) => r.data_type), Array(4).fill("timestamp with time zone"));
    assert.equal(type.rows.find((r) => r.column_name === "noted_at").column_default, "now()");
    assert.equal(type.rows.find((r) => r.column_name === "started_at").column_default, null);

    const rows = (await client.query(`SELECT id, started_at, ended_at, closed_at, noted_at FROM scratch_events ORDER BY id`)).rows;
    assert.equal(rows[0].started_at.toISOString(), "2026-01-02T03:04:05.000Z", "a zone-less value is read as UTC");
    assert.equal(rows[0].ended_at.toISOString(), "2026-01-02T03:04:06.500Z");
    assert.equal(rows[1].started_at.toISOString(), "2026-01-02T03:04:05.000Z", "an offset is honoured");
    assert.equal(rows[1].closed_at, null, "an empty string meant no value");
    assert.equal(rows[2].started_at.toISOString(), "2026-03-01T00:00:00.000Z", "a bare date is midnight UTC");

    await assert.rejects(
      client.query(`INSERT INTO scratch_events (id, started_at, ended_at) VALUES (9, '2026-01-02T00:00:00Z', '2026-01-01T00:00:00Z')`),
      /scratch_events_check|violates check constraint/,
      "the CHECK is still enforced, now on timestamps"
    );
    await client.query(`INSERT INTO scratch_events (id, started_at) VALUES (10, now())`);
    assert.ok((await client.query(`SELECT noted_at FROM scratch_events WHERE id = 10`)).rows[0].noted_at instanceof Date, "the default fills a real timestamp");
  });

  test("one value that is not a timestamp stops the whole sequence, names the column, and changes nothing", async () => {
    await scratch(`
      CREATE TABLE scratch_good (id int, created_at text);
      CREATE TABLE scratch_bad (id int, expires_at text);
      INSERT INTO scratch_good VALUES (1, '2026-01-02 03:04:05');
      INSERT INTO scratch_bad VALUES (1, '2026-01-02 03:04:05'), (2, 'next tuesday'), (3, '2026-13-45');`);
    await assert.rejects(rest(), (err) => {
      assert.equal(err.code, "MIGRATION_FAILED");
      assert.match(err.message, /0002_timestamps_check\.sql/);
      assert.match(err.message, /scratch_bad\.expires_at: 2 value\(s\)/);
      assert.doesNotMatch(err.message, /scratch_good/);
      return true;
    });
    const types = (await client.query(`SELECT data_type FROM information_schema.columns WHERE table_schema = current_schema() AND table_name IN ('scratch_good','scratch_bad') AND column_name LIKE '%\\_at'`)).rows;
    assert.deepEqual(types.map((r) => r.data_type), ["text", "text"], "nothing was converted");
    assert.deepEqual((await client.query(`SELECT number FROM ledger ORDER BY number`)).rows.map((r) => r.number), [1]);
  });
});
