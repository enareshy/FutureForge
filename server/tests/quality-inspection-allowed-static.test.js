// INC-21 follow-up, no database: static guards on the allowed_transitions decoration.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const dir = new URL("../services/manufacturing-quality/", import.meta.url);
const strip = (t) => t.replace(/^\s*\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
const read = (f) => strip(readFileSync(new URL(f, dir), "utf8").replace(/\r\n/g, "\n"));
const authz = read("inspection-authz.js");
const readMod = read("inspection-read.js");
const life = read("inspection-lifecycle.js");

describe("allowed_transitions decoration", () => {
  test("one decorator, built from the existing planner and the existing permission check, at the item's own organization", () => {
    const fn = authz.slice(authz.indexOf("export async function decorateInspectionsAsync"));
    assert.match(fn, /allowedInspectionTransitions\(item, await permissionsAt\(item\.organization_id\)\)/);
    assert.match(fn, /inspectionAllowedAsync\(db, actor, "update", key\)/);
    assert.match(fn, /inspectionAllowedAsync\(db, actor, GOVERNED, key\)/);
    assert.doesNotMatch(fn, /\breq\b|query|body|role\b|roles\b|\.code\b|username/i, "no request data and no role names");
  });
  test("permissions are cached per organization inside one call", () => {
    assert.match(authz, /const byOrganization = new Map\(\)/);
    assert.match(authz, /if \(!byOrganization\.has\(key\)\)/);
  });
  test("the detail, the list and the lifecycle response all use that same decorator", () => {
    assert.match(readMod, /decorateInspectionsAsync\(db, actor, \[record\]\)/);
    assert.match(readMod, /decorateInspectionsAsync\(db, actor, page\.items\)/);
    assert.match(life, /decorateInspectionsAsync\(db, actor, \[item\]\)/);
    assert.doesNotMatch(life, /allowedInspectionTransitions/, "the lifecycle module no longer builds the list itself");
  });
  test("the read module is still read-only and still decides from the persisted record", () => {
    assert.doesNotMatch(readMod, /\b(INSERT|UPDATE|DELETE)\b/);
    assert.match(readMod, /row\.organization_id/);
  });
  test("the decorator runs after the read checks, never instead of them", () => {
    const detail = readMod.slice(readMod.indexOf("export async function getReadableInspectionAsync"));
    assert.ok(detail.indexOf("requireReadableInspectionAsync") < detail.indexOf("decorateInspectionsAsync"));
    const list = readMod.slice(readMod.indexOf("export async function listReadableInspectionsAsync"), readMod.indexOf("const validRef"));
    assert.ok(list.indexOf("readableInspectionScopeAsync") < list.indexOf("decorateInspectionsAsync"));
  });
});
