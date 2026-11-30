process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { migrate, openTestDatabase, queryAll, run } from "../db.js";
import { seedDatabase } from "../seed.js";
import { ensureDataGovernanceFoundation } from "../services/data-governance/foundation.js";

// The startup seed runs on every start. With more than one tenant it used to collide on the globally unique
// subscription code and stop the server from starting.
describe("startup seed with several tenants", () => {
  let db;
  before(() => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
  });
  after(() => db?.close());

  test("a second and third tenant do not break the seed, and the seed can run again", () => {
    for (const code of ["seed-tenant-b", "seed-tenant-c"]) {
      run(db, "INSERT INTO organizations (code, name, kind, status) VALUES (?, ?, 'tenant', 'active')", [code, code]);
      run(db, "UPDATE organizations SET tenant_id = id WHERE code = ?", [code]);
    }
    // This is the step every startup runs for every tenant. It threw "duplicate key ... event_subscriptions_code_key"
    // as soon as a second tenant existed. (Not seedDatabase: in tests that swaps in a fresh seeded copy.)
    ensureDataGovernanceFoundation(db);
    ensureDataGovernanceFoundation(db); // and it is repeatable
    const rows = queryAll(db, "SELECT code, tenant_id FROM event_subscriptions WHERE code LIKE 'dataquality.eval.%'");
    const byTenant = new Map();
    for (const row of rows) byTenant.set(row.tenant_id, (byTenant.get(row.tenant_id) || 0) + 1);
    assert.ok(byTenant.size >= 3, "every tenant has its own evaluation subscriptions");
    assert.equal(new Set(rows.map((r) => r.code)).size, rows.length, "codes are unique");
    const counts = [...byTenant.values()];
    assert.ok(counts.every((n) => n === counts[0]), "each tenant gets the same set");
  });
});
