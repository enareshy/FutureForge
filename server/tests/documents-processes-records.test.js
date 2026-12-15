// Data model phase 1, step 7b: Document and Process on the shared record header (docs/PRODUCT_CORE.md).
//   - an old PDM item of type DOCUMENT is a `document` record; every other item stays an `item` record;
//   - an old MES process plan is a `process` record, its revisions sharing a master;
//   - one outbox event per record created, changed or deleted; the old tables stay readable and writable.
// REQUIRES the dedicated PostgreSQL test instance (openTestDatabase refuses anything else).
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { migrate, openTestDatabase, queryOne, run } from "../db.js";
import { seedDatabase } from "../seed.js";
import { queryAllAsync, runAsync } from "../db-async.js";
import { Items, Revisions } from "../services/pdm/index.js";
import * as Plans from "../services/mes-core/plans.js";
import * as records from "../services/records/index.ts";
import * as registry from "../services/registry/index.ts";
import { mirrorStats, recordsOfItemAsync } from "../services/records/legacy-items.ts";
import { backfillProcessesAsync } from "../services/records/legacy-processes.ts";
import { readEvents } from "../services/outbox/index.ts";

describe("documents and processes on the record header", () => {
  let db;
  let tenant;
  const errorsAtStart = () => mirrorStats.errors;

  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    tenant = queryOne(db, "SELECT id FROM organizations WHERE code = 'helix'").id;
  });

  after(async () => {
    await db.close();
  });

  const eventsOf = async (recordId) => (await readEvents(db, tenant, { recordId })).map((e) => `${e.event_type}@${e.row_version}`);

  test("the core registry knows the process and the document's classification", async () => {
    const proc = await registry.effectiveType(db, tenant, "process");
    assert.deepEqual([proc.ancestors, proc.numbering, proc.lifecycle], [["record"], "process", "basic"]);
    const doc = await registry.effectiveType(db, tenant, "document");
    assert.deepEqual(doc.attributes.map((a) => a.key), ["description", "classification_code"]);
  });

  describe("document", () => {
    test("a DOCUMENT item and its revisions are document records; a part stays an item", async () => {
      const errors = errorsAtStart();
      const doc = await Items.createItemAsync(db, tenant, { item_number: "DOC-100", name: "Assembly instruction", item_type: "DOCUMENT", classification_code: "WORK-INSTR" });
      await Revisions.createRevisionAsync(db, tenant, doc.item_number, { revision_number: "A1", description: "first issue" });
      const part = await Items.createItemAsync(db, tenant, { item_number: "DOC-PART-1", name: "A part", item_type: "PART" });

      const docs = await recordsOfItemAsync(db, tenant, doc.id);
      assert.deepEqual(docs.map((r) => [r.type_key, r.number, r.revision, r.state_category]), [["document", "DOC-100", "A1", "in_work"]]);
      const ext = typeof docs[0].ext === "string" ? JSON.parse(docs[0].ext) : docs[0].ext;
      assert.deepEqual(ext, { classification_code: "WORK-INSTR", description: "first issue" });
      assert.equal((await recordsOfItemAsync(db, tenant, part.id))[0].type_key, "item");

      // by the registry, a document record is a document and findable by number
      const found = await records.findByNumber(db, tenant, "DOC-100");
      assert.equal(found.type_key, "document");
      assert.equal(mirrorStats.errors, errors, mirrorStats.lastError);
    });

    test("changing the item type changes the record's type, with one change event", async () => {
      const item = await Items.createItemAsync(db, tenant, { item_number: "DOC-200", name: "Becomes a document", item_type: "PART" });
      const id = (await recordsOfItemAsync(db, tenant, item.id))[0].id;
      await Items.updateItemAsync(db, tenant, item.item_number, { name: "Becomes a document", item_type: "DOCUMENT" });
      const rec = (await recordsOfItemAsync(db, tenant, item.id))[0];
      assert.equal(rec.id, id, "the same record");
      assert.equal(rec.type_key, "document");
      assert.ok((await eventsOf(id)).includes("record.changed@" + rec.row_version));
    });
  });

  describe("process", () => {
    let plan;
    test("create, update and delete a plan: the process record follows, one event each", async () => {
      const errors = errorsAtStart();
      plan = await Plans.createPlan(db, tenant, { code: "PR-FRAME", name: "Frame welding", description: "weld the frame" });
      let recs = await queryAllAsync(db, "SELECT * FROM records WHERE tenant_id = $1 AND type_key = 'process' AND number = 'PR-FRAME'", [tenant]);
      assert.deepEqual(recs.map((r) => [r.revision, r.state_category, r.name]), [["1", "in_work", "Frame welding"]]);
      const id = recs[0].id;
      assert.deepEqual(await eventsOf(id), ["record.created@1"]);

      await Plans.updatePlan(db, tenant, plan.id, { name: "Frame welding cell 2", description: "weld the frame" });
      recs = await queryAllAsync(db, "SELECT * FROM records WHERE id = $1", [id]);
      assert.equal(recs[0].name, "Frame welding cell 2");
      assert.deepEqual(await eventsOf(id), ["record.created@1", "record.changed@2"]);

      await Plans.deletePlan(db, tenant, plan.id);
      assert.equal(await records.getRecord(db, tenant, id), null);
      assert.deepEqual(await eventsOf(id), ["record.created@1", "record.changed@2", "record.deleted@3"]);
      assert.equal(mirrorStats.errors, errors, mirrorStats.lastError);
    });

    test("revisions share a master; release and supersede map to the categories; the backfill is idempotent", async () => {
      const p = await Plans.createPlan(db, tenant, { code: "PR-CASE", name: "Case milling" });
      // the release and revise rules need operations and work centres; set the states the way they do
      await runAsync(db, "UPDATE mes_process_plans SET status = 'SUPERSEDED' WHERE id = $1", [p.id]);
      await runAsync(
        db,
        "INSERT INTO mes_process_plans (tenant_id, code, revision, name, description, status) VALUES ($1, 'PR-CASE', 2, 'Case milling', '', 'RELEASED')",
        [tenant]
      );
      await runAsync(db, "INSERT INTO mes_process_plans (tenant_id, code, revision, name, description, status) VALUES ($1, 'PR-CASE', 3, 'Case milling', '', 'DRAFT')", [tenant]);
      assert.equal(await backfillProcessesAsync(db, tenant) >= 1, true);

      const recs = await queryAllAsync(db, "SELECT * FROM records WHERE tenant_id = $1 AND number = 'PR-CASE' ORDER BY revision_seq", [tenant]);
      assert.deepEqual(recs.map((r) => [r.revision, r.state_category]), [["1", "superseded"], ["2", "released"], ["3", "in_work"]]);
      assert.equal(new Set(recs.map((r) => r.master_id)).size, 1, "one master");
      assert.equal((await records.findByNumber(db, tenant, "PR-CASE")).revision, "3");

      const before = (await readEvents(db, tenant)).length;
      await backfillProcessesAsync(db, tenant);
      assert.equal((await readEvents(db, tenant)).length, before, "a second run writes nothing");
    });

    test("the old plan tables are untouched", async () => {
      const rows = await queryAllAsync(db, "SELECT revision, status FROM mes_process_plans WHERE tenant_id = $1 AND code = 'PR-CASE' ORDER BY revision", [tenant]);
      assert.deepEqual(rows.map((r) => [Number(r.revision), r.status]), [[1, "SUPERSEDED"], [2, "RELEASED"], [3, "DRAFT"]]);
    });
  });
});
