import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { migrate, openTestDatabase } from "../db.js";
import { seedDatabase } from "../seed.js";
import { createApp } from "../app.js";
import { CAPABILITIES } from "../services/workspace.js";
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

// The home page asks "what can I do?" once. The answer comes from the same
// permission engine and entitlements the real routes use; it carries yes/no only.
describe("workspace capabilities API", () => {
  let port;
  let server;
  let admin;
  let reader;
  let helix;
  let other;
  let n = 0;

  const call = (method, path, token, body) => request(port, method, path, { token, body });

  // A request cannot name its own customer; set-up inside another customer selects it on the admin session first.

  const callIn = (tenantId, method, path, token, body) => inTenant(call, admin, tenantId, () => call(method, path, token, body));
  const uid = (p) => `${p}-${Date.now().toString(36)}-${(n += 1)}`;
  const caps = async (token, query = "") => (await call("GET", `/api/workspace${query}`, token)).body.capabilities;
  const granted = (c) => Object.keys(c).filter((k) => c[k]);

  async function makeUser(tenantId, password = "Sturdy-Pass-123!") {
    const name = uid("usr");
    const org = await callIn(tenantId, "POST", "/api/organizations", admin, {
      code: uid("o"),
      name: "Org",
      kind: "company",
      parent_id: tenantId,
    });
    const res = await callIn(tenantId, "POST", "/api/users", admin, {
      username: name,
      email: `${name}@example.test`,
      employee_id: name,
      display_name: `Person ${name}`,
      password,
      organization_id: org.body.id,
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return { ...res.body, password };
  }

  async function roleWith(permissions) {
    const role = await call("POST", "/api/roles", admin, { code: uid("role"), name: "Workspace test role" });
    assert.equal(role.status, 201, JSON.stringify(role.body));
    for (const [resource, action] of permissions) {
      const found = await call("GET", `/api/permissions?q=${encodeURIComponent(resource)}&action=${action}&pageSize=100`, admin);
      const permission = found.body.items.find((p) => p.resource_code === resource && p.action === action);
      assert.ok(permission, `permission ${resource}:${action} exists`);
      const res = await call("POST", `/api/roles/${role.body.id}/permissions`, admin, { permission_id: permission.id });
      assert.equal(res.status, 201, JSON.stringify(res.body));
    }
    return role.body;
  }

  async function assign(role, user) {
    const res = await call("POST", `/api/roles/${role.id}/users`, admin, { userId: user.id, organizationId: 0 });
    assert.equal(res.status, 200, JSON.stringify(res.body));
  }

  async function loginAs(user) {
    const res = await call("POST", "/api/auth/login", null, { username: user.username, password: user.password });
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
    const login = async (u, p) => (await call("POST", "/api/auth/login", null, { username: u, password: p })).body.token;
    admin = await login("admin", "HelixAdmin!42");
    reader = await login("j.patel", "HelixUser!42");
    const tenants = await call("GET", "/api/tenants", admin);
    helix = tenants.body.items.find((t) => t.code === "helix");
    const created = await call("POST", "/api/tenants", admin, { code: "ws-other", name: "Other Workspace Co" });
    assert.equal(created.status, 201);
    other = created.body;
  });

  after(() => server?.close());

  test("requires authentication", async () => {
    assert.equal((await call("GET", "/api/workspace")).status, 401);
  });

  test("answers yes or no for each known capability and nothing else", async () => {
    const res = await call("GET", "/api/workspace", admin);
    assert.equal(res.status, 200);
    assert.deepEqual(Object.keys(res.body.capabilities).sort(), Object.keys(CAPABILITIES).sort());
    for (const value of Object.values(res.body.capabilities)) assert.equal(typeof value, "boolean");
    assert.deepEqual(Object.keys(res.body).sort(), ["capabilities", "home", "tenant", "user"]);
    assert.doesNotMatch(JSON.stringify(res.body), /password|token|hash/i);
  });

  test("a platform administrator gets the platform and administration capabilities", async () => {
    const c = await caps(admin);
    for (const key of ["platform_admin", "users", "groups", "roles", "organizations", "config_update", "audit", "tasks", "pdm", "bom", "mfq"]) {
      assert.equal(c[key], true, key);
    }
  });

  test("an ordinary user does not get administration or business-module capabilities", async () => {
    const c = await caps(reader);
    for (const key of ["platform_admin", "config_update", "audit", "pdm", "bom", "mfq", "mfq_issues", "predictive", "change"]) {
      assert.equal(c[key], false, key);
    }
    assert.equal(c.tasks, true);
  });

  test("an engineering-only user sees engineering capabilities and nothing from manufacturing, quality or administration", async () => {
    const engineer = await makeUser(helix.id);
    await assign(await roleWith([["iam.pdm", "read"], ["iam.bom", "read"], ["iam.workflow.tasks", "read"]]), engineer);
    const c = await caps(await loginAs(engineer));
    // A grant on a module covers its sub-resources, exactly as the real routes treat it.
    assert.deepEqual(granted(c).sort(), ["bom", "bom_metrics", "pdm", "pdm_metrics", "tasks"]);
    assert.equal(c.mfq, false);
    assert.equal(c.users, false);
    assert.equal(c.platform_admin, false);
  });

  test("a quality user sees quality capabilities only", async () => {
    const quality = await makeUser(helix.id);
    await assign(
      await roleWith([
        ["iam.manufacturing-quality.issues", "read"],
        ["iam.manufacturing-quality.inspections", "read"],
        ["iam.manufacturing-quality.corrective-actions", "read"],
      ]),
      quality
    );
    const c = await caps(await loginAs(quality));
    assert.deepEqual(granted(c).sort(), ["mfq_actions", "mfq_inspections", "mfq_issues"]);
    assert.equal(c.pdm, false);
  });

  test("a user with several responsibilities gets the combination, and removing a role removes its part", async () => {
    const both = await makeUser(helix.id);
    const engineering = await roleWith([["iam.pdm", "read"]]);
    const quality = await roleWith([["iam.manufacturing-quality.issues", "read"]]);
    await assign(engineering, both);
    await assign(quality, both);
    const token = await loginAs(both);
    assert.deepEqual(granted(await caps(token)).sort(), ["mfq_issues", "pdm", "pdm_metrics"]);

    const removed = await call("DELETE", `/api/users/${both.id}/roles/${quality.id}?organizationId=0`, admin);
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    assert.deepEqual(granted(await caps(token)).sort(), ["pdm", "pdm_metrics"]);
  });

  test("a module the edition does not include is off for everyone, even with permission", async () => {
    assert.equal((await caps(admin)).bom, true);
    const off = await call("PUT", "/api/deployment/features/bom", admin, { enabled: false });
    assert.equal(off.status, 200, JSON.stringify(off.body));
    try {
      assert.equal((await caps(admin)).bom, false);
      assert.equal((await caps(admin)).pdm, true);
    } finally {
      await call("PUT", "/api/deployment/features/bom", admin, { enabled: true });
    }
    assert.equal((await caps(admin)).bom, true);
  });

  test("evaluating capabilities the user lacks does not fill the audit log with denials", async () => {
    const denyCount = async () => {
      const res = await call("GET", "/api/audit-logs?action=authz.deny&pageSize=100", admin);
      return res.body.total ?? res.body.items.length;
    };
    const before = await denyCount();
    for (let i = 0; i < 3; i += 1) await caps(reader);
    assert.equal(await denyCount(), before);
  });

  describe("readable menu resources", () => {
    const readable = async (token, codes) => {
      const res = await call("GET", `/api/workspace/readable?resources=${encodeURIComponent(codes.join(","))}`, token);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      return res.body.readable;
    };

    test("requires authentication", async () => {
      assert.equal((await call("GET", "/api/workspace/readable?resources=iam.pdm")).status, 401);
    });

    test("a person sees the modules of their own roles, and a module counts when they may read something inside it", async () => {
      const engineer = await makeUser(helix.id);
      await assign(await roleWith([["iam.pdm", "read"], ["iam.manufacturing-quality.issues", "read"]]), engineer);
      const r = await readable(await loginAs(engineer), ["iam.pdm", "iam.pdm.metrics", "iam.manufacturing-quality", "iam.bom", "iam.users"]);
      assert.deepEqual(r, { "iam.pdm": true, "iam.pdm.metrics": true, "iam.manufacturing-quality": true, "iam.bom": false, "iam.users": false });
    });

    test("judges AI permissions by the AI service's rule: the exact permission, or everything for a platform administrator", async () => {
      const ask = async (token, permissions) => {
        const res = await call("GET", `/api/workspace/readable?permissions=${encodeURIComponent(permissions.join(","))}`, token);
        assert.equal(res.status, 200, JSON.stringify(res.body));
        return res.body.permissions;
      };
      const wanted = ["ai.chat:execute", "iam.pdm.items:read", "iam.bom.boms:read"];
      assert.deepEqual(await ask(admin, wanted), { "ai.chat:execute": true, "iam.pdm.items:read": true, "iam.bom.boms:read": true });
      const engineer = await makeUser(helix.id);
      await assign(await roleWith([["iam.pdm.items", "read"]]), engineer);
      assert.deepEqual(await ask(await loginAs(engineer), wanted), { "ai.chat:execute": false, "iam.pdm.items:read": true, "iam.bom.boms:read": false });
      assert.deepEqual(await ask(reader, ["not a permission", "ai.chat:execute"]), { "ai.chat:execute": false });
    });

    test("leaves out what it cannot judge and refuses nothing for odd input", async () => {
      const r = await readable(reader, ["iam.no-such-module", "DROP TABLE", "iam.pdm"]);
      assert.deepEqual(Object.keys(r), ["iam.pdm"]);
      assert.equal(r["iam.pdm"], false);
      assert.deepEqual((await call("GET", "/api/workspace/readable", reader)).body, { readable: {}, permissions: {} });
    });
  });

  describe("tenant boundary", () => {
    test("reports the caller's own tenant", async () => {
      const res = await call("GET", "/api/workspace", admin);
      assert.equal(res.body.tenant.code, "helix");
      assert.equal(res.body.user.username, "admin");
    });

    test("a user of another tenant is told about their own tenant only", async () => {
      const person = await makeUser(other.id);
      const token = await loginAs(person);
      const res = await call("GET", "/api/workspace", token);
      assert.equal(res.status, 200);
      assert.equal(res.body.tenant.id, other.id);
      assert.equal(res.body.tenant.name, "Other Workspace Co");
      assert.doesNotMatch(JSON.stringify(res.body), /Helix/);
    });

    test("only a platform administrator can look at another tenant's workspace", async () => {
      const switched = await inTenant(call, admin, other.id, () => call("GET", "/api/workspace", admin));
      assert.equal(switched.status, 200);
      assert.equal(switched.body.tenant.id, other.id);
      const denied = await call("POST", `/api/tenants/${other.id}/select`, reader);
      assert.equal(denied.status, 403);
      // Naming the other customer on the request itself is ignored: the reader still sees only their own workspace.
      const named = await call("GET", `/api/workspace?tenantId=${other.id}`, reader);
      assert.notEqual(named.body?.tenant?.id, other.id);
    });
  });
});
