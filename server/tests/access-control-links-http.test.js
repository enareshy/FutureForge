process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { Items, Revisions, RevisionRules } from "../services/pdm/index.js";
import { startAccessHarness } from "./access-harness.js";

// The requirement-to-PDM / -to-manufacturing links follow the requirement's department.
describe("access control on requirement links", () => {
  let h;
  let revisionId;
  const req = {};
  const alloc = {};
  const ALL = ["read", "create", "update", "delete", "execute"];
  const PDM = "/api/v1/requirement-pdm";
  const MFG = "/api/v1/requirement-manufacturing";

  before(async () => {
    h = await startAccessHarness({
      prefix: "lnkacl",
      grants: {
        "iam.requirements.items": "all",
        "iam.requirement-pdm.allocations": ALL,
        "iam.requirement-pdm.coverage": ALL,
        "iam.requirement-manufacturing.allocations": ALL,
        "iam.requirement-manufacturing.coverage": ALL,
      },
    });
    const item = Items.createItem(h.db, h.tenant, { item_number: "LNKACL-1000", name: "Link target", item_type: "PRODUCT" });
    const rule = RevisionRules.createRevisionRule(h.db, h.tenant, { code: "LNKACL-LATEST", rule_type: "LATEST_WORKING", is_default: true });
    RevisionRules.activateRevisionRule(h.db, h.tenant, rule.id);
    revisionId = Revisions.createRevision(h.db, h.tenant, item.item_number, { revision_number: "A1", description: "initial" }).id;
    for (const [who, key] of [["englead", "eng"], ["mfg", "mfg"]]) {
      const created = await h.api(who, "POST", "/api/v1/requirements/requirements", { title: `Link req ${key}`, requirement_number: `LNKACL-${key}`, requirement_type: "business_requirement" });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      req[key] = created.body;
    }
  });
  after(() => h?.close());

  test("a department creates allocations only on its own requirements", async () => {
    const own = await h.api("englead", "POST", `${PDM}/allocations`, { requirement_id: req.eng.id, relationship_type: "IMPLEMENTED_BY", target_type: "pdm_revision", target_id: revisionId });
    assert.equal(own.status, 201, JSON.stringify(own.body));
    alloc.eng = own.body;
    const foreign = await h.api("mfg", "POST", `${PDM}/allocations`, { requirement_id: req.eng.id, relationship_type: "IMPLEMENTED_BY", target_type: "pdm_revision", target_id: revisionId });
    assert.equal(foreign.status, 404, JSON.stringify(foreign.body));
  });

  test("per-requirement links look absent to other departments", async () => {
    assert.equal((await h.api("englead", "GET", `${PDM}/requirements/${req.eng.requirement_ref}/allocations`)).status, 200);
    assert.equal((await h.api("mfg", "GET", `${PDM}/requirements/${req.eng.requirement_ref}/allocations`)).status, 404);
    assert.equal((await h.api("mfg", "GET", `${PDM}/requirements/${req.eng.requirement_ref}/coverage`)).status, 404);
    assert.equal((await h.api("mfg", "GET", `${MFG}/requirements/${req.eng.requirement_ref}/coverage`)).status, 404);
  });

  test("an allocation follows its requirement", async () => {
    assert.equal((await h.api("englead", "GET", `${PDM}/allocations/${alloc.eng.allocation_ref}`)).status, 200);
    assert.equal((await h.api("mfg", "GET", `${PDM}/allocations/${alloc.eng.allocation_ref}`)).status, 404);
    assert.equal((await h.api("mfg", "DELETE", `${PDM}/allocations/${alloc.eng.allocation_ref}`)).status, 404);
  });

  test("a share on the requirement opens its links, revoking closes them", async () => {
    const share = await h.api("custadmin", "POST", "/api/v1/access/shares", { objectType: "requirement", objectId: req.eng.id, subjectType: "user", subjectId: h.people.mfg.id, canView: true });
    assert.equal(share.status, 201, JSON.stringify(share.body));
    assert.equal((await h.api("mfg", "GET", `${PDM}/requirements/${req.eng.requirement_ref}/allocations`)).status, 200);
    assert.equal((await h.api("mfg", "DELETE", `${PDM}/allocations/${alloc.eng.allocation_ref}`)).status, 403, "view only");
    await h.api("custadmin", "DELETE", `/api/v1/access/shares/${share.body.id}`);
    assert.equal((await h.api("mfg", "GET", `${PDM}/requirements/${req.eng.requirement_ref}/allocations`)).status, 404);
  });

  test("the cross-department listing stays closed to department users", async () => {
    assert.equal((await h.api("englead", "GET", `${PDM}/allocations`)).status, 403);
  });
});
