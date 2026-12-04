process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { queryOne, run } from "../db.js";
import { startAccessHarness } from "./access-harness.js";

const all = ["read", "create", "update", "delete", "execute"];

// What is STORED (saved snapshots and baselines, comparisons, trace links) is judged again when it is read, against the reader's
// current access: a saved view never shows a record the reader cannot open, and a link is shown only if both ends are visible.
describe("access control on stored digital thread data and trace links", () => {
  let h;
  let bom;
  let revision;
  let snapshot;
  let baseline;
  const base = "/api/v1/digital-thread";
  const refsOf = (nodes) => (nodes || []).map((n) => n.node_ref).sort();

  before(async () => {
    h = await startAccessHarness({
      prefix: "thrsto",
      grants: {
        "iam.bom.boms": "all",
        "iam.bom.revisions": "all",
        "iam.thread.explorer": ["read", "execute"],
        "iam.thread.snapshots": all,
        "iam.thread.baselines": all,
        "iam.thread.compare": ["read"],
        "iam.thread.traceability": all,
        "iam.objects.instances": all,
      },
    });
    bom = (await h.api("englead", "POST", "/api/v1/bom/boms", { bom_number: "THRSTO-ENG", name: "eng", bom_type: "EBOM" })).body;
    revision = (await h.api("englead", "POST", `/api/v1/bom/boms/${bom.id}/revisions`, { revision_number: "A1" })).body;
    const made = await h.api("englead", "POST", `${base}/snapshots`, { name: "eng view", root: `bom_header:${bom.id}`, direction: "DOWNSTREAM", include_inactive: true, max_depth: 3 });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    snapshot = made.body;
    const frozen = await h.api("englead", "POST", `${base}/baselines`, { name: "eng baseline", snapshot_id: snapshot.id });
    assert.equal(frozen.status, 201, JSON.stringify(frozen.body));
    baseline = frozen.body;
  });
  after(() => h?.close());

  test("the department that saved a snapshot reads all of it", async () => {
    const res = await h.api("englead", "GET", `${base}/snapshots/${snapshot.snapshot_ref}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(refsOf(res.body.nodes), [`bom_header:${bom.id}`, `bom_revision:${revision.id}`].sort());
    assert.equal(res.body.partial, undefined);
  });

  test("another department reads the same snapshot without the records it cannot open, and is told it is partial", async () => {
    const res = await h.api("mfg", "GET", `${base}/snapshots/${snapshot.snapshot_ref}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.nodes, []);
    assert.deepEqual(res.body.edges, []);
    assert.equal(res.body.partial, true);
    assert.equal(res.body.node_count, 0, "the count does not reveal what was left out");
    const graph = await h.api("mfg", "GET", `${base}/snapshots/${snapshot.snapshot_ref}/graph`);
    assert.deepEqual(graph.body.nodes, []);
    assert.ok(!JSON.stringify(graph.body).includes("THRSTO-ENG"));
  });

  test("a baseline's members and a comparison follow the reader's access too", async () => {
    const own = await h.api("englead", "GET", `${base}/baselines/${baseline.baseline_ref}/members`);
    assert.ok(own.body.items.length >= 1, `${JSON.stringify(own.body)} baseline=${JSON.stringify(baseline).slice(0, 400)}`);
    const other = await h.api("mfg", "GET", `${base}/baselines/${baseline.baseline_ref}/members`);
    assert.deepEqual(other.body.items, []);
    const detail = await h.api("mfg", "GET", `${base}/baselines/${baseline.baseline_ref}`);
    assert.deepEqual(detail.body.members, []);
    assert.equal(detail.body.partial, true);

    const second = (await h.api("englead", "POST", `${base}/snapshots`, { name: "eng view 2", root: `bom_header:${bom.id}`, direction: "DOWNSTREAM", include_inactive: true, max_depth: 1 })).body;
    const mine = await h.api("englead", "POST", `${base}/compare/snapshots`, { left: snapshot.snapshot_ref, right: second.snapshot_ref });
    assert.equal(mine.status, 200, JSON.stringify(mine.body));
    assert.ok(mine.body.left.node_count >= 1);
    const theirs = await h.api("mfg", "POST", `${base}/compare/snapshots`, { left: snapshot.snapshot_ref, right: second.snapshot_ref });
    assert.equal(theirs.status, 200, JSON.stringify(theirs.body));
    assert.equal(theirs.body.left.node_count, 0);
    assert.equal(theirs.body.right.node_count, 0);
    assert.ok(!JSON.stringify(theirs.body).includes("THRSTO-ENG"));
  });

  test("a share opens the saved view to another department, revoking it closes it again", async () => {
    const share = await h.api("custadmin", "POST", "/api/v1/access/shares", { objectType: "bom_header", objectId: bom.id, subjectType: "user", subjectId: h.people.mfg.id, canView: true });
    assert.equal(share.status, 201, JSON.stringify(share.body));
    const open = await h.api("mfg", "GET", `${base}/snapshots/${snapshot.snapshot_ref}`);
    assert.ok(refsOf(open.body.nodes).includes(`bom_header:${bom.id}`));
    assert.equal((await h.api("custadmin", "DELETE", `/api/v1/access/shares/${share.body.id}`)).status, 200);
    assert.deepEqual((await h.api("mfg", "GET", `${base}/snapshots/${snapshot.snapshot_ref}`)).body.nodes, []);
  });

  describe("trace links between business objects", () => {
    const ids = {};
    const trace = "/api/v1/traceability";
    const objectRow = (code, org) => Number(run(h.db, "INSERT INTO objects (uuid, code, object_type_id, name, status, organization_id, tenant_id) VALUES (?, ?, ?, ?, 'active', ?, ?)", [`uuid-${code}`, code, ids.type, code, org, h.tenant]).lastInsertId);
    const link = (a, b) => Number(run(h.db, "INSERT INTO object_relationships (relationship_type_id, source_object_id, target_object_id, status, tenant_id) VALUES (?, ?, ?, 'active', ?)", [ids.rel, a, b, h.tenant]).lastInsertId);

    before(() => {
      run(h.db, "INSERT INTO metadata_types (code, name, status, version) VALUES ('thrsto-part', 'Thread test part', 'active', 1)", []);
      ids.type = Number(queryOne(h.db, "SELECT id FROM metadata_types WHERE code = 'thrsto-part'").id);
      run(h.db, "INSERT INTO relationship_types (code, name, status) VALUES ('thrsto-link', 'Thread test link', 'active')", []);
      ids.rel = Number(queryOne(h.db, "SELECT id FROM relationship_types WHERE code = 'thrsto-link'").id);
      ids.engA = objectRow("THRSTO-OBJ-ENG-A", h.ENG);
      ids.engB = objectRow("THRSTO-OBJ-ENG-B", h.ENG);
      ids.mfg = objectRow("THRSTO-OBJ-MFG", h.MFG);
      ids.linkEngEng = link(ids.engA, ids.engB);
      ids.linkEngMfg = link(ids.engA, ids.mfg);
    });

    const codes = (res) => (res.body.items || []).map((l) => `${l.source.code}>${l.target.code}`).sort();

    test("a link is listed only when the reader can open both ends", async () => {
      const eng = await h.api("englead", "GET", `${trace}/links?type=thrsto-link`);
      assert.equal(eng.status, 200, JSON.stringify(eng.body));
      assert.deepEqual(codes(eng), ["THRSTO-OBJ-ENG-A>THRSTO-OBJ-ENG-B"], "the engineering lead cannot open the manufacturing end of the other link");
      const mfg = await h.api("mfg", "GET", `${trace}/links?type=thrsto-link`);
      assert.deepEqual(codes(mfg), [], "manufacturing sees neither: each link has an engineering end");
      const admin = await h.api("custadmin", "GET", `${trace}/links?type=thrsto-link`);
      assert.deepEqual(codes(admin), ["THRSTO-OBJ-ENG-A>THRSTO-OBJ-ENG-B", "THRSTO-OBJ-ENG-A>THRSTO-OBJ-MFG"]);
      assert.equal(eng.body.partial, true);
      assert.equal(admin.body.partial, undefined);
    });

    test("a single link, and the links of one object, follow the same rule", async () => {
      assert.equal((await h.api("englead", "GET", `${trace}/links/${ids.linkEngEng}`)).status, 200);
      assert.equal((await h.api("englead", "GET", `${trace}/links/${ids.linkEngMfg}`)).status, 404);
      assert.equal((await h.api("mfg", "GET", `${trace}/links/${ids.linkEngEng}`)).status, 404);
      const own = await h.api("englead", "GET", `${trace}/thrsto-part/${ids.engA}/links`);
      assert.equal(own.status, 200, JSON.stringify(own.body));
      assert.deepEqual([...own.body.outgoing, ...own.body.incoming].map((l) => l.target.code).sort(), ["THRSTO-OBJ-ENG-B"]);
      assert.equal((await h.api("mfg", "GET", `${trace}/thrsto-part/${ids.engA}/links`)).status, 404, "an object the reader cannot open is not found");
    });

    test("a link the reader cannot see cannot be changed or removed by them", async () => {
      assert.equal((await h.api("englead", "DELETE", `${trace}/links/${ids.linkEngMfg}`)).status, 404);
      assert.equal((await h.api("mfg", "PUT", `${trace}/links/${ids.linkEngEng}`, { status: "inactive" })).status, 404);
      assert.equal((await h.api("custadmin", "GET", `${trace}/links/${ids.linkEngMfg}`)).status, 200, "still there");
    });
  });

  test("background jobs judge every node by the record rules for the person who submitted them", () => {
    // The synchronous traversal only checks the type of each node; the asynchronous one also applies the department rules, grants and
    // shares. Job handlers must use the latter, or a job would count and save records its submitter cannot open.
    const source = readFileSync(new URL("../services/thread/jobs.js", import.meta.url), "utf8");
    for (const call of ["executeTraversal", "impactAnalysis", "findPaths", "createSnapshot", "createBaseline", "evaluateCompleteness"]) {
      assert.ok(!source.includes(` ${call}(context.db`) && !source.includes(`= ${call}(context.db`), `${call} must not be used synchronously in a job handler`);
      assert.ok(source.includes(`${call}Async(context.db`), `${call}Async is used by its job handler`);
    }
  });
});
