import test from "node:test";
import assert from "node:assert/strict";
import { bomSubstituteSnapshot, substituteLineKey } from "../services/ai-sync/snapshots.js";
import { backfillTenant } from "../services/ai-sync/backfill.js";
import { AI_SYNC_EVENT_TYPES } from "../services/ai-sync/index.js";

const HEADER = { bom_number: "EBOM-PUMP", bom_type: "EBOM" };
const REVISION = { id: 6, bom_id: 5, tenant_id: 7, revision_number: "A1", status: "RELEASED", object_id: 900, version: 1, updated_at: "2026-11-03 09:05:00" };
const SUBSTITUTE_ROW = {
  id: 9, tenant_id: 7, bom_revision_id: 6, line_id: 31, primary_object_id: "HOUSING", substitute_object_id: "SHAFT",
  substitute_group: "HG1", priority: 2, ratio: 1.5, status: "ACTIVE", updated_at: "2026-11-04 10:00:00", notes: "private", metadata_json: "{}",
};
const LINE_ROW = { id: 31, tenant_id: 7, bom_revision_id: 6, line_ref: "LN-31", parent_object_id: null, child_object_id: "HOUSING", quantity: 2, uom: "EA", find_number: "10", sequence: 10, usage: "DESIGN", optional: 0, line_status: "ACTIVE", version: 4, updated_at: "2026-11-03 09:10:00" };
const ASM = { item_number: "PUMP-ASM", item_type: "ASSEMBLY" };
const PART = (number) => ({ item_number: number, item_type: "PART" });

test("substitute snapshot exposes only the allowlisted fields and the primary line", () => {
  const snapshot = bomSubstituteSnapshot(SUBSTITUTE_ROW, REVISION, HEADER, {
    rootItem: ASM, parent: null, primary: PART("HOUSING"), primaryRef: "HOUSING", primaryLineRef: "LN-31", substitute: PART("SHAFT"),
  });
  assert.deepEqual(Object.keys(snapshot).sort(), [
    "bom_number", "bom_type", "id", "parent_item", "primary_item", "primary_line_ref", "primary_ref", "priority", "ratio",
    "revision_number", "revision_status", "root_item", "status", "substitute_group", "substitute_item", "substitute_ref",
  ]);
  assert.equal(snapshot.primary_line_ref, "LN-31");
  assert.equal(snapshot.substitute_item.item_number, "SHAFT");
  assert.ok(!("notes" in snapshot) && !("metadata_json" in snapshot));
});

test("a revision-level substitute has no primary line and keeps unresolved references null", () => {
  const snapshot = bomSubstituteSnapshot({ ...SUBSTITUTE_ROW, line_id: null }, REVISION, HEADER, {
    rootItem: ASM, parent: null, primary: null, primaryRef: "UNKNOWN", primaryLineRef: null, substitute: null,
  });
  assert.equal(snapshot.primary_line_ref, null);
  assert.equal(snapshot.primary_item, null);
  assert.equal(snapshot.substitute_item, null);
  assert.equal(snapshot.primary_ref, "UNKNOWN");
});

test("the AI line key for a substitute matches the key the AI side derives", () => {
  assert.equal(substituteLineKey(9), "SUB-9");
});

test("baselines and derived BOM results are not forwarded; substitutes are", () => {
  for (const type of ["BomBaselineCreated", "BomBaselineFrozen", "BomTransformed", "BomValidationCompleted", "BomCompared", "BomRollupCompleted", "BomBulkCompleted"]) {
    assert.ok(!AI_SYNC_EVENT_TYPES.includes(type), `${type} must not be forwarded`);
  }
  assert.ok(AI_SYNC_EVENT_TYPES.includes("BomSubstituteAdded"));
  assert.ok(AI_SYNC_EVENT_TYPES.includes("BomSubstituteRemoved"));
});

function fakeRead(tables) {
  return (db, table, tenantId, afterId, limit) =>
    (tables[table] || []).filter((row) => row.tenant_id === tenantId && row.id > afterId).slice(0, limit);
}

const BOM_TABLES = () => ({
  bom_headers: [{ id: 5, tenant_id: 7, ...HEADER, bom_ref: "BOM-5", name: "Pump", description: "", status: "RELEASED", version: 1, updated_at: "2026-11-03 09:00:00" }],
  bom_revisions: [{ ...REVISION }],
  bom_lines: [{ ...LINE_ROW }],
  bom_substitutes: [
    { ...SUBSTITUTE_ROW },
    { ...SUBSTITUTE_ROW, id: 10, line_id: null, primary_object_id: "HOUSING", substitute_object_id: "BOLT" },
    { ...SUBSTITUTE_ROW, id: 11, bom_revision_id: 404 },
  ],
});

test("backfill sends substitutes after lines, with the primary line when attached to one", async () => {
  const sent = [];
  const summary = await backfillTenant(null, 7, {
    read: fakeRead(BOM_TABLES()),
    resolveItem: (ref) => (ref === 900 || ref === "900" ? ASM : PART(String(ref))),
    send: async (event, snapshot) => (sent.push({ ref: event.event_ref, type: event.event_type_code, snapshot }), {}),
  });
  const substitutes = sent.filter((entry) => entry.type === "BomSubstituteAdded");
  assert.equal(summary.bom_substitutes, 2, "the orphaned substitute (unknown revision) is not sent");
  assert.deepEqual(substitutes.map((entry) => entry.snapshot.id), [9, 10]);
  assert.equal(sent.at(-1).type, "BomSubstituteAdded", "substitutes are sent last");
  const [attached, revisionLevel] = substitutes.map((entry) => entry.snapshot);
  assert.equal(attached.primary_line_ref, "LN-31");
  assert.equal(attached.primary_item.item_number, "HOUSING");
  assert.equal(attached.substitute_item.item_number, "SHAFT");
  assert.equal(revisionLevel.primary_line_ref, null);
  assert.equal(revisionLevel.substitute_item.item_number, "BOLT");
});

test("substitute event refs change when the substitute changes, so updates are not mistaken for duplicates", async () => {
  const run = async (updatedAt) => {
    const tables = BOM_TABLES();
    tables.bom_substitutes = [{ ...SUBSTITUTE_ROW, updated_at: updatedAt }];
    const refs = [];
    await backfillTenant(null, 7, {
      read: fakeRead(tables),
      resolveItem: (ref) => PART(String(ref)),
      send: async (event) => (refs.push(event.event_ref), {}),
    });
    return refs.find((ref) => ref.includes(":bomsub:"));
  };
  const before = await run("2026-11-04 10:00:00");
  const after = await run("2026-11-05 11:30:00");
  assert.match(before, /^backfill:7:bomsub:9:v/);
  assert.notEqual(before, after);
  assert.equal(before, await run("2026-11-04 10:00:00"), "deterministic for an unchanged substitute");
});
