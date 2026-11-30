import test from "node:test";
import assert from "node:assert/strict";
import { reconcileAiSyncTenants } from "../services/ai-sync/reconcile.js";

const ENABLED = { enabled: true, url: "http://ai.test/events", secret: "s", timeoutMs: 1000 };
const IN_SYNC = { counts: {}, inbox: {}, pending: 0, skipped_reasons: [], failed_reasons: [] };

function harness({ tenants = [1], created = {}, unexplained = {}, backfillResult = {} } = {}) {
  const calls = { ensure: [], backfill: [], drift: [] };
  const deps = {
    config: ENABLED,
    tenants: () => tenants,
    ensure: (_db, { tenantId }) => {
      calls.ensure.push(tenantId);
      return { created: created[tenantId] ? ["code"] : [], existing: [], skipped: [] };
    },
    backfill: async (_db, tenantId) => {
      calls.backfill.push(tenantId);
      return { sent: 3, duplicates: 0, failed: 0, aborted: false, errors: [], ...(backfillResult[tenantId] || {}) };
    },
    counts: (_db, tenantId) => ({ items: unexplained[tenantId] || 0 }),
    fetchDrift: async (_config, tenantId) => {
      calls.drift.push(tenantId);
      return { ...IN_SYNC, counts: { items: 0 } };
    },
  };
  return { deps, calls };
}

test("does nothing at all while sync is disabled", async () => {
  const { deps, calls } = harness();
  const result = await reconcileAiSyncTenants(null, undefined, { ...deps, config: { ...ENABLED, enabled: false } });
  assert.equal(result.enabled, false);
  assert.deepEqual(calls, { ensure: [], backfill: [], drift: [] });
});

test("a tenant created after sync was switched on is subscribed and backfilled without anyone running a command", async () => {
  const { deps, calls } = harness({ tenants: [1, 2], created: { 2: true } });
  const state = { checked: new Set([1]), retry: new Set() };
  const result = await reconcileAiSyncTenants(null, state, deps);
  assert.deepEqual(result.subscribed, [2]);
  assert.deepEqual(calls.backfill, [2]);
  assert.deepEqual(calls.ensure, [1, 2]);
  assert.equal(calls.drift.length, 0, "tenant 1 was already checked, tenant 2 was just backfilled");
});

test("an established tenant that is in step is left alone after the first check", async () => {
  const { deps, calls } = harness();
  const state = { checked: new Set(), retry: new Set() };
  await reconcileAiSyncTenants(null, state, deps);
  await reconcileAiSyncTenants(null, state, deps);
  assert.equal(calls.drift.length, 1, "the drift check runs once per tenant per process");
  assert.deepEqual(calls.backfill, []);
});

test("the first look after a restart repairs records the AI platform never received", async () => {
  const { deps, calls } = harness({ unexplained: { 1: 4 } });
  const result = await reconcileAiSyncTenants(null, undefined, deps);
  assert.deepEqual(result.repaired, [1]);
  assert.deepEqual(calls.backfill, [1]);
});

test("a failed backfill is retried on the next pass even though the subscriptions now exist", async () => {
  const { deps, calls } = harness({ created: { 1: true }, backfillResult: { 1: { failed: 2, errors: ["timeout"] } } });
  const state = { checked: new Set(), retry: new Set() };
  const first = await reconcileAiSyncTenants(null, state, deps);
  assert.equal(first.failed.length, 1);
  assert.match(first.failed[0].reason, /incomplete: timeout/);
  assert.ok(state.retry.has(1));

  deps.ensure = () => ({ created: [], existing: ["code"], skipped: [] });
  deps.backfill = async (_db, tenantId) => (calls.backfill.push(tenantId), { sent: 5, duplicates: 0, failed: 0, aborted: false, errors: [] });
  const second = await reconcileAiSyncTenants(null, state, deps);
  assert.deepEqual(second.backfilled, [1]);
  assert.ok(!state.retry.has(1));
  assert.equal(calls.backfill.filter((id) => id === 1).length, 2);
});

test("one failing tenant never stops the others", async () => {
  const { deps, calls } = harness({ tenants: [1, 2, 3], created: { 2: true, 3: true } });
  const real = deps.ensure;
  deps.ensure = (db, args) => {
    if (args.tenantId === 2) throw new Error("boom");
    return real(db, args);
  };
  const state = { checked: new Set([1]), retry: new Set() };
  const result = await reconcileAiSyncTenants(null, state, deps);
  assert.deepEqual(result.failed.map((f) => f.tenantId), [2]);
  assert.deepEqual(calls.backfill, [3]);
});

test("an unreachable AI platform during the first check is retried next pass, not recorded as checked", async () => {
  const { deps } = harness();
  deps.fetchDrift = async () => {
    throw new Error("connect ECONNREFUSED");
  };
  const state = { checked: new Set(), retry: new Set() };
  const result = await reconcileAiSyncTenants(null, state, deps);
  assert.equal(result.failed.length, 1);
  assert.ok(!state.checked.has(1));
});
