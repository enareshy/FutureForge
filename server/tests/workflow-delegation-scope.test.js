// Read scope for GET /api/workflow-delegations, tested without a database.
//
// delegationScope() is the single place that decides which delegations a caller may list; both the sync and
// async list functions use it. These tests exercise that decision and check, from the source, that neither list
// path has kept its own unscoped branch. They do NOT execute the SQL or the HTTP route: that is covered by
// workflow-delegation-authz.test.js, which needs PostgreSQL.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { delegationScope } from "../services/workflow/tasks.js";

const ME = { id: 7 };

// Evaluates a scope against delegation records the way the SQL clause is written, so the intent of each
// fragment is checked against concrete relationships (the fragments themselves are asserted separately below).
function visible(scope, delegations) {
  const [a, b] = scope.params;
  return delegations.filter((d) => {
    if (scope.clause === "1 = 0") return false;
    if (scope.clause === "d.from_user_id = ?") return d.from_user_id === a;
    if (scope.clause === "d.to_user_id = ?") return d.to_user_id === a;
    if (scope.clause === "(d.from_user_id = ? OR d.to_user_id = ?)") return d.from_user_id === a || d.to_user_id === b;
    throw new Error(`unexpected clause: ${scope.clause}`);
  });
}

const ALL = [
  { id: 1, from_user_id: 7, to_user_id: 8 }, // mine, created
  { id: 2, from_user_id: 9, to_user_id: 7 }, // mine, assigned to me
  { id: 3, from_user_id: 8, to_user_id: 9 }, // unrelated
  { id: 4, from_user_id: 9, to_user_id: 8 }, // unrelated
];

describe("delegationScope", () => {
  test("no direction: the caller's own delegations on both sides - never the whole tenant", () => {
    assert.deepEqual(visible(delegationScope({}, ME), ALL).map((d) => d.id), [1, 2]);
    assert.deepEqual(delegationScope(undefined, ME), { clause: "(d.from_user_id = ? OR d.to_user_id = ?)", params: [7, 7] });
  });

  test("direction=from keeps only those they created; direction=to only those assigned to them", () => {
    assert.deepEqual(visible(delegationScope({ direction: "from" }, ME), ALL).map((d) => d.id), [1]);
    assert.deepEqual(visible(delegationScope({ direction: "to" }, ME), ALL).map((d) => d.id), [2]);
  });

  test("any other direction value cannot broaden: it is treated as 'both sides of mine'", () => {
    for (const direction of ["all", "both", "any", "*", "tenant", "FROM", "To", "", null, 0, ["from", "all"], { x: 1 }, "from,to"]) {
      const ids = visible(delegationScope({ direction }, ME), ALL).map((d) => d.id);
      assert.deepEqual(ids, [1, 2], `direction=${JSON.stringify(direction)}`);
    }
  });

  test("a result is never larger than the unfiltered, scoped set", () => {
    const base = visible(delegationScope({}, ME), ALL).map((d) => d.id);
    for (const direction of ["from", "to", "all", "x"]) {
      for (const id of visible(delegationScope({ direction }, ME), ALL).map((d) => d.id)) assert.ok(base.includes(id));
    }
  });

  test("the user comes only from the actor: ids in the query are ignored", () => {
    const scope = delegationScope({ direction: "from", from_user_id: 9, to_user_id: 9, user_id: 9, actor_id: 9, actor: { id: 9 } }, ME);
    assert.deepEqual(scope.params, [7]);
    assert.deepEqual(visible(scope, ALL).map((d) => d.id), [1]);
  });

  test("fails closed without an authenticated actor", () => {
    for (const actor of [null, undefined, {}, { id: null }, { id: undefined }]) {
      const scope = delegationScope({ direction: "to" }, actor);
      assert.equal(scope.clause, "1 = 0");
      assert.deepEqual(visible(scope, ALL), []);
    }
  });

  test("the actor id is bound as a number parameter, not interpolated into the SQL", () => {
    const scope = delegationScope({ direction: "from" }, { id: "7); DROP TABLE workflow_delegations;--" });
    assert.equal(scope.clause.includes("DROP"), false);
    assert.ok(Number.isNaN(scope.params[0]));
  });
});

describe("both list paths use the scope (static check of the source)", () => {
  const source = readFileSync(new URL("../services/workflow/tasks.js", import.meta.url), "utf8").split("\r\n").join("\n");
  const sections = [
    ["listDelegations", /export function listDelegations\([\s\S]*?\n}\n/],
    ["listDelegationsAsync", /export async function listDelegationsAsync\([\s\S]*?\n}\n/],
  ];

  for (const [name, pattern] of sections) {
    test(`${name} applies delegationScope and keeps the tenant filter`, () => {
      const body = source.match(pattern)?.[0];
      assert.ok(body, `${name} found`);
      assert.match(body, /delegationScope\(query, actor\)/);
      assert.match(body, /d\.tenant_id = \?/);
    });

    test(`${name} has no leftover branch that skips the actor scope`, () => {
      const body = source.match(pattern)[0];
      assert.equal(/query\.direction/.test(body), false, "direction is only interpreted inside delegationScope");
    });
  }
});
