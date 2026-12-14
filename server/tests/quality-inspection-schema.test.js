// INC-21 stage 1: the schema support for inspection governance, on PostgreSQL.
//
// Inspections reuse quality_status_history (INC-20), whose entity_type CHECK listed only issues and corrective actions.
// These tests check the widened constraint on a fresh schema, and that the in-place upgrade step applied to a
// database still carrying the narrow constraint is additive (existing rows survive) and idempotent.
// REQUIRES the dedicated PostgreSQL test instance (openTestDatabase refuses anything else).
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { migrate, queryAll, queryOne, run, openTestDatabase } from "../db.js";
import { seedDatabase } from "../seed.js";

const CONSTRAINT = "quality_status_history_entity_type_check";
const NARROW = "CHECK (entity_type IN ('quality_issue','quality_corrective_action'))";

describe("inspection history schema (PostgreSQL)", () => {
  let db;
  let tenant;
  const def = () => queryOne(db, "SELECT oid, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'quality_status_history'::regclass AND conname = ?", [CONSTRAINT]);
  const insert = (type, id) =>
    run(
      db,
      "INSERT INTO quality_status_history (tenant_id, entity_type, entity_id, entity_ref, action, from_status, to_status, version_before, version_after) VALUES (?, ?, ?, 'X', 'start', 'PLANNED', 'IN_PROGRESS', 1, 2)",
      [tenant, type, id]
    );
  // The upgrade step exactly as shipped in migration 0001 (the schema as it stood before numbered migrations).
  const BASELINE = new URL("../migrations/0001_baseline.sql", import.meta.url);
  const upgradeSql = (() => {
    const sql = readFileSync(BASELINE, "utf8").replace(/\r\n/g, "\n");
    const m = sql.match(/DO \$\$\nBEGIN\n  IF EXISTS \([\s\S]*?quality_status_history_entity_type_check[\s\S]*?END\n\$\$;/);
    assert.ok(m, "the upgrade block is present in migration 0001");
    return m[0];
  })();

  before(() => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    tenant = queryOne(db, "SELECT id FROM organizations ORDER BY id LIMIT 1").id;
  });

  test("the baseline migration that carries this upgrade is recorded", () => {
    assert.ok(queryOne(db, "SELECT 1 AS ok FROM schema_migration_files WHERE number = 1 AND name = 'baseline'"));
  });

  test("a fresh schema accepts inspection history and still refuses unknown entity types", () => {
    assert.match(def().def, /quality_inspection/);
    insert("quality_inspection", 9001);
    assert.equal(queryAll(db, "SELECT * FROM quality_status_history WHERE entity_type = 'quality_inspection' AND entity_id = 9001").length, 1);
    assert.throws(() => insert("quality_widget", 9002), /check/i);
  });

  test("history stays immutable for inspection rows", () => {
    const row = queryOne(db, "SELECT id FROM quality_status_history WHERE entity_type = 'quality_inspection' AND entity_id = 9001");
    assert.throws(() => run(db, "UPDATE quality_status_history SET reason = 'edited' WHERE id = ?", [row.id]), /immutable/i);
    assert.throws(() => run(db, "DELETE FROM quality_status_history WHERE id = ?", [row.id]), /immutable/i);
  });

  test("upgrading a database with the narrow constraint widens it and keeps existing rows", () => {
    insert("quality_issue", 9101); // an INC-20 row recorded under the narrow rule
    db.exec(`ALTER TABLE quality_status_history DROP CONSTRAINT ${CONSTRAINT}`);
    db.exec(`ALTER TABLE quality_status_history ADD CONSTRAINT ${CONSTRAINT} ${NARROW} NOT VALID`);
    // Re-create the pre-upgrade state (NOT VALID: the inspection row from the earlier test is not checked, new rows are).
    assert.throws(() => insert("quality_inspection", 9102), /check/i);
    const before = queryAll(db, "SELECT id, entity_type, entity_id FROM quality_status_history ORDER BY id");

    db.exec(upgradeSql);

    assert.match(def().def, /quality_inspection/);
    assert.deepEqual(queryAll(db, "SELECT id, entity_type, entity_id FROM quality_status_history ORDER BY id"), before, "no row was changed or lost");
    insert("quality_inspection", 9102);
    assert.throws(() => insert("quality_widget", 9103), /check/i);
  });

  test("re-applying the whole baseline migration to a database with the narrow constraint upgrades it and keeps its data", () => {
    // This is what the runner does to a database from before numbered migrations that is older than the baseline: it
    // runs migration 0001 (the old idempotent schema) in full.
    db.exec(`ALTER TABLE quality_status_history DROP CONSTRAINT ${CONSTRAINT}`);
    db.exec(`ALTER TABLE quality_status_history ADD CONSTRAINT ${CONSTRAINT} ${NARROW} NOT VALID`);
    const history = queryAll(db, "SELECT id, entity_type, entity_id, reason FROM quality_status_history ORDER BY id");
    const orgs = queryOne(db, "SELECT COUNT(*) AS c FROM organizations").c;
    assert.ok(history.length > 0);

    // The baseline is the schema as it stood before the *_json columns became jsonb (migrations 0009-0015). Its text-search
    // indexes on those columns (gin_trgm_ops cannot index jsonb) were rebuilt by 0010-0015, so leave those statements out.
    const baseline = readFileSync(BASELINE, "utf8").replace(/^(CREATE INDEX IF NOT EXISTS|DROP INDEX IF EXISTS) idx_trgm_\w*json\w*.*$/gm, "");
    db.exec(baseline);

    assert.match(def().def, /quality_inspection/);
    assert.deepEqual(queryAll(db, "SELECT id, entity_type, entity_id, reason FROM quality_status_history ORDER BY id"), history);
    assert.equal(queryOne(db, "SELECT COUNT(*) AS c FROM organizations").c, orgs);
    insert("quality_inspection", 9104);
    assert.throws(() => run(db, "UPDATE quality_status_history SET reason = 'x' WHERE entity_id = 9104"), /immutable/i, "triggers survived the re-apply");
  });

  test("the upgrade step is idempotent", () => {
    const first = def();
    db.exec(upgradeSql);
    db.exec(upgradeSql);
    const second = def();
    assert.equal(second.oid, first.oid, "an already-wide constraint is left untouched");
    assert.equal(second.def, first.def);
  });
});
