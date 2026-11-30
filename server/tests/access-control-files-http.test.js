process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { startAccessHarness } from "./access-harness.js";

// Files follow the same department rules as the other protected records.
describe("access control on files", () => {
  let h;
  const file = {};
  const names = (response) => (response.body.items || []).map((r) => r.name).filter((n) => n.startsWith("facl-")).sort();
  const ALL = ["read", "create", "update", "delete", "execute"];

  before(async () => {
    h = await startAccessHarness({
      prefix: "facl",
      grants: Object.fromEntries(["browser", "details", "uploads", "versions", "locks"].map((k) => [`iam.files.${k}`, ALL])),
    });
  });
  after(() => h?.close());

  test("each department uploads files that it owns", async () => {
    for (const [who, key, org] of [["designer", "design", h.DESIGN], ["englead", "eng", h.ENG], ["mfg", "mfg", h.MFG]]) {
      const created = await h.api(who, "POST", "/api/files/upload", { name: `facl-${key}.txt`, data: Buffer.from(`body ${key}`).toString("base64") });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      assert.equal(created.body.file.organization_id, org);
      file[key] = created.body.file;
    }
  });

  test("file lists follow the department", async () => {
    assert.deepEqual(names(await h.api("designer", "GET", "/api/files?pageSize=200")), ["facl-design.txt"]);
    assert.deepEqual(names(await h.api("englead", "GET", "/api/files?pageSize=200")), ["facl-design.txt", "facl-eng.txt"]);
    assert.deepEqual(names(await h.api("mfg", "GET", "/api/files?pageSize=200")), ["facl-mfg.txt"]);
    const all = names(await h.api("custadmin", "GET", "/api/files?pageSize=200"));
    assert.equal(all.length, 3);
    assert.equal((await h.api("nobody", "GET", "/api/files")).status, 403);
  });

  test("a file of another department cannot be opened or changed", async () => {
    assert.notEqual((await h.api("mfg", "GET", `/api/files/${file.eng.file_ref}`)).status, 200);
    assert.notEqual((await h.api("mfg", "PATCH", `/api/files/${file.eng.file_ref}`, { description: "hijack" })).status, 200);
    assert.notEqual((await h.api("mfg", "DELETE", `/api/files/${file.eng.file_ref}`)).status, 200);
    assert.equal((await h.api("designer", "GET", `/api/files/${file.eng.file_ref}`)).status === 200, false, "a child cannot see its parent");
    assert.equal((await h.api("englead", "GET", `/api/files/${file.design.file_ref}`)).status, 200, "a parent sees its child");
  });

  test("a share opens one file to another department's user, revoking closes it", async () => {
    const share = await h.api("custadmin", "POST", "/api/v1/access/shares", { objectType: "file", objectId: file.eng.id, subjectType: "user", subjectId: h.people.mfg.id, canView: true });
    assert.equal(share.status, 201, JSON.stringify(share.body));
    assert.equal((await h.api("mfg", "GET", `/api/files/${file.eng.file_ref}`)).status, 200);
    assert.deepEqual(names(await h.api("mfg", "GET", "/api/files?pageSize=200")), ["facl-eng.txt", "facl-mfg.txt"]);
    assert.notEqual((await h.api("mfg", "PATCH", `/api/files/${file.eng.file_ref}`, { description: "x" })).status, 200, "view only");
    await h.api("custadmin", "DELETE", `/api/v1/access/shares/${share.body.id}`);
    assert.notEqual((await h.api("mfg", "GET", `/api/files/${file.eng.file_ref}`)).status, 200);
  });
});
