// INC-21 stage 5: inspection grants on the Quality Engineer and Quality Manager roles, on PostgreSQL.
//
//   quality.engineer : read, create, update            on iam.manufacturing-quality.inspections (plus the INC-20 issue/action grants)
//   quality.manager  : read, create, update, execute   on the same three resources
//
// The shared test seed template is built once and outlives seed.js changes, and the seed never touches a role that
// already exists. So this suite removes the two Quality roles from its clone and re-runs the real seed, which is what a
// fresh installation (or a new tenant database) does. The last describe then plays the part of an EXISTING installation:
// roles that predate INC-21 and carry tenant customizations are left alone by the seed, and the documented manual
// steps add the inspection grants. Every seed re-run happens first, in before(): re-running the whole platform seed after a
// SECOND TENANT exists fails (an existing platform limitation unrelated to roles), so the suite creates its tenants only
// after the seed work is done. REQUIRES the dedicated PostgreSQL test instance.
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { migrate, queryAll, queryOne, run, openTestDatabase } from "../db.js";
import { seedDatabase } from "../seed.js";
import { createApp } from "../app.js";
import * as users from "../services/users.js";
import * as roles from "../services/roles.js";
import * as grants from "../services/grants.js";
import * as orgs from "../services/orgs.js";
import { checkPermission } from "../services/authorization.js";
import { Quality, Foundation } from "../services/manufacturing-quality/index.js";

const IP = "127.0.0.1";
const PW = "Inspection-Roles-21!x";
const MQ = "iam.manufacturing-quality";
const ISS = `${MQ}.issues`;
const ACT = `${MQ}.corrective-actions`;
const INS = `${MQ}.inspections`;
const API = "/api/v1/manufacturing-quality";
const REASON = "Customer concession on file, see ticket 4711";

function request(port, method, path, { token, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : null;
    const req = http.request(
      { hostname: "127.0.0.1", port, path, method, agent: false, headers: { "Content-Type": "application/json", ...(payload ? { "Content-Length": Buffer.byteLength(payload) } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) } },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => {
          let parsed = data;
          try { parsed = data ? JSON.parse(data) : null; } catch { parsed = data; }
          resolve({ status: res.statusCode, body: parsed });
        });
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe("inspection grants on the Quality roles (PostgreSQL)", () => {
  let db;
  let server;
  let port;
  let tenant;
  let otherTenant;
  let admin;
  let n = 0;
  let C, P1, P2, D, OC;
  const P = {};
  const fx = {};
  const seeded = {};
  const uid = (p) => `${p}${Date.now().toString(36)}${(n += 1)}`;
  const call = (method, path, who, body) => request(port, method, `${API}${path}`, { token: who ? P[who]?.token ?? who : undefined, body });
  const api = (method, path, who, body) => request(port, method, `/api${path}`, { token: P[who].token, body });
  const org = (kind, parent, label) => orgs.createOrganization(db, { code: uid(label.toLowerCase()), name: label, kind, parent_id: parent }, admin, IP).id;
  const roleId = (code) => queryOne(db, "SELECT id FROM roles WHERE code = ?", [code]).id;
  const permissionId = (resource, action) => queryOne(db, "SELECT p.id FROM permissions p JOIN resources r ON r.id = p.resource_id WHERE r.code = ? AND p.action = ?", [resource, action]).id;
  const grantsOf = (code) =>
    queryAll(
      db,
      `SELECT res.code AS resource, p.action, rp.effect, rp.organization_id
         FROM role_permissions rp JOIN roles r ON r.id = rp.role_id JOIN permissions p ON p.id = rp.permission_id JOIN resources res ON res.id = p.resource_id
        WHERE r.code = ? ORDER BY res.code, p.action`,
      [code]
    ).map((r) => `${r.resource}:${r.action}:${r.effect}:${Number(r.organization_id)}`);
  const grantsOfRole = (id) => grantsOf(queryOne(db, "SELECT code FROM roles WHERE id = ?", [id]).code);
  const customRole = (effects) => {
    const role = roles.createRole(db, { code: uid("custom"), name: "Custom (test)" }, admin, IP);
    for (const [resource, action, effect, organization_id] of effects) grants.grantRolePermission(db, role.id, { permission_id: permissionId(resource, action), effect, organization_id }, admin, IP);
    return role;
  };
  function person(label, roleCodes, assignedAt, userOrg = tenant, extraRoles = []) {
    const username = uid(label);
    const user = users.createUser(db, { username, email: `${username}@example.test`, employee_id: username.slice(0, 30), display_name: username, organization_id: userOrg, password: PW });
    for (const code of roleCodes) roles.assignUserRole(db, user.id, roleId(code), assignedAt, admin, IP);
    for (const [role, at] of extraRoles) roles.assignUserRole(db, user.id, role.id, at, admin, IP);
    P[label] = { id: user.id, username, token: null };
  }
  const login = async (label) => (P[label].token = (await request(port, "POST", "/api/auth/login", { body: { username: P[label].username, password: PW } })).body.token);
  const can = (label, resource, action, organizationId = 0) => checkPermission(db, P[label].id, resource, action, { organizationId }).allowed;
  const row = (label) => queryOne(db, "SELECT * FROM quality_inspections WHERE id = ?", [fx[label].id]);
  const make = (label, organization_id, { status, ...extra } = {}) => {
    const created = Quality.createInspection(db, tenant, { title: `Roles ${label}`, code: uid(`R${label}`), organization_id, sample_size: 4, ...extra }, admin, IP);
    if (status && status !== "PLANNED") run(db, "UPDATE quality_inspections SET status = ? WHERE id = ?", [status, created.id]);
    fx[label] = queryOne(db, "SELECT * FROM quality_inspections WHERE id = ?", [created.id]);
  };
  const go = (label, who, body, query = "") => call("POST", `/inspections/${fx[label].id}/transition${query}`, who, body);
  const v = (label) => Number(row(label).version);
  const newBody = (organization_id, extra = {}) => ({ title: "Created by a role holder", code: uid("RC"), organization_id, ...extra });

  // What a fresh installation does: the roles do not exist, then the real seed runs (the shared seed template is bypassed).
  function seedFresh(codes) {
    for (const code of codes) {
      const existing = queryOne(db, "SELECT id FROM roles WHERE code = ?", [code]);
      if (existing) roles.deleteRole(db, existing.id, admin, IP);
    }
    reseed();
  }
  function reseed() {
    const template = db.__seedTemplate;
    db.__seedTemplate = null;
    try {
      seedDatabase(db);
    } finally {
      db.__seedTemplate = template;
    }
  }

  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    Foundation.ensureManufacturingQualityFoundation(db);
    tenant = queryOne(db, "SELECT id FROM organizations WHERE code = 'helix'").id;
    admin = { ...queryOne(db, "SELECT id, username FROM users WHERE username = 'admin'"), tenant_id: tenant };
    seedFresh(["quality.engineer", "quality.manager"]);

    // Fresh installation: the grants, then the seed run twice more.
    const freshEngineer = grantsOf("quality.engineer");
    const freshManager = grantsOf("quality.manager");
    const idsBefore = [roleId("quality.engineer"), roleId("quality.manager")];
    reseed();
    reseed();
    seeded.fresh = { engineer: freshEngineer, manager: freshManager, afterEngineer: grantsOf("quality.engineer"), afterManager: grantsOf("quality.manager"), idsBefore, idsAfter: [roleId("quality.engineer"), roleId("quality.manager")], roleCount: Number(queryOne(db, "SELECT COUNT(*) AS c FROM roles WHERE code IN ('quality.engineer','quality.manager')").c) };

    // Existing installation: the Engineer as it was before INC-21 (no inspection grants) plus a tenant customization.
    const engineerId = roleId("quality.engineer");
    run(db, "DELETE FROM role_permissions WHERE role_id = ? AND permission_id IN (SELECT id FROM permissions WHERE resource_id = (SELECT id FROM resources WHERE code = ?))", [engineerId, INS]);
    grants.grantRolePermission(db, engineerId, { permission_id: permissionId(`${MQ}.readiness`, "read"), effect: "allow", organization_id: 0 }, admin, IP);
    const preExisting = grantsOf("quality.engineer");
    reseed();
    reseed();
    seeded.existing = { before: preExisting, after: grantsOf("quality.engineer"), sameRow: roleId("quality.engineer") === engineerId };
    // and after an administrator has added a grant by hand
    grants.grantRolePermission(db, engineerId, { permission_id: permissionId(INS, "read"), effect: "allow", organization_id: 0 }, admin, IP);
    const manual = grantsOf("quality.engineer");
    reseed();
    seeded.manual = { before: manual, after: grantsOf("quality.engineer") };
    // back to a fresh Engineer and Manager for everything else
    seedFresh(["quality.engineer", "quality.manager"]);
    seeded.restored = grantsOf("quality.engineer");

    C = org("company", tenant, "C");
    P1 = org("plant", C, "P1");
    P2 = org("plant", C, "P2");
    D = org("department", P1, "D");
    otherTenant = orgs.createOrganization(db, { code: uid("tn"), name: "Other tenant", kind: "tenant" }, admin, IP).id;
    OC = org("company", otherTenant, "OC");

    person("eng", ["quality.engineer"], P1);
    person("mgr", ["quality.manager"], P1);
    person("engD", ["quality.engineer"], D);
    person("engP2", ["quality.engineer"], P2);
    person("engC", ["quality.engineer"], C);
    person("mgrOnly", ["quality.manager"], P1);
    person("denyUser", ["quality.engineer"], C, tenant, [[customRole([[INS, "update", "deny", 0]]), P1]]);
    person("noRead", [], 0, tenant, [[customRole([[INS, "update", "allow", 0], [INS, "execute", "allow", 0]]), P1]]);
    person("foreignMgr", ["quality.manager"], OC, OC);
    person("oldEng", [], 0, tenant); // given the pre-INC-21 role in the last describe

    make("plan", P1);
    make("plan2", P1);
    make("planD", D);
    make("planP2", P2);
    make("planRoot", null);
    make("done", P1, { status: "PASSED", passed_count: 4, failed_count: 0 });
    make("prog", P1, { status: "IN_PROGRESS" });
    make("denyP1", P1);
    make("denyP2", P2);
    make("cross", P1);
    const x = Quality.createInspection(db, tenant, { title: "Foreign", code: uid("X") }, admin, IP);
    run(db, "UPDATE quality_inspections SET tenant_id = ?, organization_id = ? WHERE id = ?", [otherTenant, OC, x.id]);
    fx.x = queryOne(db, "SELECT * FROM quality_inspections WHERE id = ?", [x.id]);

    server = http.createServer(createApp(db));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    port = server.address().port;
    for (const label of Object.keys(P)) await login(label);
    P.admin = { token: (await request(port, "POST", "/api/auth/login", { body: { username: "admin", password: "HelixAdmin!42" } })).body.token };
  });
  after(() => new Promise((resolve) => server.close(resolve)));

  describe("a fresh seed", () => {
    test("the Engineer holds read, create and update on issues, corrective actions and inspections, and nothing else", () => {
      assert.deepEqual(grantsOf("quality.engineer"), [
        `${ACT}:create:allow:0`, `${ACT}:read:allow:0`, `${ACT}:update:allow:0`,
        `${INS}:create:allow:0`, `${INS}:read:allow:0`, `${INS}:update:allow:0`,
        `${ISS}:create:allow:0`, `${ISS}:read:allow:0`, `${ISS}:update:allow:0`,
      ]);
    });
    test("the Manager additionally holds execute on each of the three", () => {
      assert.deepEqual(grantsOf("quality.manager"), [
        `${ACT}:create:allow:0`, `${ACT}:execute:allow:0`, `${ACT}:read:allow:0`, `${ACT}:update:allow:0`,
        `${INS}:create:allow:0`, `${INS}:execute:allow:0`, `${INS}:read:allow:0`, `${INS}:update:allow:0`,
        `${ISS}:create:allow:0`, `${ISS}:execute:allow:0`, `${ISS}:read:allow:0`, `${ISS}:update:allow:0`,
      ]);
    });
    test("nothing is granted on the module root or on any other Quality resource", () => {
      for (const code of ["quality.engineer", "quality.manager"]) for (const g of grantsOf(code)) assert.match(g, /^iam\.manufacturing-quality\.(issues|corrective-actions|inspections):/, g);
    });
    test("no other role gained Quality grants", () => {
      const others = queryAll(
        db,
        `SELECT DISTINCT r.code FROM role_permissions rp JOIN roles r ON r.id = rp.role_id JOIN permissions p ON p.id = rp.permission_id JOIN resources res ON res.id = p.resource_id
          WHERE res.code LIKE 'iam.manufacturing-quality%' AND r.code NOT IN ('quality.engineer', 'quality.manager') AND r.code NOT LIKE 'custom%'`
      ).map((r) => r.code).sort();
      assert.deepEqual(others, ["iam.admin", "platform.admin"]);
    });
    test("running the seed again changes nothing and duplicates nothing", () => {
      assert.deepEqual(seeded.fresh.afterEngineer, seeded.fresh.engineer);
      assert.deepEqual(seeded.fresh.afterManager, seeded.fresh.manager);
      assert.deepEqual(seeded.fresh.idsAfter, seeded.fresh.idsBefore, "the roles are not recreated");
      assert.equal(seeded.fresh.roleCount, 2);
      assert.deepEqual(seeded.restored, seeded.fresh.engineer);
    });
    test("permission checks: inspections follow the approved matrix and other Quality resources stay closed", () => {
      for (const [who, execute] of [["eng", false], ["mgr", true]]) {
        for (const resource of [ISS, ACT, INS]) {
          for (const action of ["read", "create", "update"]) assert.equal(can(who, resource, action, P1), true, `${who} ${resource}:${action}`);
          assert.equal(can(who, resource, "execute", P1), execute, `${who} ${resource}:execute`);
          assert.equal(can(who, resource, "delete", P1), false, `${who} ${resource}:delete`);
        }
        for (const other of [MQ, `${MQ}.readiness`, `${MQ}.admin`, `${MQ}.metrics`, `${MQ}.summaries`, `${MQ}.overview`]) {
          for (const action of ["read", "update", "execute"]) assert.equal(can(who, other, action, P1), false, `${who} ${other}:${action}`);
        }
      }
    });
  });

  describe("what the roles can do with inspections", () => {
    test("the Engineer reads, creates and routinely works inspections, but takes no governed step", async () => {
      const created = await call("POST", "/inspections", "eng", newBody(P1, { sample_size: 4 }));
      assert.equal(created.status, 201, JSON.stringify(created.body));
      assert.equal(created.body.status, "PLANNED");
      assert.equal((await call("GET", `/inspections/${created.body.id}`, "eng")).status, 200);
      assert.equal((await call("GET", "/inspections?pageSize=50", "eng")).status, 200);
      const edited = await call("PUT", `/inspections/${created.body.id}`, "eng", { title: "Edited by the engineer", version: created.body.version });
      assert.equal(edited.status, 200, JSON.stringify(edited.body));
      const started = await call("POST", `/inspections/${created.body.id}/transition`, "eng", { action: "start", version: edited.body.version });
      assert.equal(started.status, 200);
      assert.equal(started.body.performed_by, P.eng.id);
      const passed = await call("POST", `/inspections/${created.body.id}/transition`, "eng", { action: "pass", version: started.body.version, passed_count: 4, failed_count: 0 });
      assert.equal(passed.status, 200, JSON.stringify(passed.body));
      assert.deepEqual(passed.body.allowed_transitions, [], "nothing offered once completed: reopen needs execute");
      assert.deepEqual(started.body.allowed_transitions.map((t) => t.action).sort(), ["fail", "pass"]);
      // governed steps
      assert.equal((await go("plan", "eng", { action: "cancel", version: v("plan"), reason: REASON })).status, 403);
      assert.equal((await go("plan", "eng", { action: "waive", version: v("plan"), reason: REASON })).status, 403);
      assert.equal((await go("done", "eng", { action: "reopen", version: v("done"), reason: REASON })).status, 403);
      assert.equal(row("plan").status, "PLANNED");
      assert.equal(row("done").status, "PASSED");
    });

    test("the Manager does everything the Engineer does and the governed steps as well", async () => {
      const created = await call("POST", "/inspections", "mgr", newBody(P1));
      assert.equal(created.status, 201);
      assert.equal((await call("PUT", `/inspections/${created.body.id}`, "mgr", { title: "Edited by the manager", version: created.body.version })).status, 200);
      const waived = await go("plan2", "mgr", { action: "waive", version: v("plan2"), reason: REASON });
      assert.equal(waived.status, 200, JSON.stringify(waived.body));
      assert.equal(waived.body.status, "WAIVED");
      const reopened = await go("done", "mgr", { action: "reopen", version: v("done"), reason: REASON });
      assert.equal(reopened.status, 200, JSON.stringify(reopened.body));
      assert.deepEqual(reopened.body.allowed_transitions.map((t) => t.action).sort(), ["cancel", "fail", "pass", "waive"]);
      const cancelled = await go("prog", "mgr", { action: "cancel", version: v("prog"), reason: REASON });
      assert.equal(cancelled.status, 200);
    });

    test("a role holder who lacks the grant is denied; a user with no role is denied; reading is its own grant", async () => {
      assert.equal((await call("GET", `/inspections/${fx.planRoot.id}`, "none")).status, 401, "no token");
      assert.equal((await call("POST", "/inspections", "oldEng", newBody(P1))).status, 403);
      assert.equal((await go("planD", "oldEng", { action: "start", version: 1 })).status, 404, "no read: the record is not disclosed");
      assert.equal((await call("GET", "/inspections", "oldEng")).status, 403);
    });
  });

  describe("scope, deny and tenant isolation", () => {
    test("grants apply at the assigned organization and below it, never to a parent or a sibling", async () => {
      assert.equal((await call("POST", "/inspections", "eng", newBody(D))).status, 201, "below the assignment");
      assert.equal((await call("POST", "/inspections", "eng", newBody(P1))).status, 201);
      assert.equal((await call("POST", "/inspections", "eng", newBody(P2))).status, 403, "sibling plant");
      assert.equal((await call("POST", "/inspections", "eng", newBody(C))).status, 403, "parent company");
      assert.equal((await call("POST", "/inspections", "eng", newBody(null))).status, 403, "tenant root");
      assert.equal((await call("POST", "/inspections", "engC", newBody(P2))).status, 201, "a company holder covers its plants");
      assert.equal((await call("GET", `/inspections/${fx.planP2.id}`, "eng")).status, 404);
      assert.equal((await call("GET", `/inspections/${fx.plan.id}`, "engD")).status, 404, "a department holder cannot see the plant's record");
      assert.equal((await call("GET", `/inspections/${fx.planD.id}`, "eng")).status, 200);
      assert.equal((await go("plan", "engP2", { action: "start", version: v("plan") })).status, 404, "sibling plant holder");
      assert.equal((await go("plan", "engD", { action: "start", version: v("plan") })).status, 404, "child holder");
      assert.equal(row("plan").status, "PLANNED");
    });

    test("the list shows each holder only the organizations they can read", async () => {
      const ids = async (who) => (await call("GET", "/inspections?pageSize=500", who)).body.items.map((i) => i.id);
      assert.ok((await ids("engP2")).includes(fx.planP2.id) && !(await ids("engP2")).includes(fx.plan.id));
      assert.ok((await ids("eng")).includes(fx.plan.id) && !(await ids("eng")).includes(fx.planP2.id));
    });

    test("an explicit deny beats a role grant, and only where it applies", async () => {
      assert.equal((await call("PUT", `/inspections/${fx.denyP1.id}`, "denyUser", { title: "x", version: v("denyP1") })).status, 403);
      assert.equal((await go("denyP1", "denyUser", { action: "start", version: v("denyP1") })).status, 403);
      assert.equal((await call("GET", `/inspections/${fx.denyP1.id}`, "denyUser")).status, 200, "read is still allowed");
      assert.equal((await call("PUT", `/inspections/${fx.denyP2.id}`, "denyUser", { title: "Allowed in P2", version: v("denyP2") })).status, 200);
      assert.equal((await call("POST", "/inspections", "denyUser", newBody(P1))).status, 201, "create was not denied");
    });

    test("another tenant is blocked in both directions, and administrators have no bypass across tenants", async () => {
      assert.equal((await go("cross", "foreignMgr", { action: "start", version: 1 })).status, 404);
      assert.equal((await call("GET", `/inspections/${fx.cross.id}`, "foreignMgr")).status, 404);
      assert.equal((await call("POST", "/inspections", "foreignMgr", newBody(P1))).status, 400);
      assert.equal((await go("x", "mgr", { action: "start", version: 1 })).status, 404);
      assert.equal((await go("x", "admin", { action: "start", version: 1 })).status, 404);
      assert.equal((await call("POST", "/inspections", "mgr", newBody(OC))).status, 400);
      assert.equal(row("cross").status, "PLANNED");
    });

    test("the transition route still needs read as well as the action's permission", async () => {
      assert.equal(can("noRead", INS, "update", P1), true);
      assert.equal(can("noRead", INS, "read", P1), false);
      assert.equal((await go("cross", "noRead", { action: "start", version: v("cross") })).status, 404);
      assert.equal((await go("cross", "noRead", { action: "cancel", version: v("cross"), reason: REASON })).status, 404);
      assert.equal(row("cross").status, "PLANNED");
    });

    test("request parameters cannot move the decision away from the persisted organization", async () => {
      const q = `?organization_id=${P1}&organizationId=${P1}&tenant_id=${tenant}`;
      assert.equal((await go("planP2", "eng", { action: "start", version: v("planP2"), organization_id: P1 }, q)).status, 404);
      assert.equal((await call("POST", `/inspections${q}`, "eng", newBody(P2, { organization_id: P2 }))).status, 403);
      assert.equal((await go("planP2", "engP2", { action: "start", version: v("planP2"), organization_id: P1 }, `?organization_id=${P1}`)).status, 200);
    });

    test("issue and corrective-action permissions are unchanged by the new grants", async () => {
      const raised = await call("POST", "/issues", "eng", { title: "Engineer issue", code: uid("QI"), severity: "LOW", organization_id: P1 });
      assert.equal(raised.status, 201, JSON.stringify(raised.body));
      const cancel = await call("POST", `/issues/${raised.body.code}/transition`, "eng", { action: "cancel", version: raised.body.version, reason: REASON });
      assert.equal(cancel.status, 403, "the engineer still cannot cancel an issue");
      assert.equal((await call("GET", "/readiness", "eng")).status, 403);
      assert.equal((await call("GET", "/config", "mgr")).status, 403);
    });
  });

  describe("an existing installation", () => {
    let oldRole;
    test("roles that already exist are neither overwritten nor reconciled by the seed", () => {
      assert.equal(seeded.existing.before.some((g) => g.startsWith(INS)), false, "fixture: the pre-INC-21 Engineer has no inspection grants");
      assert.deepEqual(seeded.existing.after, seeded.existing.before, "no inspection grant appeared and the customization survived");
      assert.ok(seeded.existing.after.includes(`${MQ}.readiness:read:allow:0`));
      assert.equal(seeded.existing.sameRow, true, "same role row, not deleted and recreated");
      assert.equal(seeded.existing.after.filter((g) => g.startsWith(ISS) || g.startsWith(ACT)).length, 6, "INC-20 grants intact");
    });

    test("a hand-added grant is kept and the seed adds nothing next to it", () => {
      assert.deepEqual(seeded.manual.after, seeded.manual.before);
      assert.deepEqual(seeded.manual.after.filter((g) => g.startsWith(INS)), [`${INS}:read:allow:0`]);
    });

    test("a holder of a pre-INC-21 Engineer has no inspection access until the grants are added by hand", async () => {
      // The same shape as the pre-INC-21 Engineer: issue and action grants, plus a tenant customization.
      oldRole = customRole([[ISS, "read", "allow", 0], [ISS, "create", "allow", 0], [ISS, "update", "allow", 0], [ACT, "read", "allow", 0], [ACT, "create", "allow", 0], [ACT, "update", "allow", 0], [`${MQ}.readiness`, "read", "allow", 0]]);
      roles.assignUserRole(db, P.oldEng.id, oldRole.id, P1, admin, IP);
      assert.equal(can("oldEng", INS, "read", P1), false);
      assert.equal((await call("GET", "/inspections", "oldEng")).status, 403);
      assert.equal((await call("POST", "/inspections", "oldEng", newBody(P1))).status, 403);
      assert.equal(can("oldEng", ISS, "create", P1), true, "issue work is unaffected");
    });

    test("the documented manual steps (POST /api/roles/:id/permissions, one grant at a time) enable exactly the approved actions", async () => {
      for (const action of ["read", "create", "update"]) {
        const res = await api("POST", `/roles/${oldRole.id}/permissions`, "admin", { permission_id: permissionId(INS, action), effect: "allow", organization_id: 0 });
        assert.equal(res.status, 201, `${action}: ${JSON.stringify(res.body)}`);
      }
      assert.equal((await call("GET", "/inspections", "oldEng")).status, 200);
      const created = await call("POST", "/inspections", "oldEng", newBody(P1));
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const started = await call("POST", `/inspections/${created.body.id}/transition`, "oldEng", { action: "start", version: created.body.version });
      assert.equal(started.status, 200);
      assert.equal((await call("POST", `/inspections/${created.body.id}/transition`, "oldEng", { action: "cancel", version: started.body.version, reason: REASON })).status, 403, "execute was not added");
      assert.equal(grantsOfRole(oldRole.id).filter((g) => g.startsWith(INS)).length, 3);
      assert.ok(grantsOfRole(oldRole.id).includes(`${MQ}.readiness:read:allow:0`), "the customization is still there");
    });
  });
});
