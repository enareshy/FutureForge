process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { startAccessHarness } from "./access-harness.js";
import * as search from "../services/search.js";

// Search never shows a record the caller could not open, and counts/facets only reflect visible hits.
describe("access control on search results", () => {
  let h;
  const item = {};
  const numbers = (response) => (response.body.items || []).map((r) => r.code).filter((c) => c.startsWith("SRCHACL-")).sort();

  before(async () => {
    h = await startAccessHarness({ prefix: "srchacl", grants: { "iam.pdm.items": "all", "iam.search.global": ["read"] } });
    for (const [who, key] of [["designer", "design"], ["englead", "eng"], ["mfg", "mfg"]]) {
      const created = await h.api(who, "POST", "/api/v1/pdm/items", { item_number: `SRCHACL-${key.toUpperCase()}`, name: `srchacl widget ${key}` });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      item[key] = created.body;
    }
    await search.reindexTenantAsync(h.db, { tenantId: h.tenant, limit: 5000 }, null, "test");
  });
  after(() => h?.close());

  const find = (who) => h.api(who, "GET", "/api/search?q=srchacl&page_size=100");

  test("each department only finds its own records, a parent also finds its children", async () => {
    assert.deepEqual(numbers(await find("designer")), ["SRCHACL-DESIGN"]);
    assert.deepEqual(numbers(await find("englead")), ["SRCHACL-DESIGN", "SRCHACL-ENG"]);
    assert.deepEqual(numbers(await find("mfg")), ["SRCHACL-MFG"]);
    const all = numbers(await find("custadmin"));
    assert.ok(["SRCHACL-DESIGN", "SRCHACL-ENG", "SRCHACL-MFG"].every((c) => all.includes(c)));
  });

  test("a share makes one hit appear, revoking removes it", async () => {
    const share = await h.api("custadmin", "POST", "/api/v1/access/shares", { objectType: "pdm_item", objectId: item.eng.id, subjectType: "user", subjectId: h.people.mfg.id, canView: true });
    assert.equal(share.status, 201, JSON.stringify(share.body));
    assert.deepEqual(numbers(await find("mfg")), ["SRCHACL-ENG", "SRCHACL-MFG"]);
    await h.api("custadmin", "DELETE", `/api/v1/access/shares/${share.body.id}`);
    assert.deepEqual(numbers(await find("mfg")), ["SRCHACL-MFG"]);
  });
});
