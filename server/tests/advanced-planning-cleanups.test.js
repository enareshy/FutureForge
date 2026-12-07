process.env.FILE_STORAGE_PROVIDER = "memory";

// Stage 1 clean-ups found by the review: impossible dates, list edges, safe repeat of an import, and a bad node id.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { run } from "../db.js";
import { createDemand } from "../services/advanced-planning/demand.js";
import { importDemand } from "../services/advanced-planning/import.js";
import { listParams, saveParams } from "../services/advanced-planning/params.js";
import { compareRuns, createRun } from "../services/advanced-planning/runs.js";
import { startAccessHarness } from "./access-harness.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = { "iam.advanced-planning.overview": ["read"], "iam.advanced-planning.demand": ALL, "iam.advanced-planning.parameters": ALL, "iam.advanced-planning.runs": [...ALL, "execute"], "iam.mes-core.overview": ["read"], "iam.pdm.items": ["read"] };
const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

describe("Advanced Planning: stage 1 clean-ups", () => {
  let h;
  const actor = () => ({ id: h.people.designer.id, username: "designer" });
  before(async () => {
    h = await startAccessHarness({ prefix: "apcln", grants: GRANTS });
    for (const m of ["mes_core", "procurement", "advanced_planning"]) assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/${m}`, { enabled: true, source: "contract" })).status, 200);
    for (const n of ["CL-A", "CL-B", "CL-C"]) run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, ?, ?, 'PART', 'RELEASED')", [h.tenant, h.DESIGN, n, `Name ${n}`]);
    run(h.db, "INSERT INTO mes_vendors (tenant_id, organization_id, code, name, status) VALUES (?, ?, 'lower-v', 'Lower vendor', 'QUALIFIED')", [h.tenant, h.DESIGN]);
  });
  after(() => h?.close());

  test("a date that does not exist is refused wherever a date is taken", async () => {
    const refuse = (fn, field) => assert.rejects(fn, (e) => e.status === 422 && new RegExp(field).test(e.message));
    await refuse(() => createDemand(h.db, h.tenant, { item: "CL-A", quantity: 1, due_date: "2027-02-31" }, actor(), null), "due_date");
    await refuse(() => createRun(h.db, h.tenant, { name: "x", scope: { from: "2027-02-31" } }, actor(), null), "scope.from");
    const r = await importDemand(h.db, h.tenant, { format: "csv", text: "item,qty,due_date\nCL-A,1,2027-02-30", dryRun: true }, actor(), null);
    assert.deepEqual([r.failed, /due_date/.test(r.rows[0].message)], [1, true]);
    assert.equal((await h.api("designer", "GET", "/api/v1/advanced-planning/capacity?from=2027-02-31")).status, 422);
  });

  test("compare ignores a trailing comma in the list of runs", async () => {
    const a = await createRun(h.db, h.tenant, { name: "one" }, actor(), null);
    const b = await createRun(h.db, h.tenant, { name: "two" }, actor(), null);
    assert.equal((await compareRuns(h.db, h.tenant, `${a.id},${b.id},`)).runs.length, 2);
    await assert.rejects(() => compareRuns(h.db, h.tenant, `${a.id},`), (e) => e.status === 422);
  });

  test("a node id that is not a number is a 422, not a crash", async () => {
    const r = await h.api("designer", "GET", "/api/v1/advanced-planning/capacity?node_id=abc");
    assert.equal(r.status, 422, JSON.stringify(r.body));
    assert.match(r.body.error || r.body.message || "", /node_id/);
  });

  test("the missing list reports the true total, and a vendor code is found whatever its case", async () => {
    await createDemand(h.db, h.tenant, { item: "CL-B", quantity: 2, due_date: day(10) }, actor(), null);
    await createDemand(h.db, h.tenant, { item: "CL-C", quantity: 3, due_date: day(10) }, actor(), null);
    const page = await listParams(h.db, h.tenant, { missing: true, pageSize: 1 });
    assert.deepEqual([page.items.length, page.total], [1, 2]);
    const saved = await saveParams(h.db, h.tenant, "CL-B", { supply: "BUY", preferred_vendor: "lower-v" }, actor(), null);
    assert.equal(saved.preferred_vendor, "lower-v");
  });

  test("sending an import again is unchanged when the file lacks the columns that were edited on screen, or has more than four decimals", async () => {
    await createDemand(h.db, h.tenant, { item: "CL-A", quantity: 5, due_date: day(20), customer: "Acme", priority: 2, notes: "kept", external_ref: "SO-1", line_ref: "1" }, actor(), null);
    const again = await importDemand(h.db, h.tenant, { format: "csv", text: `item,qty,due_date,external_ref,line_ref\nCL-A,5,${day(20)},SO-1,1`, dryRun: false }, actor(), null);
    assert.deepEqual([again.unchanged, again.updated], [1, 0], JSON.stringify(again));
    const text = `item,qty,due_date,external_ref,line_ref\nCL-A,5.123456,${day(21)},SO-2,1`;
    assert.equal((await importDemand(h.db, h.tenant, { format: "csv", text, dryRun: false }, actor(), null)).created, 1);
    const second = await importDemand(h.db, h.tenant, { format: "csv", text, dryRun: false }, actor(), null);
    assert.deepEqual([second.unchanged, second.updated], [1, 0], JSON.stringify(second));
  });
});
