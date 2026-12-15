// Data model phase 1, step 7a: the Item and its revisions on the shared record header (docs/PRODUCT_CORE.md).
//   - the old item and revision saves (pdm_items, pdm_item_revisions) keep working and are mirrored onto records, one
//     outbox event per record created, changed or deleted;
//   - the backfill is idempotent; revisions of the new records share a master;
//   - the old tables stay readable and unchanged.
// REQUIRES the dedicated PostgreSQL test instance (openTestDatabase refuses anything else).
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { migrate, openTestDatabase, queryOne, run } from "../db.js";
import { seedDatabase } from "../seed.js";
import { queryAllAsync, queryOneAsync } from "../db-async.js";
import { Items, Revisions } from "../services/pdm/index.js";
import * as records from "../services/records/index.ts";
import { backfillItemsAsync, mirrorStats, recordsOfItemAsync } from "../services/records/legacy-items.ts";
import { readEvents } from "../services/outbox/index.ts";

describe("items and revisions on the record header", () => {
  let db;
  let tenant;
  let other;

  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    tenant = queryOne(db, "SELECT id FROM organizations WHERE code = 'helix'").id;
    run(db, "INSERT INTO organizations (code, name, kind, tenant_id, status) VALUES ('ic-other', 'Other customer', 'company', NULL, 'active')");
    other = queryOne(db, "SELECT id FROM organizations WHERE code = 'ic-other'").id;
  });

  after(async () => {
    await db.close();
  });

  const eventsOf = async (tenantId, recordId) => (await readEvents(db, tenantId, { recordId })).map((e) => `${e.event_type}@${e.row_version}`);

  describe("the core registry knows the item", () => {
    test("item is a core type; a part is an item", async () => {
      const item = await (await import("../services/registry/index.ts")).effectiveType(db, tenant, "item");
      assert.deepEqual(item.ancestors, ["record"]);
      assert.deepEqual(item.attributes.map((a) => a.key), ["description", "item_type", "classification_code"]);
      const part = await (await import("../services/registry/index.ts")).effectiveType(db, tenant, "part");
      assert.deepEqual(part.ancestors, ["item", "record"]);
    });
  });

  describe("old saves are mirrored", () => {
    test("create item, add revisions, release, rename, delete: records follow, one event each", async () => {
      const errorsBefore = mirrorStats.errors;
      const item = await Items.createItemAsync(db, tenant, { item_number: "IC-1000", name: "Bracket", item_type: "PART", classification_code: "MECH" });

      // an item without a revision is one placeholder record, revision A
      let recs = await recordsOfItemAsync(db, tenant, item.id);
      assert.deepEqual(recs.map((r) => [r.number, r.revision, r.state_category, r.name]), [["IC-1000", "A", "in_work", "Bracket"]]);
      const placeholder = recs[0].id;
      assert.deepEqual(await eventsOf(tenant, placeholder), ["record.created@1"]);

      // the first real revision replaces the placeholder (same master)
      const revA = await Revisions.createRevisionAsync(db, tenant, item.item_number, { revision_number: "A1", description: "first" });
      recs = await recordsOfItemAsync(db, tenant, item.id);
      assert.equal(recs.length, 1);
      assert.notEqual(recs[0].id, placeholder);
      assert.equal(recs[0].master_id, (await records.getRecord(db, tenant, recs[0].id)).master_id);
      const gone = await eventsOf(tenant, placeholder);
      assert.equal(gone[0], "record.created@1");
      assert.match(gone.at(-1), /^record\.deleted@\d+$/, "the placeholder ends with exactly one delete event");
      assert.equal(gone.filter((e) => e.startsWith("record.deleted")).length, 1);
      const ra = recs[0];
      assert.deepEqual(await eventsOf(tenant, ra.id), ["record.created@1"]);
      assert.equal(ra.ext.description ?? JSON.parse(ra.ext).description, "first");

      const revB = await Revisions.createRevisionAsync(db, tenant, item.item_number, { revision_number: "B1", description: "second" });
      recs = await recordsOfItemAsync(db, tenant, item.id);
      assert.deepEqual(recs.map((r) => [r.revision, Number(r.revision_seq)]), [["A1", 1], ["B1", 2]]);
      assert.equal(recs[0].master_id, recs[1].master_id, "revisions share a master");

      // release revision A: state and category follow, one change event
      // the old service walks DRAFT -> IN_WORK -> IN_REVIEW -> RELEASED; DRAFT and IN_WORK are both "in work"
      await Revisions.setRevisionStatusAsync(db, tenant, revA.id, "IN_WORK");
      await Revisions.setRevisionStatusAsync(db, tenant, revA.id, "IN_REVIEW");
      await Revisions.setRevisionStatusAsync(db, tenant, revA.id, "RELEASED");
      recs = await recordsOfItemAsync(db, tenant, item.id);
      const released = recs.find((r) => r.revision === "A1");
      assert.deepEqual([released.state, released.state_category], ["released", "released"]);
      assert.deepEqual(await eventsOf(tenant, released.id), ["record.created@1", "record.changed@2", "record.changed@3"], "in work -> in work writes no event");
      assert.equal(recs.find((r) => r.revision === "B1").state_category, "in_work", "the other revision is untouched");

      // renaming the item renames every revision record once
      await Items.updateItemAsync(db, tenant, item.item_number, { name: "Bracket v2", item_type: "PART", classification_code: "MECH" });
      recs = await recordsOfItemAsync(db, tenant, item.id);
      assert.deepEqual(recs.map((r) => r.name), ["Bracket v2", "Bracket v2"]);
      assert.deepEqual(await eventsOf(tenant, released.id), ["record.created@1", "record.changed@2", "record.changed@3", "record.changed@4"]);

      // a save that changes nothing the record carries writes no event
      await Items.updateItemAsync(db, tenant, item.item_number, { name: "Bracket v2", item_type: "PART", classification_code: "MECH", description: "" });
      assert.deepEqual(await eventsOf(tenant, released.id), ["record.created@1", "record.changed@2", "record.changed@3", "record.changed@4"]);

      // deleting a revision deletes its record, with an event
      const bId = recs.find((r) => r.revision === "B1").id;
      await Revisions.deleteRevisionAsync(db, tenant, revB.id);
      assert.equal(await records.getRecord(db, tenant, bId), null);
      assert.deepEqual(await eventsOf(tenant, bId), ["record.created@1", "record.changed@2", "record.deleted@3"], "renamed with the item, then deleted");
      assert.equal((await recordsOfItemAsync(db, tenant, item.id)).length, 1);

      assert.equal(mirrorStats.errors, errorsBefore, mirrorStats.lastError);
    });

    test("the old tables are untouched and readable", async () => {
      const item = await queryOneAsync(db, "SELECT * FROM pdm_items WHERE tenant_id = $1 AND item_number = 'IC-1000'", [tenant]);
      assert.equal(item.name, "Bracket v2");
      assert.equal((await queryAllAsync(db, "SELECT id FROM pdm_item_revisions WHERE item_id = $1", [item.id])).length, 1);
      assert.equal((await Items.getItemAsync(db, tenant, "IC-1000")).name, "Bracket v2");
    });

    test("a mirrored record is found by its display number, scoped to the customer", async () => {
      const rec = await records.findByNumber(db, tenant, "IC-1000");
      assert.equal(rec.revision, "A1");
      assert.equal(await records.findByNumber(db, other, "IC-1000"), null);
      const mine = await Items.createItemAsync(db, other, { item_number: "IC-1000", name: "Other's bracket", item_type: "PART" });
      assert.ok(mine.id);
      assert.equal((await records.findByNumber(db, other, "IC-1000")).name, "Other's bracket");
      assert.equal((await records.findByNumber(db, tenant, "IC-1000")).name, "Bracket v2", "same number, two customers, two records");
    });
  });

  describe("backfill", () => {
    test("items written through the synchronous service are picked up once, and a second run changes nothing", async () => {
      Items.createItem(db, tenant, { item_number: "IC-2000", name: "Sync item", item_type: "ASSEMBLY" });
      Revisions.createRevision(db, tenant, "IC-2000", { revision_number: "A1", status: "RELEASED" });
      assert.equal(await records.findByNumber(db, tenant, "IC-2000"), null, "not mirrored yet: the synchronous twin cannot call the async mirror");

      const visited = await backfillItemsAsync(db, tenant);
      assert.ok(visited >= 2);
      const rec = await records.findByNumber(db, tenant, "IC-2000");
      assert.deepEqual([rec.type_key, rec.state_category, rec.ext.item_type ?? JSON.parse(rec.ext).item_type], ["item", "released", "ASSEMBLY"]);

      const before = (await readEvents(db, tenant)).length;
      await backfillItemsAsync(db, tenant);
      assert.equal((await readEvents(db, tenant)).length, before, "a second run writes no event");
    });
  });

  describe("revisions of the new records", () => {
    test("createRevision starts the next revision on the same master; lookup returns the newest", async () => {
      const first = await records.createRecord(db, tenant, { type_key: "part", name: "New part", ext: { unit: "each" } });
      const second = await records.createRevision(db, tenant, first.id, { by: "t" });
      const third = await records.createRevision(db, tenant, second.id);
      assert.deepEqual([second.revision, third.revision], ["B", "C"]);
      assert.deepEqual([second.revision_seq, third.revision_seq], [2, 3]);
      assert.ok([second, third].every((r) => r.master_id === first.master_id && r.number === first.number && r.state === "in_work"));
      assert.deepEqual((await records.listRevisions(db, tenant, first.master_id)).map((r) => r.revision), ["A", "B", "C"]);
      assert.equal((await records.findByNumber(db, tenant, first.number)).revision, "C");
      assert.deepEqual(await eventsOf(tenant, third.id), ["record.created@1"]);
    });

    test("revision labels count A..Z, AA..", () => {
      assert.deepEqual(["A", "Y", "Z", "AZ", "ZZ", "7"].map(records.nextRevisionLabel), ["B", "Z", "AA", "BA", "AAA", "8"]);
    });

    test("the same number and revision cannot exist twice in one customer", async () => {
      const r = await records.createRecord(db, tenant, { type_key: "part", name: "Dup", ext: { unit: "each" } });
      await assert.rejects(() => records.createRecord(db, tenant, { type_key: "part", name: "Dup 2", number: r.number, ext: { unit: "each" } }), (e) => e.code === "NUMBER_TAKEN");
    });
  });
});
