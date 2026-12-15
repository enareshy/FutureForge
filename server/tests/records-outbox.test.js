// Data model phase 1, step 6: global ids, relations, typed BOM lines and the transactional outbox (docs/RECORDS_AND_OUTBOX.md).
//   - one outbox event per create, change and delete; none after a rollback;
//   - events for one record arrive in commit order;
//   - a projection that receives the same event twice ends in the same state;
//   - Customer A and B can both have display number 0001, and a lookup returns only the signed-in customer's record.
// REQUIRES the dedicated PostgreSQL test instance (openTestDatabase refuses anything else).
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { migrate, openTestDatabase, queryOne, run } from "../db.js";
import { queryAllAsync, queryOneAsync, transactionAsync } from "../db-async.js";
import { uuidv7, uuidv7Time, UUID_PATTERN } from "../services/ids/uuidv7.ts";
import * as registry from "../services/registry/index.ts";
import * as records from "../services/records/index.ts";
import { readEvents, assertEventContract, newProjection, applyEvent } from "../services/outbox/index.ts";

function newTenant(db, code) {
  run(db, "INSERT INTO organizations (code, name, kind, status) VALUES (?, ?, 'tenant', 'active')", [code, code]);
  return queryOne(db, "SELECT id FROM organizations WHERE code = ?", [code]).id;
}

const plainBundle = (key) => ({
  namespace: { key, name: key },
  definitions: [
    { kind: "numbering", key: "plain4", name: "Plain four digits", body: { pattern: "{seq:4}", scope: "tenant" } },
    { kind: "type", key: "plain_part", parent_key: "part", name: "Plain part", body: { numbering: "plain4" } },
  ],
});

const rejectsWith = (fn, code) => assert.rejects(fn, (e) => e.code === code, `expected ${code}`);

describe("global ids, relations, outbox", () => {
  let db;
  let a;
  let b;

  before(async () => {
    db = openTestDatabase();
    migrate(db);
    a = newTenant(db, "rec-a");
    b = newTenant(db, "rec-b");
    await registry.loadBundle(db, a, plainBundle("rec-customer-a"));
    await registry.loadBundle(db, b, plainBundle("rec-customer-b"));
  });

  after(async () => {
    await db.close();
  });

  describe("UUID v7 ids are made by the application", () => {
    test("format, version, variant and embedded time", () => {
      const at = Date.UTC(2026, 11, 15, 10, 30, 0);
      const id = uuidv7(at);
      assert.match(id, UUID_PATTERN);
      assert.equal(id[14], "7");
      assert.match(id[19], /[89ab]/);
      assert.equal(uuidv7Time(id), at);
    });

    test("ids are unique and strictly increasing, also within one millisecond", () => {
      const ids = Array.from({ length: 20000 }, () => uuidv7());
      assert.equal(new Set(ids).size, ids.length);
      assert.deepEqual([...ids].sort(), ids);
    });

    test("the database has no default for id; a saved record carries the application's id", async () => {
      for (const t of ["records", "record_relations", "record_bom_lines"]) {
        const col = await queryOneAsync(db, "SELECT column_default FROM information_schema.columns WHERE table_name = $1 AND column_name = 'id'", [t]);
        assert.equal(col.column_default, null, t);
      }
      const rec = await records.createRecord(db, a, { type_key: "plain_part", name: "P", ext: { unit: "each" } });
      assert.match(rec.id, UUID_PATTERN);
      assert.equal(rec.id[14], "7");
      assert.equal(rec.master_id, rec.id);
    });
  });

  describe("the largest tables are hash-partitioned on tenant_id; links are indexed both ways", () => {
    test("records, relations and outbox", async () => {
      const rows = await queryAllAsync(
        db,
        `SELECT c.relname, p.partstrat, pg_get_partkeydef(c.oid) AS key,
                (SELECT count(*) FROM pg_inherits i WHERE i.inhparent = c.oid) AS parts
           FROM pg_partitioned_table p JOIN pg_class c ON c.oid = p.partrelid
          WHERE c.relname IN ('records', 'record_relations', 'record_outbox') ORDER BY c.relname`
      );
      assert.deepEqual(rows.map((r) => [r.relname, r.partstrat, r.key, Number(r.parts)]), [
        ["record_outbox", "h", "HASH (tenant_id)", 8],
        ["record_relations", "h", "HASH (tenant_id)", 8],
        ["records", "h", "HASH (tenant_id)", 8],
      ]);
    });

    test("every key and index leads with tenant_id; the relations table has an index each way", async () => {
      const idx = await queryAllAsync(
        db,
        `SELECT tablename, indexname, indexdef FROM pg_indexes
          WHERE tablename IN ('records', 'record_relations', 'record_bom_lines', 'record_outbox', 'record_counters') ORDER BY tablename, indexname`
      );
      assert.ok(idx.length >= 12);
      for (const i of idx) assert.match(i.indexdef, /\(tenant_id[,)]/, `${i.indexname} must lead with tenant_id`);
      const defs = idx.filter((i) => i.tablename === "record_relations").map((i) => i.indexdef);
      assert.ok(defs.some((d) => /\(tenant_id, source_id, type_key\)/.test(d)), "outgoing index");
      assert.ok(defs.some((d) => /\(tenant_id, target_id, type_key\)/.test(d)), "incoming index");
    });
  });

  describe("one outbox event per create, change and delete", () => {
    test("each save writes exactly one event with the full contract", async () => {
      const rec = await records.createRecord(db, a, { type_key: "plain_part", name: "Bracket", ext: { unit: "kg" }, by: "tester" });
      const changed = await records.updateRecord(db, a, rec.id, { name: "Bracket 2", ext: { description: "x" }, expected_version: 1 });
      const moved = await records.changeState(db, a, rec.id, "in_review");
      assert.deepEqual([changed.row_version, moved.row_version], [2, 3]);
      assert.equal(moved.state_category, "in_review");
      await records.deleteRecord(db, a, rec.id, { expected_version: 3 });

      const events = await readEvents(db, a, { recordId: rec.id });
      assert.deepEqual(events.map((e) => [e.event_type, e.row_version]), [["record.created", 1], ["record.changed", 2], ["record.changed", 3], ["record.deleted", 4]]);
      for (const e of events) {
        assertEventContract(e);
        assert.equal(e.tenant_id, a);
        assert.equal(e.type_key, "plain_part");
        assert.equal(e.record_id, rec.id);
        assert.match(e.event_id, UUID_PATTERN);
        assert.ok(!Number.isNaN(Date.parse(e.committed_at.replace(" ", "T") + "Z")));
      }
      assert.equal(events[0].payload.name, "Bracket");
      assert.equal(events[3].payload.state_category, "in_review");
      assert.equal(await records.getRecord(db, a, rec.id), null);
    });

    test("a refused save writes neither record nor event", async () => {
      const before = (await readEvents(db, a)).length;
      await rejectsWith(() => records.createRecord(db, a, { type_key: "plain_part", name: "No unit", ext: {} }), "REQUIRED_ATTRIBUTE");
      await rejectsWith(() => records.createRecord(db, a, { type_key: "record", name: "Abstract" }), "NOT_A_PILOT_TYPE");
      await rejectsWith(() => records.createRecord(db, a, { type_key: "nope", name: "X" }), "UNKNOWN_TYPE");
      const rec = await records.createRecord(db, a, { type_key: "plain_part", name: "R", ext: { unit: "each" } });
      await rejectsWith(() => records.updateRecord(db, a, rec.id, { name: "stale", expected_version: 7 }), "VERSION_CONFLICT");
      await rejectsWith(() => records.changeState(db, a, rec.id, "obsolete"), "TRANSITION_NOT_ALLOWED");
      assert.equal((await readEvents(db, a)).length, before + 1, "only the one good create");
    });
  });

  describe("none after a rollback", () => {
    test("create, change and delete inside a transaction that fails", async () => {
      const keep = await records.createRecord(db, a, { type_key: "plain_part", name: "Keep", ext: { unit: "each" } });
      const events = (await readEvents(db, a)).length;
      const counter = await queryOneAsync(db, "SELECT last_value FROM record_counters WHERE tenant_id = $1 AND numbering_key = 'plain4'", [a]);

      await assert.rejects(() =>
        transactionAsync(db, async () => {
          await records.createRecord(db, a, { type_key: "plain_part", name: "Ghost", ext: { unit: "each" } });
          await records.updateRecord(db, a, keep.id, { name: "Changed" });
          await records.changeState(db, a, keep.id, "in_review");
          await records.deleteRecord(db, a, keep.id);
          throw new Error("boom");
        })
      );

      assert.equal((await readEvents(db, a)).length, events, "no event survived");
      assert.deepEqual(await records.getRecord(db, a, keep.id), keep, "the record is exactly as it was");
      const after = await queryOneAsync(db, "SELECT last_value FROM record_counters WHERE tenant_id = $1 AND numbering_key = 'plain4'", [a]);
      assert.equal(Number(after.last_value), Number(counter.last_value), "the number counter rolled back too: no gap");
    });
  });

  describe("events for one record arrive in commit order", () => {
    test("concurrent changes to one record: event order is version order is commit order", async () => {
      const rec = await records.createRecord(db, a, { type_key: "plain_part", name: "Hot", ext: { unit: "each" } });
      const workers = Array.from({ length: 12 }, (_, i) =>
        (async () => {
          for (;;) {
            const cur = await records.getRecord(db, a, rec.id);
            try {
              return await records.updateRecord(db, a, rec.id, { name: `Hot ${i}`, expected_version: cur.row_version });
            } catch (err) {
              if (err.code !== "VERSION_CONFLICT") throw err;
            }
          }
        })()
      );
      await Promise.all(workers);

      const events = await readEvents(db, a, { recordId: rec.id });
      assert.equal(events.length, 13);
      assert.deepEqual(events.map((e) => e.row_version), Array.from({ length: 13 }, (_, i) => i + 1), "no gap, no duplicate, in order");
      assert.deepEqual(events.map((e) => e.seq), [...events.map((e) => e.seq)].sort((x, y) => x - y));
      const times = events.map((e) => Date.parse(e.committed_at.replace(" ", "T") + "Z"));
      assert.deepEqual(times, [...times].sort((x, y) => x - y), "committed_at never goes backwards");
      const last = await records.getRecord(db, a, rec.id);
      assert.equal(last.row_version, 13);
      assert.equal(events.at(-1).payload.name, last.name, "the last event describes the record as it ended");
    });

    test("reading from a position returns the rest, in order, for this customer only", async () => {
      const all = await readEvents(db, a);
      const half = all[Math.floor(all.length / 2)].seq;
      const rest = await readEvents(db, a, { afterSeq: half });
      assert.deepEqual(rest.map((e) => e.seq), all.filter((e) => e.seq > half).map((e) => e.seq));
      assert.ok(all.every((e) => e.tenant_id === a));
    });
  });

  describe("a projection that receives the same event twice ends in the same state", () => {
    test("redelivery, duplicates and stale events change nothing", async () => {
      const rec = await records.createRecord(db, b, { type_key: "plain_part", name: "Proj", ext: { unit: "each" } });
      await records.updateRecord(db, b, rec.id, { name: "Proj 2" });
      const other = await records.createRecord(db, b, { type_key: "plain_part", name: "Other", ext: { unit: "each" } });
      await records.deleteRecord(db, b, other.id);
      const events = await readEvents(db, b);

      const once = newProjection();
      for (const e of events) applyEvent(once, e);

      const twice = newProjection();
      for (const e of events) assert.equal(applyEvent(twice, e), true);
      for (const e of events) assert.equal(applyEvent(twice, e), false, "second delivery changes nothing");
      for (const e of [...events].reverse()) applyEvent(twice, e); // stale, out-of-order redelivery
      assert.deepEqual([...twice], [...once]);

      assert.equal(once.get(rec.id).row_version, 2);
      assert.equal(once.get(rec.id).payload.name, "Proj 2");
      assert.equal(once.get(other.id).deleted, true);
      // and it agrees with the table
      const live = await queryAllAsync(db, "SELECT id, row_version FROM records WHERE tenant_id = $1", [b]);
      for (const r of live) assert.equal(once.get(r.id).row_version, Number(r.row_version));
    });
  });

  describe("display numbers are unique per customer only", () => {
    test("Customer A and B can both have 0001; a lookup returns only the signed-in customer's record", async () => {
      const ta = newTenant(db, "num-a");
      const tb = newTenant(db, "num-b");
      await registry.loadBundle(db, ta, plainBundle("num-customer-a"));
      await registry.loadBundle(db, tb, plainBundle("num-customer-b"));
      const ra = await records.createRecord(db, ta, { type_key: "plain_part", name: "A's first", ext: { unit: "each" } });
      const rb = await records.createRecord(db, tb, { type_key: "plain_part", name: "B's first", ext: { unit: "each" } });
      assert.equal(ra.number, "0001");
      assert.equal(rb.number, "0001");
      assert.notEqual(ra.id, rb.id);

      assert.equal((await records.findByNumber(db, ta, "0001")).id, ra.id);
      assert.equal((await records.findByNumber(db, tb, "0001")).id, rb.id);
      assert.equal((await records.findByNumber(db, ta, "0001")).name, "A's first");
      assert.equal(await records.getRecord(db, tb, ra.id), null, "B cannot read A's record by id");
      assert.equal(await records.getRecord(db, ta, rb.id), null);
      assert.equal(await records.findByNumber(db, ta, "0002"), null);

      // within one customer a number is used once
      await rejectsWith(() => records.createRecord(db, ta, { type_key: "plain_part", name: "dup", number: "0001", ext: { unit: "each" } }), "NUMBER_TAKEN");
      const next = await records.createRecord(db, ta, { type_key: "plain_part", name: "A's second", ext: { unit: "each" } });
      assert.equal(next.number, "0002");
    });
  });

  describe("relations and BOM lines never cross customers", () => {
    test("link, look up both ways, refuse cross-customer and duplicate links", async () => {
      const p = await records.createRecord(db, a, { type_key: "plain_part", name: "Assembly", ext: { unit: "each" } });
      const c = await records.createRecord(db, a, { type_key: "plain_part", name: "Screw", ext: { unit: "each" } });
      const foreign = await records.createRecord(db, b, { type_key: "plain_part", name: "B part", ext: { unit: "each" } });

      const rel = await records.relate(db, a, { type_key: "bom_usage", source_id: p.id, target_id: c.id });
      assert.deepEqual((await records.related(db, a, p.id, "out", "bom_usage")).map((r) => r.record_id), [c.id]);
      assert.deepEqual((await records.related(db, a, c.id, "in")).map((r) => r.record_id), [p.id]);
      assert.deepEqual(await records.related(db, b, c.id, "in"), [], "another customer sees nothing");

      await assert.rejects(() => records.relate(db, a, { type_key: "bom_usage", source_id: p.id, target_id: c.id }), /UNIQUE violation/);
      await assert.rejects(() => records.relate(db, a, { type_key: "bom_usage", source_id: p.id, target_id: foreign.id }), /foreign key|FOREIGN KEY|_fk/i);
      await assert.rejects(() => records.relate(db, a, { type_key: "bom_usage", source_id: p.id, target_id: p.id }), /distinct_ck|check constraint|CHECK/i);
      await rejectsWith(() => records.relate(db, a, { type_key: "no_such_type", source_id: p.id, target_id: c.id }), "UNKNOWN_RELATIONSHIP_TYPE");

      await rejectsWith(() => records.deleteRecord(db, a, c.id), "IN_USE");
      await records.unrelate(db, a, rel);
      assert.deepEqual(await records.related(db, a, p.id, "out"), []);

      const line = await records.addBomLine(db, a, { parent_id: p.id, child_id: c.id, quantity: 4, uom: "each", find_number: "10", position: 1 });
      assert.match(line, UUID_PATTERN);
      const lines = await records.bomLines(db, a, p.id);
      assert.deepEqual(lines.map((l) => [l.child_id, Number(l.quantity), l.find_number]), [[c.id, 4, "10"]]);
      assert.deepEqual(await records.bomLines(db, b, p.id), []);
      await assert.rejects(() => records.addBomLine(db, a, { parent_id: p.id, child_id: c.id, quantity: 0 }), /quantity_check|check constraint|CHECK/i);
      await assert.rejects(() => records.addBomLine(db, a, { parent_id: p.id, child_id: foreign.id, quantity: 1 }), /foreign key|FOREIGN KEY|_fk|child record was not found/i);
      await rejectsWith(() => records.deleteRecord(db, a, p.id), "IN_USE");
    });
  });

  test("outbox events are append-only", async () => {
    await assert.rejects(() => queryOneAsync(db, "UPDATE record_outbox SET type_key = 'x' RETURNING seq"), /never updated/);
  });
});
