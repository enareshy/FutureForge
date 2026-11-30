process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { startAccessHarness } from "./access-harness.js";

// GET /api/v1/access/scope: the caller's own effective read scope, which the AI platform enforces on its copies.
describe("access scope export", () => {
  let h;
  const scope = async (who) => (await h.api(who, "GET", "/api/v1/access/scope")).body;

  before(async () => {
    h = await startAccessHarness({ prefix: "scopeexp", grants: { "iam.pdm.items": "all", "iam.bom.boms": ["read"] } });
  });
  after(() => h?.close());

  test("a department user is scoped to their department and below", async () => {
    const designer = await scope("designer");
    assert.deepEqual(designer.types.pdm_item.allow_orgs, [h.DESIGN]);
    assert.equal(designer.types.pdm_item.allow_all, false);
    const englead = await scope("englead");
    assert.deepEqual(englead.types.pdm_item.allow_orgs, [h.ENG, h.DESIGN].sort((a, b) => a - b));
    assert.equal(designer.user_id, h.people.designer.id);
  });

  test("record types the caller holds no permission for are absent", async () => {
    const mfg = await scope("mfg");
    assert.ok(mfg.types.pdm_item && mfg.types.bom_header);
    assert.equal(mfg.types.change_order, undefined);
    assert.deepEqual((await scope("nobody")).types, {});
  });

  test("the customer administrator reads everywhere", async () => {
    const admin = await scope("custadmin");
    assert.equal(admin.types.pdm_item.allow_all, true);
  });

  test("shares and hides appear as record ids", async () => {
    const created = await h.api("englead", "POST", "/api/v1/pdm/items", { item_number: "SCOPEEXP-1", name: "shared item" });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const share = await h.api("custadmin", "POST", "/api/v1/access/shares", { objectType: "pdm_item", objectId: created.body.id, subjectType: "user", subjectId: h.people.mfg.id, canView: true });
    assert.equal(share.status, 201);
    assert.deepEqual((await scope("mfg")).types.pdm_item.allow_ids, [created.body.id]);
    const hide = await h.api("custadmin", "POST", "/api/v1/access/shares", { objectType: "pdm_item", objectId: created.body.id, subjectType: "user", subjectId: h.people.designer.id, effect: "deny", canView: true });
    assert.equal(hide.status, 201, JSON.stringify(hide.body));
    assert.deepEqual((await scope("designer")).types.pdm_item.deny_ids, [created.body.id]);
  });
});
