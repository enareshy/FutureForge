// INC-21 stage 3, no database: the pure rules for inspection creation and routine updates.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  EDITABLE_COLUMNS,
  INSPECTION_EDITABLE,
  WRITE_REFUSAL,
  assertChangesAllowed,
  changedColumns,
  parseOrganizationId,
  prepareInspectionCreation,
  prepareInspectionUpdate,
} from "../services/manufacturing-quality/inspection-write-rules.js";
import { QualityRefusal, REFUSAL } from "../services/manufacturing-quality/transitions.js";

const refusal = (fn, status, reason) =>
  assert.throws(fn, (e) => e instanceof QualityRefusal && e.status === status && (reason === undefined || e.reason === reason), `${status}/${reason}`);
const row = (extra = {}) => ({
  id: 7, inspection_ref: "INS-1", code: "I-1", tenant_id: 10, organization_id: 20, status: "PLANNED", version: 3, title: "T", inspection_type: "FINAL",
  requirement_text: "", characteristic_ref: "", product_revision: "", product_object_id: null, operation_object_id: null, component_object_id: null,
  quality_issue_id: null, performed_by: null, performed_at: null, sample_size: null, passed_count: null, failed_count: null,
  result_json: "{}", metadata_json: "{}", created_by: 1, updated_by: 1, ...extra,
});

describe("parseOrganizationId", () => {
  test("absent means the tenant root (null); a positive integer or digit string is accepted", () => {
    for (const v of [undefined, null, ""]) assert.equal(parseOrganizationId(v), null);
    assert.equal(parseOrganizationId(5), 5);
    assert.equal(parseOrganizationId("5"), 5);
  });
  test("anything else is refused instead of silently becoming the tenant root", () => {
    for (const v of ["abc", "1.5", 0, -3, 1.5, {}, [], true, "5; DROP", 2 ** 60]) refusal(() => parseOrganizationId(v), 400, WRITE_REFUSAL.ORGANIZATION_INVALID);
  });
});

describe("prepareInspectionCreation", () => {
  const prep = (body) => prepareInspectionCreation(body, { tenantId: 10 });
  test("returns the body without any server-owned field and with the parsed organization", () => {
    const { body, organizationId } = prep({
      title: "x", organization_id: "20", status: "planned", performed_by: 99, performed_at: "2001-01-01", created_by: 5, updated_by: 5, version: 9, tenant_id: 10, sample_size: 4,
    });
    assert.equal(organizationId, 20);
    assert.equal(body.organization_id, 20);
    assert.equal(body.title, "x");
    assert.equal(body.sample_size, 4);
    for (const f of ["status", "performed_by", "performed_at", "created_by", "updated_by", "version", "tenant_id", "tenantId", "organizationId"]) assert.equal(Object.hasOwn(body, f), false, f);
  });
  test("every status other than PLANNED is refused", () => {
    for (const s of ["IN_PROGRESS", "PASSED", "FAILED", "WAIVED", "CANCELLED", "bogus"]) refusal(() => prep({ title: "x", status: s }), 400, "initial_state");
  });
  test("a tenant other than the authenticated one is refused, the same tenant is harmless", () => {
    refusal(() => prep({ title: "x", tenant_id: 11 }), 400, WRITE_REFUSAL.FORGED_SCOPE);
    refusal(() => prep({ title: "x", tenantId: "11" }), 400, WRITE_REFUSAL.FORGED_SCOPE);
    prep({ title: "x", tenant_id: 10 });
  });
  test("a conflicting organizationId alias is refused; an alias alone is accepted", () => {
    refusal(() => prep({ title: "x", organization_id: 20, organizationId: 21 }), 400, WRITE_REFUSAL.FORGED_SCOPE);
    assert.equal(prep({ title: "x", organizationId: 21 }).organizationId, 21);
    assert.equal(prep({ title: "x", organization_id: 20, organizationId: "20" }).organizationId, 20);
  });
  test("counts follow the Stage 1 planner and an empty string means not supplied", () => {
    refusal(() => prep({ title: "x", sample_size: 2, passed_count: 2, failed_count: 2 }), 400, "results_inconsistent");
    refusal(() => prep({ title: "x", sample_size: "abc" }), 400, "invalid_input");
    refusal(() => prep({ title: "x", sample_size: -1 }), 400, "invalid_input");
    assert.equal(Object.hasOwn(prep({ title: "x", sample_size: "" }).body, "sample_size"), false);
  });
  test("a non-object body is refused", () => {
    refusal(() => prep("nope"), 400, "invalid_input");
    refusal(() => prep([]), 400, "invalid_input");
  });
});

describe("prepareInspectionUpdate", () => {
  const prep = (body, r = row()) => prepareInspectionUpdate({ row: r, body });
  test("the version is required (400), from version or expected_version", () => {
    refusal(() => prep({ title: "n" }), 400, REFUSAL.VERSION_REQUIRED);
    refusal(() => prep({ title: "n", version: "x" }), 400, REFUSAL.VERSION_REQUIRED);
    assert.equal(prep({ title: "n", version: 3 }).version, 3);
    assert.equal(prep({ title: "n", expected_version: "4" }).version, 4);
  });
  test("completed, waived and cancelled inspections cannot be edited (409 immutable) whatever the body says", () => {
    for (const s of ["PASSED", "FAILED", "WAIVED", "CANCELLED"]) refusal(() => prep({ title: "n", version: 3 }, row({ status: s })), 409, REFUSAL.IMMUTABLE);
    refusal(() => prep({ title: "n", version: 3 }, row({ status: "ODD" })), 409, REFUSAL.INVALID_STATE);
  });
  test("a different status is refused; the same status is ignored", () => {
    refusal(() => prep({ status: "IN_PROGRESS", version: 3 }), 409, REFUSAL.INVALID_STATE);
    refusal(() => prep({ status: "PASSED", version: 3 }), 409, REFUSAL.INVALID_STATE);
    refusal(() => prep({ action: "start", version: 3 }), 409, REFUSAL.INVALID_STATE);
    const out = prep({ status: "planned", title: "n", version: 3 });
    assert.equal(Object.hasOwn(out.body, "status"), false);
  });
  test("server-owned fields that differ from the record are refused (400); equal values from a round trip are dropped", () => {
    for (const body of [{ performed_by: 5 }, { performed_at: "2030-01-01" }, { organization_id: 21 }, { organizationId: 21 }, { tenant_id: 11 }, { tenantId: 11 }, { created_by: 9 }, { updated_by: 9 }, { code: "OTHER" }, { inspection_ref: "X" }, { id: 8 }]) {
      refusal(() => prep({ ...body, version: 3 }), 400, WRITE_REFUSAL.PROTECTED_FIELD);
    }
    const trip = prep({ id: 7, inspection_ref: "INS-1", code: "I-1", organization_id: "20", tenant_id: 10, performed_by: null, performed_at: "", created_by: 1, updated_by: 1, created_at: "x", updated_at: "y", title: "n", version: 3 });
    assert.deepEqual(trip.body, { title: "n" });
  });
  test("a body that is not an object is refused", () => {
    refusal(() => prep(null), 400, "invalid_input");
    refusal(() => prep([1]), 400, "invalid_input");
  });
  test("text fields must be text within their limits; result and metadata must be objects", () => {
    refusal(() => prep({ title: "", version: 3 }), 400, "invalid_input");
    refusal(() => prep({ title: "   ", version: 3 }), 400, "invalid_input");
    refusal(() => prep({ title: 5, version: 3 }), 400, "invalid_input");
    refusal(() => prep({ title: "x".repeat(301), version: 3 }), 400, "invalid_input");
    refusal(() => prep({ requirement_text: "x".repeat(4001), version: 3 }), 400, "invalid_input");
    refusal(() => prep({ characteristic_ref: {}, version: 3 }), 400, "invalid_input");
    refusal(() => prep({ metadata: "text", version: 3 }), 400, "invalid_input");
    refusal(() => prep({ result: [1], version: 3 }), 400, "invalid_input");
    prep({ metadata: {}, result: { a: 1 }, requirement_text: "", version: 3 });
  });
  test("counts are validated against the stored values when only some are supplied", () => {
    refusal(() => prep({ sample_size: "abc", version: 3 }), 400, "invalid_input");
    refusal(() => prep({ passed_count: 5, version: 3 }, row({ sample_size: 3 })), 400, "results_inconsistent");
    refusal(() => prep({ sample_size: 2, version: 3 }, row({ sample_size: 9, passed_count: 5, failed_count: 0 })), 400, "results_inconsistent");
    prep({ passed_count: 2, version: 3 }, row({ sample_size: 3, failed_count: 1 }));
    prep({ sample_size: null, passed_count: null, failed_count: null, version: 3 }, row({ sample_size: 3, passed_count: 1 }));
  });
  test("counts the record already holds do not block an unrelated edit", () => {
    prep({ title: "n", version: 3 }, row({ sample_size: 1, passed_count: 5 }));
  });
});

describe("field mutability", () => {
  test("the editable sets follow the approved design", () => {
    assert.deepEqual(Object.keys(INSPECTION_EDITABLE), ["PLANNED", "IN_PROGRESS"]);
    for (const c of ["inspection_type", "characteristic_ref", "product_object_id", "product_revision", "operation_object_id", "component_object_id"]) {
      assert.ok(INSPECTION_EDITABLE.PLANNED.includes(c), c);
      assert.ok(!INSPECTION_EDITABLE.IN_PROGRESS.includes(c), c);
    }
    for (const c of ["title", "requirement_text", "quality_issue_id", "sample_size", "passed_count", "failed_count", "result_json", "metadata_json"]) {
      assert.ok(INSPECTION_EDITABLE.PLANNED.includes(c) && INSPECTION_EDITABLE.IN_PROGRESS.includes(c), c);
    }
    for (const c of ["status", "performed_by", "performed_at", "organization_id", "code", "version", "tenant_id", "created_by"]) assert.ok(!EDITABLE_COLUMNS.includes(c), c);
  });
  test("changedColumns ignores equal values however they are spelled", () => {
    const r = row({ sample_size: "5", result_json: '{"a": 1}', quality_issue_id: "9", requirement_text: null });
    const input = { title: "T", inspection_type: "FINAL", requirement_text: "", characteristic_ref: "", product_revision: "", sample_size: 5, quality_issue_id: 9, result_json: '{"a":1}', metadata_json: "{}", product_object_id: null };
    assert.deepEqual(changedColumns(r, input), []);
    assert.deepEqual(changedColumns(r, { ...input, title: "U", sample_size: 6 }).sort(), ["sample_size", "title"]);
  });
  test("a started inspection cannot change its subject, type or characteristic", () => {
    assertChangesAllowed(row({ status: "IN_PROGRESS" }), ["title", "sample_size", "result_json"]);
    for (const c of ["inspection_type", "characteristic_ref", "product_object_id", "product_revision", "operation_object_id", "component_object_id"]) {
      refusal(() => assertChangesAllowed(row({ status: "IN_PROGRESS" }), [c]), 409, REFUSAL.IMMUTABLE);
    }
    assertChangesAllowed(row({ status: "PLANNED" }), ["inspection_type", "product_object_id"]);
  });
  test("a column outside the editable set is refused in every state", () => {
    refusal(() => assertChangesAllowed(row(), ["status"]), 409, REFUSAL.IMMUTABLE);
    refusal(() => assertChangesAllowed(row({ status: "PASSED" }), ["title"]), 409, REFUSAL.IMMUTABLE);
  });
});
