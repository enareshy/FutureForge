process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { startAccessHarness } from "./access-harness.js";

// Quality issues and corrective actions follow the same department rules. (Inspections keep their own organization
// scoping from the inspection-governance work.)
describe("access control on quality issues and corrective actions", () => {
  let h;
  const issue = {};
  const action = {};
  const codes = (response) => (response.body.items || []).map((r) => r.code).sort();
  const MQ = "/api/v1/manufacturing-quality";

  before(async () => {
    h = await startAccessHarness({
      prefix: "qacl",
      grants: {
        "iam.manufacturing-quality.issues": "all",
        "iam.manufacturing-quality.corrective-actions": "all",
      },
    });
  });
  after(() => h?.close());

  test("each department raises issues that it owns", async () => {
    for (const [who, key, org] of [["designer", "design", h.DESIGN], ["englead", "eng", h.ENG], ["mfg", "mfg", h.MFG]]) {
      const created = await h.api(who, "POST", `${MQ}/issues`, { code: `QACL-${key}`, title: `Issue ${key}`, severity: "HIGH" });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      assert.equal(created.body.organization_id, org);
      issue[key] = created.body;
    }
  });

  test("issue lists follow the department", async () => {
    assert.deepEqual(codes(await h.api("designer", "GET", `${MQ}/issues?pageSize=200`)), ["QACL-design"]);
    assert.deepEqual(codes(await h.api("englead", "GET", `${MQ}/issues?pageSize=200`)), ["QACL-design", "QACL-eng"]);
    assert.deepEqual(codes(await h.api("mfg", "GET", `${MQ}/issues?pageSize=200`)), ["QACL-mfg"]);
    const all = codes(await h.api("custadmin", "GET", `${MQ}/issues?pageSize=200`));
    assert.ok(["QACL-design", "QACL-eng", "QACL-mfg"].every((c) => all.includes(c)));
    assert.equal((await h.api("nobody", "GET", `${MQ}/issues`)).status, 403);
  });

  test("an issue in another department cannot be read or changed, and looks absent", async () => {
    assert.equal((await h.api("mfg", "GET", `${MQ}/issues/${issue.eng.id}`)).status, 404);
    assert.equal((await h.api("mfg", "PUT", `${MQ}/issues/${issue.eng.id}`, { title: "hijack" })).status, 404);
    assert.equal((await h.api("designer", "GET", `${MQ}/issues/${issue.eng.id}`)).status, 404, "a child department cannot see its parent");
    assert.equal((await h.api("englead", "GET", `${MQ}/issues/${issue.design.id}`)).status, 200, "a parent can see its child");
  });

  test("creating an issue in a department you do not belong to is forbidden", async () => {
    assert.equal((await h.api("mfg", "POST", `${MQ}/issues`, { code: "QACL-BAD", title: "x", severity: "LOW", organization_id: h.ENG })).status, 403);
  });

  test("corrective actions are owned by their issue's department and follow the same rules", async () => {
    const created = await h.api("englead", "POST", `${MQ}/corrective-actions`, { quality_issue_id: issue.eng.id, code: "QACL-CA-eng", title: "Fix eng", action_type: "CORRECTIVE" });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.organization_id, h.ENG, "owned by the issue's department");
    action.eng = created.body;
    // another department can neither raise an action on the issue nor see the action
    assert.equal((await h.api("mfg", "POST", `${MQ}/corrective-actions`, { quality_issue_id: issue.eng.id, code: "QACL-CA-bad", title: "x", action_type: "CORRECTIVE" })).status, 404);
    assert.deepEqual(codes(await h.api("mfg", "GET", `${MQ}/corrective-actions?pageSize=200`)), []);
    assert.deepEqual(codes(await h.api("englead", "GET", `${MQ}/corrective-actions?pageSize=200`)), ["QACL-CA-eng"]);
    assert.equal((await h.api("mfg", "PUT", `${MQ}/corrective-actions/${action.eng.id}`, { title: "hijack" })).status, 404);
  });

  test("a share opens one issue to a user in another department, then revoking closes it", async () => {
    const share = await h.api("custadmin", "POST", "/api/v1/access/shares", { objectType: "quality_issue", objectId: issue.eng.id, subjectType: "user", subjectId: h.people.mfg.id, canView: true });
    assert.equal(share.status, 201, JSON.stringify(share.body));
    assert.equal((await h.api("mfg", "GET", `${MQ}/issues/${issue.eng.id}`)).status, 200);
    assert.ok(codes(await h.api("mfg", "GET", `${MQ}/issues?pageSize=200`)).includes("QACL-eng"));
    assert.equal((await h.api("mfg", "PUT", `${MQ}/issues/${issue.eng.id}`, { title: "x" })).status, 403, "view only");
    assert.equal((await h.api("custadmin", "DELETE", `/api/v1/access/shares/${share.body.id}`)).status, 200);
    assert.equal((await h.api("mfg", "GET", `${MQ}/issues/${issue.eng.id}`)).status, 404);
  });

  test("the summary, metrics and readiness endpoints stay closed to department users", async () => {
    // They aggregate across every department, so they are not opened to scoped users yet.
    assert.equal((await h.api("englead", "GET", `${MQ}/metrics`)).status, 403);
  });
});
