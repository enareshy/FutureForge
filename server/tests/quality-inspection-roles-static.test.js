// INC-21 stage 5, no database: static guards on the Quality role seed.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const seed = readFileSync(new URL("../seed.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const start = seed.indexOf('{ code: "quality.engineer"');
const block = seed.slice(seed.lastIndexOf("for (const def of [", start), seed.indexOf('const iamAdmin = roleByCode(db, "iam.admin")', start));

describe("Quality role seed", () => {
  test("the two roles get exactly the approved actions", () => {
    assert.match(block, /code: "quality\.engineer"[^}]*actions: \["read", "create", "update"\]/);
    assert.match(block, /code: "quality\.manager"[^}]*actions: \["read", "create", "update", "execute"\]/);
  });
  test("grants go to the three leaf resources only, never the module root", () => {
    assert.match(block, /iam\.manufacturing-quality\.inspections/);
    const granted = [...block.matchAll(/grantAll\(db, created\.id, (\w+), def\.actions\)/g)].map((m) => m[1]);
    assert.deepEqual(granted, ["issuesRes", "actionsRes", "inspectionsRes"]);
    assert.doesNotMatch(block, /code = 'iam\.manufacturing-quality'/);
  });
  test("an existing role is skipped: the seed never reconciles, deletes or recreates", () => {
    assert.match(block, /if \(roleByCode\(db, def\.code\)\) continue;/);
    assert.doesNotMatch(block, /deleteRole|DELETE FROM|UPDATE roles|updateRole/);
  });
  test("the seed does not give the Engineer execute anywhere", () => {
    assert.doesNotMatch(block, /quality\.engineer[^}]*"execute"/);
  });
});
