// INC-21 stage 4, no database: static guards on the inspection lifecycle path.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MANUFACTURING_QUALITY_EVENT_TYPES, MANUFACTURING_QUALITY_EVENT_MAP } from "../services/manufacturing-quality/constants.js";

const dir = new URL("../services/manufacturing-quality/", import.meta.url);
const read = (f) => readFileSync(new URL(f, dir), "utf8").replace(/\r\n/g, "\n");
const strip = (t) => t.replace(/^\s*\/\/.*$/gm, "");
const life = strip(read("inspection-lifecycle.js"));
const router = read("router-manufacturing-quality.js");

describe("inspection lifecycle service", () => {
  test("rules come from the Stage 1 planner; the module has no transition table of its own", () => {
    assert.match(life, /planInspectionTransition\(\{ row, action, input: inputFrom\(body\), facts:/);
    assert.doesNotMatch(life, /from: \[|to: "|permission: /, "no transition model here");
  });
  test("identity and time are supplied from the session and the server clock, never from the request body", () => {
    assert.match(life, /facts: \{ actorId: Number\(actor\.id\), now: nowIso\(\) \}/);
    assert.doesNotMatch(life, /body\.(performed_by|performed_at|status|organization_id|organizationId|tenant_id|tenantId|created_by)/);
    const keys = life.match(/const INPUT_KEYS = \[(.*?)\]/s)[1];
    assert.equal(keys.replace(/["\s,]/g, ""), "versionreasonsample_sizepassed_countfailed_countfinding_note");
  });
  test("authorization: record resolved first, then the permission the action needs at the persisted organization", () => {
    const fn = life.slice(life.indexOf("export async function transitionInspectionAsync"));
    assert.ok(fn.indexOf("await requireReadableInspectionAsync") < fn.indexOf("await inspectionAllowedAsync"));
    assert.match(life, /inspectionAllowedAsync\(db, actor, needed, row\.organization_id\)/);
    assert.match(life, /model\?\.permission \|\| "update"/);
    assert.doesNotMatch(life, /\breq\b/);
  });
  test("one transaction holds the guarded update, the history row, the audit record and the event", () => {
    const tx = life.slice(life.indexOf("await transactionAsync(db"), life.indexOf("const updated = await queryOneAsync"));
    for (const part of [/WHERE id = \? AND tenant_id = \? AND version = \? AND status = \?/, /HISTORY_SQL/, /writeAuditAsync/, /publishManufacturingQualityEventAsync/, /QualityInspectionStatusChanged/]) assert.match(tx, part);
  });
  test("readiness invalidation and notifications run after the transaction and cannot undo it", () => {
    const after = life.slice(life.indexOf("async function afterCommit"), life.indexOf("async function decorate"));
    assert.match(after, /try \{[\s\S]*invalidateReadinessAsync[\s\S]*\} catch/);
    assert.match(after, /try \{[\s\S]*deliverDirectAsync[\s\S]*\} catch/);
    assert.ok(life.indexOf("await afterCommit(") > life.indexOf("await transactionAsync(db"));
    assert.doesNotMatch(life.slice(life.indexOf("await transactionAsync(db"), life.indexOf("const updated = await queryOneAsync")), /afterCommit|deliverDirect|invalidateReadiness/);
  });
  test("audit action names avoid the word the classifier takes for a read", () => {
    for (const m of life.matchAll(/"(manufacturing-quality\.inspection\.[a-z.-]+)"/g)) assert.doesNotMatch(m[1], /read/i);
  });
  test("only the planner's columns can be assigned", () => {
    assert.match(life, /const PLAN_COLUMNS = \["status", "performed_by", "performed_at", "sample_size", "passed_count", "failed_count"\]/);
    assert.match(life, /const assignments = \[\.\.\.columns\.map\(\(c\) => `\$\{c\} = \?`\), "version = \?", "updated_by = \?", "updated_at = \?"\]/);
  });
});

describe("registration and route", () => {
  test("the approved event type is registered once", () => {
    assert.equal(MANUFACTURING_QUALITY_EVENT_TYPES.filter((t) => t.code === "QualityInspectionStatusChanged").length, 1);
    assert.equal(MANUFACTURING_QUALITY_EVENT_MAP.INSPECTION_STATUS_CHANGED, "QualityInspectionStatusChanged");
  });
  test("the route authenticates and has no request-organization permission gate", () => {
    const block = router.slice(router.indexOf('"/inspections/:ref/transition"'), router.indexOf('"/inspections/:ref/transition"') + 300).split("wrap(")[0];
    assert.match(block, /authAsync/);
    assert.doesNotMatch(block, /canAsync|canInspectionsAsync/);
  });
  test("the INC-20 readiness helper is reused, not copied", () => {
    assert.match(life, /import \{ invalidateReadinessAsync \} from "\.\/governance\.js"/);
    assert.doesNotMatch(life, /quality_readiness_evaluations/);
  });
});
