// Ending a delegation is limited to the person who created it.
//
// Reaching DELETE /api/workflow-delegations/:id needs `iam.workflow:execute`, but that permission says nothing
// about whose delegation it is. These tests run through the real HTTP stack against an isolated test database
// (openTestDatabase clones throwaway template databases; it never touches a configured application database).
//
// No explicit administrator-override permission exists for delegations, so none is tested: a platform
// administrator is treated exactly like any other non-creator (see isDelegationOwner in workflow/tasks.js).
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { migrate, queryAll, queryOne, run, openTestDatabase } from "../db.js";
import { seedDatabase } from "../seed.js";
import { createApp } from "../app.js";
import { inTenant } from "./tenant-session.js";

function listen(app) {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

function request(port, method, path, { token, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method,
        headers: {
          "Content-Type": "application/json",
          ...(payload ? { "Content-Length": Buffer.byteLength(payload) } : {}),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
      },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => {
          let parsed = data;
          try {
            parsed = data ? JSON.parse(data) : null;
          } catch {
            parsed = data;
          }
          resolve({ status: res.statusCode, body: parsed });
        });
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe("workflow delegations: only the creator can end one", () => {
  let db;
  let server;
  let port;
  let admin; // platform administrator
  let adminId;
  let alice; // tenant user with iam.workflow read+execute (the creator in most tests)
  let aliceId;
  let aliceName;
  let bob; // another user in the same tenant with the same workflow permissions
  let bobId;
  let carol; // a third user in the same tenant, party to none of the delegations below
  let carolId;
  let outsiderId;
  let outsiderName;
  let outsider; // same permissions, different tenant
  let plain; // no workflow:execute at all
  let n = 0;

  const call = (method, path, token, body) => request(port, method, path, { token, body });

  // A request cannot name its own customer; set-up inside another customer selects it on the admin session first.

  const callIn = (tenantId, method, path, token, body) => inTenant(call, admin, tenantId, () => call(method, path, token, body));
  const uid = (p) => `${p}-${Date.now().toString(36)}-${(n += 1)}`;
  const row = (id) => queryOne(db, "SELECT * FROM workflow_delegations WHERE id = ?", [id]);
  const audits = (action, id) =>
    queryAll(db, "SELECT * FROM audit_logs WHERE action = ? AND resource_type = 'workflow_delegation' AND resource_id = ?", [action, String(id)]);

  async function makeUser(tenantId) {
    const name = uid("usr");
    const org = await callIn(tenantId, "POST", "/api/organizations", admin, { code: uid("o"), name: "Org", kind: "company", parent_id: tenantId });
    assert.equal(org.status, 201, JSON.stringify(org.body));
    const res = await callIn(tenantId, "POST", "/api/users", admin, {
      username: name, email: `${name}@example.test`, employee_id: name, display_name: name, password: "Sturdy-Pass-123!", organization_id: org.body.id,
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return { ...res.body, password: "Sturdy-Pass-123!" };
  }

  async function withWorkflowAccess(user) {
    const role = await call("POST", "/api/roles", admin, { code: uid("role"), name: "Workflow users" });
    assert.equal(role.status, 201, JSON.stringify(role.body));
    for (const action of ["read", "execute"]) {
      const found = await call("GET", `/api/permissions?q=${encodeURIComponent("iam.workflow")}&action=${action}&pageSize=100`, admin);
      const permission = found.body.items.find((p) => p.resource_code === "iam.workflow" && p.action === action);
      assert.ok(permission, `iam.workflow:${action} exists`);
      assert.equal((await call("POST", `/api/roles/${role.body.id}/permissions`, admin, { permission_id: permission.id })).status, 201);
    }
    assert.equal((await call("POST", `/api/roles/${role.body.id}/users`, admin, { userId: user.id, organizationId: 0 })).status, 200);
    const login = await call("POST", "/api/auth/login", null, { username: user.username, password: user.password });
    assert.equal(login.status, 200);
    return login.body.token;
  }

  const createDelegation = async (token, to, extra = {}) => {
    const res = await call("POST", "/api/workflow-delegations", token, { to_user_id: to, reason: "test", ...extra });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body;
  };

  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    const started = await listen(createApp(db));
    server = started.server;
    port = started.port;
    admin = (await call("POST", "/api/auth/login", null, { username: "admin", password: "HelixAdmin!42" })).body.token;
    adminId = queryOne(db, "SELECT id FROM users WHERE username = 'admin'").id;
    plain = (await call("POST", "/api/auth/login", null, { username: "j.patel", password: "HelixUser!42" })).body.token;

    const tenants = await call("GET", "/api/tenants", admin);
    const helix = tenants.body.items.find((t) => t.code === "helix");
    const other = (await call("POST", "/api/tenants", admin, { code: uid("deleg"), name: "Delegation Other Co" })).body;

    const aliceUser = await makeUser(helix.id);
    const bobUser = await makeUser(helix.id);
    const carolUser = await makeUser(helix.id);
    const outsiderUser = await makeUser(other.id);
    carolId = carolUser.id;
    outsiderId = outsiderUser.id;
    outsiderName = outsiderUser.username;
    aliceId = aliceUser.id;
    aliceName = aliceUser.username;
    bobId = bobUser.id;
    alice = await withWorkflowAccess(aliceUser);
    bob = await withWorkflowAccess(bobUser);
    carol = await withWorkflowAccess(carolUser);
    outsider = await withWorkflowAccess(outsiderUser);
  });

  after(() => {
    server?.close();
    db?.close();
  });

  test("requires authentication", async () => {
    assert.equal((await call("DELETE", "/api/workflow-delegations/1", null)).status, 401);
  });

  test("the creator can end their own active delegation, and a success audit event is written", async () => {
    const d = await createDelegation(alice, bobId);
    assert.equal(d.from_user_id, aliceId);
    const res = await call("DELETE", `/api/workflow-delegations/${d.id}`, alice);
    assert.equal(res.status, 200);
    assert.equal(res.body.status, "revoked");
    assert.equal(row(d.id).status, "revoked");
    assert.equal(audits("workflow.delegation.revoke", d.id).length, 1);
    assert.equal(audits("workflow.delegation.revoke.denied", d.id).length, 0);
  });

  test("another user with workflow:execute in the same tenant is refused, nothing changes, and the denial is audited", async () => {
    const d = await createDelegation(alice, bobId);
    const res = await call("DELETE", `/api/workflow-delegations/${d.id}`, bob);
    assert.equal(res.status, 403);
    assert.match(res.body.error, /Only the person who created a delegation/);
    // The delegation is untouched and still active
    assert.equal(row(d.id).status, "active");
    // A denied attempt is recorded as a denial and never as a revoke
    assert.equal(audits("workflow.delegation.revoke", d.id).length, 0);
    const denied = audits("workflow.delegation.revoke.denied", d.id);
    assert.equal(denied.length, 1);
    assert.equal(Number(denied[0].actor_id), bobId);
    // The delegator can still end it afterwards
    assert.equal((await call("DELETE", `/api/workflow-delegations/${d.id}`, alice)).status, 200);
  });

  test("the response does not reveal who the creator is", async () => {
    const d = await createDelegation(alice, bobId);
    const res = await call("DELETE", `/api/workflow-delegations/${d.id}`, bob);
    assert.equal(res.status, 403);
    assert.equal(JSON.stringify(res.body).includes(aliceName), false);
    assert.equal(res.body.details ?? null, null);
  });

  test("being the delegate does not allow ending it either", async () => {
    const d = await createDelegation(alice, bobId);
    assert.equal((await call("DELETE", `/api/workflow-delegations/${d.id}`, bob)).status, 403);
    assert.equal(row(d.id).status, "active");
  });

  test("a platform administrator has no override: there is no explicit permission for it", async () => {
    const d = await createDelegation(alice, bobId);
    const res = await call("DELETE", `/api/workflow-delegations/${d.id}`, admin);
    assert.equal(res.status, 403);
    assert.equal(row(d.id).status, "active");
    assert.equal(audits("workflow.delegation.revoke", d.id).length, 0);
    assert.equal(audits("workflow.delegation.revoke.denied", d.id).length, 1);
  });

  test("a caller-supplied creator id in the body or query cannot change who is the creator", async () => {
    const d = await createDelegation(alice, bobId);
    const res = await call("DELETE", `/api/workflow-delegations/${d.id}?from_user_id=${bobId}&actor_id=${bobId}`, bob, { from_user_id: bobId, actor_id: bobId });
    assert.equal(res.status, 403);
    assert.equal(row(d.id).status, "active");
    // and the creator recorded at creation time comes from the session, not the body
    const forged = await createDelegation(alice, bobId, { from_user_id: adminId });
    assert.equal(forged.from_user_id, aliceId);
  });

  test("a user without workflow:execute is refused before ownership is even considered", async () => {
    const d = await createDelegation(alice, bobId);
    assert.equal((await call("DELETE", `/api/workflow-delegations/${d.id}`, plain)).status, 403);
    assert.equal(row(d.id).status, "active");
    assert.equal(audits("workflow.delegation.revoke", d.id).length, 0);
  });

  test("another tenant cannot end it: the delegation is not found in their tenant and is unchanged", async () => {
    const d = await createDelegation(alice, bobId);
    const res = await call("DELETE", `/api/workflow-delegations/${d.id}`, outsider);
    assert.equal(res.status, 404);
    assert.equal(row(d.id).status, "active");
    assert.equal(audits("workflow.delegation.revoke", d.id).length, 0);
  });

  test("an unknown delegation is 404", async () => {
    assert.equal((await call("DELETE", "/api/workflow-delegations/99999999", alice)).status, 404);
  });

  describe("status rules are unchanged (the service never gated revocation on status)", () => {
    test("a not-yet-started delegation can be ended by its creator", async () => {
      const d = await createDelegation(alice, bobId, { starts_at: "2999-01-01 00:00:00" });
      const res = await call("DELETE", `/api/workflow-delegations/${d.id}`, alice);
      assert.equal(res.status, 200);
      assert.equal(res.body.status, "revoked");
    });

    test("an expired delegation can be ended by its creator", async () => {
      const d = await createDelegation(alice, bobId, { starts_at: "2000-01-01 00:00:00", ends_at: "2000-02-01 00:00:00" });
      const res = await call("DELETE", `/api/workflow-delegations/${d.id}`, alice);
      assert.equal(res.status, 200);
      assert.equal(res.body.status, "revoked");
    });

    test("ending an already revoked delegation by its creator stays idempotent (200, still revoked)", async () => {
      const d = await createDelegation(alice, bobId);
      assert.equal((await call("DELETE", `/api/workflow-delegations/${d.id}`, alice)).status, 200);
      const again = await call("DELETE", `/api/workflow-delegations/${d.id}`, alice);
      assert.equal(again.status, 200);
      assert.equal(again.body.status, "revoked");
    });

    test("a non-creator is refused whatever the status, so a revoked or expired delegation is not probed or altered", async () => {
      const revoked = await createDelegation(alice, bobId);
      await call("DELETE", `/api/workflow-delegations/${revoked.id}`, alice);
      const expired = await createDelegation(alice, bobId, { starts_at: "2000-01-01 00:00:00", ends_at: "2000-02-01 00:00:00" });
      for (const d of [revoked, expired]) {
        assert.equal((await call("DELETE", `/api/workflow-delegations/${d.id}`, bob)).status, 403);
      }
      assert.equal(row(expired.id).status, "active");
    });
  });

  test("approvals delegated to a user still work after unrelated users' attempts to end the delegation", async () => {
    const d = await createDelegation(alice, bobId);
    await call("DELETE", `/api/workflow-delegations/${d.id}`, admin);
    const list = await call("GET", "/api/workflow-delegations?direction=to", bob);
    assert.equal(list.status, 200);
    assert.ok(list.body.items.some((x) => x.id === d.id && x.status === "active"));
  });

  describe("listing: callers see only delegations they are part of", () => {
    const list = async (token, query = "") => {
      const res = await call("GET", `/api/workflow-delegations${query}`, token);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      return res.body;
    };
    const idsOf = (body) => body.items.map((d) => d.id);
    const involves = (userId) => (d) => d.from_user_id === userId || d.to_user_id === userId;

    test("the creator sees what they created, and the delegate sees what was assigned to them", async () => {
      const d = await createDelegation(alice, bobId, { reason: "list-visibility" });
      assert.ok(idsOf(await list(alice, "?direction=from")).includes(d.id));
      assert.ok(idsOf(await list(bob, "?direction=to")).includes(d.id));
      // the same relationship, seen from the other side, is not listed under the wrong direction
      assert.equal(idsOf(await list(alice, "?direction=to")).includes(d.id), false);
      assert.equal(idsOf(await list(bob, "?direction=from")).includes(d.id), false);
    });

    test("omitting the direction lists only delegations the caller is part of", async () => {
      const d = await createDelegation(alice, bobId);
      for (const [token, userId] of [[alice, aliceId], [bob, bobId]]) {
        const body = await list(token);
        assert.ok(idsOf(body).includes(d.id));
        assert.ok(body.items.every(involves(userId)), "no unrelated delegation is returned");
        assert.ok(body.total >= body.items.length, "total counts the caller's scoped set");
      }
    });

    test("an unrelated user in the same tenant sees none of them, with or without a direction", async () => {
      const d = await createDelegation(alice, bobId);
      for (const q of ["", "?direction=from", "?direction=to", "?direction=all", "?direction=both", "?direction=anything"]) {
        const body = await list(carol, q);
        assert.equal(idsOf(body).includes(d.id), false, `carol must not see it with "${q}"`);
        assert.ok(body.items.every(involves(carolId)));
      }
    });

    test("a direction value can narrow but never broaden", async () => {
      const d = await createDelegation(alice, bobId);
      for (const q of ["?direction=all", "?direction=both", "?direction=*", "?direction=tenant", "?direction=from&direction=all", "?direction=FROM"]) {
        const body = await list(carol, q);
        assert.equal(body.items.length === 0 || body.items.every(involves(carolId)), true, q);
        assert.equal(idsOf(body).includes(d.id), false, q);
      }
    });

    test("a caller-supplied user id in the query cannot be used to list someone else's delegations", async () => {
      const d = await createDelegation(alice, bobId);
      for (const q of [`?from_user_id=${aliceId}`, `?to_user_id=${bobId}`, `?user_id=${aliceId}`, `?actor_id=${aliceId}`]) {
        assert.equal(idsOf(await list(carol, q)).includes(d.id), false, q);
      }
    });

    test("a platform administrator who is not a party sees no one else's delegations (no override exists)", async () => {
      const d = await createDelegation(alice, bobId);
      const body = await list(admin);
      assert.equal(idsOf(body).includes(d.id), false);
      assert.ok(body.items.every(involves(adminId)));
    });

    test("another tenant sees nothing from this tenant", async () => {
      const d = await createDelegation(alice, bobId);
      const body = await list(outsider);
      assert.equal(idsOf(body).includes(d.id), false);
      assert.equal(body.items.length, 0);
    });

    test("the response shape the console relies on is unchanged", async () => {
      const d = await createDelegation(alice, bobId, { reason: "shape" });
      const body = await list(alice, "?direction=from&pageSize=100");
      assert.equal(typeof body.total, "number");
      assert.equal(typeof body.page, "number");
      const found = body.items.find((x) => x.id === d.id);
      for (const key of ["id", "from_user_id", "from_username", "to_user_id", "to_username", "starts_at", "ends_at", "reason", "status", "created_at"]) {
        assert.ok(key in found, `${key} present`);
      }
    });

    test("the status filter still applies within the caller's own delegations", async () => {
      const d = await createDelegation(alice, bobId);
      await call("DELETE", `/api/workflow-delegations/${d.id}`, alice);
      const revoked = await list(alice, "?direction=from&status=revoked");
      assert.ok(idsOf(revoked).includes(d.id));
      assert.ok(revoked.items.every((x) => x.status === "revoked"));
      assert.equal(idsOf(await list(alice, "?direction=from&status=active")).includes(d.id), false);
    });
  });

  describe("creating a delegation (INC-18B.1)", () => {
    const create = (token, body) => call("POST", "/api/workflow-delegations", token, body);
    const denials = (userId) =>
      queryAll(db, "SELECT * FROM audit_logs WHERE action = 'workflow.delegation.create.denied' AND actor_id = ? ORDER BY id DESC", [userId]);
    const delegationCount = () => Number(queryOne(db, "SELECT COUNT(*) AS c FROM workflow_delegations").c);

    test("an authorized creator can delegate to an active user in the same tenant; one success audit event", async () => {
      const res = await create(alice, { to_user_id: bobId, reason: "cover" });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      assert.equal(res.body.from_user_id, aliceId);
      assert.equal(res.body.to_user_id, bobId);
      assert.equal(audits("workflow.delegation.create", res.body.id).length, 1);
    });

    test("a user from another tenant cannot be a delegate, and the answer is the same as for a user that does not exist", async () => {
      const before = delegationCount();
      const crossTenant = await create(alice, { to_user_id: outsiderId });
      const missing = await create(alice, { to_user_id: 99999999 });
      assert.equal(crossTenant.status, 400);
      assert.equal(missing.status, 400);
      assert.equal(crossTenant.body.error, missing.body.error);
      assert.equal(JSON.stringify(crossTenant.body).includes(outsiderName), false);
      assert.equal(delegationCount(), before, "nothing persisted");
      const latest = denials(aliceId)[0];
      assert.ok(latest, "denial audited");
      assert.equal(String(latest.details).includes(outsiderName), false, "audit does not name the other tenant's user");
    });

    test("a delegate in this tenant who is not active is refused", async () => {
      const before = delegationCount();
      // Deactivate bob for the duration of this test only.
      run(db, "UPDATE users SET status = 'inactive' WHERE id = ?", [bobId]);
      try {
        const res = await create(alice, { to_user_id: bobId });
        assert.equal(res.status, 400);
      } finally {
        run(db, "UPDATE users SET status = 'active' WHERE id = ?", [bobId]);
      }
      assert.equal(delegationCount(), before);
    });

    test("self-delegation is refused and audited as a denial", async () => {
      const before = delegationCount();
      const denialsBefore = denials(aliceId).length;
      const res = await create(alice, { to_user_id: aliceId });
      assert.equal(res.status, 400);
      assert.match(res.body.error, /cannot delegate to yourself/);
      assert.equal(delegationCount(), before);
      assert.equal(denials(aliceId).length, denialsBefore + 1);
    });

    test("invalid dates return 400 and persist nothing", async () => {
      const before = delegationCount();
      for (const dates of [
        { ends_at: "2025-06-15" },
        { starts_at: "not a date" },
        { starts_at: "2025-02-30 10:00:00" },
        { starts_at: "2025-07-02 00:00:00", ends_at: "2025-07-01 00:00:00" },
      ]) {
        const res = await create(alice, { to_user_id: bobId, ...dates });
        assert.equal(res.status, 400, JSON.stringify(dates));
      }
      assert.equal(delegationCount(), before);
    });

    test("valid dates are stored exactly as given", async () => {
      const res = await create(alice, { to_user_id: bobId, starts_at: "2025-07-01 08:00:00", ends_at: "2025-07-31 17:30:00" });
      assert.equal(res.status, 201);
      assert.equal(res.body.starts_at, "2025-07-01 08:00:00");
      assert.equal(res.body.ends_at, "2025-07-31 17:30:00");
    });

    test("a user without workflow:execute cannot create a delegation", async () => {
      const before = delegationCount();
      const res = await create(plain, { to_user_id: bobId });
      assert.equal(res.status, 403);
      assert.equal(delegationCount(), before);
    });

    test("unauthenticated creation is refused", async () => {
      assert.equal((await create(null, { to_user_id: bobId })).status, 401);
    });

    test("another tenant's user cannot create a delegation to this tenant's user (same answer as a missing user)", async () => {
      const before = delegationCount();
      const res = await create(outsider, { to_user_id: bobId });
      assert.equal(res.status, 400);
      assert.equal(res.body.error, "Delegate user not found");
      assert.equal(delegationCount(), before);
    });

    test("the creator and tenant of a new delegation come from the session, not the body", async () => {
      const res = await create(alice, { to_user_id: bobId, from_user_id: carolId, tenant_id: 99999, tenantId: 99999 });
      assert.equal(res.status, 201);
      assert.equal(res.body.from_user_id, aliceId);
      const saved = row(res.body.id);
      assert.equal(Number(saved.tenant_id), Number(queryOne(db, "SELECT tenant_id FROM users WHERE id = ?", [aliceId]).tenant_id));
    });

    test("a validation failure writes a denial and no success event", async () => {
      const denialsBefore = denials(aliceId).length;
      const successBefore = queryAll(db, "SELECT id FROM audit_logs WHERE action = 'workflow.delegation.create' AND actor_id = ?", [aliceId]).length;
      await create(alice, { to_user_id: bobId, ends_at: "garbage" });
      assert.equal(denials(aliceId).length, denialsBefore + 1);
      assert.equal(queryAll(db, "SELECT id FROM audit_logs WHERE action = 'workflow.delegation.create' AND actor_id = ?", [aliceId]).length, successBefore);
    });
  });
});
