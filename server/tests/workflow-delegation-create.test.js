// Delegation creation rules, tested without a database.
//
// Two kinds of test here, both DB-free:
//   1. Pure tests of the rules in services/workflow/delegation-rules.js.
//   2. Tests that call the REAL createDelegation (sync) and createDelegationAsync functions against a scripted
//      stand-in for the database driver. The stand-in answers the one user lookup and records every statement
//      the service issues, so we can see exactly what was persisted and audited. This executes the production
//      service code, but it is NOT a database or HTTP integration test: SQL is not executed and nothing proves
//      the schema accepts the statements. The HTTP tests in workflow-delegation-authz.test.js cover that and
//      need PostgreSQL.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createDelegation, createDelegationAsync } from "../services/workflow/tasks.js";
import { isValidDelegationTimestamp, validateDelegationDates, prepareDelegation } from "../services/workflow/delegation-rules.js";

// ── scripted drivers ────────────────────────────────────────────────────────
const USERS = {
  2: { id: 2, username: "bob-same-tenant", status: "active", tenant_id: 1, organization_id: 10 },
  3: { id: 3, username: "carol-other-tenant", status: "active", tenant_id: 2, organization_id: 20 },
  4: { id: 4, username: "dave-inactive", status: "inactive", tenant_id: 1, organization_id: 10 },
  5: { id: 5, username: "erin-locked", status: "locked", tenant_id: 1, organization_id: 10 },
  1: { id: 1, username: "creator", status: "active", tenant_id: 1, organization_id: 10 },
};

function syncDb(log) {
  return {
    prepare(sql) {
      const text = sql.replace(/\s+/g, " ").trim();
      return {
        get: (...p) => {
          log.push({ sql: text, params: p });
          return /FROM users WHERE id = \?/.test(text) ? USERS[p[0]] : undefined;
        },
        all: (...p) => {
          log.push({ sql: text, params: p });
          return [];
        },
        run: (...p) => {
          log.push({ sql: text, params: p });
          return { changes: 1, lastInsertId: 99 };
        },
      };
    },
  };
}

function asyncDb(log) {
  return {
    __asyncPool: {
      async query(sql, params = []) {
        const text = sql.replace(/\s+/g, " ").trim();
        log.push({ sql: text, params });
        if (/FROM users WHERE id = \$1/.test(text)) return { rows: USERS[params[0]] ? [USERS[params[0]]] : [], rowCount: 1 };
        if (/^\s*INSERT/i.test(text)) return { rows: [{ id: 99 }], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      },
    },
  };
}

const PATHS = [
  ["sync", async (body, actor = { id: 1 }, tenant = 1) => {
    const log = [];
    let error = null;
    try {
      createDelegation(syncDb(log), body, actor, tenant, "127.0.0.1");
    } catch (e) {
      error = e;
    }
    return { log, error };
  }],
  ["async", async (body, actor = { id: 1 }, tenant = 1) => {
    const log = [];
    let error = null;
    try {
      await createDelegationAsync(asyncDb(log), body, actor, tenant, "127.0.0.1");
    } catch (e) {
      error = e;
    }
    return { log, error };
  }],
];

const inserts = (log, table) => log.filter((x) => new RegExp(`^INSERT INTO ${table}\\b`, "i").test(x.sql));
const delegationInserts = (log) => inserts(log, "workflow_delegations");
const auditInsertFor = (log, action) => inserts(log, "audit_logs").filter((x) => x.params.some((p) => p === action));

// ── pure rules ───────────────────────────────────────────────────────────────
describe("timestamp rules", () => {
  test("accepts only real UTC timestamps written YYYY-MM-DD HH:MM:SS", () => {
    for (const ok of ["2025-06-15 12:00:00", "2024-02-29 23:59:59", "2000-01-01 00:00:00"]) assert.equal(isValidDelegationTimestamp(ok), true, ok);
    for (const bad of [
      "2025-02-30 10:00:00", "2023-02-29 10:00:00", "2025-13-01 00:00:00", "2025-00-10 00:00:00", "2025-06-15 24:00:00",
      "2025-06-15 12:60:00", "2025-06-15 12:00:60", "2025-06-15", "2025-06-15T12:00:00", "2025-06-15T12:00:00Z",
      "2025-06-15 12:00", "25-06-15 12:00:00", "tomorrow", "", " 2025-06-15 12:00:00", 20250615, {}, [], true,
    ]) assert.equal(isValidDelegationTimestamp(bad), false, JSON.stringify(bad));
  });

  test("dates are stored exactly as supplied; absent start defaults to now, absent end means no end", () => {
    assert.deepEqual(validateDelegationDates({}, "2025-06-15 12:00:00"), { starts_at: "2025-06-15 12:00:00", ends_at: null });
    assert.deepEqual(validateDelegationDates({ starts_at: "", ends_at: null }, "2025-06-15 12:00:00"), { starts_at: "2025-06-15 12:00:00", ends_at: null });
    assert.deepEqual(
      validateDelegationDates({ starts_at: "2025-07-01 08:00:00", ends_at: "2025-07-31 17:30:00" }, "2025-06-15 12:00:00"),
      { starts_at: "2025-07-01 08:00:00", ends_at: "2025-07-31 17:30:00" }
    );
  });

  test("an end earlier than the start is rejected; an equal end is allowed", () => {
    assert.throws(() => validateDelegationDates({ starts_at: "2025-07-02 00:00:00", ends_at: "2025-07-01 23:59:59" }, "x"), (e) => e.status === 400 && e.details.field === "ends_at");
    assert.doesNotThrow(() => validateDelegationDates({ starts_at: "2025-07-01 00:00:00", ends_at: "2025-07-01 00:00:00" }, "x"));
  });

  test("with no start given, an end already in the past is earlier than the default start", () => {
    assert.throws(() => validateDelegationDates({ ends_at: "2000-01-01 00:00:00" }, "2025-06-15 12:00:00"), (e) => e.status === 400);
  });

  test("a malformed value names the field", () => {
    assert.throws(() => validateDelegationDates({ starts_at: "soon" }, "x"), (e) => e.status === 400 && e.details.field === "starts_at");
    assert.throws(() => validateDelegationDates({ ends_at: "2025-06-15" }, "x"), (e) => e.status === 400 && e.details.field === "ends_at");
  });

  test("the accepted format compares chronologically as text, as the active-window query does", () => {
    const a = "2025-06-15 09:00:00";
    const b = "2025-06-15 10:00:00";
    const c = "2025-12-01 00:00:00";
    assert.ok(a < b && b < c);
  });
});

describe("prepareDelegation (pure)", () => {
  const base = { actor: { id: 1 }, tenantId: 1, target: USERS[2], targetTenantId: 1, body: {}, now: "2025-06-15 12:00:00" };

  test("a valid same-tenant delegation is planned with the actor as creator", () => {
    const plan = prepareDelegation(base);
    assert.equal(plan.from_user_id, 1);
    assert.equal(plan.to_user_id, 2);
    assert.equal(plan.tenant_id, 1);
    assert.equal(plan.ends_at, null);
  });

  test("creator and tenant come from the session, never from the body", () => {
    const plan = prepareDelegation({ ...base, body: { from_user_id: 9, tenant_id: 99, tenantId: 99, creator: 9 } });
    assert.equal(plan.from_user_id, 1);
    assert.equal(plan.tenant_id, 1);
  });

  test("not found, inactive and other-tenant are indistinguishable to the caller", () => {
    const messages = [
      () => prepareDelegation({ ...base, target: null, targetTenantId: null }),
      () => prepareDelegation({ ...base, target: USERS[4] }),
      () => prepareDelegation({ ...base, target: USERS[3], targetTenantId: 2 }),
      () => prepareDelegation({ ...base, targetTenantId: null }),
    ].map((fn) => {
      try {
        fn();
      } catch (e) {
        return [e.status, e.message, e.denial, JSON.stringify(e.details ?? null)];
      }
      return null;
    });
    for (const m of messages) assert.deepEqual(m, [400, "Delegate user not found", "invalid_delegate", "null"]);
  });

  test("self-delegation is rejected from the resolved identity (string or number id)", () => {
    for (const actor of [{ id: 2 }, { id: "2" }]) {
      assert.throws(() => prepareDelegation({ ...base, actor }), (e) => e.status === 400 && e.denial === "self_delegation");
    }
  });

  test("no authenticated actor, or no tenant context, is refused", () => {
    for (const actor of [null, undefined, {}, { id: null }]) {
      assert.throws(() => prepareDelegation({ ...base, actor }), (e) => e.status === 403);
    }
    for (const tenantId of [null, undefined, 0, "abc", -1]) {
      assert.throws(() => prepareDelegation({ ...base, tenantId }), (e) => e.status === 403);
    }
  });
});

// ── the real service functions, sync and async, under a scripted driver ─────
for (const [name, create] of PATHS) {
  describe(`createDelegation (${name} path, scripted driver)`, () => {
    test("a valid same-tenant delegation is persisted once and audited once as a success", async () => {
      const { log, error } = await create({ to_user_id: 2, reason: "cover" });
      assert.equal(error, null);
      const rows = delegationInserts(log);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].params[0], 1, "creator is the authenticated user");
      assert.equal(rows[0].params[1], 2);
      assert.equal(auditInsertFor(log, "workflow.delegation.create").length, 1, "exactly one success audit event");
      assert.equal(auditInsertFor(log, "workflow.delegation.create.denied").length, 0);
    });

    test("a creator id (and tenant id) in the request body is ignored", async () => {
      const { log, error } = await create({ to_user_id: 2, from_user_id: 7, tenant_id: 99 });
      assert.equal(error, null);
      const row = delegationInserts(log)[0];
      assert.equal(row.params[0], 1);
      assert.equal(row.params[5], 1, "tenant is the request's tenant");
    });

    test("a delegate in another tenant is rejected, nothing is persisted, and the denial is audited without leaking", async () => {
      const { log, error } = await create({ to_user_id: 3 });
      assert.equal(error.status, 400);
      assert.equal(error.message, "Delegate user not found");
      assert.equal(delegationInserts(log).length, 0);
      assert.equal(auditInsertFor(log, "workflow.delegation.create").length, 0, "no success audit");
      const denied = auditInsertFor(log, "workflow.delegation.create.denied");
      assert.equal(denied.length, 1);
      const blob = JSON.stringify(denied[0].params);
      for (const leak of ["carol-other-tenant", "other-tenant"]) assert.equal(blob.includes(leak), false, leak);
      assert.ok(blob.includes("invalid_delegate"));
      assert.equal(JSON.stringify(error).includes("carol"), false);
    });

    test("cross-tenant, inactive, locked and nonexistent delegates give the identical response", async () => {
      const outcomes = [];
      for (const id of [3, 4, 5, 424242]) {
        const { error } = await create({ to_user_id: id });
        outcomes.push(`${error.status}|${error.message}|${JSON.stringify(error.details ?? null)}`);
      }
      assert.equal(new Set(outcomes).size, 1, outcomes.join(" / "));
    });

    test("self-delegation is rejected before anything is persisted, and audited as a denial", async () => {
      const { log, error } = await create({ to_user_id: 1 });
      assert.equal(error.status, 400);
      assert.match(error.message, /cannot delegate to yourself/);
      assert.equal(delegationInserts(log).length, 0);
      assert.equal(auditInsertFor(log, "workflow.delegation.create.denied").length, 1);
    });

    test("a missing delegate id is a plain 400 and is not audited as a security denial", async () => {
      const { log, error } = await create({});
      assert.equal(error.status, 400);
      assert.match(error.message, /to_user_id is required/);
      assert.equal(delegationInserts(log).length, 0);
      assert.equal(auditInsertFor(log, "workflow.delegation.create.denied").length, 0);
    });

    test("malformed, impossible and misordered dates are rejected and nothing is persisted", async () => {
      const cases = [
        { starts_at: "tomorrow" },
        { ends_at: "2025-06-15" },
        { ends_at: "2025-06-15T12:00:00Z" },
        { starts_at: "2025-02-30 10:00:00" },
        { starts_at: "2025-07-02 00:00:00", ends_at: "2025-07-01 00:00:00" },
        { ends_at: 12345 },
        { starts_at: {} },
      ];
      for (const dates of cases) {
        const { log, error } = await create({ to_user_id: 2, ...dates });
        assert.equal(error?.status, 400, JSON.stringify(dates));
        assert.equal(delegationInserts(log).length, 0, JSON.stringify(dates));
        assert.equal(auditInsertFor(log, "workflow.delegation.create").length, 0, JSON.stringify(dates));
        assert.equal(auditInsertFor(log, "workflow.delegation.create.denied").length, 1, JSON.stringify(dates));
      }
    });

    test("valid dates are stored exactly as supplied", async () => {
      const { log, error } = await create({ to_user_id: 2, starts_at: "2025-07-01 08:00:00", ends_at: "2025-07-31 17:30:00" });
      assert.equal(error, null);
      const row = delegationInserts(log)[0];
      assert.equal(row.params[2], "2025-07-01 08:00:00");
      assert.equal(row.params[3], "2025-07-31 17:30:00");
    });

    test("without dates, the start defaults to now and there is no end", async () => {
      const { log } = await create({ to_user_id: 2 });
      const row = delegationInserts(log)[0];
      assert.match(row.params[2], /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
      assert.equal(row.params[3], null);
    });

    test("no authenticated user: refused, nothing persisted", async () => {
      const { log, error } = await create({ to_user_id: 2 }, null);
      assert.equal(error.status, 403);
      assert.equal(delegationInserts(log).length, 0);
    });

    test("no tenant context: refused, nothing persisted", async () => {
      const { log, error } = await create({ to_user_id: 2 }, { id: 1 }, null);
      assert.equal(error.status, 403);
      assert.equal(delegationInserts(log).length, 0);
    });

    test("a delegate belonging to a different tenant than the request context is rejected", async () => {
      // Same user, but the delegation is being created in tenant 2: user 2 lives in tenant 1.
      const { log, error } = await create({ to_user_id: 2 }, { id: 1 }, 2);
      assert.equal(error.status, 400);
      assert.equal(delegationInserts(log).length, 0);
    });
  });
}

describe("sync and async paths enforce identical rules", () => {
  const scenarios = [
    ["valid", { to_user_id: 2 }],
    ["cross-tenant", { to_user_id: 3 }],
    ["inactive", { to_user_id: 4 }],
    ["locked", { to_user_id: 5 }],
    ["missing user", { to_user_id: 424242 }],
    ["self", { to_user_id: 1 }],
    ["no id", {}],
    ["bad start", { to_user_id: 2, starts_at: "nope" }],
    ["bad end", { to_user_id: 2, ends_at: "2025-06-15" }],
    ["end before start", { to_user_id: 2, starts_at: "2025-07-02 00:00:00", ends_at: "2025-07-01 00:00:00" }],
    ["equal dates", { to_user_id: 2, starts_at: "2025-07-01 00:00:00", ends_at: "2025-07-01 00:00:00" }],
  ];

  for (const [label, body] of scenarios) {
    test(`same outcome for: ${label}`, async () => {
      const [sync, asyncRes] = await Promise.all(PATHS.map(([, create]) => create(body)));
      const summarise = ({ log, error }) => ({
        status: error?.status ?? 200,
        message: error?.message ?? null,
        denial: error?.denial ?? null,
        details: error?.details ?? null,
        delegationInserts: delegationInserts(log).length,
        success: auditInsertFor(log, "workflow.delegation.create").length,
        denied: auditInsertFor(log, "workflow.delegation.create.denied").length,
      });
      assert.deepEqual(summarise(sync), summarise(asyncRes));
    });
  }
});

describe("structure: validation always precedes persistence in both paths (static check of the source)", () => {
  const source = readFileSync(new URL("../services/workflow/tasks.js", import.meta.url), "utf8").split("\r\n").join("\n");
  for (const [name, pattern] of [
    ["createDelegation", /export function createDelegation\([\s\S]*?\n}\n/],
    ["createDelegationAsync", /export async function createDelegationAsync\([\s\S]*?\n}\n/],
  ]) {
    test(`${name} validates through prepareDelegation before INSERT and no longer reads identity from the body`, () => {
      const body = source.match(pattern)?.[0];
      assert.ok(body);
      assert.ok(body.indexOf("prepareDelegation(") !== -1);
      assert.ok(body.indexOf("prepareDelegation(") < body.indexOf("INSERT INTO workflow_delegations"));
      assert.equal(/actor\?\.id \?\? null/.test(body), false, "creator comes from the validated plan");
      assert.equal(/body\.starts_at \?\?|body\.ends_at \?\?/.test(body), false, "dates come from the validated plan");
      assert.ok(body.includes("workflow.delegation.create\"") || body.includes('"workflow.delegation.create"'));
      assert.equal((body.match(/action: "workflow\.delegation\.create"/g) || []).length, 1, "one success audit statement");
    });
  }
});
