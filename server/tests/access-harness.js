// Shared set-up for the module-level access tests (not itself a test: the runner only picks up *.test.js).
//
// Builds the same small world as access-control-http.test.js and starts the real app on a random port:
//
//        tenant (helix)
//        |-- ENG ---- DESIGN
//        '-- MFG
//
//   designer   holds the editor role in DESIGN        englead   holds it in ENG (reaches DESIGN too)
//   mfg        holds it in MFG                         nobody    has no role at all
//   custadmin  holds editor + access administration at the tenant root (the customer's administrator)
//
// `grants` lists the permission areas the editor role gets, for example { "iam.bom.boms": ["read", "create"] }.
import http from "node:http";
import { migrate, openTestDatabase, queryOne, run } from "../db.js";
import { seedDatabase } from "../seed.js";
import { ensureModuleResources } from "../modules/bootstrap.js";
import { createApp } from "../app.js";
import * as users from "../services/users.js";
import * as roles from "../services/roles.js";

const PASSWORD = "AclHarness!4242";
const ALL = ["read", "create", "update", "delete"];

function listen(app) {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

function request(port, method, path, { token, body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    // A string body is sent as it is (plain text, for example an X12 document); anything else as JSON.
    const payload = body ? (typeof body === "string" ? body : JSON.stringify(body)) : null;
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method,
        headers: {
          ...(payload !== null ? { "Content-Type": typeof body === "string" ? "text/plain" : "application/json", "Content-Length": Buffer.byteLength(payload) } : {}),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...headers,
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

export async function startAccessHarness({ prefix, grants, supervisorGrants = null }) {
  const db = openTestDatabase();
  migrate(db);
  seedDatabase(db);
  ensureModuleResources(db); // modules added by the scaffold create their own resources
  const tenant = queryOne(db, "SELECT id FROM organizations WHERE code = 'helix'").id;
  const org = (code, parentId) => {
    run(db, "INSERT INTO organizations (code, name, kind, parent_id, tenant_id, status) VALUES (?, ?, 'department', ?, ?, 'active')", [`${prefix}-${code}`, code, parentId, tenant]);
    return Number(queryOne(db, "SELECT id FROM organizations WHERE code = ?", [`${prefix}-${code}`]).id);
  };
  const ENG = org("eng", tenant);
  const DESIGN = org("design", ENG);
  const MFG = org("mfg", tenant);

  const permission = (resource, action) => {
    const row = queryOne(db, "SELECT p.id FROM permissions p JOIN resources r ON r.id = p.resource_id WHERE r.code = ? AND p.action = ?", [resource, action]);
    if (!row) throw new Error(`unknown permission ${resource}:${action}`);
    return row.id;
  };
  const grant = (roleId, resource, actions) => {
    for (const action of actions) run(db, "INSERT INTO role_permissions (role_id, permission_id, effect, organization_id) VALUES (?, ?, 'allow', 0)", [roleId, permission(resource, action)]);
  };
  const editor = roles.createRole(db, { code: `${prefix}.editor`, name: `${prefix}.editor`, description: "" }, null, null);
  const admin = roles.createRole(db, { code: `${prefix}.admin`, name: `${prefix}.admin`, description: "" }, null, null);
  for (const [resource, actions] of Object.entries(grants)) {
    grant(editor.id, resource, actions === "all" ? ALL : actions);
    grant(admin.id, resource, actions === "all" ? ALL : actions);
  }
  grant(admin.id, "iam.access.grants", ["read", "create", "delete"]);
  grant(admin.id, "iam.access.shares", ["read", "create", "delete"]);
  grant(admin.id, "iam.access.explain", ["read"]);

  let seq = 900;
  const names = {};
  const makeUser = (key, organizationId, role, assignedAt) => {
    const name = `${prefix}.${key}`;
    const user = users.createUser(db, { username: name, email: `${name}@harness.example`, employee_id: `H${prefix.replace(/\W/g, "").toUpperCase()}${++seq}`, display_name: name, organization_id: organizationId, password: PASSWORD });
    if (role) roles.assignUserRole(db, user.id, role.id, assignedAt, null, null);
    names[key] = name;
    return user;
  };
  const people = {
    designer: makeUser("designer", DESIGN, editor, DESIGN),
    englead: makeUser("englead", ENG, editor, ENG),
    mfg: makeUser("mfg", MFG, editor, MFG),
    nobody: makeUser("nobody", MFG, null, 0),
    custadmin: makeUser("custadmin", tenant, admin, tenant),
  };

  // Optional: one more role, held only by the engineering lead (for example a supervisor right the other users lack).
  if (supervisorGrants) {
    const supervisor = roles.createRole(db, { code: `${prefix}.supervisor`, name: `${prefix}.supervisor`, description: "" }, null, null);
    for (const [resource, actions] of Object.entries(supervisorGrants)) grant(supervisor.id, resource, actions === "all" ? ALL : actions);
    roles.assignUserRole(db, people.englead.id, supervisor.id, ENG, null, null);
  }

  const { server, port } = await listen(createApp(db));
  const token = {};
  for (const key of Object.keys(people)) {
    token[key] = (await request(port, "POST", "/api/auth/login", { body: { username: names[key], password: PASSWORD } })).body.token;
  }
  token.platform = (await request(port, "POST", "/api/auth/login", { body: { username: "admin", password: "HelixAdmin!42" } })).body.token;

  return {
    db,
    port,
    tenant,
    ENG,
    DESIGN,
    MFG,
    people,
    api: (who, method, path, body) => request(port, method, path, { token: token[who], body }),
    raw: (method, path, body, headers) => request(port, method, path, { body, headers }),
    staffToken: token,
    close: () => {
      server.close();
      db.close();
    },
  };
}
