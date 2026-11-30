process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { run } from "../db.js";
import { startAccessHarness } from "./access-harness.js";

// Workflow instances, tasks and approvals follow the department rules, and the people a task is handed to stay able to see it.
describe("access control on workflow instances and tasks", () => {
  let h;
  const wf = {};
  const titles = (response) => (response.body.items || []).map((r) => r.title).filter((t) => t.startsWith("wacl ")).sort();
  const ALL = ["read", "create", "update", "delete", "execute"];

  before(async () => {
    h = await startAccessHarness({
      prefix: "wacl",
      grants: Object.fromEntries(["instances", "tasks", "approvals"].map((k) => [`iam.workflow.${k}`, ALL])),
    });
  });
  after(() => h?.close());

  test("each department starts workflows that it owns", async () => {
    for (const [who, key, org] of [["designer", "design", h.DESIGN], ["englead", "eng", h.ENG], ["mfg", "mfg", h.MFG]]) {
      const created = await h.api(who, "POST", "/api/workflow-instances", { workflow_code: "change-request-review", title: `wacl ${key}` });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      assert.equal(created.body.organization_id, org);
      wf[key] = created.body;
    }
  });

  test("instance lists follow the department", async () => {
    assert.deepEqual(titles(await h.api("designer", "GET", "/api/workflow-instances?pageSize=200")), ["wacl design"]);
    assert.deepEqual(titles(await h.api("englead", "GET", "/api/workflow-instances?pageSize=200")), ["wacl design", "wacl eng"]);
    assert.deepEqual(titles(await h.api("mfg", "GET", "/api/workflow-instances?pageSize=200")), ["wacl mfg"]);
    assert.equal((await h.api("custadmin", "GET", "/api/workflow-instances?pageSize=200")).body.items.filter((i) => i.title.startsWith("wacl ")).length, 3);
    assert.equal((await h.api("nobody", "GET", "/api/workflow-instances")).status, 403);
  });

  test("an instance of another department looks absent and cannot be steered", async () => {
    assert.equal((await h.api("mfg", "GET", `/api/workflow-instances/${wf.eng.id}`)).status, 404);
    assert.equal((await h.api("mfg", "GET", `/api/workflow-instances/${wf.eng.id}/history`)).status, 404);
    assert.equal((await h.api("mfg", "POST", `/api/workflow-instances/${wf.eng.id}/cancel`, {})).status, 404);
    assert.equal((await h.api("designer", "GET", `/api/workflow-instances/${wf.eng.id}`)).status, 404);
    assert.equal((await h.api("englead", "GET", `/api/workflow-instances/${wf.design.id}`)).status, 200);
  });

  test("a task handed to someone in another department makes them a participant", async () => {
    assert.equal((await h.api("mfg", "GET", `/api/workflow-instances/${wf.eng.id}`)).status, 404);
    run(
      h.db,
      "INSERT INTO workflow_tasks (instance_id, code, title, status, assignee_type, assignee_id, tenant_id, organization_id) VALUES (?, ?, ?, 'assigned', 'user', ?, ?, ?)",
      [wf.eng.id, "WACL-T1", "wacl handoff", h.people.mfg.id, h.tenant, h.ENG]
    );
    assert.equal((await h.api("mfg", "GET", `/api/workflow-instances/${wf.eng.id}`)).status, 200, "the assignee can read the instance");
    assert.equal((await h.api("mfg", "POST", `/api/workflow-instances/${wf.eng.id}/cancel`, {})).status, 403, "but not steer it");
    const tasks = await h.api("mfg", "GET", "/api/tasks?scope=all&pageSize=200");
    assert.deepEqual((tasks.body.items || []).map((t) => t.title).filter((t) => t.startsWith("wacl ")), ["wacl handoff"]);
    assert.deepEqual((await h.api("designer", "GET", "/api/tasks?scope=all&pageSize=200")).body.items.map((t) => t.title).filter((t) => t.startsWith("wacl ")), []);
  });

  test("a share opens one instance to a user in another department, then revoking closes it", async () => {
    const share = await h.api("custadmin", "POST", "/api/v1/access/shares", { objectType: "workflow_instance", objectId: wf.design.id, subjectType: "user", subjectId: h.people.mfg.id, canView: true });
    assert.equal(share.status, 201, JSON.stringify(share.body));
    assert.equal((await h.api("mfg", "GET", `/api/workflow-instances/${wf.design.id}`)).status, 200);
    assert.equal((await h.api("custadmin", "DELETE", `/api/v1/access/shares/${share.body.id}`)).status, 200);
    assert.equal((await h.api("mfg", "GET", `/api/workflow-instances/${wf.design.id}`)).status, 404);
  });
});
