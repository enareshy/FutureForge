process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { startAccessHarness } from "./access-harness.js";

// Bills of material follow the same department rules as PDM: a header is owned by a department, and its revisions,
// lines, structure and where-used follow the header.
describe("access control on bills of material", () => {
  let h;
  const bom = {};
  const revision = {};
  const numbers = (response) => (response.body.items || []).map((b) => b.bom_number).sort();

  before(async () => {
    h = await startAccessHarness({
      prefix: "bomacl",
      grants: {
        "iam.bom.boms": "all",
        "iam.bom.revisions": "all",
        "iam.bom.lines": "all",
        "iam.bom.structure": ["read"],
        "iam.bom.whereused": ["read"],
      },
    });
  });
  after(() => h?.close());

  test("each department creates its own BOMs and owns them", async () => {
    for (const [who, key, org] of [["designer", "design", h.DESIGN], ["englead", "eng", h.ENG], ["mfg", "mfg", h.MFG]]) {
      const response = await h.api(who, "POST", "/api/v1/bom/boms", { bom_number: `BOMACL-${key.toUpperCase()}`, name: key, bom_type: "EBOM" });
      assert.equal(response.status, 201, JSON.stringify(response.body));
      assert.equal(response.body.organization_id, org);
      bom[key] = response.body;
    }
  });

  test("lists follow the department: parents see below, siblings and others see nothing of it", async () => {
    assert.deepEqual(numbers(await h.api("designer", "GET", "/api/v1/bom/boms?pageSize=200")), ["BOMACL-DESIGN"]);
    assert.deepEqual(numbers(await h.api("englead", "GET", "/api/v1/bom/boms?pageSize=200")), ["BOMACL-DESIGN", "BOMACL-ENG"]);
    assert.deepEqual(numbers(await h.api("mfg", "GET", "/api/v1/bom/boms?pageSize=200")), ["BOMACL-MFG"]);
    const all = numbers(await h.api("custadmin", "GET", "/api/v1/bom/boms?pageSize=200"));
    assert.ok(["BOMACL-DESIGN", "BOMACL-ENG", "BOMACL-MFG"].every((n) => all.includes(n)));
    assert.equal((await h.api("nobody", "GET", "/api/v1/bom/boms")).status, 403);
  });

  test("a BOM of another department cannot be read, changed or deleted, and looks absent", async () => {
    assert.equal((await h.api("mfg", "GET", `/api/v1/bom/boms/${bom.eng.id}`)).status, 404);
    assert.equal((await h.api("mfg", "PUT", `/api/v1/bom/boms/${bom.eng.id}`, { name: "hijack" })).status, 404);
    assert.equal((await h.api("mfg", "DELETE", `/api/v1/bom/boms/${bom.eng.id}`)).status, 404);
    assert.equal((await h.api("designer", "GET", `/api/v1/bom/boms/${bom.eng.id}`)).status, 404, "a child department cannot see its parent");
    assert.equal((await h.api("englead", "GET", `/api/v1/bom/boms/${bom.design.id}`)).status, 200, "a parent can see its child");
  });

  test("creating in a department you do not belong to is forbidden", async () => {
    assert.equal((await h.api("mfg", "POST", "/api/v1/bom/boms", { bom_number: "BOMACL-BAD", name: "x", bom_type: "EBOM", organization_id: h.ENG })).status, 403);
  });

  test("revisions and lines follow the header", async () => {
    const created = await h.api("englead", "POST", `/api/v1/bom/boms/${bom.eng.id}/revisions`, { revision_number: "A1" });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    revision.eng = created.body;
    const line = await h.api("englead", "POST", `/api/v1/bom/revisions/${revision.eng.id}/lines`, { child_object_id: "BOMACL-CHILD", quantity: 2, uom: "EA", find_number: "10", usage: "DESIGN" });
    assert.equal(line.status, 201, JSON.stringify(line.body));

    // the manufacturing user sees none of it
    assert.equal((await h.api("mfg", "GET", `/api/v1/bom/boms/${bom.eng.id}/revisions`)).body.items?.length ?? 0, 0);
    assert.equal((await h.api("mfg", "GET", `/api/v1/bom/revisions/${revision.eng.id}`)).status, 404);
    assert.equal((await h.api("mfg", "POST", `/api/v1/bom/boms/${bom.eng.id}/revisions`, { revision_number: "B1" })).status, 404);
    assert.equal((await h.api("mfg", "POST", `/api/v1/bom/revisions/${revision.eng.id}/lines`, { child_object_id: "X", quantity: 1, uom: "EA", find_number: "20", usage: "DESIGN" })).status, 404);
    assert.equal((await h.api("mfg", "GET", `/api/v1/bom/revisions/${revision.eng.id}/lines`)).status, 404);
    assert.equal((await h.api("mfg", "GET", `/api/v1/bom/revisions/${revision.eng.id}/structure`)).status, 404);
    const allLines = await h.api("mfg", "GET", "/api/v1/bom/lines?pageSize=200");
    assert.ok(!JSON.stringify(allLines.body).includes("BOMACL-CHILD"), "the global line list leaves it out");
    assert.ok(JSON.stringify((await h.api("englead", "GET", "/api/v1/bom/lines?pageSize=200")).body).includes("BOMACL-CHILD"));

    // a parent can work on its child's BOM
    const designRevision = await h.api("designer", "POST", `/api/v1/bom/boms/${bom.design.id}/revisions`, { revision_number: "A1" });
    assert.equal(designRevision.status, 201);
    assert.equal((await h.api("englead", "GET", `/api/v1/bom/revisions/${designRevision.body.id}`)).status, 200);
  });

  test("where-used does not describe a BOM the user cannot see, but counts it", async () => {
    const asEng = await h.api("englead", "GET", "/api/v1/bom/where-used/BOMACL-CHILD");
    assert.equal(asEng.status, 200);
    assert.equal(asEng.body.total, 1);
    assert.equal(asEng.body.restricted_count, 0);
    const asMfg = await h.api("mfg", "GET", "/api/v1/bom/where-used/BOMACL-CHILD");
    assert.equal(asMfg.status, 200);
    assert.equal(asMfg.body.total, 0);
    assert.equal(asMfg.body.restricted_count, 1, "told that a consumer exists, not which");
    assert.ok(!JSON.stringify(asMfg.body).includes("BOMACL-ENG"));
    const summary = await h.api("mfg", "GET", "/api/v1/bom/where-used/BOMACL-CHILD/summary");
    assert.equal(summary.status, 200);
    assert.equal(summary.body.total_usages, 0);
  });

  test("a share opens one BOM to a user in another department, then revoking closes it", async () => {
    const mfgUser = h.people.mfg;
    const share = await h.api("custadmin", "POST", "/api/v1/access/shares", { objectType: "bom_header", objectId: bom.eng.id, subjectType: "user", subjectId: mfgUser.id, canView: true });
    assert.equal(share.status, 201, JSON.stringify(share.body));
    assert.equal((await h.api("mfg", "GET", `/api/v1/bom/boms/${bom.eng.id}`)).status, 200);
    assert.equal((await h.api("mfg", "GET", `/api/v1/bom/revisions/${revision.eng.id}/lines`)).status, 200, "its lines follow the share");
    assert.ok(numbers(await h.api("mfg", "GET", "/api/v1/bom/boms?pageSize=200")).includes("BOMACL-ENG"));
    assert.equal((await h.api("mfg", "PUT", `/api/v1/bom/boms/${bom.eng.id}`, { name: "x" })).status, 403, "view only");
    assert.equal((await h.api("mfg", "POST", `/api/v1/bom/revisions/${revision.eng.id}/lines`, { child_object_id: "X", quantity: 1, uom: "EA", find_number: "30", usage: "DESIGN" })).status, 403);
    assert.equal((await h.api("custadmin", "DELETE", `/api/v1/access/shares/${share.body.id}`)).status, 200);
    assert.equal((await h.api("mfg", "GET", `/api/v1/bom/boms/${bom.eng.id}`)).status, 404);
  });

  test("the where-used and structure routes stay unreachable without any scope", async () => {
    assert.equal((await h.api("nobody", "GET", "/api/v1/bom/where-used/BOMACL-CHILD")).status, 403);
    assert.equal((await h.api("nobody", "GET", `/api/v1/bom/revisions/${revision.eng.id}/structure`)).status, 403);
  });
});
