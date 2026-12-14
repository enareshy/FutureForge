import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { migrate, openTestDatabase } from "../db.js";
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

// Destructive IAM actions: enforced on the server whatever the UI does. Covers
// authentication, permission, tenant isolation, dependency blocking, protected
// roles, self-lockout, impact reporting and audit of both outcomes.
describe("destructive actions API", () => {
  let port;
  let server;
  let admin; // platform administrator
  let reader; // plain user
  let tenantAdmin; // delegate in another tenant with delete rights, not a platform administrator
  let helix;
  let other;
  let n = 0;

  const call = (method, path, token, body) => request(port, method, path, { token, body });
  // The customer a request works in is the one selected on the session, so set-up in another customer selects it first.
  const asTenant = (tenantId, fn) => inTenant(call, admin, tenantId, fn);
  const uid = (p) => `${p}-${Date.now().toString(36)}-${(n += 1)}`;

  async function auditActions(action) {
    const res = await call("GET", `/api/audit-logs?action=${encodeURIComponent(action)}&pageSize=100`, admin);
    assert.equal(res.status, 200);
    return res.body.items;
  }

  async function createOrg(extra = {}) {
    const code = uid("org");
    const res = await asTenant(extra.tenant ?? helix.id, () =>
      call("POST", "/api/organizations", admin, {
        code,
        name: `Org ${code}`,
        kind: extra.kind ?? "company",
        parent_id: extra.parent ?? helix.id,
      })
    );
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body;
  }

  async function createGroup(tenantId = helix.id) {
    const code = uid("grp");
    const res = await asTenant(tenantId, () => call("POST", "/api/groups", admin, { code, name: `Group ${code}` }));
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body;
  }

  async function createUser(tenantId, orgId) {
    const name = uid("usr");
    const res = await asTenant(tenantId, () =>
      call("POST", "/api/users", admin, {
        username: name,
        email: `${name}@example.test`,
        employee_id: name,
        display_name: name,
        password: "Sturdy-Pass-123!",
        organization_id: orgId,
      })
    );
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return { ...res.body, password: "Sturdy-Pass-123!" };
  }

  async function login(username, password) {
    const res = await call("POST", "/api/auth/login", null, { username, password });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.token;
  }

  before(async () => {
    const db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    const started = await listen(createApp(db));
    server = started.server;
    port = started.port;
    admin = (await call("POST", "/api/auth/login", null, { username: "admin", password: "HelixAdmin!42" })).body.token;
    reader = (await call("POST", "/api/auth/login", null, { username: "j.patel", password: "HelixUser!42" })).body.token;
    const tenants = await call("GET", "/api/tenants", admin);
    helix = tenants.body.items.find((t) => t.code === "helix");
    const created = await call("POST", "/api/tenants", admin, { code: "other-co", name: "Other Co" });
    assert.equal(created.status, 201);
    other = created.body;

    // A delegate who belongs to the other tenant: may delete organizations, groups
    // and roles and deactivate users, but is NOT a platform administrator.
    const delegateRole = await call("POST", "/api/roles", admin, { code: uid("delegate"), name: "Tenant delegate" });
    assert.equal(delegateRole.status, 201, JSON.stringify(delegateRole.body));
    for (const [resource, action] of [
      ["iam.organizations", "read"],
      ["iam.organizations", "delete"],
      ["iam.organizations", "create"],
      ["iam.groups", "read"],
      ["iam.groups", "delete"],
      ["iam.roles", "read"],
      ["iam.roles", "delete"],
      ["iam.users", "read"],
      ["iam.users", "update"],
    ]) {
      const perms = await call("GET", `/api/permissions?q=${encodeURIComponent(resource)}&action=${action}&pageSize=100`, admin);
      assert.equal(perms.status, 200);
      const permission = perms.body.items.find((p) => p.resource_code === resource && p.action === action);
      assert.ok(permission, `permission ${resource}:${action}`);
      const granted = await call("POST", `/api/roles/${delegateRole.body.id}/permissions`, admin, {
        permission_id: permission.id,
      });
      assert.equal(granted.status, 201, JSON.stringify(granted.body));
    }
    const org = await createOrg({ tenant: other.id, parent: other.id });
    const person = await createUser(other.id, org.id);
    const assigned = await call("POST", `/api/roles/${delegateRole.body.id}/users`, admin, {
      userId: person.id,
      organizationId: 0,
    });
    assert.equal(assigned.status, 200, JSON.stringify(assigned.body));
    tenantAdmin = await login(person.username, person.password);
  });

  after(() => server?.close());

  describe("authentication and permission", () => {
    test("every destructive and impact endpoint rejects anonymous callers", async () => {
      for (const [method, path] of [
        ["DELETE", "/api/organizations/1"],
        ["DELETE", "/api/groups/1"],
        ["DELETE", "/api/roles/1"],
        ["GET", "/api/deletion-impact/organization/1"],
        ["POST", "/api/users/1/deactivate"],
        ["POST", "/api/users/1/lock"],
      ]) {
        const res = await call(method, path);
        assert.equal(res.status, 401, `${method} ${path}`);
      }
    });

    test("a user without delete permission is refused even when calling the API directly", async () => {
      const org = await createOrg();
      const group = await createGroup();
      for (const [method, path] of [
        ["DELETE", `/api/organizations/${org.id}`],
        ["DELETE", `/api/groups/${group.id}`],
        ["DELETE", "/api/roles/1"],
        ["GET", `/api/deletion-impact/organization/${org.id}`],
        ["GET", `/api/deletion-impact/group/${group.id}`],
        ["POST", "/api/users/1/deactivate"],
      ]) {
        const res = await call(method, path, reader);
        assert.equal(res.status, 403, `${method} ${path}`);
      }
      assert.equal((await call("GET", `/api/organizations/${org.id}`, admin)).status, 200);
      assert.equal((await call("GET", `/api/groups/${group.id}`, admin)).status, 200);
    });

    test("an unknown deletion-impact kind is a 404", async () => {
      const res = await call("GET", "/api/deletion-impact/universe/1", admin);
      assert.equal(res.status, 404);
    });
  });

  describe("tenant isolation", () => {
    test("another tenant's administrator cannot see or delete this tenant's organization or group", async () => {
      const org = await createOrg();
      const group = await createGroup();
      for (const [method, path] of [
        ["GET", `/api/deletion-impact/organization/${org.id}`],
        ["DELETE", `/api/organizations/${org.id}`],
        ["GET", `/api/deletion-impact/group/${group.id}`],
        ["DELETE", `/api/groups/${group.id}`],
      ]) {
        const res = await call(method, path, tenantAdmin);
        assert.equal(res.status, 404, `${method} ${path} -> ${res.status}`);
      }
      assert.equal((await call("GET", `/api/organizations/${org.id}`, admin)).status, 200);
      assert.equal((await call("GET", `/api/groups/${group.id}`, admin)).status, 200);
    });

    test("a tenant administrator cannot reach another tenant by naming it", async () => {
      const org = await createOrg();
      const res = await call("DELETE", `/api/organizations/${org.id}?tenantId=${helix.id}`, tenantAdmin);
      assert.ok([403, 404].includes(res.status), `status ${res.status}`);
      assert.equal((await call("GET", `/api/organizations/${org.id}`, admin)).status, 200);
    });

    test("a tenant administrator can delete within their own tenant", async () => {
      const org = await createOrg({ tenant: other.id, parent: other.id });
      const res = await call("DELETE", `/api/organizations/${org.id}`, tenantAdmin);
      assert.equal(res.status, 200, JSON.stringify(res.body));
    });
  });

  describe("organizations", () => {
    test("reports impact, deletes permanently and audits the target and what it affected", async () => {
      const org = await createOrg();
      const impact = await call("GET", `/api/deletion-impact/organization/${org.id}`, admin);
      assert.equal(impact.status, 200);
      assert.equal(impact.body.target.code, org.code);
      assert.equal(impact.body.can_delete, true);
      assert.equal(impact.body.reversible, false);
      assert.equal(impact.body.recovery, "none");

      const deleted = await call("DELETE", `/api/organizations/${org.id}`, admin);
      assert.equal(deleted.status, 200);
      assert.deepEqual(deleted.body, { deleted: true, id: org.id });

      // No restore exists: the record is gone, and so is its impact.
      assert.equal((await call("GET", `/api/organizations/${org.id}`, admin)).status, 404);
      assert.equal((await call("GET", `/api/deletion-impact/organization/${org.id}`, admin)).status, 404);

      const event = (await auditActions("org.delete")).find((e) => String(e.object_id) === String(org.id));
      assert.ok(event, "org.delete audit event");
      const details = event.details;
      assert.equal(details.code, org.code);
      assert.equal(details.name, org.name);
      assert.equal(details.reversible, false);
      assert.deepEqual(Object.keys(details.counts).sort(), ["children", "groups", "members", "users"]);
      assert.equal(event.actor_username, "admin");
      assert.equal(details.type, org.kind);
    });

    test("is blocked, with reasons, while it still has dependants - and the attempt is audited", async () => {
      const parent = await createOrg();
      await createOrg({ parent: parent.id, kind: "business_unit" });
      const impact = await call("GET", `/api/deletion-impact/organization/${parent.id}`, admin);
      assert.equal(impact.body.can_delete, false);
      assert.equal(impact.body.counts.children, 1);

      const res = await call("DELETE", `/api/organizations/${parent.id}`, admin);
      assert.equal(res.status, 409);
      assert.match(res.body.error, /child organization/);
      assert.equal((await call("GET", `/api/organizations/${parent.id}`, admin)).status, 200);

      const blocked = (await auditActions("org.delete.blocked")).find((e) => String(e.object_id) === String(parent.id));
      assert.ok(blocked, "org.delete.blocked audit event");
    });

    test("a tenant cannot be deleted through the organization route", async () => {
      const res = await asTenant(other.id, () => call("DELETE", `/api/organizations/${other.id}`, admin));
      assert.equal(res.status, 409);
      assert.match(res.body.error, /Tenants/);
      const still = await call("GET", "/api/tenants", admin);
      assert.ok(still.body.items.some((t) => t.code === "other-co"));
    });
  });

  describe("groups", () => {
    test("reports members and role grants, then deletes and audits them", async () => {
      const group = await createGroup();
      const org = await createOrg();
      const member = await createUser(helix.id, org.id);
      const added = await call("POST", `/api/groups/${group.id}/members`, admin, { userId: member.id });
      assert.equal(added.status, 200, JSON.stringify(added.body));

      const impact = await call("GET", `/api/deletion-impact/group/${group.id}`, admin);
      assert.equal(impact.status, 200);
      assert.equal(impact.body.counts.members, 1);
      assert.equal(impact.body.reversible, false);

      const res = await call("DELETE", `/api/groups/${group.id}`, admin);
      assert.equal(res.status, 200);
      assert.equal((await call("GET", `/api/groups/${group.id}`, admin)).status, 404);
      // The person is not deleted, only the group (and its access) is.
      assert.equal((await call("GET", `/api/users/${member.id}`, admin)).status, 200);

      const event = (await auditActions("group.delete")).find((e) => String(e.object_id) === String(group.id));
      const details = event.details;
      assert.equal(details.counts.members, 1);
      assert.equal(details.name, group.name);
    });

    test("is blocked while it has child groups", async () => {
      const parent = await createGroup();
      const child = await call("POST", "/api/groups", admin, {
        code: uid("kid"),
        name: "Child",
        parent_id: parent.id,
      });
      assert.equal(child.status, 201, JSON.stringify(child.body));
      const res = await call("DELETE", `/api/groups/${parent.id}`, admin);
      assert.equal(res.status, 409);
      assert.ok((await auditActions("group.delete.blocked")).some((e) => String(e.object_id) === String(parent.id)));
    });
  });

  describe("roles", () => {
    test("only a platform administrator can delete a role, because roles are shared by every tenant", async () => {
      const code = uid("role");
      const role = await call("POST", "/api/roles", admin, { code, name: code });
      assert.equal(role.status, 201, JSON.stringify(role.body));
      const denied = await call("DELETE", `/api/roles/${role.body.id}`, tenantAdmin);
      assert.equal(denied.status, 403);
      assert.equal((await call("GET", `/api/roles/${role.body.id}`, admin)).status, 200);
      assert.ok((await auditActions("role.delete.blocked")).some((e) => String(e.object_id) === String(role.body.id)));

      const impactDenied = await call("GET", `/api/deletion-impact/role/${role.body.id}`, tenantAdmin);
      assert.equal(impactDenied.status, 403);
    });

    test("the built-in administrator roles can never be deleted", async () => {
      const list = await call("GET", "/api/roles?pageSize=100", admin);
      for (const code of ["platform.admin", "iam.admin"]) {
        const role = list.body.items.find((r) => r.code === code);
        const res = await call("DELETE", `/api/roles/${role.id}`, admin);
        assert.equal(res.status, 409, code);
        assert.match(res.body.error, /Built-in administrator role/);
        assert.equal((await call("GET", `/api/roles/${role.id}`, admin)).status, 200);
      }
    });

    test("a custom role reports who holds it, is deleted permanently and is audited with that impact", async () => {
      const code = uid("role");
      const role = (await call("POST", "/api/roles", admin, { code, name: code })).body;
      const org = await createOrg();
      const holder = await createUser(helix.id, org.id);
      const assigned = await call("POST", `/api/roles/${role.id}/users`, admin, { userId: holder.id, organizationId: 0 });
      assert.equal(assigned.status, 200, JSON.stringify(assigned.body));

      const impact = await call("GET", `/api/deletion-impact/role/${role.id}`, admin);
      assert.equal(impact.body.counts.user_assignments, 1);
      assert.equal(impact.body.can_delete, true);

      assert.equal((await call("DELETE", `/api/roles/${role.id}`, admin)).status, 200);
      assert.equal((await call("GET", `/api/roles/${role.id}`, admin)).status, 404);
      const event = (await auditActions("role.delete")).find((e) => String(e.object_id) === String(role.id));
      const details = event.details;
      assert.equal(details.counts.user_assignments, 1);
      assert.equal(details.reversible, false);
    });
  });

  describe("users (deactivate and lock are reversible; there is no user deletion)", () => {
    test("an administrator cannot deactivate or lock their own account, and the attempt is audited", async () => {
      const me = await call("GET", "/api/auth/me", admin);
      const id = me.body.user.id;
      for (const word of ["deactivate", "lock"]) {
        const res = await call("POST", `/api/users/${id}/${word}`, admin);
        assert.equal(res.status, 409, word);
        assert.match(res.body.error, /your own account/);
      }
      assert.equal((await call("GET", `/api/users/${id}`, admin)).body.status, "active");
      assert.ok((await auditActions("user.deactivate.blocked")).length >= 1);
      assert.ok((await auditActions("user.lock.blocked")).length >= 1);
    });

    test("deactivating another user works and can be undone with activate", async () => {
      const org = await createOrg();
      const person = await createUser(helix.id, org.id);
      const off = await call("POST", `/api/users/${person.id}/deactivate`, admin);
      assert.equal(off.status, 200);
      assert.equal(off.body.status, "inactive");
      const on = await call("POST", `/api/users/${person.id}/activate`, admin);
      assert.equal(on.body.status, "active");
      assert.ok((await auditActions("user.inactive")).some((e) => String(e.object_id) === String(person.id)));
    });

    test("another tenant's administrator cannot deactivate this tenant's user", async () => {
      const org = await createOrg();
      const person = await createUser(helix.id, org.id);
      const res = await call("POST", `/api/users/${person.id}/deactivate`, tenantAdmin);
      assert.equal(res.status, 404);
      assert.equal((await call("GET", `/api/users/${person.id}`, admin)).body.status, "active");
    });
  });
});
