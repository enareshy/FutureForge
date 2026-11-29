// The ownership rule for ending a delegation, tested without a database. The HTTP behaviour (status codes,
// tenant isolation, audit rows) is covered by workflow-delegation-authz.test.js, which needs PostgreSQL.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { isDelegationOwner } from "../services/workflow/tasks.js";

describe("isDelegationOwner", () => {
  const row = { id: 1, from_user_id: 7, to_user_id: 9, tenant_id: 1 };

  test("the creator is the owner", () => {
    assert.equal(isDelegationOwner(row, { id: 7 }), true);
  });

  test("works across id types (string vs number)", () => {
    assert.equal(isDelegationOwner({ ...row, from_user_id: "7" }, { id: 7 }), true);
    assert.equal(isDelegationOwner(row, { id: "7" }), true);
  });

  test("anyone else is not, including the delegate and an administrator", () => {
    assert.equal(isDelegationOwner(row, { id: 9 }), false);
    assert.equal(isDelegationOwner(row, { id: 1, roles: ["platform.admin"] }), false);
  });

  test("fails closed: no actor, no row, or no recorded creator", () => {
    assert.equal(isDelegationOwner(row, null), false);
    assert.equal(isDelegationOwner(row, undefined), false);
    assert.equal(isDelegationOwner(null, { id: 7 }), false);
    assert.equal(isDelegationOwner({ ...row, from_user_id: null }, { id: 7 }), false);
    assert.equal(isDelegationOwner({ ...row, from_user_id: undefined }, { id: 0 }), false);
  });

  test("a caller-supplied id on the actor object is the only thing compared (a row field cannot be spoofed by it)", () => {
    assert.equal(isDelegationOwner(row, { id: 3, from_user_id: 7 }), false);
  });
});
