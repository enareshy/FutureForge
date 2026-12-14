// Every "*_json" column is real JSON (data-model phase 1, step 3c). See migrations 0009-0015.
//
// 1. The migrated schema has no TEXT column named *_json; each is jsonb and a default is a JSON value.
// 2. The conversion on data: valid JSON keeps its meaning, an empty string becomes NULL (nullable column) or the JSON value null (NOT NULL),
//    a text default becomes the same JSON, a trigram text-search index is rebuilt on the column's text form, and one value
//    that is not JSON stops the whole sequence with the offending column named and nothing changed.
// 3. The application still reads the JSON as text and can search it.
// REQUIRES the dedicated PostgreSQL test instance (openTestDatabase refuses anything else).
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { openTestDatabase, queryOne, queryAll } from "../db.js";
import { databaseConfig } from "../db-config.js";
import { applyMigrations, loadMigrations } from "../migrations/runner.ts";

const REAL_DIR = fileURLToPath(new URL("../migrations/", import.meta.url));

describe("the migrated schema", () => {
  let db;
  before(() => {
    db = openTestDatabase();
  });
  after(() => db?.close());

  test("no column named *_json is TEXT", () => {
    assert.deepEqual(
      queryAll(db, `SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = current_schema() AND column_name LIKE '%\\_json' AND data_type = 'text'`),
      []
    );
  });

  test("every *_json column is jsonb, and a default is a JSON value", () => {
    const rows = queryAll(db, `SELECT table_name, column_name, data_type, column_default FROM information_schema.columns WHERE table_schema = current_schema() AND column_name LIKE '%\\_json'`);
    assert.ok(rows.length > 600, `expected well over six hundred *_json columns, found ${rows.length}`);
    assert.deepEqual(rows.filter((r) => r.data_type !== "jsonb").map((r) => `${r.table_name}.${r.column_name}`), []);
    assert.deepEqual(rows.filter((r) => r.column_default !== null && !/::jsonb$/.test(r.column_default)).map((r) => `${r.table_name}.${r.column_name}: ${r.column_default}`), []);
  });

  test("the application reads JSON as text it can parse, and can search it as text", () => {
    const row = queryOne(db, "SELECT '{\"a\": [1]}'::jsonb AS j");
    assert.equal(typeof row.j, "string");
    assert.deepEqual(JSON.parse(row.j), { a: [1] });
    const c = queryOne(db, "SELECT COUNT(*) AS c FROM delivery_reminders WHERE details_json::text ILIKE ?", ["%x%"]);
    assert.equal(c.c, 0);
  });

  test("the trigram search indexes on JSON columns were rebuilt on the text form", () => {
    const rows = queryAll(db, `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexdef LIKE '%gin_trgm_ops%' AND indexdef LIKE '%\\_json%'`);
    assert.ok(rows.length >= 4, `expected the four trigram indexes, found ${rows.length}`);
    assert.deepEqual(rows.filter((r) => !/::text/.test(r.indexdef)).map((r) => r.indexname), []);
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

  async function scratch(setupSql) {
    const schema = `js_${process.pid}_${(n += 1)}`;
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET search_path = ${schema}, public`);
    await applyMigrations(client, migrations.slice(0, 1), { ledgerTable: "ledger" });
    await client.query(setupSql);
    return schema;
  }
  const rest = () => applyMigrations(client, migrations, { ledgerTable: "ledger" });

  test("values keep their meaning; empty becomes NULL or null; defaults and a trigram index survive", async () => {
    await scratch(`
      CREATE TABLE scratch_docs (
        id int PRIMARY KEY,
        body_json text NOT NULL DEFAULT '{}',
        list_json text NOT NULL DEFAULT '[]',
        rule_json text NOT NULL DEFAULT '',
        note_json text);
      CREATE INDEX idx_scratch_docs_body ON scratch_docs USING gin (body_json gin_trgm_ops);
      INSERT INTO scratch_docs (id, body_json, list_json, rule_json, note_json) VALUES
        (1, '{"b": 2, "a": [1, 2, {"c": null}]}', '["x","y"]', '{"all":true}', '"text"'),
        (2, '{}', '[]', '', ''),
        (3, ' {"padded": true} ', '[]', '', NULL);`);
    await rest();
    const types = (await client.query(`SELECT column_name, data_type, column_default FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'scratch_docs' AND column_name LIKE '%\\_json' ORDER BY 1`)).rows;
    assert.deepEqual(types.map((r) => r.data_type), Array(4).fill("jsonb"));
    assert.equal(types.find((r) => r.column_name === "list_json").column_default, "'[]'::jsonb");
    assert.equal(types.find((r) => r.column_name === "rule_json").column_default, "'null'::jsonb", "an empty-string default becomes JSON null");
    assert.equal(types.find((r) => r.column_name === "note_json").column_default, null);

    const rows = (await client.query(`SELECT id, body_json, rule_json, note_json FROM scratch_docs ORDER BY id`)).rows;
    assert.deepEqual(rows[0].body_json, { a: [1, 2, { c: null }], b: 2 });
    assert.deepEqual(rows[0].note_json, "text");
    assert.equal(rows[1].rule_json, null, "NOT NULL: empty string becomes JSON null");
    assert.equal(rows[1].note_json, null, "nullable: empty string becomes NULL");
    assert.deepEqual(rows[2].body_json, { padded: true });

    const idx = (await client.query(`SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'idx_scratch_docs_body'`)).rows[0];
    assert.match(idx.indexdef, /gin_trgm_ops/);
    assert.match(idx.indexdef, /::text/);
    assert.equal((await client.query(`SELECT count(*)::int AS c FROM scratch_docs WHERE body_json::text ILIKE '%padded%'`)).rows[0].c, 1);
  });

  test("one value that is not JSON stops the whole sequence, names the column, and changes nothing", async () => {
    await scratch(`
      CREATE TABLE scratch_good (id int, data_json text);
      CREATE TABLE scratch_bad (id int, data_json text);
      INSERT INTO scratch_good VALUES (1, '{"ok": 1}');
      INSERT INTO scratch_bad VALUES (1, '{"ok": 1}'), (2, '{not json'), (3, 'plain words');`);
    await assert.rejects(rest(), (err) => {
      assert.equal(err.code, "MIGRATION_FAILED");
      assert.match(err.message, /0009_json_check\.sql/);
      assert.match(err.message, /scratch_bad\.data_json: 2 value\(s\)/);
      assert.doesNotMatch(err.message, /scratch_good/);
      return true;
    });
    const types = (await client.query(`SELECT data_type FROM information_schema.columns WHERE table_schema = current_schema() AND table_name IN ('scratch_good','scratch_bad') AND column_name LIKE '%\\_json'`)).rows;
    assert.deepEqual(types.map((r) => r.data_type), ["text", "text"], "nothing was converted");
    assert.ok((await client.query(`SELECT number FROM ledger ORDER BY number`)).rows.map((r) => r.number).every((x) => x <= 8), "the earlier migrations are recorded, none from 0009 on");
  });
});
