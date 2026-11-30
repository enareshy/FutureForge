process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { startAccessHarness } from "./access-harness.js";

// Requirements follow the same department rules as the other protected records.
describe("access control on requirements", () => {
  let h;
  const req = {};
  const titles = (response) => (response.body.items || []).map((r) => r.title).sort();
  const BASE = "/api/v1/requirements";

  before(async () => {
    h = await startAccessHarness({ prefix: "reqacl", grants: { "iam.requirements.items": "all" } });
  });
  after(() => h?.close());

  test("each department creates requirements that it owns", async () => {
    for (const [who, key, org] of [["designer", "design", h.DESIGN], ["englead", "eng", h.ENG], ["mfg", "mfg", h.MFG]]) {
      const created = await h.api(who, "POST", `${BASE}/requirements`, { title: `Req ${key}`, requirement_number: `REQACL-${key}`, requirement_type: "business_requirement" });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      assert.equal(created.body.organization_id, org);
      req[key] = created.body;
    }
  });

  test("lists follow the department", async () => {
    assert.deepEqual(titles(await h.api("designer", "GET", `${BASE}/requirements?pageSize=200`)), ["Req design"]);
    assert.deepEqual(titles(await h.api("englead", "GET", `${BASE}/requirements?pageSize=200`)), ["Req design", "Req eng"]);
    assert.deepEqual(titles(await h.api("mfg", "GET", `${BASE}/requirements?pageSize=200`)), ["Req mfg"]);
    const all = titles(await h.api("custadmin", "GET", `${BASE}/requirements?pageSize=200`));
    assert.ok(["Req design", "Req eng", "Req mfg"].every((t) => all.includes(t)));
    assert.equal((await h.api("nobody", "GET", `${BASE}/requirements`)).status, 403);
  });

  test("a requirement of another department cannot be read, changed, revised or deleted, and looks absent", async () => {
    assert.equal((await h.api("mfg", "GET", `${BASE}/requirements/${req.eng.id}`)).status, 404);
    assert.equal((await h.api("mfg", "PUT", `${BASE}/requirements/${req.eng.id}`, { title: "hijack" })).status, 404);
    assert.equal((await h.api("mfg", "POST", `${BASE}/requirements/${req.eng.id}/revise`, {})).status, 404);
    assert.equal((await h.api("mfg", "POST", `${BASE}/requirements/${req.eng.id}/submit`, {})).status, 404);
    assert.equal((await h.api("mfg", "GET", `${BASE}/requirements/${req.eng.id}/history`)).status, 404);
    assert.equal((await h.api("mfg", "DELETE", `${BASE}/requirements/${req.eng.id}`)).status, 404);
    assert.equal((await h.api("designer", "GET", `${BASE}/requirements/${req.eng.id}`)).status, 404, "a child department cannot see its parent");
    assert.equal((await h.api("englead", "GET", `${BASE}/requirements/${req.design.id}`)).status, 200, "a parent can see its child");
  });

  test("creating in a department you do not belong to is forbidden", async () => {
    assert.equal((await h.api("mfg", "POST", `${BASE}/requirements`, { title: "bad", requirement_number: "REQACL-BAD", requirement_type: "business_requirement", organization_id: h.ENG })).status, 403);
  });

  test("a share opens one requirement to a user in another department, then revoking closes it", async () => {
    const share = await h.api("custadmin", "POST", "/api/v1/access/shares", { objectType: "requirement", objectId: req.eng.id, subjectType: "user", subjectId: h.people.mfg.id, canView: true });
    assert.equal(share.status, 201, JSON.stringify(share.body));
    assert.equal((await h.api("mfg", "GET", `${BASE}/requirements/${req.eng.id}`)).status, 200);
    assert.ok(titles(await h.api("mfg", "GET", `${BASE}/requirements?pageSize=200`)).includes("Req eng"));
    assert.equal((await h.api("mfg", "PUT", `${BASE}/requirements/${req.eng.id}`, { title: "x" })).status, 403, "view only");
    assert.equal((await h.api("custadmin", "DELETE", `/api/v1/access/shares/${share.body.id}`)).status, 200);
    assert.equal((await h.api("mfg", "GET", `${BASE}/requirements/${req.eng.id}`)).status, 404);
  });
});
