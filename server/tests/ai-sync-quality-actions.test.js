import test from "node:test";
import assert from "node:assert/strict";
import { correctiveActionSnapshot, inspectionSnapshot } from "../services/ai-sync/snapshots-change.js";
import { backfillTenant } from "../services/ai-sync/backfill.js";
import { DRIFT_KINDS, enterpriseCounts } from "../services/ai-sync/drift.js";

const ACTION_ROW = {
  id: 5, tenant_id: 7, action_ref: "CA-5", quality_issue_id: 4, code: "CAPA-001", title: "Re-cast", description: "Switch foundry",
  action_type: "CORRECTIVE", status: "IN_PROGRESS", root_cause: "porosity", owner_user_id: 9, due_at: "2026-12-15 00:00:00",
  implemented_at: null, verified_at: null, verified_by: null, effectiveness: "", evidence_json: '[{"name":"8D"},{"name":"photo"}]',
  version: 2, updated_at: "2026-11-22 10:00:00", metadata_json: "{}",
};
const INSPECTION_ROW = {
  id: 6, tenant_id: 7, inspection_ref: "QN-6", quality_issue_id: 4, code: "INSP-001", title: "Flange", requirement_text: "No cracks",
  inspection_type: "FINAL", status: "FAILED", product_object_id: 900, component_object_id: 901, operation_object_id: 55,
  characteristic_ref: "flange", performed_by: 9, performed_at: "2026-11-21 08:00:00", sample_size: 20, passed_count: 17, failed_count: 3,
  result_json: '{"max_crack_mm":0.9}', version: 3, updated_at: "2026-11-22 11:00:00", metadata_json: "{}",
};
const ISSUE_ROW = { id: 4, tenant_id: 7, issue_ref: "QI-4", code: "NCR-001", title: "Cracked", description: "", issue_type: "NONCONFORMANCE", severity: "HIGH", status: "OPEN", disposition: "", product_object_id: null, component_object_id: null, detected_at: null, source_ref: "", version: 1, updated_at: "2026-11-20 10:00:00" };
const ITEM = (n, t = "PART") => ({ item_number: n, item_type: t });

test("a corrective action snapshot exposes allowlisted fields, the issue code and the owner username", () => {
  const snapshot = correctiveActionSnapshot(ACTION_ROW, { issueCode: "NCR-001", owner: "qa.lead" });
  assert.deepEqual(Object.keys(snapshot).sort(), [
    "action_ref", "action_type", "code", "description", "due_at", "effectiveness", "evidence", "id", "issue_code", "organization_id", "owner",
    "status", "title", "updated_at", "version",
  ]);
  assert.equal(snapshot.issue_code, "NCR-001");
  assert.equal(snapshot.owner, "qa.lead");
  assert.deepEqual(snapshot.evidence, [{ name: "8D" }, { name: "photo" }]);
  assert.ok(!("owner_user_id" in snapshot) && !("root_cause" in snapshot) && !("evidence_json" in snapshot));
});

test("action evidence is bounded and tolerates bad JSON", () => {
  const many = JSON.stringify(Array.from({ length: 80 }, (_, i) => ({ i })));
  assert.equal(correctiveActionSnapshot({ ...ACTION_ROW, evidence_json: many }, {}).evidence.length, 50);
  assert.deepEqual(correctiveActionSnapshot({ ...ACTION_ROW, evidence_json: "not json" }, {}).evidence, []);
  assert.deepEqual(correctiveActionSnapshot({ ...ACTION_ROW, evidence_json: '{"a":1}' }, {}).evidence, []);
  assert.equal(correctiveActionSnapshot(ACTION_ROW, {}).issue_code, null);
});

test("an inspection snapshot carries resolved references and parsed results, never object or user ids", () => {
  const snapshot = inspectionSnapshot(INSPECTION_ROW, { product: ITEM("PUMP-ASM", "ASSEMBLY"), component: ITEM("HOUSING"), issueCode: "NCR-001", performer: "inspector.one" });
  assert.equal(snapshot.product_item.item_number, "PUMP-ASM");
  assert.equal(snapshot.performed_by, "inspector.one");
  assert.deepEqual(snapshot.result, { max_crack_mm: 0.9 });
  assert.deepEqual([snapshot.sample_size, snapshot.passed_count, snapshot.failed_count], [20, 17, 3]);
  assert.equal(snapshot.characteristic, "flange");
  for (const hidden of ["product_object_id", "component_object_id", "operation_object_id", "result_json", "metadata_json"]) assert.ok(!(hidden in snapshot), hidden);
  assert.deepEqual(inspectionSnapshot({ ...INSPECTION_ROW, result_json: "[1]" }, {}).result, {}, "a non-object result is dropped");
});

function fakeRead(tables) {
  return (db, table, tenantId, afterId, limit) =>
    (tables[table] || []).filter((row) => row.tenant_id === tenantId && row.id > afterId).slice(0, limit);
}

test("backfill sends corrective actions and inspections after the issues they reference", async () => {
  const tables = {
    quality_issues: [{ ...ISSUE_ROW }],
    quality_corrective_actions: [{ ...ACTION_ROW }, { ...ACTION_ROW, id: 6, code: "CAPA-002", quality_issue_id: 999 }],
    quality_inspections: [{ ...INSPECTION_ROW }, { ...INSPECTION_ROW, id: 7, code: "INSP-002", quality_issue_id: null, product_object_id: null, component_object_id: null, performed_by: null }],
  };
  const users = [];
  const sent = [];
  const summary = await backfillTenant(null, 7, {
    read: fakeRead(tables),
    resolveItem: (ref) => (String(ref) === "900" ? ITEM("PUMP-ASM", "ASSEMBLY") : ITEM(`ITEM-${ref}`)),
    resolveUser: (id) => (users.push(id), `user-${id}`),
    send: async (event, snapshot) => (sent.push({ event, snapshot }), {}),
  });
  assert.deepEqual(sent.map((s) => s.event.event_type_code), [
    "QualityIssueStatusChanged", "CorrectiveActionChanged", "CorrectiveActionChanged", "QualityInspectionStatusChanged", "QualityInspectionStatusChanged",
  ]);
  assert.deepEqual([summary.quality_issues, summary.quality_actions, summary.quality_inspections], [1, 2, 2]);
  const [, action, unknownIssue, inspection, bare] = sent.map((s) => s.snapshot);
  assert.equal(action.issue_code, "NCR-001");
  assert.equal(action.owner, "user-9");
  assert.equal(unknownIssue.issue_code, null, "an action whose issue was not sent has no code: the AI side skips it");
  assert.equal(inspection.issue_code, "NCR-001");
  assert.equal(inspection.product_item.item_number, "PUMP-ASM");
  assert.equal(inspection.performed_by, "user-9");
  assert.equal(bare.issue_code, null);
  assert.equal(bare.performed_by, null);
  assert.equal(users.filter((id) => id === 9).length, 1, "each user is looked up once");
  assert.equal(sent[1].event.source_object_type, "quality_corrective_action");
  assert.equal(sent[3].event.source_object_type, "quality_inspection");
});

test("drift counts cover corrective actions and inspections", () => {
  assert.ok(DRIFT_KINDS.includes("quality_actions") && DRIFT_KINDS.includes("quality_inspections"));
  const sql = [];
  const counts = enterpriseCounts(null, 7, { query: (db, text) => (sql.push(text), { c: "3" }) });
  assert.equal(counts.quality_actions, 3);
  assert.ok(sql.some((text) => /FROM quality_corrective_actions WHERE tenant_id = \?/.test(text)));
  assert.ok(sql.some((text) => /FROM quality_inspections WHERE tenant_id = \?/.test(text)));
});
