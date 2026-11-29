// INC-21 stage 2, no database: static guards on the inspection read path.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const dir = new URL("../services/manufacturing-quality/", import.meta.url);
const read = (f) => readFileSync(new URL(f, dir), "utf8").replace(/\r\n/g, "\n");
const router = read("router-manufacturing-quality.js");
const readModule = read("inspection-read.js");
const code = readModule.replace(/^\s*\/\/.*$/gm, "");

describe("inspection read routes", () => {
  const block = (path) => router.slice(router.indexOf(`"${path}"`), router.indexOf(`"${path}"`) + 400);
  test("the three GET routes authenticate but have no route-level permission gate (authorization is per record)", () => {
    for (const path of ["/inspections", "/inspections/:ref", "/inspections/:ref/history"]) {
      const b = block(path).split("wrap(")[0];
      assert.match(b, /authAsync/, path);
      assert.doesNotMatch(b, /canInspectionsAsync|canAsync/, path);
    }
  });
  test("the only writes by reference are PUT /inspections/:ref (stage 3) and POST /inspections/:ref/transition (stage 4); no PATCH, DELETE or history write", () => {
    assert.doesNotMatch(router, /router\.(patch|delete)\(\s*"\/inspections/);
    assert.deepEqual([...router.matchAll(/router\.post\(\s*"(\/inspections[^"]*)"/g)].map((m) => m[1]).sort(), ["/inspections", "/inspections/:ref/transition"]);
    assert.doesNotMatch(router, /router\.put\(\s*"\/inspections\/:ref\/history/);
    assert.equal((router.match(/router\.put\(\s*"\/inspections/g) || []).length, 1);
  });
  test("creation no longer uses a request-organization route gate (stage 3: the service authorizes at the validated organization)", () => {
    assert.doesNotMatch(router, /canInspectionsAsync/);
    assert.match(router, /router\.post\(\s*"\/inspections",\s*authAsync,\s*wrap\(/);
  });
});

describe("inspection read module", () => {
  test("never reads an organization or tenant from the request", () => {
    assert.doesNotMatch(code, /req\b|organization_id\s*[:=]\s*(query|body)|opts\.organization|filters\.organization/);
  });
  test("every read goes through the persisted record or the computed scope, in SQL", () => {
    assert.match(code, /organizationScope: scope/);
    assert.match(code, /row\.organization_id/);
    assert.match(code, /tenant_id = \?/);
  });
  test("the module is read-only: no INSERT, UPDATE or DELETE", () => {
    assert.doesNotMatch(code, /\b(INSERT|UPDATE|DELETE)\b/);
  });
  test("history reads the INC-20 table for inspections only, oldest first", () => {
    assert.match(code, /FROM quality_status_history/);
    assert.match(code, /entity_type = 'quality_inspection'/);
    assert.match(code, /ORDER BY id ASC/);
  });
  test("the scope is applied inside the list SQL, not by filtering rows in memory", () => {
    const quality = read("quality.js");
    assert.match(quality, /organization_id IN \(\$\{ids\.map/);
    assert.match(quality, /organization_id IS NULL/);
    assert.doesNotMatch(code, /\.filter\(\(?\w*\)? => .*organization_id/);
  });
});
