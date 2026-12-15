// Data model phase 1, step 9: the synthetic data loader and the load test (docs/LOAD_TEST_DATA.md).
//   - the loader fills the test sizes of a profile exactly, with a consistent structure;
//   - each speed target is measured and judged; the report names the slowest queries and proposes expression indexes
//     within the per-customer limit.
// Runs the `smoke` profile (seconds). The `audit` sizes are run by `node ops/dataload/cli.js run --profile audit`.
// REQUIRES the dedicated PostgreSQL test instance (openTestDatabase refuses anything else).
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { migrate, openTestDatabase } from "../db.js";
import { queryOneAsync, queryAllAsync } from "../db-async.js";
import { PROFILES, profileNamed, expectedRows, customerRowCounts, SPEED_TARGETS, MAX_EXPRESSION_INDEXES_PER_CUSTOMER } from "../../ops/dataload/profiles.js";
import { prng, nameOf, itemNumber, childrenOf, relationTargets } from "../../ops/dataload/generate.js";
import { loadProfile } from "../../ops/dataload/loader.js";
import { runLoadTest } from "../../ops/dataload/run.js";
import { renderMarkdown, judgeTargets, proposeIndexes } from "../../ops/dataload/report.js";
import { whereUsedTree } from "../services/records/where-used.ts";

describe("profiles and generators", () => {
  test("the speed targets are the agreed ones", () => {
    assert.deepEqual(SPEED_TARGETS, { item_screen_ms: 1000, search_ms: 1000, where_used_10_ms: 2000, bom_5000_ms: 3000, loader_rows_per_min: 50000 });
  });

  test("the audit profile is bigger than quick, and quick bigger than smoke; the big BOM has 5,000 lines", () => {
    assert.ok(expectedRows(PROFILES.audit) > expectedRows(PROFILES.quick));
    assert.ok(expectedRows(PROFILES.quick) > expectedRows(PROFILES.smoke));
    assert.equal(PROFILES.audit.big_bom_lines, 5000);
    assert.ok(PROFILES.audit.chain_depth >= 10);
    assert.ok(expectedRows(PROFILES.audit) > 1_000_000);
    assert.equal(expectedRows(profileNamed("quick", 2)) > 2 * 200_000, true);
    assert.throws(() => profileNamed("nope"), /unknown profile/);
  });

  test("generators are deterministic and acyclic", () => {
    const a = prng(5);
    const b = prng(5);
    assert.deepEqual([a(), a(), a()], [b(), b(), b()]);
    assert.equal(nameOf(30), nameOf(30));
    assert.equal(itemNumber("lt-a", 42), "LT-A-0000042");
    const r = prng(1);
    for (let i = 1; i <= 200; i += 1) {
      for (const c of childrenOf(i, 200, r)) assert.ok(c > i && c <= 200);
      for (const t of relationTargets(i, 200, r)) assert.ok(t > i && t <= 200);
    }
  });
});

describe("loader and load test (smoke profile)", () => {
  let db;
  let profile;
  let loaded;
  let report;

  before(async () => {
    db = openTestDatabase();
    migrate(db);
    profile = profileNamed("smoke");
    loaded = await loadProfile(db, profile);
    report = await runLoadTest(db, profile, loaded, { rls: true, checkProposals: true });
  });
  after(async () => {
    await db.close();
  });

  test("the loader fills the test sizes exactly", async () => {
    assert.equal(loaded.rows, expectedRows(profile));
    for (const c of loaded.customers) {
      const spec = profile.customers.find((x) => x.code === c.code);
      const want = customerRowCounts(spec, profile);
      assert.equal(c.rows, want.total, c.code);
      const n = async (sql) => Number((await queryOneAsync(db, sql, [c.tenant_id])).n);
      assert.equal(await n("SELECT count(*) AS n FROM records WHERE tenant_id = $1"), want.records, "records");
      assert.equal(await n("SELECT count(*) AS n FROM record_outbox WHERE tenant_id = $1"), want.outbox, "outbox events");
      assert.equal(await n("SELECT count(*) AS n FROM record_relations WHERE tenant_id = $1"), want.relations, "relations");
      assert.equal(await n("SELECT count(*) AS n FROM record_bom_lines WHERE tenant_id = $1"), want.lines, "BOM lines");
    }
  });

  test("the loaded data is consistent: one event per record, every line points to records, categories are the five", async () => {
    for (const c of loaded.customers) {
      const orphan = await queryOneAsync(db, "SELECT count(*) AS n FROM records r WHERE r.tenant_id = $1 AND NOT EXISTS (SELECT 1 FROM record_outbox o WHERE o.tenant_id = r.tenant_id AND o.record_id = r.id)", [c.tenant_id]);
      assert.equal(Number(orphan.n), 0);
      const dangling = await queryOne2(db, c.tenant_id);
      assert.equal(dangling, 0);
      const cats = (await queryAllAsync(db, "SELECT DISTINCT state_category FROM records WHERE tenant_id = $1", [c.tenant_id])).map((r) => r.state_category);
      for (const cat of cats) assert.ok(["in_work", "in_review", "released", "superseded", "obsolete"].includes(cat), cat);
    }
    // A and B use their own types and lifecycles
    const types = (await queryAllAsync(db, "SELECT DISTINCT type_key, lifecycle_key FROM records r JOIN organizations o ON o.id = r.tenant_id WHERE o.code = 'lt-a' ORDER BY 1")).map((r) => `${r.type_key}/${r.lifecycle_key}`);
    assert.ok(types.includes("a_part/a_part_flow"));
  });

  test("the deep structure is climbed in 10 levels and the big BOM has its lines", async () => {
    for (const c of loaded.customers) {
      const used = await whereUsedTree(db, c.tenant_id, c.numbers.leaf, { maxDepth: 10 });
      assert.equal(Math.max(...used.map((u) => u.depth)), 10);
      assert.equal(c.numbers.big_bom_lines, profile.big_bom_lines);
    }
  });

  test("a second load into a loaded customer is refused", async () => {
    await assert.rejects(() => loadProfile(db, profile), /already has/);
  });

  test("each speed target is measured and judged", () => {
    assert.deepEqual(report.targets.map((t) => t.key), ["item_screen", "search", "where_used_10", "bom_5000", "loader"]);
    for (const t of report.targets) {
      assert.equal(typeof t.measured, "number", `${t.key} has a measured value`);
      assert.equal(typeof t.met, "boolean", `${t.key} is met or missed`);
      assert.ok(t.detail && t.detail !== "not measured");
    }
    assert.ok(report.basis.includes("row-level security on"), "the verdicts come from the application-role pass");
    const lines = report.measured_rls.customers.every((c) => c.bom_lines === profile.big_bom_lines && c.where_used_chain_lines > 0);
    assert.ok(lines, "the application role, with the tenant wall on, reads the same data");
  });

  test("the report names the slowest queries, with their plans", () => {
    assert.ok(report.slowest.length >= 3);
    for (const s of report.slowest) {
      assert.match(s.sql, /^(SELECT|WITH)/i);
      assert.equal(typeof s.p95_ms, "number");
      assert.ok(s.plan && s.plan.length > 0);
    }
    const sorted = [...report.slowest].sort((a, b) => b.p95_ms - a.p95_ms).map((s) => s.sql);
    assert.deepEqual(report.slowest.map((s) => s.sql), sorted, "slowest first");
  });

  test("expression indexes are proposed within the per-customer limit, and each was measured", () => {
    const perCustomer = {};
    for (const p of report.proposals) {
      perCustomer[p.customer] = (perCustomer[p.customer] ?? 0) + 1;
      assert.match(p.ddl, /^CREATE INDEX records_ext_[a-z_]+ ON records \(tenant_id, \(ext->>'[a-z_]+'\)\) WHERE ext->>'[a-z_]+' IS NOT NULL;$/);
      assert.equal(typeof p.before_p95_ms, "number");
      assert.equal(typeof p.after_p95_ms, "number");
    }
    for (const n of Object.values(perCustomer)) assert.ok(n <= MAX_EXPRESSION_INDEXES_PER_CUSTOMER);
    assert.ok(report.proposals.length > 0, "the customers' ext searches yield proposals");
  });

  test("the proposed indexes were dropped again", async () => {
    const left = await queryAllAsync(db, "SELECT indexname FROM pg_indexes WHERE indexname LIKE 'records_ext_%'");
    assert.deepEqual(left, []);
  });

  test("the limit is enforced even when more searches filter on ext", () => {
    const flows = {};
    for (let i = 0; i < 9; i += 1) flows[`search.ext_k${i}`] = { p95_ms: 100 + i, ext_key: `k${i}` };
    const out = proposeIndexes({ measured: { customers: [{ code: "x", tenant_id: 1, flows }] }, slowest: [], limit: MAX_EXPRESSION_INDEXES_PER_CUSTOMER });
    assert.equal(out.length, MAX_EXPRESSION_INDEXES_PER_CUSTOMER);
    assert.equal(out[0].key, "k8", "the slowest search first");
  });

  test("a missed target shows as missed; the markdown carries every section", () => {
    const missed = judgeTargets({ load: { rows: 10, ms: 60000, rows_per_min: 10 }, measured: report.measured_owner });
    assert.equal(missed.find((t) => t.key === "loader").met, false);
    const md = renderMarkdown(report);
    for (const h of ["## Speed targets", "## Slowest queries", "## Proposed expression indexes", "Item screen", "5,000-line BOM", "Bulk loader"]) assert.ok(md.includes(h), h);
    assert.match(md, /\*\*(met|MISSED)\*\*/);
  });
});

async function queryOne2(db, tenant) {
  const r = await queryOneAsync(
    db,
    `SELECT count(*) AS n FROM record_bom_lines l WHERE l.tenant_id = $1 AND l.parent_id IS NOT NULL
        AND (NOT EXISTS (SELECT 1 FROM records p WHERE p.tenant_id = l.tenant_id AND p.id = l.parent_id)
          OR NOT EXISTS (SELECT 1 FROM records c WHERE c.tenant_id = l.tenant_id AND c.id = l.child_id))`,
    [tenant]
  );
  return Number(r.n);
}
