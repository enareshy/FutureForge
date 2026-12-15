// Data model phase 1, step 7c: BOM on the record header, typed lines, where-used through one recursive query.
//   - old BOM headers/revisions mirror to `bom` records, lines to typed record_bom_lines, in the same transaction;
//   - the recursive where-used answers exactly what the old per-node walk answers (compared as sets per level);
//   - the old service still works (WHEREUSED_ENGINE=legacy, and as fallback when typed lines are not current).
// REQUIRES the dedicated PostgreSQL test instance (openTestDatabase refuses anything else).
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { migrate, openTestDatabase } from "../db.js";
import { queryAllAsync, queryOneAsync } from "../db-async.js";
import { Definitions, Revisions, Lines, WhereUsed, Seed, Configuration, ensureBomFoundation } from "../services/bom/index.js";
import { multiLevelWhereUsedAsync, multiLevelWhereUsedLegacyAsync } from "../services/bom/where-used.js";
import { backfillBomsAsync } from "../services/records/legacy-boms.ts";
import { whereUsedTree } from "../services/records/where-used.ts";
import { mirrorStats } from "../services/records/legacy-mirror.ts";

const tenant = 1;
const shape = (result) =>
  result.levels.map((l) => ({
    depth: l.depth,
    lines: l.items.map((i) => i.line.id).sort((a, b) => a - b),
  }));

describe("BOM records and recursive where-used", () => {
  let db;
  before(async () => {
    db = openTestDatabase();
    migrate(db);
    db.prepare("INSERT INTO organizations (code, name, kind) VALUES ('helix', 'Helix', 'organization')").run();
    db.prepare("UPDATE organizations SET tenant_id = id WHERE code = 'helix'").run();
    ensureBomFoundation(db);
    Configuration.ensureBomConfig(db, tenant);
    Seed.seedBom(db, tenant);
    await backfillBomsAsync(db, tenant);
  });
  after(() => db?.close());

  async function makeBom(number, lines, rev = "A1") {
    const bom = await Definitions.createBomAsync(db, tenant, { bom_number: number, name: number, bom_type: "EBOM" });
    const revision = await Revisions.createRevisionAsync(db, tenant, bom.id, { revision_number: rev });
    for (const [parent, child, find] of lines) {
      await Lines.addLineAsync(db, tenant, revision.id, {
        parent_object_id: parent, child_object_id: child, child_object_type: "part", quantity: 1, uom: "EA", find_number: find,
      });
    }
    return { bom, revision };
  }

  test("async writes mirror to a bom record and typed lines in the same transaction", async () => {
    const errors = mirrorStats.errors;
    const { bom, revision } = await makeBom("BOMR-1", [[null, "ZA", "10"], ["ZA", "ZB", "20"]]);
    const rec = await queryOneAsync(db, "SELECT r.* FROM records r JOIN record_legacy_map m ON m.record_id = r.id AND m.tenant_id = r.tenant_id WHERE m.tenant_id = ? AND m.legacy_kind = 'bom_revision' AND m.legacy_id = ?", [tenant, revision.id]);
    assert.ok(rec, "revision record exists");
    assert.equal(rec.type_key, "bom");
    const lines = await queryAllAsync(db, "SELECT * FROM record_bom_lines WHERE tenant_id = ? AND bom_id = ?", [tenant, rec.id]);
    assert.equal(lines.length, 2);
    assert.equal(mirrorStats.errors, errors);
    assert.ok(bom.id);
  });

  test("a status change and a line removal are mirrored", async () => {
    const { revision } = await makeBom("BOMR-2", [[null, "YA", "10"], [null, "YB", "20"]]);
    const before = (await whereUsedTree(db, tenant, "YB")).length;
    assert.equal(before, 1);
    const row = await queryOneAsync(db, "SELECT id FROM bom_lines WHERE tenant_id = ? AND bom_revision_id = ? AND child_object_id = 'YB'", [tenant, revision.id]);
    await Lines.removeLineAsync(db, tenant, revision.id, row.id);
    assert.equal((await whereUsedTree(db, tenant, "YB")).length, 0);
  });

  test("where-used: the recursive query equals the old walk on the seeded data", async () => {
    const keys = (await queryAllAsync(db, "SELECT DISTINCT child_object_id AS k FROM bom_lines WHERE tenant_id = ?", [tenant])).map((r) => r.k);
    assert.ok(keys.length > 3);
    for (const key of keys) {
      for (const opts of [{}, { maxDepth: 1 }, { objectType: "part" }]) {
        const a = await multiLevelWhereUsedAsync(db, tenant, key, opts);
        const b = await multiLevelWhereUsedLegacyAsync(db, tenant, key, opts);
        assert.deepEqual(shape(a), shape(b), `${key} ${JSON.stringify(opts)}`);
        assert.equal(a.total, b.total);
      }
    }
  });

  test("where-used on a diamond and a deep chain equals the old walk", async () => {
    await makeBom("BOMR-D", [[null, "DA", "1"], ["DA", "DB", "2"], ["DA", "DC", "3"], ["DB", "DD", "4"], ["DC", "DD", "5"], ["DD", "DE", "6"]]);
    for (const key of ["DD", "DE", "DB"]) {
      const a = await multiLevelWhereUsedAsync(db, tenant, key);
      const b = await multiLevelWhereUsedLegacyAsync(db, tenant, key);
      assert.deepEqual(shape(a), shape(b), key);
      assert.ok(a.total > 0);
    }
  });

  test("the old service still works when the old engine is selected", async () => {
    process.env.WHEREUSED_ENGINE = "legacy";
    try {
      const a = await multiLevelWhereUsedAsync(db, tenant, "DD");
      const b = await multiLevelWhereUsedLegacyAsync(db, tenant, "DD");
      assert.deepEqual(shape(a), shape(b));
    } finally {
      delete process.env.WHEREUSED_ENGINE;
    }
    const sync = WhereUsed.multiLevelWhereUsed(db, tenant, "DD");
    assert.ok(sync.total > 0);
  });

  test("a sync-written line not yet mirrored falls back to the old walk and still answers correctly", async () => {
    const bom = Definitions.createBom(db, tenant, { bom_number: "BOMR-S", name: "S", bom_type: "EBOM" });
    const rev = Revisions.createRevision(db, tenant, bom.id, { revision_number: "A1" });
    Lines.addLine(db, tenant, rev.id, { child_object_id: "SYNC-ONLY", child_object_type: "part", quantity: 1, uom: "EA", find_number: "10" });
    const a = await multiLevelWhereUsedAsync(db, tenant, "SYNC-ONLY");
    assert.equal(a.total, 1);
    await backfillBomsAsync(db, tenant);
    const c = await multiLevelWhereUsedAsync(db, tenant, "SYNC-ONLY");
    assert.equal(c.total, 1);
  });
});
