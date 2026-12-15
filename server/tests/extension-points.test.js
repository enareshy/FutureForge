// Data model phase 1, step 7d: the six extension points in the create, save and status paths (docs/PRODUCT_CORE.md).
//   - before-hooks run in the write's transaction, see the state before the change, and can refuse (everything rolls back);
//   - after-hooks fire from the outbox, once per event, in order; a failing after-hook is counted, not fatal;
//   - a module hook runs only for customers with the module switched on.
// REQUIRES the dedicated PostgreSQL test instance (openTestDatabase refuses anything else).
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { migrate, openTestDatabase, queryOne, run } from "../db.js";
import { queryAllAsync, queryOneAsync } from "../db-async.js";
import * as registry from "../services/registry/index.ts";
import * as records from "../services/records/index.ts";
import { registerHook, clearHooks, dispatchAfterHooks, registeredHooks } from "../services/records/hooks.ts";

function newTenant(db, code) {
  run(db, "INSERT INTO organizations (code, name, kind, status) VALUES (?, ?, 'tenant', 'active')", [code, code]);
  return queryOne(db, "SELECT id FROM organizations WHERE code = ?", [code]).id;
}

describe("extension points", () => {
  let db;
  let a;
  let b;
  before(async () => {
    db = openTestDatabase();
    migrate(db);
    a = newTenant(db, "ext-a");
    b = newTenant(db, "ext-b");
    await registry.setLicence(db, a, "mod-pdm", true);
  });
  after(async () => {
    await db.close();
  });
  afterEach(() => clearHooks());

  const log = () => {
    const calls = [];
    for (const point of registry.EXTENSION_POINTS) registerHook(point, `t-${point}`, (ctx) => void calls.push({ point, record: ctx.record_id, after: ctx.after, before: ctx.before }));
    return calls;
  };

  test("the six points are defined in core, with the three before-points able to refuse", async () => {
    const pts = await registry.extensionPoints(db);
    assert.deepEqual(pts.map((p) => p.key).sort(), [...registry.EXTENSION_POINTS].sort());
    assert.deepEqual(pts.filter((p) => p.can_refuse).map((p) => p.key).sort(), ["before_create", "before_save", "before_status_change"]);
  });

  test("each point fires once at the right moment", async () => {
    const calls = log();
    const seen = [];
    registerHook("before_create", "probe-create", async (ctx) => {
      // inside the transaction, before the row exists
      seen.push(["create", ctx.record_id, Number((await queryOneAsync(ctx.db, "SELECT count(*) AS n FROM records WHERE tenant_id = $1", [a])).n)]);
    });
    registerHook("before_save", "probe-save", async (ctx) => {
      const row = await queryOneAsync(ctx.db, "SELECT name FROM records WHERE tenant_id = $1 AND id = $2", [a, ctx.record_id]);
      seen.push(["save", row.name, ctx.after.name]);
    });
    registerHook("before_status_change", "probe-status", (ctx) => void seen.push(["status", ctx.before.state, ctx.after.state]));

    const rec = await records.createRecord(db, a, { type_key: "part", name: "Bracket", ext: { unit: "each" } });
    assert.deepEqual(calls.map((c) => c.point), ["before_create"], "after-hooks wait for the outbox");
    assert.deepEqual(seen[0], ["create", null, 0]);

    await records.updateRecord(db, a, rec.id, { name: "Bracket 2" });
    await records.changeState(db, a, rec.id, "in_review");
    assert.deepEqual(calls.map((c) => c.point), ["before_create", "before_save", "before_status_change"]);
    assert.deepEqual(seen[1], ["save", "Bracket", "Bracket 2"]);
    assert.deepEqual(seen[2], ["status", "in_work", "in_review"]);

    const first = await dispatchAfterHooks(db, a);
    assert.equal(first.events, 3);
    assert.deepEqual(calls.map((c) => c.point).slice(3), ["after_create", "after_save", "after_status_change"]);
    assert.equal(calls[5].after.state, "in_review");

    const again = await dispatchAfterHooks(db, a);
    assert.equal(again.events, 0, "the cursor moved: nothing fires twice");
    assert.equal(calls.length, 6);
  });

  test("a before-hook can refuse: nothing is written, no number is used, no event is left", async () => {
    registerHook("before_create", "no-scrap", (ctx) => (ctx.after.name.startsWith("SCRAP") ? { refuse: "scrap is not allowed" } : undefined));
    const ok = await records.createRecord(db, a, { type_key: "part", name: "Fine", ext: { unit: "each" } });
    const eventsBefore = (await queryOneAsync(db, "SELECT count(*) AS n FROM record_outbox WHERE tenant_id = $1", [a])).n;
    await assert.rejects(() => records.createRecord(db, a, { type_key: "part", name: "SCRAP one", ext: { unit: "each" } }), (e) => e.code === "REFUSED_BY_HOOK" && /no-scrap: scrap is not allowed/.test(e.message));
    assert.equal((await queryOneAsync(db, "SELECT count(*) AS n FROM record_outbox WHERE tenant_id = $1", [a])).n, eventsBefore);
    const next = await records.createRecord(db, a, { type_key: "part", name: "Next", ext: { unit: "each" } });
    assert.equal(Number(next.number.replace(/\D/g, "")), Number(ok.number.replace(/\D/g, "")) + 1, "the refused create did not use a number");

    registerHook("before_save", "freeze", () => ({ refuse: "frozen" }));
    await assert.rejects(() => records.updateRecord(db, a, ok.id, { name: "changed" }), (e) => e.code === "REFUSED_BY_HOOK");
    assert.equal((await records.getRecord(db, a, ok.id)).name, "Fine");
    registerHook("before_status_change", "stay", () => ({ refuse: "stay" }));
    await assert.rejects(() => records.changeState(db, a, ok.id, "in_review"), (e) => e.code === "REFUSED_BY_HOOK");
    assert.equal((await records.getRecord(db, a, ok.id)).state, "in_work");
  });

  test("a throwing before-hook refuses too, and an after-hook cannot refuse", async () => {
    registerHook("before_save", "boom", () => { throw new Error("boom"); });
    const rec = await records.createRecord(db, a, { type_key: "part", name: "Throw", ext: { unit: "each" } });
    await assert.rejects(() => records.updateRecord(db, a, rec.id, { name: "x" }), /boom/);
    clearHooks();
    registerHook("after_create", "bad-after", () => { throw new Error("after failed"); });
    registerHook("after_create", "good-after", () => {});
    const made = await records.createRecord(db, a, { type_key: "part", name: "Made", ext: { unit: "each" } });
    assert.ok(made.id, "the write stands");
    const res = await dispatchAfterHooks(db, a);
    assert.ok(res.failed >= 1 && res.fired >= 1);
    const cur = await queryOneAsync(db, "SELECT failed FROM record_hook_cursors WHERE tenant_id = $1", [a]);
    assert.ok(Number(cur.failed) >= 1);
  });

  test("writes by the old services fire the after-hooks through the outbox", async () => {
    const calls = log();
    await dispatchAfterHooks(db, a); // drain
    calls.length = 0;
    const row = await records.createRecord(db, a, { type_key: "part", name: "Via outbox", ext: { unit: "each" } });
    await dispatchAfterHooks(db, a);
    assert.deepEqual(calls.map((c) => c.point), ["before_create", "after_create"]);
    assert.equal(calls[1].record, row.id);
  });

  test("a module hook runs only for customers with the module on", async () => {
    const calls = [];
    registerHook("before_create", "pdm-only", (ctx) => void calls.push(ctx.tenant_id), { module: "mod-pdm" });
    await records.createRecord(db, a, { type_key: "part", name: "A part", ext: { unit: "each" } });
    await records.createRecord(db, b, { type_key: "part", name: "B part", ext: { unit: "each" } });
    assert.deepEqual(calls, [a]);
    assert.ok(registeredHooks().some((h) => h.module === "mod-pdm"));
  });

  test("the cursor of one customer does not move another's events", async () => {
    clearHooks();
    const calls = [];
    registerHook("after_create", "who", (ctx) => void calls.push(ctx.tenant_id));
    await records.createRecord(db, b, { type_key: "part", name: "B again", ext: { unit: "each" } });
    await dispatchAfterHooks(db, a);
    assert.ok(!calls.includes(b));
    await dispatchAfterHooks(db, b);
    assert.ok(calls.includes(b));
    const cursors = await queryAllAsync(db, "SELECT tenant_id FROM record_hook_cursors");
    assert.ok(cursors.length >= 2);
  });
});
