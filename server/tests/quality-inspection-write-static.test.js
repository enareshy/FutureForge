// INC-21 stage 3, no database: static guards on the inspection write path.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const dir = new URL("../services/manufacturing-quality/", import.meta.url);
const read = (f) => readFileSync(new URL(f, dir), "utf8").replace(/\r\n/g, "\n");
const strip = (t) => t.replace(/^\s*\/\/.*$/gm, "");
const write = strip(read("inspection-write.js"));
const rules = strip(read("inspection-write-rules.js"));
const authz = strip(read("inspection-authz.js"));
const quality = read("quality.js");
const router = read("router-manufacturing-quality.js");

describe("inspection update service", () => {
  test("the update is one guarded statement: id, tenant, version and status in the WHERE clause", () => {
    assert.match(write, /UPDATE quality_inspections SET \$\{assignments\} WHERE id = \? AND tenant_id = \? AND version = \? AND status = \?/);
  });
  test("it can never write status, inspector, completion time, organization, tenant or audit identity columns", () => {
    const line = write.match(/const assignments = \[(.*)\]\.join/)?.[1] || "";
    assert.match(line, /changed\.map/);
    assert.equal(line.replace(/\.\.\.changed\.map\(\(c\) => `\$\{c\} = \?`\)/, "").replace(/"(version|updated_by|updated_at) = \?"/g, "").replace(/[,\s]/g, ""), "", "only the editable columns plus version, updated_by and updated_at are assigned");
    assert.doesNotMatch(write, /INSERT INTO/);
    assert.doesNotMatch(write, /quality_status_history/);
  });
  test("authorization comes from the persisted row, after the record is resolved", () => {
    assert.match(write, /requireReadableInspectionAsync\(db, tenant, actor, ref\)/);
    assert.match(write, /inspectionAllowedAsync\(db, actor, "update", row\.organization_id\)/);
    assert.ok(write.indexOf("await requireReadableInspectionAsync") < write.indexOf("await inspectionAllowedAsync"));
    assert.doesNotMatch(write, /\bbody\b[^;\n]*organization/);
    assert.doesNotMatch(write, /\breq\b/);
  });
  test("the write and its audit record share one transaction", () => {
    const tx = write.slice(write.indexOf("transactionAsync(db"));
    assert.match(tx, /runAsync/);
    assert.match(tx, /writeAuditAsync/);
  });
  test("audit action names avoid the word that the audit classifier maps to a read", () => {
    for (const text of [write, authz, quality]) {
      for (const m of text.matchAll(/"(manufacturing-quality\.inspection\.[a-z.-]+)"/g)) assert.doesNotMatch(m[1], /read/i, m[1]);
    }
  });
});

describe("inspection creation", () => {
  test("both twins run the rules, validate the organization and authorize before touching the data", () => {
    for (const twin of ["createInspection(", "createInspectionAsync("]) {
      const body = quality.slice(quality.indexOf(`export ${twin.startsWith("createInspectionAsync") ? "async " : ""}function ${twin}`));
      const head = body.slice(0, body.indexOf("INSERT INTO"));
      assert.match(head, /prepareInspectionCreation\(rawBody/);
      assert.match(head, /assertInspectionOrganization(Async)?\(/);
      assert.match(head, /authorizeCreateInspection(Async)?\(/);
      assert.ok(head.indexOf("assertInspectionOrganization") < head.indexOf("authorizeCreateInspection"));
      assert.ok(head.indexOf("authorizeCreateInspection") < head.indexOf("normalizeInspectionInput"));
    }
  });
  test("the normalizers never read status, inspector or completion time from the request", () => {
    const norm = quality.slice(quality.indexOf("function normalizeInspectionInput("), quality.indexOf("export function createInspection("));
    assert.doesNotMatch(norm, /body\.(status|performed_by|performed_at)/);
  });
  test("the INSERT stamps creator and updater from the actor only", () => {
    const insert = quality.slice(quality.indexOf("INSERT INTO quality_inspections"), quality.indexOf("INSERT INTO quality_inspections") + 1600);
    assert.match(insert, /actor\?\.id \?\? null,\s*actor\?\.id \?\? null/);
  });
  test("creation business rules come from the Stage 1 planner and are not re-implemented", () => {
    assert.match(rules, /planInspectionCreation\(\{ input/);
    assert.doesNotMatch(rules, /"PLANNED"|'PLANNED'/);
  });
});

describe("routes", () => {
  test("neither write route has a request-organization permission gate; both authenticate", () => {
    assert.match(router, /router\.post\(\s*"\/inspections",\s*authAsync,\s*wrap\(/);
    assert.match(router, /router\.put\(\s*"\/inspections\/:ref",\s*authAsync,\s*wrap\(/);
  });
  test("the PUT route passes the authenticated actor and never a body-supplied identity", () => {
    const put = router.slice(router.indexOf('router.put(\n    "/inspections/:ref"'));
    assert.match(put.slice(0, 400), /updateInspectionAsync\(db, tenantOf\(req\), req\.actor, req\.params\.ref, body\(req\), req\.ip\)/);
  });
  test("lifecycle goes through the single transition route (stage 4); there are no per-action routes", () => {
    assert.doesNotMatch(router, /inspections\/:ref\/(cancel|waive|complete|reopen|start|pass|fail)/);
    assert.match(router, /router\.post\(\s*"\/inspections\/:ref\/transition",\s*authAsync,\s*wrap\(/);
  });
});
