process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { migrate, openTestDatabase } from "../db.js";
import { poolFor, queryOneAsync } from "../db-async.js";
import { runWithRequestContext, setRequestValue } from "../request-context.js";

// Behind a transaction-mode pooler the tenant must not live in the session. With PG_POOLER=transaction the tenant wall travels
// inside each statement's own transaction, so a pooled connection never keeps one customer's tenant for the next client.
describe("tenant wall behind a transaction pooler", () => {
  let db;
  const saved = {};

  before(() => {
    for (const name of ["DB_TENANT_RLS", "PG_POOLER", "PG_POOL_MAX"]) saved[name] = process.env[name];
    process.env.DB_TENANT_RLS = "on";
    process.env.PG_POOLER = "transaction";
    process.env.PG_POOL_MAX = "1"; // one connection, so the next query is certain to reuse it
    db = openTestDatabase();
    migrate(db);
  });

  after(async () => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await db?.__asyncPool?.end().catch(() => {});
    db?.close();
  });

  const inTenant = (tenantId, fn) =>
    new Promise((resolve, reject) =>
      runWithRequestContext(() => {
        setRequestValue("tenant_wall", tenantId);
        Promise.resolve().then(fn).then(resolve, reject);
      })
    );

  test("the statement sees its tenant and the connection is clean afterwards", async () => {
    const seen = await inTenant(7, () => queryOneAsync(db, "SELECT current_setting('app.tenant_id', true) AS t"));
    assert.equal(seen.t, "7");

    // The same single connection, asked directly, around the application layer: nothing was left behind.
    const raw = await poolFor(db).query("SELECT current_setting('app.tenant_id', true) AS t");
    assert.ok(raw.rows[0].t === "" || raw.rows[0].t === null, `session kept the tenant: '${raw.rows[0].t}'`);
  });

  test("another tenant right after gets its own, never the previous one", async () => {
    assert.equal((await inTenant(11, () => queryOneAsync(db, "SELECT current_setting('app.tenant_id', true) AS t"))).t, "11");
    assert.equal((await inTenant(12, () => queryOneAsync(db, "SELECT current_setting('app.tenant_id', true) AS t"))).t, "12");
  });

  test("a failing statement rolls back and releases the connection", async () => {
    await assert.rejects(() => inTenant(7, () => queryOneAsync(db, "SELECT * FROM table_that_does_not_exist")));
    const after = await inTenant(7, () => queryOneAsync(db, "SELECT 1 AS ok"));
    assert.equal(after.ok, 1);
  });
});
