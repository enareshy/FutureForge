import test from "node:test";
import assert from "node:assert/strict";
import {
  affectedItemSnapshot, changeOrderSnapshot, changeRequestSnapshot, qualityIssueSnapshot,
} from "../services/ai-sync/snapshots-change.js";
import { resolveAffectedTarget } from "../services/ai-sync/resolve.js";
import { AFFECTED_ITEM_OBJECT_TYPE, affectedItemObjectId, buildSyncEvent } from "../services/ai-sync/forward.js";
import { backfillTenant } from "../services/ai-sync/backfill.js";
import {
  DRIFT_KINDS, compareDrift, driftUrl, enterpriseCounts, fetchAiDrift, formatDriftReport,
} from "../services/ai-sync/drift.js";
import { readAiSyncConfig } from "../services/ai-sync/config.js";
import { signBody, SIGNATURE_HEADER } from "../services/ai-sync/signing.js";

const REQUEST_ROW = { id: 2, request_ref: "REQ-2", request_number: "ECR-7", title: "Cracks", description: "", category: "DESIGN", priority: "HIGH", status: "SUBMITTED", reason: "field", version: 2, updated_at: "2026-11-05 10:00:00", metadata_json: "{}", requested_by: 9 };
const ORDER_ROW = { id: 3, order_ref: "ECO-3", order_number: "ECO-100", title: "Replace", description: "", change_request_id: 2, status: "APPROVED", effective_strategy: "DATE", released_at: null, version: 3, updated_at: "2026-11-06 10:00:00", effective_context_json: "{}", requested_by: 9 };
const AFFECTED_ROW = { id: 8, tenant_id: 7, change_order_id: 3, object_type: "part", object_id: "HOUSING", object_label: "Housing", disposition: "NEW_REVISION", notes: "private", updated_at: "2026-11-06 11:00:00" };
const ISSUE_ROW = { id: 4, tenant_id: 7, issue_ref: "QI-4", code: "NCR-001", title: "Cracked", description: "", issue_type: "NONCONFORMANCE", severity: "HIGH", status: "OPEN", disposition: "", product_object_id: 900, component_object_id: 901, detected_at: "2026-11-20 09:30:00", source_ref: "", version: 1, updated_at: "2026-11-20 10:00:00", metadata_json: "{}" };
const ITEM = (n, t = "PART") => ({ item_number: n, item_type: t });

test("change request and order snapshots expose only allowlisted fields", () => {
  const request = changeRequestSnapshot(REQUEST_ROW);
  assert.deepEqual(Object.keys(request).sort(), ["category", "description", "id", "organization_id", "priority", "reason", "request_number", "request_ref", "status", "title", "updated_at", "version"]);
  assert.ok(!("requested_by" in request) && !("metadata_json" in request));
  const order = changeOrderSnapshot(ORDER_ROW, { request_number: "ECR-7" });
  assert.equal(order.request_number, "ECR-7");
  assert.equal(changeOrderSnapshot(ORDER_ROW).request_number, null);
  assert.ok(!("effective_context_json" in order) && !("requested_by" in order));
});

test("affected item snapshot carries the resolved target and never the free-text notes", () => {
  const snapshot = affectedItemSnapshot(ORDER_ROW, AFFECTED_ROW, { kind: "item", ...ITEM("HOUSING") });
  assert.equal(snapshot.order_number, "ECO-100");
  assert.equal(snapshot.target.item_number, "HOUSING");
  assert.equal(snapshot.removed, false);
  assert.ok(!("notes" in snapshot));
  assert.equal(affectedItemSnapshot(ORDER_ROW, AFFECTED_ROW, null, { removed: true }).removed, true);
  assert.equal(affectedItemSnapshot(ORDER_ROW, AFFECTED_ROW, null).target, null);
});

test("an affected BOM is recognised by its object type, and PDM items otherwise", () => {
  const item = () => ITEM("HOUSING");
  const bom = () => ({ bom_number: "EBOM-PUMP", bom_type: "EBOM" });
  assert.deepEqual(resolveAffectedTarget(null, 7, "bom", "EBOM-PUMP", { item, bom }), { kind: "bom", bom_number: "EBOM-PUMP", bom_type: "EBOM" });
  assert.deepEqual(resolveAffectedTarget(null, 7, "part", "HOUSING", { item, bom }), { kind: "item", ...ITEM("HOUSING") });
  assert.equal(resolveAffectedTarget(null, 7, "bom", "X", { item: () => null, bom: () => null }), null);
  assert.equal(resolveAffectedTarget(null, 7, "part", "X", { item: () => null, bom }), null, "a non-BOM object type never falls back to a BOM");
});

test("quality issue snapshot carries resolved product and component references only", () => {
  const snapshot = qualityIssueSnapshot(ISSUE_ROW, { product: ITEM("PUMP-ASM", "ASSEMBLY"), component: null });
  assert.equal(snapshot.code, "NCR-001");
  assert.equal(snapshot.product_item.item_number, "PUMP-ASM");
  assert.equal(snapshot.component_item, null);
  assert.ok(!("product_object_id" in snapshot) && !("metadata_json" in snapshot));
});

test("affected-item events get a per-item identity so siblings cannot supersede one another", () => {
  const event = { event_ref: "E1", event_type_code: "ChangeAffectedItemAdded", tenant_id: 7, source_object_type: "change_order", source_object_id: 3 };
  const wire = buildSyncEvent(event, { object_type: "part", object_id: "HOUSING" });
  assert.equal(wire.object_type, AFFECTED_ITEM_OBJECT_TYPE);
  assert.equal(wire.object_id, affectedItemObjectId(3, "part", "HOUSING"));
  assert.notEqual(wire.object_id, buildSyncEvent(event, { object_type: "part", object_id: "SHAFT" }).object_id);
  // Other change events keep the order's own identity.
  const order = buildSyncEvent({ ...event, event_type_code: "ChangeOrderApproved" }, {});
  assert.deepEqual([order.object_type, order.object_id], ["change_order", "3"]);
});

function fakeRead(tables) {
  return (db, table, tenantId, afterId, limit) =>
    (tables[table] || []).filter((row) => row.tenant_id === tenantId && row.id > afterId).slice(0, limit);
}

test("backfill sends change requests, orders, affected items and quality issues last, in dependency order", async () => {
  const tables = {
    change_requests: [{ ...REQUEST_ROW, tenant_id: 7 }],
    change_orders: [{ ...ORDER_ROW, tenant_id: 7 }, { ...ORDER_ROW, id: 4, order_number: "ECO-101", tenant_id: 7, change_request_id: null }],
    change_affected_items: [
      { ...AFFECTED_ROW },
      { ...AFFECTED_ROW, id: 9, object_type: "bom", object_id: "EBOM-PUMP" },
      { ...AFFECTED_ROW, id: 10, change_order_id: 999 },
    ],
    quality_issues: [{ ...ISSUE_ROW }],
  };
  const sent = [];
  const summary = await backfillTenant(null, 7, {
    read: fakeRead(tables),
    resolveItem: (ref) => (String(ref) === "900" ? ITEM("PUMP-ASM", "ASSEMBLY") : ITEM(String(ref))),
    resolveBom: (ref) => ({ bom_number: String(ref), bom_type: "EBOM" }),
    send: async (event, snapshot) => (sent.push({ event, snapshot }), {}),
  });
  const types = sent.map((s) => s.event.event_type_code);
  assert.deepEqual(types, ["ChangeRequestCreated", "ChangeOrderCreated", "ChangeOrderCreated", "ChangeAffectedItemAdded", "ChangeAffectedItemAdded", "QualityIssueStatusChanged"]);
  assert.deepEqual([summary.change_requests, summary.change_orders, summary.change_affected, summary.quality_issues], [1, 2, 2, 1], "the orphaned affected item is not sent");
  assert.equal(sent[1].snapshot.request_number, "ECR-7");
  assert.equal(sent[2].snapshot.request_number, null);
  const [item, bom] = [sent[3], sent[4]];
  assert.equal(item.snapshot.target.kind, "item");
  assert.equal(bom.snapshot.target.kind, "bom");
  assert.equal(item.event.source_object_type, AFFECTED_ITEM_OBJECT_TYPE);
  assert.equal(item.event.source_object_id, "3:part:HOUSING");
  assert.equal(sent[5].snapshot.product_item.item_number, "PUMP-ASM");
  assert.equal(sent[5].snapshot.component_item.item_number, "901");
});

// ── drift ───────────────────────────────────────────────────────────────────────────────────────

test("enterprise counts query every kind for the tenant", () => {
  const seen = [];
  const counts = enterpriseCounts(null, 7, { query: (db, sql, params) => (seen.push([sql, params]), { c: String(seen.length) }) });
  assert.deepEqual(Object.keys(counts), [...DRIFT_KINDS]);
  assert.ok(seen.every(([, params]) => params.length === 1 && params[0] === 7));
  assert.match(seen[0][0], /item_type <> 'DOCUMENT'/);
  assert.equal(counts.items, 1);
  assert.equal(counts.quality_issues, DRIFT_KINDS.indexOf("quality_issues") + 1, "counts are queried in kind order");
});

test("drift URL defaults to the events URL and can be overridden", () => {
  assert.equal(driftUrl({ url: "https://ai.test/api/v1/ai/sync/events" }), "https://ai.test/api/v1/ai/sync/drift");
  assert.equal(driftUrl({ url: "https://ai.test/api/v1/ai/sync/events/" }), "https://ai.test/api/v1/ai/sync/drift");
  assert.equal(driftUrl({ url: "https://ai.test/x", driftUrl: "https://other/drift" }), "https://other/drift");
  assert.equal(driftUrl({ url: "" }), "");
  assert.equal(readAiSyncConfig({ AI_SYNC_DRIFT_URL: " https://d/ " }).driftUrl, "https://d/");
});

test("the drift request is a signed POST the AI platform can verify", async () => {
  let call;
  const config = { url: "https://ai.test/api/v1/ai/sync/events", secret: "s3cret", timeoutMs: 1000 };
  const result = await fetchAiDrift(config, 7, {
    now: () => 5_000_000,
    fetchImpl: async (url, init) => ((call = { url, init }), { ok: true, status: 200, json: async () => ({ counts: {} }) }),
  });
  assert.deepEqual(result, { counts: {} });
  assert.equal(call.url, "https://ai.test/api/v1/ai/sync/drift");
  assert.equal(call.init.body, '{"tenant_id":7}');
  assert.equal(call.init.headers[SIGNATURE_HEADER], signBody("s3cret", call.init.body, 5000));
});

test("drift request failures never leak the URL or secret", async () => {
  const config = { url: "https://ai.test/x/sync/events", secret: "s3cret", timeoutMs: 1000 };
  await assert.rejects(fetchAiDrift(config, 7, { fetchImpl: async () => { throw new Error("boom https://ai.test s3cret"); } }), (e) => !/ai\.test|s3cret/.test(e.message));
  await assert.rejects(fetchAiDrift(config, 7, { fetchImpl: async () => ({ ok: false, status: 401 }) }), /HTTP 401/);
  await assert.rejects(fetchAiDrift({ url: "", secret: "" }, 7), /required/);
});

const ENTERPRISE = { items: 10, bom_headers: 2, bom_lines: 30, bom_substitutes: 1, change_requests: 3, change_orders: 3, change_affected: 6, quality_issues: 4 };
const AI_OK = { counts: { ...ENTERPRISE, bom_lines: 27 }, inbox: { projected: 90, skipped: 3 }, pending: 0, skipped_reasons: [{ reason: "child is not a PDM item (X)", count: 3 }], failed_reasons: [] };

test("a gap explained by skipped rows is reported but is not a failure", () => {
  const report = compareDrift(ENTERPRISE, AI_OK);
  assert.equal(report.ok, true);
  assert.equal(report.rows.find((r) => r.kind === "bom_lines").gap, 3);
  const text = formatDriftReport(7, report);
  assert.match(text, /in sync \(any gap is explained below\)/);
  assert.match(text, /skipped x3: child is not a PDM item \(X\)/);
  assert.match(text, /bom_lines\s+30\s+27\s+3/);
});

test("a gap larger than everything skipped means records never arrived, which needs attention", () => {
  const report = compareDrift(ENTERPRISE, { ...AI_OK, counts: { ...ENTERPRISE, items: 4, bom_lines: 27 }, skipped_reasons: [{ reason: "child is not a PDM item (X)", count: 3 }] });
  assert.equal(report.unexplained, 6, "gap of 6 (items) + 3 (bom lines) minus 3 skipped");
  assert.equal(report.ok, false);
  assert.match(formatDriftReport(7, report), /6 record\(s\) missing from the AI platform with no recorded reason: run the backfill/);
  const fresh = compareDrift(ENTERPRISE, { counts: {}, inbox: {}, pending: 0, skipped_reasons: [], failed_reasons: [] });
  assert.equal(fresh.ok, false, "an AI platform that has received nothing is not in sync");
});

test("failed rows, a backlog, or the AI holding more than the enterprise need attention", () => {
  const failed = compareDrift(ENTERPRISE, { ...AI_OK, inbox: { failed: 2 }, failed_reasons: [{ reason: "boom", count: 2 }] });
  assert.equal(failed.ok, false);
  assert.match(formatDriftReport(7, failed), /FAILED x2: boom/);
  assert.equal(compareDrift(ENTERPRISE, { ...AI_OK, pending: 5 }).ok, false);
  const extra = compareDrift(ENTERPRISE, { ...AI_OK, counts: { ...ENTERPRISE, items: 12 } });
  assert.equal(extra.ok, false);
  assert.deepEqual(extra.extras, ["items"]);
  assert.match(formatDriftReport(7, extra), /AI holds MORE than the enterprise for: items/);
});
