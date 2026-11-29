process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { migrate, openTestDatabase } from "../db.js";
import { ensurePdmFoundation, Configuration as PdmConfiguration, Items, Revisions as PdmRevisions } from "../services/pdm/index.js";
import { ensureBomFoundation, Configuration as BomConfiguration, Definitions, Revisions as BomRevisions, Lines, Substitutes } from "../services/bom/index.js";
import { resolveItemRef, snapshotFor } from "../services/ai-sync/snapshots.js";
import { aiForwardHandler } from "../services/ai-sync/index.js";

// Database-backed checks for the snapshot readers: they run real queries against the PDM and BOM
// tables, which the pure unit tests in ai-sync.test.js cannot cover.
describe("AI sync snapshots against the real PDM/BOM tables", () => {
  let db;
  let assembly;
  let part;
  let bomRevision;
  let childLine;
  let orphanLine;
  let lineSubstitute;
  let revisionSubstitute;
  const tenant = 1;

  before(() => {
    db = openTestDatabase();
    migrate(db);
    db.prepare("INSERT INTO organizations (code, name, kind) VALUES ('test-org', 'Test Org', 'organization')").run();
    db.prepare("INSERT INTO organizations (code, name, kind) VALUES ('other-org', 'Other Org', 'organization')").run();
    ensurePdmFoundation(db);
    PdmConfiguration.ensurePdmConfig(db, tenant);
    ensureBomFoundation(db);
    BomConfiguration.ensureBomConfig(db, tenant);

    assembly = Items.createItem(db, tenant, { item_number: "SNAP-ASM-1", name: "Snapshot assembly", item_type: "ASSEMBLY" });
    part = Items.createItem(db, tenant, { item_number: "SNAP-PART-1", name: "Snapshot part", item_type: "PART" });
    const bom = Definitions.createBom(db, tenant, { bom_number: "SNAP-EBOM", name: "Snapshot BOM", bom_type: "EBOM" });
    bomRevision = BomRevisions.createRevision(db, tenant, bom.id, { revision_number: "A1" });
    childLine = Lines.addLine(db, tenant, bomRevision.id, { child_object_id: "SNAP-PART-1", quantity: 3, uom: "EA", find_number: "10" });
    orphanLine = Lines.addLine(db, tenant, bomRevision.id, { child_object_id: "NOT-A-PDM-ITEM", quantity: 1, uom: "EA", find_number: "20" });
    Items.createItem(db, tenant, { item_number: "SNAP-PART-2", name: "Snapshot alternate", item_type: "PART" });
    Items.createItem(db, tenant, { item_number: "SNAP-PART-3", name: "Snapshot alternate 2", item_type: "PART" });
    lineSubstitute = Substitutes.addSubstitute(db, tenant, bomRevision.id, { line_id: childLine.id, substitute_object_id: "SNAP-PART-2", substitute_group: "G1", priority: 2, ratio: 1.5 });
    revisionSubstitute = Substitutes.addSubstitute(db, tenant, bomRevision.id, { primary_object_id: "SNAP-PART-1", substitute_object_id: "SNAP-PART-3" });
  });

  after(() => {
    db?.close();
  });

  const event = (type, objectId, extra = {}) => ({ event_type_code: type, tenant_id: tenant, source_object_id: objectId, ...extra });

  test("resolves item numbers case-insensitively and returns null for unknown references", () => {
    assert.deepEqual(resolveItemRef(db, tenant, "snap-part-1"), { item_number: part.item_number, item_type: "PART" });
    assert.equal(resolveItemRef(db, tenant, "NOT-A-PDM-ITEM"), null);
    assert.equal(resolveItemRef(db, tenant, ""), null);
    assert.equal(resolveItemRef(db, 2, "SNAP-PART-1"), null, "another tenant cannot resolve this tenant's items");
  });

  test("resolves a numeric object reference through pdm_items.object_id when the item has one", () => {
    if (part.object_id == null) return; // the object bridge may be disabled in this configuration
    assert.deepEqual(resolveItemRef(db, tenant, part.object_id), { item_number: part.item_number, item_type: "PART" });
  });

  test("PDM item and revision snapshots are built from the stored rows", () => {
    const itemSnap = snapshotFor(db, event("PdmItemCreated", assembly.id));
    assert.equal(itemSnap.item_number, assembly.item_number);
    assert.equal(itemSnap.item_type, "ASSEMBLY");
    assert.ok(!("metadata_json" in itemSnap));

    const revision = PdmRevisions.createRevision(db, tenant, part.item_ref, { revision_number: "A1" });
    const revSnap = snapshotFor(db, event("PdmRevisionCreated", revision.id));
    assert.equal(revSnap.item_number, part.item_number);
    assert.equal(revSnap.revision_number, "A1");
  });

  test("BOM header, revision and line snapshots carry the revision context", () => {
    const header = snapshotFor(db, event("BomCreated", bomRevision.bom_id));
    assert.equal(header.bom_number, "SNAP-EBOM");
    assert.equal(header.bom_type, "EBOM");

    const revision = snapshotFor(db, event("BomRevisionCreated", bomRevision.id));
    assert.equal(revision.revision_number, "A1");
    assert.equal(revision.bom_number, "SNAP-EBOM");
    assert.equal(revision.root_item, null, "no root object on this revision");

    const line = snapshotFor(db, event("BomLineAdded", childLine.id));
    assert.equal(line.line_ref, childLine.line_ref);
    assert.equal(line.revision_number, "A1");
    assert.deepEqual(line.child_item, { item_number: part.item_number, item_type: "PART" });
    assert.equal(line.quantity, 3);
    assert.equal(line.parent_item, null);
  });

  test("a line whose child is not a PDM item has a null child (nothing is invented)", () => {
    const line = snapshotFor(db, event("BomLineUpdated", orphanLine.id));
    assert.equal(line.child_item, null);
    assert.equal(line.child_ref, "NOT-A-PDM-ITEM");
  });

  test("a removed line is described from the event payload and its revision", () => {
    const snap = snapshotFor(db, event("BomLineRemoved", childLine.id), { revision_id: bomRevision.id, line_ref: childLine.line_ref });
    assert.deepEqual(snap, { removed: true, line_ref: childLine.line_ref, bom_number: "SNAP-EBOM", bom_type: "EBOM", revision_number: "A1" });
    assert.equal(snapshotFor(db, event("BomLineRemoved", childLine.id), {}), null);
  });

  test("a substitute attached to a line names its primary line and resolved items", () => {
    const snap = snapshotFor(db, event("BomSubstituteAdded", lineSubstitute.id));
    assert.equal(snap.id, lineSubstitute.id);
    assert.equal(snap.primary_line_ref, childLine.line_ref);
    assert.deepEqual(snap.primary_item, { item_number: part.item_number, item_type: "PART" });
    assert.equal(snap.substitute_item.item_number, "SNAP-PART-2");
    assert.equal(snap.substitute_group, "G1");
    assert.equal(snap.ratio, 1.5);
    assert.equal(snap.revision_number, "A1");
    assert.equal(snap.bom_number, "SNAP-EBOM");
    assert.ok(!("notes" in snap) && !("metadata_json" in snap));
  });

  test("a revision-level substitute has no primary: the enterprise does not persist one without a line", () => {
    // Substitutes.addSubstitute stores primary_object_id only when the substitute is attached to a line, so
    // there is nothing to resolve; the AI side skips such a substitute with a reason (no invented primary).
    const snap = snapshotFor(db, event("BomSubstituteAdded", revisionSubstitute.id));
    assert.equal(snap.primary_line_ref, null);
    assert.equal(snap.primary_item, null);
    assert.equal(snap.substitute_item.item_number, "SNAP-PART-3");
  });

  test("a removed substitute is described by its AI line key and revision", () => {
    const snap = snapshotFor(db, event("BomSubstituteRemoved", lineSubstitute.id), { revision_id: bomRevision.id });
    assert.deepEqual(snap, { removed: true, line_ref: `SUB-${lineSubstitute.id}`, bom_number: "SNAP-EBOM", bom_type: "EBOM", revision_number: "A1" });
    assert.equal(snapshotFor(db, event("BomSubstituteRemoved", lineSubstitute.id), {}), null);
  });

  test("snapshots never cross tenants", () => {
    assert.equal(snapshotFor(db, { event_type_code: "BomSubstituteAdded", tenant_id: 2, source_object_id: lineSubstitute.id }), null);
    const other = { event_type_code: "BomLineAdded", tenant_id: 2, source_object_id: childLine.id };
    assert.equal(snapshotFor(db, other), null);
    assert.equal(snapshotFor(db, { ...other, event_type_code: "PdmItemCreated", source_object_id: assembly.id }), null);
  });

  test("the handler forwards the real snapshot for a BOM line", async () => {
    let captured;
    await aiForwardHandler(
      { db, event: event("BomLineAdded", childLine.id, { event_ref: "EVT-S1" }), payload: {} },
      {
        config: { enabled: true, url: "http://ai.test", secret: "s", timeoutMs: 1000 },
        forward: async (_event, _payload, _config, options) => (captured = options.snapshot),
      }
    );
    assert.equal(captured.child_item.item_number, part.item_number);
    assert.equal(captured.bom_number, "SNAP-EBOM");
  });
});
