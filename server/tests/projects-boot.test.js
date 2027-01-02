// Projects at boot: registering the project search source must never stop the rest of the boot. A resolver without the synchronous forms threw in
// the boot block shared with the live updates and the plan watcher, so neither started and no plan alert was ever raised.
// REQUIRES the dedicated PostgreSQL test instance (the boot test).
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test } from "node:test";
import assert from "node:assert/strict";
import { migrate, openTestDatabase } from "../db.js";
import { createApp } from "../app.js";
import { seedDatabase } from "../seed.js";
import { queryOneAsync, runAsync } from "../db-async.js";
import { ensureProjectsSearchAsync, registerProjectSources } from "../services/projects/search.js";
import { getSourceResolver } from "../services/search/sources.js";
import { enqueueIndexChangeAsync } from "../services/search/queue.js";
import { registerSearchHandlers, runSearchMaintenance } from "../services/search/jobs.js";
import { invokeHandler } from "../services/job-execution/handlers.js";

test("the project search source registers with the forms the search indexer requires", () => {
  assert.doesNotThrow(() => registerProjectSources());
  const resolver = getSourceResolver("project");
  assert.equal(typeof resolver?.resolveAsync, "function");
  assert.equal(typeof resolver?.listIdsAsync, "function");
  // the synchronous indexer gets no project ids (projects are indexed asynchronously), and is told so if it asks for one
  assert.deepEqual(resolver.listIds(null, { tenantId: 1 }), []);
  assert.throws(() => resolver.resolve(null, 1, { tenantId: 1 }), /asynchronously/);
});

test("the application starts the plan watcher with the projects module on", async () => {
  const db = openTestDatabase();
  try {
    migrate(db);
    createApp(db);
    assert.ok(db.__watcher, "the plan watcher listens for the changes that can break the plan");
  } finally {
    await db.close();
  }
});

test("the job worker indexes projects: the queue drain, the reindex job and the periodic sweep", async () => {
  const db = openTestDatabase();
  try {
    migrate(db);
    seedDatabase(db);
    // no application boot here: the worker does not start one, and its own project search set-up would race this one
    await ensureProjectsSearchAsync(db);
    registerSearchHandlers();
    const tenant = Number((await queryOneAsync(db, "SELECT tenant_id FROM search_object_types WHERE code = 'project' ORDER BY tenant_id LIMIT 1")).tenant_id);
    const context = (input) => ({ db, input, tenant_id: tenant, step() {}, checkCancelled() {}, reportProgress() {} });
    const indexed = async (id) => Boolean(await queryOneAsync(db, "SELECT 1 AS x FROM search_index WHERE tenant_id = ? AND object_type = 'project' AND object_id = ?", [tenant, String(id)]));
    const add = async (seq) => (await queryOneAsync(db, "INSERT INTO projects (tenant_id, seq, number, name, customer, contract_ref) VALUES (?, ?, ?, 'Job-indexed pumps', 'Lakeside', 'LK-JOB-1') RETURNING id", [tenant, seq, `PRJ-90000${seq}`])).id;

    const first = await add(1);
    await enqueueIndexChangeAsync(db, { tenantId: tenant, objectType: "project", objectId: first, operation: "upsert", reason: "test" });
    const drained = await invokeHandler("SEARCH_INDEX", context({ tenant_id: tenant }));
    assert.equal(drained.result.failed, 0, JSON.stringify(drained.result));
    assert.ok(await indexed(first), "the queue drain job indexes the project");

    await runAsync(db, "DELETE FROM search_index WHERE tenant_id = ? AND object_type = 'project'", [tenant]);
    await invokeHandler("SEARCH_REINDEX", context({ tenant_id: tenant, object_type: "project" }));
    assert.ok(await indexed(first), "the reindex job puts it back");

    const second = await add(2);
    await enqueueIndexChangeAsync(db, { tenantId: tenant, objectType: "project", objectId: second, operation: "upsert", reason: "test" });
    const sweep = await runSearchMaintenance(db);
    assert.equal(sweep.drained.failed, 0, JSON.stringify(sweep.drained));
    assert.ok(await indexed(second), "the periodic sweep indexes it too");
  } finally {
    await db.close();
  }
});

test("setting up project search twice at once (two servers starting together) does not fail", async () => {
  const db = openTestDatabase();
  try {
    migrate(db);
    seedDatabase(db);
    const results = await Promise.allSettled([ensureProjectsSearchAsync(db), ensureProjectsSearchAsync(db), ensureProjectsSearchAsync(db)]);
    assert.deepEqual(results.filter((r) => r.status === "rejected").map((r) => String(r.reason?.message ?? r.reason)), []);
    const rows = await queryOneAsync(db, "SELECT count(*) AS n, count(DISTINCT tenant_id) AS tenants FROM search_object_types WHERE code = 'project'");
    assert.equal(Number(rows.n), Number(rows.tenants), "one project search type per customer");
  } finally {
    await db.close();
  }
});
