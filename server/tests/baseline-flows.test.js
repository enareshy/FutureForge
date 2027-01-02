// Baseline safety net for the data-model rebuild (phase 1, step 1).
//
// Characterisation tests: they pin down what today's code does for the five flows the rebuild must not break,
// so any later step that changes behaviour shows up as a failing test. They describe the CURRENT behaviour,
// including oddities (see the "surprises" notes below); they do not say the behaviour is ideal.
//
// Flows: create item, revise, release, BOM edit, where-used (BOM and PDM).
//
// Determinism: every fact asserted here is free of generated ids, refs and timestamps. The same facts are also
// collected into a fingerprint; when BASELINE_FINGERPRINT_OUT is set the fingerprint is written to that path so CI
// can run the suite twice from a clean database and require byte-identical output.
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { migrate, openTestDatabase } from "../db.js";
import { Items, Revisions, Relationships, WhereUsed as PdmWhereUsed, Configuration as PdmConfig, ensurePdmFoundation } from "../services/pdm/index.js";
import {
  Definitions,
  Revisions as BomRevisions,
  Lines,
  WhereUsed as BomWhereUsed,
  Configuration as BomConfig,
  ensureBomFoundation,
} from "../services/bom/index.js";

describe("Baseline: the five flows the data-model rebuild must not break", () => {
  let db;
  const tenant = 1;
  const fingerprint = {};

  before(() => {
    db = openTestDatabase();
    migrate(db);
    db.prepare("INSERT INTO organizations (code, name, kind) VALUES ('baseline-org', 'Baseline Org', 'organization')").run();
    db.prepare("UPDATE organizations SET tenant_id = id WHERE code = 'baseline-org'").run();
    ensurePdmFoundation(db);
    PdmConfig.ensurePdmConfig(db, tenant);
    ensureBomFoundation(db);
    BomConfig.ensureBomConfig(db, tenant);
  });

  after(() => {
    db?.close();
    if (process.env.BASELINE_FINGERPRINT_OUT) {
      // Keys are written in a fixed order so two runs of identical behaviour give identical bytes.
      const ordered = Object.fromEntries(Object.keys(fingerprint).sort().map((key) => [key, fingerprint[key]]));
      writeFileSync(process.env.BASELINE_FINGERPRINT_OUT, `${JSON.stringify(ordered, null, 2)}\n`);
    }
  });

  // ── 1. Create item ─────────────────────────────────────────────────────────────────────────────────
  describe("create item", () => {
    test("a new item starts as DRAFT with a generated reference", () => {
      const item = Items.createItem(db, tenant, { item_number: "BASE-ITEM-001", name: "Baseline item", item_type: "PART" });
      assert.equal(item.item_number, "BASE-ITEM-001");
      assert.equal(item.name, "Baseline item");
      assert.equal(item.item_type, "PART");
      assert.equal(item.status, "DRAFT");
      assert.match(item.item_ref, /^PDM-ITEM-/);
      fingerprint.create_item = { item_number: item.item_number, item_type: item.item_type, status: item.status, version: item.version };
    });

    test("a duplicate item number is refused", () => {
      assert.throws(
        () => Items.createItem(db, tenant, { item_number: "BASE-ITEM-001", name: "again", item_type: "PART" }),
        (err) => err.code === "PDM_ITEM_CONFLICT"
      );
    });

    test("missing number and unknown type are refused", () => {
      assert.throws(() => Items.createItem(db, tenant, { item_number: "", name: "x", item_type: "PART" }), (err) => err.code === "PDM_INVALID_ITEM");
      assert.throws(() => Items.createItem(db, tenant, { item_number: "BASE-BAD", name: "x", item_type: "NOPE" }), (err) => err.code === "PDM_INVALID_ITEM");
    });

    test("an update changes the name and raises the version", () => {
      const before = Items.getItem(db, tenant, "BASE-ITEM-001");
      const after = Items.updateItem(db, tenant, "BASE-ITEM-001", { name: "Baseline item (renamed)" });
      assert.equal(after.name, "Baseline item (renamed)");
      assert.equal(after.version, before.version + 1);
      fingerprint.update_item = { name: after.name, version_step: after.version - before.version };
    });
  });

  // ── 2. Release (item and revision lifecycle) ─────────────────────────────────────────────────────
  describe("release", () => {
    test("an item can be walked DRAFT, IN_WORK, IN_REVIEW, RELEASED", () => {
      Items.createItem(db, tenant, { item_number: "BASE-REL-001", name: "Release me", item_type: "PART" });
      const path = ["IN_WORK", "IN_REVIEW", "RELEASED"].map((status) => Items.setItemStatus(db, tenant, "BASE-REL-001", status).status);
      assert.deepEqual(path, ["IN_WORK", "IN_REVIEW", "RELEASED"]);
      fingerprint.release_item_path = path;
    });

    // SURPRISE 1: the item service only checks that the status is a known value. DEFAULT_ITEM_TRANSITIONS exists in
    // constants.js but nothing reads it, so an item can skip review and a released item can go backwards. Revisions
    // do enforce their transitions (next tests). A later step that adds the rule must flip this test on purpose.
    test("SURPRISE: item status changes are not checked against the transition table", () => {
      Items.createItem(db, tenant, { item_number: "BASE-REL-003", name: "Skip review", item_type: "PART" });
      assert.equal(Items.setItemStatus(db, tenant, "BASE-REL-003", "RELEASED").status, "RELEASED", "DRAFT -> RELEASED is accepted");
      assert.equal(Items.setItemStatus(db, tenant, "BASE-REL-003", "IN_WORK").status, "IN_WORK", "RELEASED -> IN_WORK is accepted");
      assert.throws(() => Items.setItemStatus(db, tenant, "BASE-REL-003", "NOT_A_STATUS"), (err) => err.code === "PDM_INVALID_ITEM");
      fingerprint.item_status_unchecked = { draft_to_released: "accepted", released_to_in_work: "accepted", unknown_status: "PDM_INVALID_ITEM" };
    });

    test("a revision follows the same path and is immutable once released", () => {
      const item = Items.createItem(db, tenant, { item_number: "BASE-REL-002", name: "Revision release", item_type: "PART" });
      const rev = Revisions.createRevision(db, tenant, item.item_ref, { revision_number: "A1" });
      assert.equal(rev.status, "DRAFT");
      assert.throws(() => Revisions.setRevisionStatus(db, tenant, rev.revision_ref, "RELEASED"), (err) => err.code === "PDM_REVISION_STATUS_INVALID");
      const path = ["IN_WORK", "IN_REVIEW", "RELEASED"].map((status) => Revisions.setRevisionStatus(db, tenant, rev.revision_ref, status).status);
      assert.deepEqual(path, ["IN_WORK", "IN_REVIEW", "RELEASED"]);
      assert.throws(() => Revisions.updateRevision(db, tenant, rev.revision_ref, { description: "too late" }), (err) => err.code === "PDM_REVISION_IMMUTABLE");
      fingerprint.release_revision_path = path;
    });
  });

  // ── 3. Revise ──────────────────────────────────────────────────────────────────────────────────────
  describe("revise", () => {
    test("revising a released revision makes a DRAFT successor and leaves the source untouched", () => {
      const item = Items.createItem(db, tenant, { item_number: "BASE-REV-001", name: "Revise me", item_type: "PART" });
      const a1 = Revisions.createRevision(db, tenant, item.item_ref, { revision_number: "A1", description: "first" });
      for (const status of ["IN_WORK", "IN_REVIEW", "RELEASED"]) Revisions.setRevisionStatus(db, tenant, a1.revision_ref, status);

      const revised = Revisions.reviseRevision(db, tenant, a1.revision_ref, {});
      assert.equal(revised.revision.status, "DRAFT");
      assert.equal(revised.revision.description, "first");
      assert.equal(revised.source_revision_id, a1.id);
      assert.notEqual(revised.revision.revision_number, "A1");

      assert.equal(Revisions.getRevision(db, tenant, a1.revision_ref).status, "RELEASED");
      const all = Revisions.listRevisions(db, { tenantId: tenant, itemRef: item.item_ref });
      assert.equal(all.total, 2);
      fingerprint.revise = {
        source_status: "RELEASED",
        successor_number: revised.revision.revision_number,
        successor_status: revised.revision.status,
        revision_count: all.total,
        copied: revised.copied,
      };
    });

    test("a duplicate revision number on the same item is refused", () => {
      const item = Items.getItem(db, tenant, "BASE-REV-001");
      assert.throws(() => Revisions.createRevision(db, tenant, item.item_ref, { revision_number: "A1" }), (err) => err.code === "PDM_REVISION_CONFLICT");
    });
  });

  // ── 4. BOM edit ────────────────────────────────────────────────────────────────────────────────────
  describe("BOM edit", () => {
    let bom;
    let rev;

    test("a BOM, a draft revision and lines can be created", () => {
      bom = Definitions.createBom(db, tenant, { bom_number: "BASE-BOM-001", name: "Baseline assembly", bom_type: "EBOM" });
      assert.equal(bom.bom_number, "BASE-BOM-001");
      assert.throws(() => Definitions.createBom(db, tenant, { bom_number: "BASE-BOM-001", name: "dup", bom_type: "EBOM" }), (err) => err.code === "BOM_CONFLICT");
      rev = BomRevisions.createRevision(db, tenant, bom.id, { revision_number: "A1" });
      assert.equal(rev.status, "DRAFT");
      Lines.addLine(db, tenant, rev.id, { child_object_id: "BASE-P1", quantity: 2, uom: "EA", find_number: "10" });
      Lines.addLine(db, tenant, rev.id, { child_object_id: "BASE-P2", quantity: 4, uom: "EA", find_number: "20" });
      assert.equal(Lines.listLines(db, { tenantId: tenant, revisionId: rev.id }).total, 2);
    });

    test("invalid lines are refused", () => {
      assert.throws(() => Lines.addLine(db, tenant, rev.id, { child_object_id: "", quantity: 1, uom: "EA" }), (err) => err.code === "BOM_INVALID_LINE");
      assert.throws(() => Lines.addLine(db, tenant, rev.id, { child_object_id: "BASE-P3", quantity: 0, uom: "EA" }), (err) => err.code === "BOM_QUANTITY_INVALID");
    });

    test("lines can be updated, reordered and removed", () => {
      const [first, second] = Lines.listLines(db, { tenantId: tenant, revisionId: rev.id, sort: "sequence", order: "asc" }).items;
      assert.equal(Number(Lines.updateLine(db, tenant, rev.id, first.id, { quantity: 6 }).quantity), 6);
      Lines.reorderLines(db, tenant, rev.id, { order: [{ id: first.id, sequence: 20 }, { id: second.id, sequence: 10 }] });
      const reordered = Lines.listLines(db, { tenantId: tenant, revisionId: rev.id, sort: "sequence", order: "asc" }).items;
      assert.deepEqual(reordered.map((line) => line.child_object_id), ["BASE-P2", "BASE-P1"]);
      Lines.removeLine(db, tenant, rev.id, second.id);
      const left = Lines.listLines(db, { tenantId: tenant, revisionId: rev.id }).items;
      assert.deepEqual(left.map((line) => [line.child_object_id, Number(line.quantity)]), [["BASE-P1", 6]]);
      fingerprint.bom_edit = { lines_after_edit: left.map((line) => [line.child_object_id, Number(line.quantity)]) };
    });

    test("a released BOM revision refuses header edits, and revising it copies the lines into a draft", () => {
      BomRevisions.setRevisionStatus(db, tenant, rev.id, "IN_REVIEW");
      BomRevisions.setRevisionStatus(db, tenant, rev.id, "RELEASED");
      assert.throws(() => BomRevisions.updateRevision(db, tenant, rev.id, { description: "too late" }), (err) => err.code === "BOM_REVISION_IMMUTABLE");
      const next = BomRevisions.reviseRevision(db, tenant, rev.id, { revision_number: "A2" });
      assert.equal(next.revision.status, "DRAFT");
      assert.equal(next.copied.lines, 1);
      assert.equal(Lines.listLines(db, { tenantId: tenant, revisionId: next.revision.id }).total, 1);
      fingerprint.bom_revise = { successor_status: next.revision.status, copied: next.copied };
    });

    // SURPRISE 2 (closed, flipped on purpose): the revision HEADER was locked once released but the LINES were not:
    // assertRevisionOpenForLines blocked only SUPERSEDED and OBSOLETE. It now blocks RELEASED too, so a released bill is
    // changed only through a new revision (revise, edit the draft, release: the old one is then superseded).
    test("a RELEASED BOM revision's lines cannot be added, changed or removed (surprise 2 closed)", () => {
      const released = Definitions.createBom(db, tenant, { bom_number: "BASE-BOM-003", name: "Released lines", bom_type: "EBOM" });
      const revision = BomRevisions.createRevision(db, tenant, released.id, { revision_number: "A1" });
      const first = Lines.addLine(db, tenant, revision.id, { child_object_id: "BASE-R1", quantity: 1, uom: "EA", find_number: "10" });
      BomRevisions.setRevisionStatus(db, tenant, revision.id, "IN_REVIEW");
      BomRevisions.setRevisionStatus(db, tenant, revision.id, "RELEASED");

      const locked = (err) => err.code === "BOM_LINE_IMMUTABLE";
      assert.throws(() => Lines.addLine(db, tenant, revision.id, { child_object_id: "BASE-R2", quantity: 1, uom: "EA", find_number: "20" }), locked);
      assert.throws(() => Lines.updateLine(db, tenant, revision.id, first.id, { quantity: 9 }), locked);
      assert.throws(() => Lines.removeLine(db, tenant, revision.id, first.id), locked);
      const left = Lines.listLines(db, { tenantId: tenant, revisionId: revision.id }).items.map((line) => line.child_object_id);
      assert.deepEqual(left, ["BASE-R1"]);
      assert.equal(BomRevisions.getRevision(db, tenant, revision.id).status, "RELEASED");
      fingerprint.bom_released_lines_locked = { status: "RELEASED", lines_after_edits: left };
    });

    test("a draft BOM revision cannot jump straight to RELEASED", () => {
      const other = Definitions.createBom(db, tenant, { bom_number: "BASE-BOM-002", name: "Skip", bom_type: "EBOM" });
      const draft = BomRevisions.createRevision(db, tenant, other.id, { revision_number: "A1" });
      assert.throws(() => BomRevisions.setRevisionStatus(db, tenant, draft.id, "RELEASED"), (err) => err.code === "BOM_REVISION_STATUS_INVALID");
    });
  });

  // ── 5. Where-used ──────────────────────────────────────────────────────────────────────────────────
  describe("where-used", () => {
    before(() => {
      // Two levels: TOP uses SUB, SUB uses LEAF. LEAF is also used directly by TOP-B.
      const topBom = Definitions.createBom(db, tenant, { bom_number: "WU-TOP", name: "Top", bom_type: "EBOM" });
      const topRev = BomRevisions.createRevision(db, tenant, topBom.id, { revision_number: "A1" });
      Lines.addLine(db, tenant, topRev.id, { child_object_id: "WU-SUB", quantity: 1, uom: "EA", find_number: "10" });
      Lines.addLine(db, tenant, topRev.id, { child_object_id: "WU-LEAF", parent_object_id: "WU-SUB", quantity: 3, uom: "EA", find_number: "20" });

      const otherBom = Definitions.createBom(db, tenant, { bom_number: "WU-OTHER", name: "Other", bom_type: "MBOM" });
      const otherRev = BomRevisions.createRevision(db, tenant, otherBom.id, { revision_number: "A1" });
      Lines.addLine(db, tenant, otherRev.id, { child_object_id: "WU-LEAF", quantity: 5, uom: "EA", find_number: "10" });
    });

    test("BOM where-used lists every BOM that consumes a component, in a stable order", () => {
      const used = BomWhereUsed.whereUsed(db, { tenantId: tenant, objectId: "WU-LEAF" });
      assert.equal(used.total, 2);
      assert.deepEqual(used.items.map((entry) => [entry.bom.bom_number, entry.bom.bom_type, entry.revision.revision_number, Number(entry.line.quantity)]), [
        ["WU-OTHER", "MBOM", "A1", 5],
        ["WU-TOP", "EBOM", "A1", 3],
      ]);
      assert.equal(used.restricted_count, 0);
      fingerprint.bom_where_used_leaf = used.items.map((entry) => [entry.bom.bom_number, entry.bom.bom_type, Number(entry.line.quantity)]);
    });

    test("BOM where-used filters by BOM type", () => {
      const used = BomWhereUsed.whereUsed(db, { tenantId: tenant, objectId: "WU-LEAF", bomType: "ebom" });
      assert.deepEqual(used.items.map((entry) => entry.bom.bom_number), ["WU-TOP"]);
    });

    test("a component nobody uses has an empty where-used", () => {
      const used = BomWhereUsed.whereUsed(db, { tenantId: tenant, objectId: "WU-NOBODY" });
      assert.equal(used.total, 0);
      assert.deepEqual(used.items, []);
    });

    test("an obsolete line is hidden unless asked for", () => {
      const bom = Definitions.createBom(db, tenant, { bom_number: "WU-OBS", name: "Obsolete line", bom_type: "EBOM" });
      const revision = BomRevisions.createRevision(db, tenant, bom.id, { revision_number: "A1" });
      const line = Lines.addLine(db, tenant, revision.id, { child_object_id: "WU-OBS-PART", quantity: 1, uom: "EA", find_number: "10" });
      Lines.updateLine(db, tenant, revision.id, line.id, { line_status: "OBSOLETE" });
      assert.equal(BomWhereUsed.whereUsed(db, { tenantId: tenant, objectId: "WU-OBS-PART" }).total, 0);
      assert.equal(BomWhereUsed.whereUsed(db, { tenantId: tenant, objectId: "WU-OBS-PART", includeObsolete: true }).total, 1);
    });

    test("multi-level BOM where-used walks upward through parents", () => {
      const result = BomWhereUsed.multiLevelWhereUsed(db, tenant, "WU-LEAF", { maxDepth: 5 });
      assert.deepEqual(result.levels.map((level) => [level.depth, level.items.length]), [[1, 2], [2, 1]]);
      assert.equal(result.total, 3);
      fingerprint.bom_where_used_multilevel = result.levels.map((level) => [level.depth, level.items.length]);
    });

    test("usage summary counts lines by BOM type", () => {
      const summary = BomWhereUsed.componentUsageSummary(db, tenant, "WU-LEAF");
      assert.equal(summary.total_usages, 2);
      assert.deepEqual(summary.by_bom_type, { EBOM: 1, MBOM: 1 });
    });

    test("'uses' lists what one BOM revision consumes", () => {
      const bom = Definitions.getBom(db, tenant, "WU-TOP");
      const revision = BomRevisions.listRevisions(db, { tenantId: tenant, bomId: bom.id }).items[0];
      const uses = BomWhereUsed.uses(db, { tenantId: tenant, revisionId: revision.id });
      assert.deepEqual(uses.items.map((entry) => entry.line.child_object_id), ["WU-SUB", "WU-LEAF"]);
    });

    test("PDM where-used walks the part relationships up to the top level", () => {
      const top = Items.createItem(db, tenant, { item_number: "PWU-TOP", name: "Top", item_type: "PRODUCT" });
      const mid = Items.createItem(db, tenant, { item_number: "PWU-MID", name: "Mid", item_type: "PART" });
      const leaf = Items.createItem(db, tenant, { item_number: "PWU-LEAF", name: "Leaf", item_type: "PART" });
      const link = (source, target) =>
        Relationships.createRelationship(db, tenant, { relationship_type: "PRODUCT_HAS_PART", source_type: "ITEM", source_id: String(source.id), target_type: "ITEM", target_id: String(target.id) });
      link(top, mid);
      link(mid, leaf);

      const used = PdmWhereUsed.whereUsed(db, tenant, "PWU-LEAF");
      assert.equal(used.immediate_parent_count, 1);
      assert.equal(used.edge_count, 2);
      assert.deepEqual(used.top_level.map((entry) => [entry.item_number, entry.level]), [["PWU-TOP", 2]]);
      assert.equal(used.truncated, false);

      const shallow = PdmWhereUsed.whereUsed(db, tenant, "PWU-LEAF", { recursive: false });
      assert.equal(shallow.edge_count, 1);
      fingerprint.pdm_where_used = {
        immediate_parent_count: used.immediate_parent_count,
        edge_count: used.edge_count,
        top_level: used.top_level.map((entry) => [entry.item_number, entry.level]),
        non_recursive_edge_count: shallow.edge_count,
      };
    });
  });
});
