// The test harness may only create, drop or truncate databases named helix_test_* (INC-18B.3C.1).
//
// No database is involved: the guarded operations take a client / pool, and these tests hand them a scripted one
// that records every statement. The point of most tests is the empty log: validation happens BEFORE any SQL.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  SERVER_IDENTITY_SQL,
  SERVER_IDENTITY_VALUE,
  TEST_DB_PREFIX,
  UnsafeDatabaseTarget,
  assertTestBaseName,
  assertTestDatabase,
  assertTestServer,
  createDatabaseIfMissing,
  dropAndCloneDatabase,
  isTestDatabaseName,
  truncateTestDatabase,
} from "../db-guard.js";
import { testDatabaseName } from "../db-config.js";
import { openTestDatabase } from "../db.js";

function client(script = {}) {
  const log = [];
  return {
    log,
    async query(sql, params = []) {
      log.push(sql);
      if (sql === SERVER_IDENTITY_SQL) {
        if (script.markerFails) throw new Error("permission denied for schema futureforge_guard");
        const rows = "identityRows" in script ? script.identityRows : [{ environment_name: SERVER_IDENTITY_VALUE }];
        return { rows, rowCount: rows.length };
      }
      if (script.fail?.test(sql)) throw Object.assign(new Error("boom"), { code: "42501" });
      if (/current_database/.test(sql)) return { rows: [{ name: script.connected ?? "helix_test_a" }], rowCount: 1 };
      if (/FROM pg_database/.test(sql)) return { rows: script.exists ? [{ "?column?": 1 }] : [], rowCount: script.exists ? 1 : 0 };
      if (/FROM pg_tables/.test(sql)) return { rows: (script.tables ?? ["users", "schema_migrations"]).map((tablename) => ({ tablename })), rowCount: 2 };
      return { rows: [], rowCount: 0 };
    },
  };
}
const rejects = (promise) => assert.rejects(promise, (e) => e instanceof UnsafeDatabaseTarget);
const MARKER_SQL = SERVER_IDENTITY_SQL;
const BAD = ["", "mes", "postgres", "template0", "template1", "helix", "helix_test", "helix_test_", "HELIX_TEST_X", "helix_testx", " helix_test_a", "helix_test_a b", 'helix_test_a"; DROP DATABASE x; --', "helix_test_a-b", "helix_test_é", "mes_helix_test_a", "x".repeat(70), null, undefined, 5, {}];

describe("names", () => {
  test("valid base names", () => {
    for (const ok of ["helix_test_shared", "helix_test_wf", "helix_test_A1_b2", `${TEST_DB_PREFIX}${"a".repeat(21)}`]) {
      assert.equal(assertTestBaseName(ok), ok);
      assert.equal(isTestDatabaseName(ok), true);
    }
  });

  test("invalid base names are rejected, whatever they look like", () => {
    for (const bad of BAD) {
      assert.throws(() => assertTestBaseName(bad), UnsafeDatabaseTarget, JSON.stringify(bad));
      assert.equal(isTestDatabaseName(bad), false, JSON.stringify(bad));
    }
  });

  test("a base longer than the harness's 32 character shortening is rejected rather than silently cut", () => {
    assert.throws(() => assertTestBaseName(`helix_test_${"a".repeat(30)}`), UnsafeDatabaseTarget);
  });

  test("the derived names (templates and clones) are inside the namespace for a valid base", () => {
    const base = "helix_test_shared";
    for (const derived of [`${base}__schema_postgres_010`, `${base}__seed_postgres_010`, ...Array.from({ length: 12 }, (_, i) => `${base}_c${i}`)]) {
      assert.equal(isTestDatabaseName(derived), true, derived);
    }
  });

  test("a derived name that falls outside the namespace is refused", () => {
    for (const derived of ["mes_c0", "postgres", "helix__schema_postgres_010", "helix_c1", "template1"]) {
      assert.throws(() => assertTestDatabase(derived, { role: "test clone" }), UnsafeDatabaseTarget, derived);
    }
  });

  test("the maintenance database is never a target, even if it were named like a test database", () => {
    assert.throws(() => assertTestDatabase("helix_test_maint", { maintenanceDatabase: "helix_test_maint" }), UnsafeDatabaseTarget);
  });
});

describe("HELIX_TEST_DB", () => {
  const withEnv = (value, fn) => {
    const before = process.env.HELIX_TEST_DB;
    if (value === undefined) delete process.env.HELIX_TEST_DB;
    else process.env.HELIX_TEST_DB = value;
    try {
      return fn();
    } finally {
      if (before === undefined) delete process.env.HELIX_TEST_DB;
      else process.env.HELIX_TEST_DB = before;
    }
  };

  test("unset uses the default test name; a valid value is used as given", () => {
    assert.equal(withEnv(undefined, testDatabaseName), "helix_test_shared");
    assert.equal(withEnv("helix_test_wf", testDatabaseName), "helix_test_wf");
  });

  test("a set-but-bad value (including empty) is rejected, never replaced by the default", () => {
    for (const bad of ["", "mes", "postgres", "template1", "helix", "helix_prod", "helix_test"]) {
      assert.throws(() => withEnv(bad, testDatabaseName), UnsafeDatabaseTarget, JSON.stringify(bad));
    }
  });

  test("openTestDatabase refuses a bad name before it opens anything", () => {
    for (const bad of ["mes", "", "helix"]) {
      assert.throws(() => withEnv(bad, openTestDatabase), UnsafeDatabaseTarget, JSON.stringify(bad));
    }
  });
});

describe("drop and create", () => {
  test("a valid clone is dropped (forced) and re-created from its template", async () => {
    const c = client();
    await dropAndCloneDatabase(c, { database: "helix_test_wf_c0", template: "helix_test_wf__schema_postgres_010", maintenanceDatabase: "postgres" });
    assert.deepEqual(c.log, [
      MARKER_SQL,
      'DROP DATABASE IF EXISTS "helix_test_wf_c0" WITH (FORCE)',
      'CREATE DATABASE "helix_test_wf_c0" TEMPLATE "helix_test_wf__schema_postgres_010"',
    ]);
  });

  test("every database outside the namespace is refused with no SQL at all", async () => {
    for (const bad of BAD.filter((v) => typeof v === "string" || v == null)) {
      const c = client();
      await rejects(dropAndCloneDatabase(c, { database: bad, template: "helix_test_a__schema_x", maintenanceDatabase: "postgres" }));
      await rejects(dropAndCloneDatabase(c, { database: "helix_test_a_c0", template: bad, maintenanceDatabase: "postgres" }));
      assert.deepEqual(c.log, [], `no SQL for ${JSON.stringify(bad)}`);
    }
  });

  test("the maintenance database and a self-referential template are refused", async () => {
    const c = client();
    await rejects(dropAndCloneDatabase(c, { database: "postgres", template: "helix_test_a", maintenanceDatabase: "postgres" }));
    await rejects(dropAndCloneDatabase(c, { database: "helix_test_a", template: "helix_test_a", maintenanceDatabase: "postgres" }));
    await rejects(dropAndCloneDatabase(c, { database: "helix_test_m", template: "helix_test_a", maintenanceDatabase: "helix_test_m" }));
    assert.deepEqual(c.log, []);
  });

  test("an injection-shaped name never reaches SQL", async () => {
    const c = client();
    await rejects(dropAndCloneDatabase(c, { database: 'helix_test_a"; DROP DATABASE mes; --', template: "helix_test_b" }));
    assert.deepEqual(c.log, []);
  });

  test("the existing retry on a transient drop failure still works", async () => {
    let drops = 0;
    const c = { log: [], async query(sql) { c.log.push(sql); if (sql === SERVER_IDENTITY_SQL) return { rows: [{ environment_name: SERVER_IDENTITY_VALUE }] }; if (/^DROP/.test(sql) && ++drops < 3) throw new Error("42501"); return { rows: [], rowCount: 0 }; } };
    await dropAndCloneDatabase(c, { database: "helix_test_a_c1", template: "helix_test_a__schema_x", wait: async () => {} });
    assert.equal(drops, 3);
    assert.match(c.log.at(-1), /^CREATE DATABASE/);
  });

  test("a drop that keeps failing surfaces the error and never creates", async () => {
    const c = client({ fail: /^DROP/ });
    await assert.rejects(dropAndCloneDatabase(c, { database: "helix_test_a_c1", template: "helix_test_a__schema_x", wait: async () => {} }), /boom/);
    assert.equal(c.log.some((s) => /^CREATE/.test(s)), false);
  });

  test("create-if-missing: validates first, creates only when absent", async () => {
    const missing = client();
    assert.equal(await createDatabaseIfMissing(missing, { database: "helix_test_a__seed_x", cloneFrom: "helix_test_a__schema_x" }), true);
    assert.match(missing.log.at(-1), /^CREATE DATABASE "helix_test_a__seed_x" TEMPLATE "helix_test_a__schema_x"$/);
    const present = client({ exists: true });
    assert.equal(await createDatabaseIfMissing(present, { database: "helix_test_a" }), false);
    assert.equal(present.log.some((s) => /^CREATE/.test(s)), false);
    for (const [database, cloneFrom] of [["mes", null], ["helix_test_a", "mes"], ["postgres", undefined], ["helix_test_a", "template1"]]) {
      const c = client();
      await rejects(createDatabaseIfMissing(c, { database, cloneFrom }));
      assert.deepEqual(c.log, [], `no SQL for ${database}/${cloneFrom}`);
    }
  });
});

describe("truncate", () => {
  test("truncates every table except the migrations registry in a test database", async () => {
    const c = client({ connected: "helix_test_a", tables: ["users", "roles", "schema_migrations"] });
    assert.equal(await truncateTestDatabase(c, { configuredDatabase: "helix_test_a", migrationsTable: "schema_migrations", identityClient: c.identity ?? c }), 2);
    assert.equal(c.log.at(-1), 'TRUNCATE TABLE "users", "roles" RESTART IDENTITY CASCADE');
  });

  test("a configured name outside the namespace is refused before the server is even asked", async () => {
    for (const bad of ["helix", "mes", "postgres", "", undefined]) {
      const c = client();
      await rejects(truncateTestDatabase(c, { configuredDatabase: bad }));
      assert.deepEqual(c.log, []);
    }
  });

  test("the name the SERVER reports decides, not the configured one: a mismatch is refused", async () => {
    for (const connected of ["helix", "mes", "postgres", "helix_test_other"]) {
      const c = client({ connected });
      await rejects(truncateTestDatabase(c, { configuredDatabase: "helix_test_a" }));
      assert.equal(c.log.some((s) => /TRUNCATE/.test(s)), false, connected);
      assert.equal(c.log.some((s) => /pg_tables/.test(s)), false, "does not even list tables");
    }
  });

  test("an unexpected table name stops the truncate", async () => {
    const c = client({ connected: "helix_test_a", tables: ['bad"name'] });
    await rejects(truncateTestDatabase(c, { configuredDatabase: "helix_test_a" }));
    assert.equal(c.log.some((s) => /TRUNCATE/.test(s)), false);
  });
});

describe("server identity marker", () => {
  const destructive = /DROP DATABASE|CREATE DATABASE|TRUNCATE/;
  const ops = {
    drop: (c) => dropAndCloneDatabase(c, { database: "helix_test_a_c0", template: "helix_test_a__schema_x", wait: async () => {} }),
    create: (c) => createDatabaseIfMissing(c, { database: "helix_test_a__seed_x", cloneFrom: "helix_test_a__schema_x" }),
    truncate: (c) => truncateTestDatabase(c, { configuredDatabase: "helix_test_a", migrationsTable: "schema_migrations", identityClient: c.identity ?? c }),
  };

  test("the expected schema, table and value are fixed, fully qualified, and not session-settable", () => {
    assert.equal(SERVER_IDENTITY_VALUE, "futureforge_test");
    assert.equal(SERVER_IDENTITY_SQL, "SELECT environment_name FROM futureforge_guard.environment_identity");
    const src = readFileSync(new URL("../db-guard.js", import.meta.url), "utf8");
    assert.doesNotMatch(src, /process\.env/, "no environment variable can redefine it");
    assert.doesNotMatch(src, /current_setting/, "a session-settable parameter is not an identity");
  });

  test("exactly one valid identity row permits each operation, and it is the first statement", async () => {
    for (const [name, op] of Object.entries(ops)) {
      const c = client({ connected: "helix_test_a" });
      await op(c);
      assert.equal(c.log[0], MARKER_SQL, name);
      assert.ok(c.log.some((q) => destructive.test(q)), `${name} proceeded`);
    }
  });

  const BAD_IDENTITY = {
    "no rows": [],
    "undefined rows": undefined,
    "wrong value": [{ environment_name: "futureforge_prod" }],
    "case differs": [{ environment_name: "FUTUREFORGE_TEST" }],
    "padded": [{ environment_name: " futureforge_test" }],
    "null value": [{ environment_name: null }],
    "empty value": [{ environment_name: "" }],
    "non-string value": [{ environment_name: 1 }],
    "wrong column": [{ other: "futureforge_test" }],
    "two valid rows": [{ environment_name: "futureforge_test" }, { environment_name: "futureforge_test" }],
    "valid plus other row": [{ environment_name: "futureforge_test" }, { environment_name: "mes_dev" }],
  };

  test("a missing, wrong, malformed or multiple identity refuses; only that query runs", async () => {
    for (const [label, identityRows] of Object.entries(BAD_IDENTITY)) {
      for (const [name, op] of Object.entries(ops)) {
        const c = client({ identityRows, connected: "helix_test_a" });
        await rejects(op(c));
        assert.deepEqual(c.log, [MARKER_SQL], `${name}: ${label}`);
      }
    }
  });

  test("a failing identity query (missing schema or table, no permission, any error) refuses", async () => {
    for (const [name, op] of Object.entries(ops)) {
      const c = client({ markerFails: true });
      await rejects(op(c));
      assert.deepEqual(c.log, [MARKER_SQL], name);
    }
  });

  test("truncate refuses without a maintenance connection to ask, and asks the maintenance connection, not the data pool", async () => {
    const pool = client({ connected: "helix_test_a" });
    await rejects(truncateTestDatabase(pool, { configuredDatabase: "helix_test_a" }));
    assert.deepEqual(pool.log, []);
    const identity = client();
    await truncateTestDatabase(pool, { configuredDatabase: "helix_test_a", identityClient: identity });
    assert.deepEqual(identity.log, [MARKER_SQL]);
    assert.equal(pool.log.includes(MARKER_SQL), false);
    // A passing data pool does not help if the maintenance connection does not vouch for the server.
    const refused = client({ identityRows: [] });
    const data = client({ connected: "helix_test_a" });
    await rejects(truncateTestDatabase(data, { configuredDatabase: "helix_test_a", identityClient: refused }));
    assert.deepEqual(data.log, []);
  });

  test("the message is clear and reveals nothing about the server", async () => {
    const c = client({ identityRows: [{ environment_name: "secret-env-name" }] });
    await assert.rejects(assertTestServer(c), (e) => /not verified as a FutureForge test environment/.test(e.message) && !/secret-env-name/.test(e.message + JSON.stringify(e.details)));
    const failing = client({ markerFails: true });
    await assert.rejects(assertTestServer(failing), (e) => !/permission denied|futureforge_guard/.test(e.message + JSON.stringify(e.details)));
  });

  test("an invalid name is rejected before even the marker is queried", async () => {
    for (const op of [
      (c) => dropAndCloneDatabase(c, { database: "mes", template: "helix_test_a" }),
      (c) => createDatabaseIfMissing(c, { database: "postgres" }),
      (c) => truncateTestDatabase(c, { configuredDatabase: "helix" }),
    ]) {
      const c = client();
      await rejects(op(c));
      assert.deepEqual(c.log, []);
    }
  });
});

describe("the worker has no unguarded destructive SQL", () => {
  const worker = readFileSync(new URL("../db-worker.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  test("DROP / CREATE DATABASE and TRUNCATE exist only in the guard module", () => {
    assert.doesNotMatch(worker, /DROP DATABASE/);
    assert.doesNotMatch(worker, /CREATE DATABASE/);
    assert.doesNotMatch(worker, /TRUNCATE/);
    const guard = readFileSync(new URL("../db-guard.js", import.meta.url), "utf8");
    assert.match(guard, /DROP DATABASE IF EXISTS/);
  });

  test("the worker validates before closing the pool or opening a maintenance connection", () => {
    const refresh = worker.slice(worker.indexOf("async function refreshFromTemplate"));
    assert.ok(refresh.indexOf("assertTestDatabase(database") < refresh.indexOf("await pool.end()"));
    assert.ok(refresh.indexOf("assertTestDatabase(database") < refresh.indexOf("maintenanceClient()"));
    // The server marker is verified before the open transaction is touched and before the pool is closed.
    assert.ok(refresh.indexOf("assertTestServer(admin)") > 0);
    assert.ok(refresh.indexOf("assertTestServer(admin)") < refresh.indexOf("tx.query("));
    assert.ok(refresh.indexOf("assertTestServer(admin)") < refresh.indexOf("await pool.end()"));
    const ensure = worker.slice(worker.indexOf("async function ensureDatabase"));
    assert.ok(ensure.indexOf("assertTestDatabase(config.database") < ensure.indexOf("maintenanceClient()"));
  });

  test("db.js validates the base, every derived template and each clone name", () => {
    const src = readFileSync(new URL("../db.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");
    assert.match(src, /assertTestBaseName\(base\)/);
    assert.match(src, /assertTestDatabase\(names\.schema/);
    assert.match(src, /assertTestDatabase\(names\.seed/);
    assert.match(src, /assertTestDatabase\(`\$\{safe\}_c\$\{slot\}`/);
    assert.match(src, /function templateProbe\(name\) \{\n  assertTestDatabase\(name/);
  });
});
