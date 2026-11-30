process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { migrate, openTestDatabase, queryOne, run } from "../db.js";
import { seedDatabase } from "../seed.js";
import { createApp } from "../app.js";
import * as users from "../services/users.js";
import * as roles from "../services/roles.js";

// The same access rules, exercised through the real routes: real logins, the real route guards and the request
// context that carries the signed-in user into the services.
//
//        tenant (helix)
//        ├── ENG ── DESIGN
//        └── MFG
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
          ...(payload !== null ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed = text;
          try {
            parsed = text ? JSON.parse(text) : null;
          } catch {
            parsed = text;
          }
          resolve({ status: res.statusCode, body: parsed });
        });
      }
    );
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

describe("access control over HTTP", () => {
  let db;
  let server;
  let port;
  let tenant;
  let ENG;
  let DESIGN;
  let MFG;
  const token = {};
  const created = {};
  const PASSWORD = "AclHttp!4242";
  let employeeSeq = 500;

  const org = (code, parentId) => {
    run(db, "INSERT INTO organizations (code, name, kind, parent_id, tenant_id, status) VALUES (?, ?, 'department', ?, ?, 'active')", [code, code, parentId, tenant]);
    return Number(queryOne(db, "SELECT id FROM organizations WHERE code = ?", [code]).id);
  };
  const permission = (resource, action) => queryOne(db, "SELECT p.id FROM permissions p JOIN resources r ON r.id = p.resource_id WHERE r.code = ? AND p.action = ?", [resource, action]).id;
  const grant = (roleId, resource, actions) => {
    for (const action of actions) run(db, "INSERT INTO role_permissions (role_id, permission_id, effect, organization_id) VALUES (?, ?, 'allow', 0)", [roleId, permission(resource, action)]);
  };
  const makeUser = (name, organizationId, role, assignedAt) => {
    const user = users.createUser(db, { username: name, email: `${name}@http.example`, employee_id: `HTTP${++employeeSeq}`, display_name: name, organization_id: organizationId, password: PASSWORD });
    if (role) roles.assignUserRole(db, user.id, role.id, assignedAt, null, null);
    return user;
  };
  const login = async (name) => (await request(port, "POST", "/api/auth/login", { body: { username: name, password: PASSWORD } })).body.token;
  const api = (name, method, path, body) => request(port, method, path, { token: token[name], body });

  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    tenant = queryOne(db, "SELECT id FROM organizations WHERE code = 'helix'").id;
    ENG = org("http-eng", tenant);
    DESIGN = org("http-design", ENG);
    MFG = org("http-mfg", tenant);

    const editor = roles.createRole(db, { code: "http.editor", name: "http.editor", description: "" }, null, null);
    grant(editor.id, "iam.pdm.items", ["read", "create", "update", "delete"]);
    grant(editor.id, "iam.pdm.revisions", ["read", "create", "update", "delete"]);
    grant(editor.id, "iam.pdm.whereused", ["read"]);
    grant(editor.id, "iam.pdm.structure", ["read"]);
    const admin = roles.createRole(db, { code: "http.access.admin", name: "http.access.admin", description: "" }, null, null);
    grant(admin.id, "iam.pdm.items", ["read", "create", "update", "delete"]);
    grant(admin.id, "iam.access.grants", ["read", "create", "delete"]);
    grant(admin.id, "iam.access.shares", ["read", "create", "delete"]);
    grant(admin.id, "iam.access.explain", ["read"]);

    makeUser("http.designer", DESIGN, editor, DESIGN);
    makeUser("http.englead", ENG, editor, ENG);
    makeUser("http.mfg", MFG, editor, MFG);
    makeUser("http.nobody", MFG, null, 0);
    makeUser("http.custadmin", tenant, admin, tenant); // a customer administrator: roles held at the tenant root

    const started = await listen(createApp(db));
    server = started.server;
    port = started.port;
    for (const name of ["http.designer", "http.englead", "http.mfg", "http.nobody", "http.custadmin"]) token[name] = await login(name);
    token.platform = (await request(port, "POST", "/api/auth/login", { body: { username: "admin", password: "HelixAdmin!42" } })).body.token;
  });

  after(() => {
    server?.close();
    db?.close();
  });

  const numbers = (response) => (response.body.items || []).map((i) => i.item_number).sort();

  test("a department user reaches their own department's records without naming an organization", async () => {
    const design = await api("http.designer", "POST", "/api/v1/pdm/items", { item_number: "HTTP-DESIGN-1", name: "design part" });
    assert.equal(design.status, 201, JSON.stringify(design.body));
    assert.equal(design.body.organization_id, DESIGN, "owned by the creator's department");
    created.design = design.body;
    const mfg = await api("http.mfg", "POST", "/api/v1/pdm/items", { item_number: "HTTP-MFG-1", name: "mfg part" });
    assert.equal(mfg.status, 201);
    created.mfg = mfg.body;
    const eng = await api("http.englead", "POST", "/api/v1/pdm/items", { item_number: "HTTP-ENG-1", name: "eng part" });
    assert.equal(eng.status, 201);
    created.eng = eng.body;
  });

  test("lists are filtered by department: parents see below, siblings and others see nothing of it", async () => {
    assert.deepEqual(numbers(await api("http.designer", "GET", "/api/v1/pdm/items?pageSize=200")), ["HTTP-DESIGN-1"]);
    assert.deepEqual(numbers(await api("http.englead", "GET", "/api/v1/pdm/items?pageSize=200")), ["HTTP-DESIGN-1", "HTTP-ENG-1"]);
    assert.deepEqual(numbers(await api("http.mfg", "GET", "/api/v1/pdm/items?pageSize=200")), ["HTTP-MFG-1"]);
    const all = numbers(await api("http.custadmin", "GET", "/api/v1/pdm/items?pageSize=200"));
    assert.ok(["HTTP-DESIGN-1", "HTTP-ENG-1", "HTTP-MFG-1"].every((n) => all.includes(n)));
    const platform = numbers(await api("platform", "GET", "/api/v1/pdm/items?pageSize=500"));
    assert.ok(["HTTP-DESIGN-1", "HTTP-ENG-1", "HTTP-MFG-1"].every((n) => platform.includes(n)), "an everywhere-scoped administrator sees every department");
  });

  test("a user with no role is refused at the door", async () => {
    assert.equal((await api("http.nobody", "GET", "/api/v1/pdm/items")).status, 403);
    assert.equal((await api("http.nobody", "POST", "/api/v1/pdm/items", { item_number: "HTTP-X", name: "x" })).status, 403);
  });

  test("a record in another department cannot be read, changed or deleted, and looks absent", async () => {
    assert.equal((await api("http.mfg", "GET", `/api/v1/pdm/items/${created.eng.id}`)).status, 404);
    assert.equal((await api("http.mfg", "PUT", `/api/v1/pdm/items/${created.eng.id}`, { name: "hijack" })).status, 404);
    assert.equal((await api("http.mfg", "DELETE", `/api/v1/pdm/items/${created.eng.id}`)).status, 404);
    assert.equal((await api("http.designer", "GET", `/api/v1/pdm/items/${created.eng.id}`)).status, 404, "a child department cannot see its parent");
    assert.equal((await api("http.englead", "GET", `/api/v1/pdm/items/${created.design.id}`)).status, 200, "a parent can see its child");
  });

  test("creating in a department you do not belong to is forbidden", async () => {
    assert.equal((await api("http.mfg", "POST", "/api/v1/pdm/items", { item_number: "HTTP-BAD", name: "x", organization_id: ENG })).status, 403);
  });

  test("revisions are hidden along with their item", async () => {
    const revision = await api("http.englead", "POST", `/api/v1/pdm/items/${created.eng.id}/revisions`, { revision_number: "REV-A" });
    assert.equal(revision.status, 201, JSON.stringify(revision.body));
    assert.equal((await api("http.englead", "GET", `/api/v1/pdm/items/${created.eng.id}/revisions`)).body.items.length, 1);
    assert.equal((await api("http.mfg", "GET", `/api/v1/pdm/items/${created.eng.id}/revisions`)).status === 404 || (await api("http.mfg", "GET", `/api/v1/pdm/items/${created.eng.id}/revisions`)).body.items?.length === 0, true);
    assert.equal((await api("http.mfg", "POST", `/api/v1/pdm/items/${created.eng.id}/revisions`, { revision_number: "REV-B" })).status, 404);
  });

  test("structure, where-used and relationships never reveal a hidden item, but report that something is restricted", async () => {
    // The engineering lead puts the design part under their assembly.
    const link = await api("http.englead", "POST", "/api/v1/pdm/relationships", { relationship_type: "PRODUCT_HAS_PART", source_id: String(created.eng.id), target_id: String(created.design.id) });
    assert.equal(link.status, 201, JSON.stringify(link.body));

    const structure = await api("http.englead", "GET", `/api/v1/pdm/items/${created.eng.id}/structure`);
    assert.equal(structure.status, 200);
    assert.equal(structure.body.restricted_count, 0);
    assert.ok(JSON.stringify(structure.body).includes("HTTP-DESIGN-1"), "a parent sees its child");

    // The designer can see the part but not the assembly above it.
    const whereUsed = await api("http.designer", "GET", `/api/v1/pdm/items/${created.design.id}/where-used`);
    assert.equal(whereUsed.status, 200, JSON.stringify(whereUsed.body));
    assert.ok(!JSON.stringify(whereUsed.body).includes("HTTP-ENG-1"), "the assembly in another department is not described");
    assert.equal(whereUsed.body.restricted_count, 1, "but the designer is told a restricted consumer exists");
    assert.equal((await api("http.englead", "GET", `/api/v1/pdm/items/${created.design.id}/where-used`)).body.restricted_count, 0);

    // The link itself is invisible to someone who cannot see its source.
    const designerLinks = await api("http.designer", "GET", "/api/v1/pdm/relationships?pageSize=200");
    assert.equal(designerLinks.status, 200);
    assert.ok(!JSON.stringify(designerLinks.body).includes(`"source_id":"${created.eng.id}"`));
    assert.ok((await api("http.englead", "GET", "/api/v1/pdm/relationships?pageSize=200")).body.items.length >= 1);
  });

  test("a user cannot link an item they cannot see, or change the structure of one they cannot edit", async () => {
    // eng lead cannot see the manufacturing item, so cannot attach it.
    assert.equal((await api("http.englead", "POST", "/api/v1/pdm/relationships", { relationship_type: "PRODUCT_HAS_PART", source_id: String(created.eng.id), target_id: String(created.mfg.id) })).status, 404);
    // the manufacturing user cannot attach anything under the engineering assembly.
    assert.equal((await api("http.mfg", "POST", "/api/v1/pdm/relationships", { relationship_type: "PRODUCT_HAS_PART", source_id: String(created.eng.id), target_id: String(created.mfg.id) })).status, 404);
  });

  describe("administering access", () => {
    test("only the customer's administrators can manage access", async () => {
      assert.equal((await api("http.designer", "GET", "/api/v1/access/user-grants")).status, 403);
      assert.equal((await api("http.designer", "POST", "/api/v1/access/shares", { objectType: "pdm_item", objectId: created.design.id, subjectType: "user", subjectId: 1, canView: true })).status, 403);
      assert.equal((await api("http.custadmin", "GET", "/api/v1/access/object-types")).status, 200);
    });

    test("a share opens one record to a user in another department, then revoking closes it", async () => {
      const mfgUser = queryOne(db, "SELECT id FROM users WHERE username = 'http.mfg'");
      assert.equal((await api("http.mfg", "GET", `/api/v1/pdm/items/${created.eng.id}`)).status, 404);
      const share = await api("http.custadmin", "POST", "/api/v1/access/shares", { objectType: "pdm_item", objectId: created.eng.id, subjectType: "user", subjectId: mfgUser.id, canView: true });
      assert.equal(share.status, 201, JSON.stringify(share.body));
      assert.equal((await api("http.mfg", "GET", `/api/v1/pdm/items/${created.eng.id}`)).status, 200);
      assert.ok(numbers(await api("http.mfg", "GET", "/api/v1/pdm/items?pageSize=200")).includes("HTTP-ENG-1"));
      assert.equal((await api("http.mfg", "PUT", `/api/v1/pdm/items/${created.eng.id}`, { name: "x" })).status, 403, "view only");
      assert.equal((await api("http.custadmin", "DELETE", `/api/v1/access/shares/${share.body.id}`)).status, 200);
      assert.equal((await api("http.mfg", "GET", `/api/v1/pdm/items/${created.eng.id}`)).status, 404);
    });

    test("a direct grant gives a role-less user access to one department, and a block takes it away", async () => {
      const nobody = queryOne(db, "SELECT id FROM users WHERE username = 'http.nobody'");
      assert.equal((await api("http.nobody", "GET", "/api/v1/pdm/items")).status, 403);
      const grantResponse = await api("http.custadmin", "POST", "/api/v1/access/user-grants", { userId: nobody.id, resource: "iam.pdm.items", action: "read", organizationId: MFG });
      assert.equal(grantResponse.status, 201, JSON.stringify(grantResponse.body));
      assert.deepEqual(numbers(await api("http.nobody", "GET", "/api/v1/pdm/items?pageSize=200")), ["HTTP-MFG-1"]);
      const block = await api("http.custadmin", "POST", "/api/v1/access/user-grants", { userId: nobody.id, resource: "iam.pdm.items", action: "read", organizationId: MFG, effect: "deny" });
      assert.equal(block.status, 201);
      assert.deepEqual(numbers(await api("http.nobody", "GET", "/api/v1/pdm/items?pageSize=200")), [], "a block wins over the grant");
      assert.equal((await api("http.custadmin", "DELETE", `/api/v1/access/user-grants/${block.body.id}`)).status, 200);
      assert.equal((await api("http.custadmin", "DELETE", `/api/v1/access/user-grants/${grantResponse.body.id}`)).status, 200);
    });

    test("explain shows the deciding roles and departments", async () => {
      const lead = queryOne(db, "SELECT id FROM users WHERE username = 'http.englead'");
      const explained = await api("http.custadmin", "GET", `/api/v1/access/explain?userId=${lead.id}&resource=iam.pdm.items&action=read&objectType=pdm_item&objectId=${created.design.id}`);
      assert.equal(explained.status, 200, JSON.stringify(explained.body));
      assert.equal(explained.body.decision.allowed, true);
      assert.ok(explained.body.matches.some((m) => m.role === "http.editor"));
      assert.ok(explained.body.scope.allow_organizations.includes(DESIGN));
    });

    test("every grant and share change is in the audit trail", async () => {
      const rows = db && queryOne(db, "SELECT COUNT(*) AS c FROM audit_logs WHERE action IN ('access.share.create', 'access.grant.create', 'access.share.delete', 'access.grant.delete')");
      assert.ok(Number(rows.c) >= 4);
    });
  });
});
