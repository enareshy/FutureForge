import test from "node:test";
import assert from "node:assert/strict";
import { buildOrgIndex, effectiveRoot, scopeFromMatches, scopeDecision, scopeIsEmpty, shareLevelFor, decideRecord } from "../services/access-control/scope.js";

//        1 (tenant)
//       / \
//      2   3        2 = Engineering, 3 = Manufacturing   (siblings)
//     / \   \
//    4   5   6      4 = Design, 5 = Test (under 2); 6 = Assembly (under 3)
const TREE = buildOrgIndex([
  { id: 1, parent_id: null },
  { id: 2, parent_id: 1 },
  { id: 3, parent_id: 1 },
  { id: 4, parent_id: 2 },
  { id: 5, parent_id: 2 },
  { id: 6, parent_id: 3 },
]);
const allow = (grantOrg, assignmentOrg = 0) => ({ effect: "allow", grantOrg, assignmentOrg });
const deny = (grantOrg, assignmentOrg = 0) => ({ effect: "deny", grantOrg, assignmentOrg });
const sees = (matches, org) => scopeDecision(scopeFromMatches(matches, TREE), org);

test("the organization index answers ancestors and subtrees", () => {
  assert.deepEqual(TREE.ancestorsAndSelf(4), [4, 2, 1]);
  assert.deepEqual([...TREE.subtree(2)].sort(), [2, 4, 5]);
  assert.deepEqual([...TREE.subtree(1)].sort(), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(TREE.ancestorsAndSelf(0), []);
});

test("a grant held everywhere covers every record, including ones with no owning organization", () => {
  const matches = [allow(0, 0)];
  for (const org of [1, 2, 4, 6]) assert.equal(sees(matches, org), "allow");
  assert.equal(sees(matches, 0), "allow");
  assert.equal(sees(matches, null), "allow");
});

test("a role assigned to a department reaches that department and everything below it, never its siblings or parents", () => {
  const matches = [allow(0, 2)]; // permission granted everywhere, role held in Engineering
  assert.equal(sees(matches, 2), "allow");
  assert.equal(sees(matches, 4), "allow", "a child department is below the assignment");
  assert.equal(sees(matches, 5), "allow");
  assert.equal(sees(matches, 3), "none", "a sibling department is not reached");
  assert.equal(sees(matches, 6), "none");
  assert.equal(sees(matches, 1), "none", "the parent is not reached");
  assert.equal(sees(matches, 0), "none", "records with no owning organization need an everywhere grant");
});

test("a manager assigned at the parent sees every department below", () => {
  const matches = [allow(0, 1)];
  for (const org of [1, 2, 3, 4, 5, 6]) assert.equal(sees(matches, org), "allow");
});

test("the narrower of the grant scope and the assignment scope wins", () => {
  assert.equal(effectiveRoot(2, 1, TREE), 2, "granted for Engineering, held at the tenant -> Engineering");
  assert.equal(effectiveRoot(1, 2, TREE), 2, "granted tenant-wide, held in Engineering -> Engineering");
  assert.equal(effectiveRoot(2, 3, TREE), null, "siblings never overlap");
  assert.equal(effectiveRoot(4, 2, TREE), 4);
  assert.equal(effectiveRoot(0, 0, TREE), 0);
  assert.equal(effectiveRoot(3, null, TREE), 3, "a direct user grant has no assignment limit");
  assert.equal(effectiveRoot(0, null, TREE), 0);
});

test("a deny anywhere in the chain wins over any allow", () => {
  const matches = [allow(0, 1), deny(0, 5)]; // allowed in the whole tenant, but denied in Test
  assert.equal(sees(matches, 2), "allow");
  assert.equal(sees(matches, 4), "allow");
  assert.equal(sees(matches, 5), "deny");
  assert.equal(sees([allow(0, 0), deny(0, 0)], 4), "deny", "an everywhere deny blocks everything");
  assert.equal(sees([allow(0, 0), deny(0, 0)], 0), "deny");
});

test("a deny in one department does not touch its sibling", () => {
  const matches = [allow(0, 0), deny(0, 2)];
  assert.equal(sees(matches, 4), "deny");
  assert.equal(sees(matches, 6), "allow");
});

test("direct user grants are limited only by their own scope", () => {
  const matches = [{ effect: "allow", grantOrg: 3, assignmentOrg: null }];
  assert.equal(sees(matches, 6), "allow");
  assert.equal(sees(matches, 2), "none");
});

test("an empty set of matches allows nothing", () => {
  const scope = scopeFromMatches([], TREE);
  assert.ok(scopeIsEmpty(scope));
  assert.equal(scopeDecision(scope, 2), "none");
});

test("share levels map from the permission action", () => {
  assert.equal(shareLevelFor("read"), "can_view");
  assert.equal(shareLevelFor("update"), "can_modify");
  assert.equal(shareLevelFor("execute"), "can_modify");
  assert.equal(shareLevelFor("delete"), "can_delete");
});

test("a record share can open one record outside the organization scope, but never overrides a deny", () => {
  const scope = scopeFromMatches([allow(0, 2)], TREE);
  assert.deepEqual(decideRecord({ scope, ownerOrg: 6, shareDecision: "allow" }), { allowed: true, via: "share" });
  assert.deepEqual(decideRecord({ scope, ownerOrg: 6, shareDecision: null }), { allowed: false, via: "none" });
  assert.deepEqual(decideRecord({ scope, ownerOrg: 4, shareDecision: "deny" }), { allowed: false, via: "share-deny" });
  const denied = scopeFromMatches([allow(0, 0), deny(0, 2)], TREE);
  assert.deepEqual(decideRecord({ scope: denied, ownerOrg: 4, shareDecision: "allow" }), { allowed: false, via: "scope-deny" });
  assert.deepEqual(decideRecord({ scope, ownerOrg: 4, shareDecision: null }), { allowed: true, via: "scope" });
});
