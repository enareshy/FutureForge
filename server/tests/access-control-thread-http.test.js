process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { startAccessHarness } from "./access-harness.js";

// The digital thread follows the department rules of the records it walks: a node is shown only if the caller could
// open that record, and an edge only if both ends are shown.
describe("access control on the digital thread", () => {
  let h;
  let bom;
  let revision;
  const read = ["read", "execute"];
  const nodeRefs = (response) => (response.body.nodes || []).map((n) => n.node_ref).sort();
  const traverse = (who, root = `bom_header:${bom.id}`) =>
    h.api(who, "POST", "/api/v1/digital-thread/traverse", { root, direction: "DOWNSTREAM", include_inactive: true, max_depth: 3 });

  before(async () => {
    h = await startAccessHarness({
      prefix: "thracl",
      grants: {
        "iam.bom.boms": "all",
        "iam.bom.revisions": "all",
        "iam.thread.explorer": read,
        "iam.thread.impact": read,
        "iam.thread.paths": read,
      },
    });
    bom = (await h.api("englead", "POST", "/api/v1/bom/boms", { bom_number: "THRACL-ENG", name: "eng", bom_type: "EBOM" })).body;
    revision = (await h.api("englead", "POST", `/api/v1/bom/boms/${bom.id}/revisions`, { revision_number: "A1" })).body;
  });
  after(() => h?.close());

  test("the owning department walks its own records, with the parts that follow them", async () => {
    const response = await traverse("englead");
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.deepEqual(nodeRefs(response), [`bom_header:${bom.id}`, `bom_revision:${revision.id}`].sort());
  });

  test("a department that does not own the record cannot start from it", async () => {
    for (const who of ["mfg", "designer"]) {
      const response = await traverse(who);
      assert.equal(response.status, 404, `${who}: ${JSON.stringify(response.body)}`);
    }
  });

  test("impact and paths answer for a department user and show nothing of another department", async () => {
    const impact = await h.api("mfg", "POST", "/api/v1/digital-thread/impact", { root: `bom_header:${bom.id}`, max_depth: 3 });
    assert.equal(impact.status, 404, JSON.stringify(impact.body));
    const paths = await h.api("mfg", "POST", "/api/v1/digital-thread/paths", { source: `bom_header:${bom.id}`, target: `bom_revision:${revision.id}` });
    assert.ok([404, 400].includes(paths.status), `${paths.status} ${JSON.stringify(paths.body)}`);
    assert.ok(!JSON.stringify(paths.body).includes("THRACL-ENG"));
    const own = await h.api("englead", "POST", "/api/v1/digital-thread/impact", { root: `bom_header:${bom.id}`, max_depth: 3 });
    assert.equal(own.status, 200, JSON.stringify(own.body));
  });

  test("a user without any thread permission is still refused", async () => {
    assert.equal((await traverse("nobody")).status, 403);
  });

  test("a share opens the record to a user in another department, a deny closes it, revoking restores", async () => {
    const allow = await h.api("custadmin", "POST", "/api/v1/access/shares", { objectType: "bom_header", objectId: bom.id, subjectType: "user", subjectId: h.people.mfg.id, canView: true });
    assert.equal(allow.status, 201, JSON.stringify(allow.body));
    const viaShare = await traverse("mfg");
    assert.equal(viaShare.status, 200, JSON.stringify(viaShare.body));
    assert.ok(nodeRefs(viaShare).includes(`bom_header:${bom.id}`));

    const deny = await h.api("custadmin", "POST", "/api/v1/access/shares", { objectType: "bom_header", objectId: bom.id, subjectType: "user", subjectId: h.people.englead.id, canView: true, effect: "deny" });
    assert.equal(deny.status, 201, JSON.stringify(deny.body));
    assert.equal((await traverse("englead")).status, 404, "a deny hides the record even from its own department");

    assert.equal((await h.api("custadmin", "DELETE", `/api/v1/access/shares/${deny.body.id}`)).status, 200);
    assert.equal((await traverse("englead")).status, 200);
    assert.equal((await h.api("custadmin", "DELETE", `/api/v1/access/shares/${allow.body.id}`)).status, 200);
    assert.equal((await traverse("mfg")).status, 404);
  });
});
