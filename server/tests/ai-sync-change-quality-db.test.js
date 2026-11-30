process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { migrate, openTestDatabase, queryOne, run } from "../db.js";
import { seedDatabase } from "../seed.js";
import { ensureNumberingFoundation } from "../services/numbering.js";
import { ensureVersioningFoundation } from "../services/versioning.js";
import { ensurePdmFoundation, Configuration as PdmConfiguration, Items } from "../services/pdm/index.js";
import { Configuration as ChangeConfiguration, Requests, Orders, AffectedItems, ensureChangeFoundation } from "../services/change/index.js";
import { Foundation as MfqFoundation, Quality } from "../services/manufacturing-quality/index.js";
import { snapshotFor } from "../services/ai-sync/snapshots.js";
import { enterpriseCounts } from "../services/ai-sync/drift.js";
import { aiForwardHandler } from "../services/ai-sync/index.js";
import { listTenantIds } from "../services/ai-sync/reconcile.js";

// Database-backed checks for the change and quality snapshot readers and the drift counts: they run real
// queries against the change, quality and PDM tables, which the unit tests cannot cover.
describe("AI sync change/quality snapshots against the real tables", () => {
  let db;
  let tenant;
  let actor;
  let part;
  let assembly;
  let request;
  let order;
  let resolvable;
  let unresolvable;
  let issue;
  let action;
  let inspection;
  let baseline;

  before(() => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    MfqFoundation.ensureManufacturingQualityFoundation(db);
    tenant = queryOne(db, "SELECT id FROM organizations WHERE code = 'helix'").id;
    actor = queryOne(db, "SELECT id, username FROM users WHERE username = 'admin'");
    ensureNumberingFoundation(db);
    ensureVersioningFoundation(db);
    ensureChangeFoundation(db);
    ChangeConfiguration.ensureChangeConfig(db, tenant);
    ensurePdmFoundation(db);
    PdmConfiguration.ensurePdmConfig(db, tenant);

    baseline = enterpriseCounts(db, tenant);
    part = Items.createItem(db, tenant, { item_number: "CQ-PART-1", name: "Change part", item_type: "PART" });
    assembly = Items.createItem(db, tenant, { item_number: "CQ-ASM-1", name: "Change assembly", item_type: "ASSEMBLY" });
    request = Requests.createRequest(db, tenant, { title: "Housing cracks", category: "DESIGN" }, actor, null);
    order = Orders.createOrder(db, tenant, { title: "Replace housing", change_request_id: request.id }, actor, null);
    resolvable = AffectedItems.addAffectedItem(db, tenant, order.id, { object_type: "part", object_id: "CQ-PART-1", object_label: "Part", disposition: "NEW_REVISION" }, actor, null);
    unresolvable = AffectedItems.addAffectedItem(db, tenant, order.id, { object_type: "part", object_id: "CQ-NOT-A-PDM-ITEM" }, actor, null);
    issue = Quality.createQualityIssue(
      db,
      tenant,
      { title: "Cracked housing", code: "CQ-NCR-1", severity: "HIGH", ...(assembly.object_id == null ? {} : { product_object_id: assembly.object_id }) },
      actor,
      null
    );
    action = Quality.createCorrectiveAction(
      db,
      tenant,
      { quality_issue_id: issue.id, title: "Re-cast housing", code: "CQ-CA-1", action_type: "CORRECTIVE", owner_user_id: actor.id, evidence: [{ name: "8D report" }] },
      actor,
      null
    );
    inspection = Quality.createInspection(
      db,
      tenant,
      { title: "Flange check", code: "CQ-IN-1", inspection_type: "FINAL", quality_issue_id: issue.id, sample_size: 10, passed_count: 9, failed_count: 1, characteristic_ref: "flange" },
      actor,
      null
    );
    run(db, "UPDATE quality_inspections SET performed_by = ? WHERE id = ?", [actor.id, inspection.id]);
  });

  after(() => {
    db?.close();
  });

  const event = (type, objectId, extra = {}) => ({ event_type_code: type, tenant_id: tenant, source_object_id: objectId, ...extra });

  test("a change request snapshot is built from the stored row", () => {
    const snap = snapshotFor(db, event("ChangeRequestCreated", request.id));
    assert.equal(snap.request_number, request.request_number);
    assert.equal(snap.category, "DESIGN");
    assert.equal(snap.status, "DRAFT");
    assert.ok(!("requested_by" in snap) && !("metadata_json" in snap));
  });

  test("a change order snapshot names its request", () => {
    const snap = snapshotFor(db, event("ChangeOrderCreated", order.id));
    assert.equal(snap.order_number, order.order_number);
    assert.equal(snap.request_number, request.request_number);
    assert.equal(snap.status, "DRAFT");
  });

  test("an affected item that is a PDM item resolves to it", () => {
    const snap = snapshotFor(db, event("ChangeAffectedItemAdded", order.id), { object_type: "part", object_id: "CQ-PART-1" });
    assert.equal(snap.order_number, order.order_number);
    assert.equal(snap.removed, false);
    assert.equal(snap.disposition, "NEW_REVISION");
    assert.deepEqual(snap.target, { kind: "item", item_number: part.item_number, item_type: "PART" });
  });

  test("an affected object that is not a PDM item has a null target (nothing is invented)", () => {
    const snap = snapshotFor(db, event("ChangeAffectedItemAdded", order.id), { object_type: "part", object_id: "CQ-NOT-A-PDM-ITEM" });
    assert.equal(snap.target, null);
    assert.equal(snap.object_id, "CQ-NOT-A-PDM-ITEM");
  });

  test("a removed affected item is described from the event payload", () => {
    const snap = snapshotFor(db, event("ChangeAffectedItemRemoved", order.id), { object_type: "part", object_id: "CQ-PART-1" });
    assert.equal(snap.removed, true);
    assert.equal(snap.target.item_number, part.item_number);
    assert.equal(snapshotFor(db, event("ChangeAffectedItemAdded", order.id), {}), null, "no affected object named");
  });

  test("a quality issue snapshot resolves its product through the object link", () => {
    const snap = snapshotFor(db, event("QualityIssueCreated", issue.id));
    assert.equal(snap.code, "CQ-NCR-1");
    assert.equal(snap.severity, "HIGH");
    assert.equal(snap.status, "OPEN");
    if (assembly.object_id != null) {
      assert.deepEqual(snap.product_item, { item_number: assembly.item_number, item_type: "ASSEMBLY" });
    }
    assert.equal(snap.component_item, null);
  });

  test("a corrective action snapshot names its issue and owner by code and username", () => {
    const snap = snapshotFor(db, event("CorrectiveActionChanged", action.id));
    assert.equal(snap.code, "CQ-CA-1");
    assert.equal(snap.issue_code, "CQ-NCR-1");
    assert.equal(snap.action_type, "CORRECTIVE");
    assert.equal(snap.status, "OPEN");
    assert.equal(snap.owner, actor.username);
    assert.deepEqual(snap.evidence, [{ name: "8D report" }]);
    assert.ok(!("owner_user_id" in snap) && !("evidence_json" in snap) && !("root_cause" in snap));
  });

  test("an inspection snapshot carries its issue, counts and performer", () => {
    const snap = snapshotFor(db, event("QualityInspectionStatusChanged", inspection.id));
    assert.equal(snap.code, "CQ-IN-1");
    assert.equal(snap.inspection_type, "FINAL");
    assert.equal(snap.status, "PLANNED");
    assert.equal(snap.issue_code, "CQ-NCR-1");
    assert.deepEqual([snap.sample_size, snap.passed_count, snap.failed_count], [10, 9, 1]);
    assert.equal(snap.characteristic, "flange");
    assert.equal(snap.performed_by, actor.username);
    assert.ok(!("performed_by_id" in snap) && !("result_json" in snap));
    assert.deepEqual(snapshotFor(db, event("QualityInspectionRecorded", inspection.id)), snap);
  });

  test("snapshots never cross tenants", () => {
    const foreign = { tenant_id: tenant + 1000 };
    assert.equal(snapshotFor(db, { ...event("CorrectiveActionChanged", action.id), ...foreign }), null);
    assert.equal(snapshotFor(db, { ...event("QualityInspectionStatusChanged", inspection.id), ...foreign }), null);
    const other = { tenant_id: tenant + 1000 };
    assert.equal(snapshotFor(db, { ...event("ChangeRequestCreated", request.id), ...other }), null);
    assert.equal(snapshotFor(db, { ...event("ChangeOrderApproved", order.id), ...other }), null);
    assert.equal(snapshotFor(db, { ...event("QualityIssueCreated", issue.id), ...other }), null);
  });

  test("the handler forwards the real snapshot for a change order", async () => {
    let captured;
    await aiForwardHandler(
      { db, event: event("ChangeOrderApproved", order.id, { event_ref: "EVT-C1" }), payload: {} },
      {
        config: { enabled: true, url: "http://ai.test", secret: "s", timeoutMs: 1000 },
        forward: async (_event, _payload, _config, options) => (captured = options.snapshot),
      }
    );
    assert.equal(captured.order_number, order.order_number);
    assert.equal(captured.request_number, request.request_number);
  });

  test("the reconcile step finds every tenant to keep in sync", () => {
    const tenants = listTenantIds(db);
    assert.ok(tenants.includes(tenant));
    assert.ok(tenants.every((id) => Number.isInteger(id) && id > 0));
    assert.deepEqual(tenants, [...tenants].sort((x, y) => x - y));
  });

  test("enterprise drift counts include the new records", () => {
    const now = enterpriseCounts(db, tenant);
    assert.equal(now.items - baseline.items, 2);
    assert.equal(now.change_requests - baseline.change_requests, 1);
    assert.equal(now.change_orders - baseline.change_orders, 1);
    assert.equal(now.change_affected - baseline.change_affected, 2);
    assert.equal(now.quality_issues - baseline.quality_issues, 1);
    assert.equal(now.quality_actions - baseline.quality_actions, 1);
    assert.equal(now.quality_inspections - baseline.quality_inspections, 1);
    assert.equal(resolvable.object_id, "CQ-PART-1");
    assert.equal(unresolvable.object_id, "CQ-NOT-A-PDM-ITEM");
  });
});
