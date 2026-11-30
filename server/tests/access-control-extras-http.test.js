process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { startAccessHarness } from "./access-harness.js";

// PDM sub-resources (datasets, baselines) and BOM extras (baselines, rollup, compare) follow the department rules.
describe("access control on PDM sub-resources and BOM extras", () => {
  let h;
  const item = {};
  const dataset = {};
  const bom = {};
  const rev = {};
  const baseline = {};
  const ALL = ["read", "create", "update", "delete", "execute"];
  const PDM = "/api/v1/pdm";
  const BOM = "/api/v1/bom";
  const refs = (response, key) => (response.body.items || []).map((r) => r[key]).sort();

  before(async () => {
    h = await startAccessHarness({
      prefix: "xtra",
      grants: {
        "iam.pdm.items": "all",
        "iam.pdm.revisions": "all",
        "iam.pdm.datasets": "all",
        "iam.pdm.baselines": "all",
        "iam.bom.boms": "all",
        "iam.bom.revisions": "all",
        "iam.bom.lines": "all",
        "iam.bom.baseline": ALL,
        "iam.bom.structure": ["read"],
        "iam.bom.rollup": ALL,
        "iam.bom.compare": ALL,
      },
    });
  });
  after(() => h?.close());

  test("PDM datasets are owned by their item's department", async () => {
    for (const [who, key, org] of [["englead", "eng", h.ENG], ["mfg", "mfg", h.MFG]]) {
      const created = await h.api(who, "POST", `${PDM}/items`, { item_number: `XTRA-${key.toUpperCase()}`, name: `xtra ${key}` });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      item[key] = created.body;
      const made = await h.api(who, "POST", `${PDM}/items/${created.body.item_number}/revisions`, { revision_number: "A1" });
      assert.equal(made.status, 201, JSON.stringify(made.body));
      const ds = await h.api(who, "POST", `${PDM}/revisions/${made.body.id}/datasets`, { dataset_number: `XTRA-DS-${key.toUpperCase()}`, name: `ds ${key}` });
      assert.equal(ds.status, 201, JSON.stringify(ds.body));
      assert.equal(ds.body.organization_id, org);
      dataset[key] = ds.body;
    }
  });

  test("dataset lists and records follow the department", async () => {
    assert.deepEqual(refs(await h.api("englead", "GET", `${PDM}/datasets?pageSize=200`), "dataset_number"), ["XTRA-DS-ENG"]);
    assert.deepEqual(refs(await h.api("mfg", "GET", `${PDM}/datasets?pageSize=200`), "dataset_number"), ["XTRA-DS-MFG"]);
    assert.equal((await h.api("mfg", "GET", `${PDM}/datasets/${dataset.eng.id}`)).status, 404);
    assert.equal((await h.api("mfg", "PUT", `${PDM}/datasets/${dataset.eng.id}`, { name: "hijack" })).status, 404);
    assert.equal((await h.api("mfg", "DELETE", `${PDM}/datasets/${dataset.eng.id}`)).status, 404);
    assert.equal((await h.api("englead", "GET", `${PDM}/datasets/${dataset.eng.id}`)).status, 200);
  });

  test("a PDM baseline belongs to the department that creates it", async () => {
    const created = await h.api("englead", "POST", `${PDM}/baselines`, { baseline_number: "XTRA-BL-ENG", name: "eng baseline" });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.organization_id, h.ENG);
    baseline.pdm = created.body;
    assert.equal((await h.api("mfg", "GET", `${PDM}/baselines/${baseline.pdm.id}`)).status, 404);
    assert.deepEqual(refs(await h.api("mfg", "GET", `${PDM}/baselines?pageSize=200`), "baseline_number"), []);
    assert.deepEqual(refs(await h.api("englead", "GET", `${PDM}/baselines?pageSize=200`), "baseline_number"), ["XTRA-BL-ENG"]);
  });

  test("BOM baselines, rollup and compare follow the BOM's department", async () => {
    for (const [who, key] of [["englead", "eng"], ["mfg", "mfg"]]) {
      const made = await h.api(who, "POST", `${BOM}/boms`, { bom_number: `XTRA-BOM-${key.toUpperCase()}`, name: key, bom_type: "EBOM" });
      assert.equal(made.status, 201, JSON.stringify(made.body));
      bom[key] = made.body;
      const r = await h.api(who, "POST", `${BOM}/boms/${made.body.id}/revisions`, { revision_number: "A1" });
      assert.equal(r.status, 201, JSON.stringify(r.body));
      rev[key] = r.body;
    }
    { const r = await h.api("englead", "POST", `${BOM}/revisions/${rev.eng.id}/rollup`, {}); assert.equal(r.status, 200, JSON.stringify(r.body)); }
    assert.equal((await h.api("mfg", "POST", `${BOM}/revisions/${rev.eng.id}/rollup`, {})).status, 404);

    const bl = await h.api("englead", "POST", `${BOM}/baselines`, { bom_id: bom.eng.id, revision_id: rev.eng.id, baseline_number: "XTRA-BBL-ENG" });
    assert.equal(bl.status, 201, JSON.stringify(bl.body));
    assert.equal(bl.body.organization_id, h.ENG);
    baseline.bom = bl.body;
    assert.equal((await h.api("mfg", "GET", `${BOM}/baselines/${baseline.bom.id}`)).status, 404);
    assert.deepEqual(refs(await h.api("mfg", "GET", `${BOM}/baselines?pageSize=200`), "baseline_number"), []);
    assert.equal((await h.api("mfg", "POST", `${BOM}/compare`, { left_kind: "REVISION", left_id: rev.mfg.id, right_kind: "REVISION", right_id: rev.eng.id })).status, 404, "cannot compare against a hidden revision");
  });

  test("a share opens one BOM baseline to another department's user, revoking closes it", async () => {
    const share = await h.api("custadmin", "POST", "/api/v1/access/shares", { objectType: "bom_baseline", objectId: baseline.bom.id, subjectType: "user", subjectId: h.people.mfg.id, canView: true });
    assert.equal(share.status, 201, JSON.stringify(share.body));
    assert.equal((await h.api("mfg", "GET", `${BOM}/baselines/${baseline.bom.id}`)).status, 200);
    assert.equal((await h.api("mfg", "DELETE", `${BOM}/baselines/${baseline.bom.id}`)).status, 403, "view only");
    await h.api("custadmin", "DELETE", `/api/v1/access/shares/${share.body.id}`);
    assert.equal((await h.api("mfg", "GET", `${BOM}/baselines/${baseline.bom.id}`)).status, 404);
  });
});
