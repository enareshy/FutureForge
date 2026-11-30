// The Quality Engineer and Quality Manager roles (INC-20A), on PostgreSQL.
//
// The roles are seeded with exactly these grants, on the two leaf Quality resources only:
//   quality.engineer : read, create, update            on issues, corrective actions and (INC-21 stage 5) inspections
//   quality.manager  : read, create, update, execute   on issues, corrective actions and inspections
// Users in these tests hold only the role being tested (no other grants). REQUIRES the dedicated PostgreSQL test
// instance.
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { migrate, queryAll, queryOne, run, openTestDatabase } from "../db.js";
import { seedDatabase } from "../seed.js";
import { createApp } from "../app.js";
import * as users from "../services/users.js";
import * as roles from "../services/roles.js";
import { checkPermission } from "../services/authorization.js";
import { Quality, Foundation } from "../services/manufacturing-quality/index.js";

const IP = "127.0.0.1";
const PW = "Quality-Roles-19!x";
const ISS = "iam.manufacturing-quality.issues";
const ACT = "iam.manufacturing-quality.corrective-actions";
const INS = "iam.manufacturing-quality.inspections";
const API = "/api/v1/manufacturing-quality";

function request(port, method, path, { token, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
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

describe("Quality Engineer and Quality Manager roles (PostgreSQL)", () => {
  let db;
  let server;
  let port;
  let tenant;
  let admin;
  let n = 0;
  const uid = (p) => `${p}${Date.now().toString(36)}${(n += 1)}`;
  const call = (method, path, token, body) => request(port, method, `${API}${path}`, { token, body });
  const grantsOf = (code) =>
    queryAll(
      db,
      `SELECT res.code AS resource, p.action, rp.effect, rp.organization_id
         FROM role_permissions rp JOIN roles r ON r.id = rp.role_id JOIN permissions p ON p.id = rp.permission_id JOIN resources res ON res.id = p.resource_id
        WHERE r.code = ? ORDER BY res.code, p.action`,
      [code]
    ).map((r) => `${r.resource}:${r.action}:${r.effect}:${Number(r.organization_id)}`);

  function person(label, roleCodes, { orgId = 0, userOrg = null } = {}) {
    const username = uid(label);
    const user = users.createUser(db, { username, email: `${username}@example.test`, employee_id: username.slice(0, 30), display_name: username, organization_id: userOrg ?? tenant, password: PW });
    for (const code of roleCodes) roles.assignUserRole(db, user.id, queryOne(db, "SELECT id FROM roles WHERE code = ?", [code]).id, orgId, admin, IP);
    return { id: user.id, username, actor: { id: user.id, username, tenant_id: userOrg ?? tenant }, token: null };
  }
  const login = async (p) => ((p.token = (await request(port, "POST", "/api/auth/login", { body: { username: p.username, password: PW } })).body.token), p);
  const newIssue = (extra = {}) => Quality.createQualityIssue(db, tenant, { title: "Role issue", code: uid("QR"), severity: "LOW", ...extra }, admin, IP);
  const can = (p, resource, action, organizationId = 0) => checkPermission(db, p.id, resource, action, { organizationId }).allowed;

  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    Foundation.ensureManufacturingQualityFoundation(db);
    tenant = queryOne(db, "SELECT id FROM organizations WHERE code = 'helix'").id;
    admin = { ...queryOne(db, "SELECT id, username FROM users WHERE username = 'admin'"), tenant_id: tenant };
    // The shared seed template can predate the current seed, and the seed never touches an existing role. Remove the two
    // roles and run the real seed so the definitions under test are the ones a fresh installation gets.
    for (const code of ["quality.engineer", "quality.manager"]) roles.deleteRole(db, queryOne(db, "SELECT id FROM roles WHERE code = ?", [code]).id, admin, IP);
    const template = db.__seedTemplate;
    db.__seedTemplate = null;
    try { seedDatabase(db); } finally { db.__seedTemplate = template; }
    const app = createApp(db);
    server = http.createServer(app);
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    port = server.address().port;
  });
  after(() => new Promise((resolve) => server.close(resolve)));

  describe("the seeded definitions", () => {
    test("exist exactly once, with a name and description", () => {
      for (const code of ["quality.engineer", "quality.manager"]) {
        const rows = queryAll(db, "SELECT name, description FROM roles WHERE code = ?", [code]);
        assert.equal(rows.length, 1, code);
        assert.ok(rows[0].name && rows[0].description);
      }
    });

    test("the Engineer holds read, create and update on issues, corrective actions and inspections, and nothing else", () => {
      assert.deepEqual(grantsOf("quality.engineer"), [
        `${ACT}:create:allow:0`, `${ACT}:read:allow:0`, `${ACT}:update:allow:0`,
        `${INS}:create:allow:0`, `${INS}:read:allow:0`, `${INS}:update:allow:0`,
        `${ISS}:create:allow:0`, `${ISS}:read:allow:0`, `${ISS}:update:allow:0`,
      ]);
    });

    test("the Manager holds read, create, update and execute on those three resources, and nothing else", () => {
      assert.deepEqual(grantsOf("quality.manager"), [
        `${ACT}:create:allow:0`, `${ACT}:execute:allow:0`, `${ACT}:read:allow:0`, `${ACT}:update:allow:0`,
        `${INS}:create:allow:0`, `${INS}:execute:allow:0`, `${INS}:read:allow:0`, `${INS}:update:allow:0`,
        `${ISS}:create:allow:0`, `${ISS}:execute:allow:0`, `${ISS}:read:allow:0`, `${ISS}:update:allow:0`,
      ]);
    });

    test("neither role is granted on the module root or on any other resource", () => {
      for (const code of ["quality.engineer", "quality.manager"]) {
        for (const g of grantsOf(code)) assert.match(g, /^iam\.manufacturing-quality\.(issues|corrective-actions|inspections):/, g);
      }
    });

    test("no other role gained Quality grants from the seed", () => {
      const others = queryAll(
        db,
        `SELECT DISTINCT r.code FROM role_permissions rp JOIN roles r ON r.id = rp.role_id JOIN permissions p ON p.id = rp.permission_id JOIN resources res ON res.id = p.resource_id
          WHERE res.code LIKE 'iam.manufacturing-quality%' AND r.code NOT IN ('quality.engineer', 'quality.manager')`
      ).map((r) => r.code).sort();
      assert.deepEqual(others, ["iam.admin", "platform.admin"], "only the administrators' existing module-root inheritance");
    });
  });

  describe("what each role can and cannot do", () => {
    test("permission checks: Engineer read, create, update; Manager also execute; neither reaches other Quality resources", () => {
      const eng = person("eng", ["quality.engineer"]);
      const mgr = person("mgr", ["quality.manager"]);
      for (const res of [ISS, ACT, INS]) {
        for (const action of ["read", "create", "update"]) {
          assert.equal(can(eng, res, action), true, `engineer ${res}:${action}`);
          assert.equal(can(mgr, res, action), true, `manager ${res}:${action}`);
        }
        assert.equal(can(eng, res, "execute"), false);
        assert.equal(can(eng, res, "delete"), false);
        assert.equal(can(mgr, res, "execute"), true);
        assert.equal(can(mgr, res, "delete"), false);
      }
      for (const other of ["iam.manufacturing-quality.readiness", "iam.manufacturing-quality.admin", "iam.manufacturing-quality.metrics", "iam.change.requests", "iam.workflow.approvals"]) {
        for (const action of ["read", "update", "execute"]) {
          assert.equal(can(eng, other, action), false, `engineer ${other}:${action}`);
          assert.equal(can(mgr, other, action), false, `manager ${other}:${action}`);
        }
      }
    });

    test("a user holding only the Engineer role can read, raise and progress records but not take governed steps", async () => {
      const eng = await login(person("eng", ["quality.engineer"]));
      const raised = await call("POST", "/issues", eng.token, { title: "Raised by the engineer", code: uid("QR"), severity: "LOW" });
      assert.equal(raised.status, 201, JSON.stringify(raised.body));
      assert.equal(raised.body.detected_by, eng.id);
      assert.equal((await call("GET", `/issues/${raised.body.code}`, eng.token)).status, 200);
      assert.equal((await call("GET", "/issues?pageSize=5", eng.token)).status, 200);
      const action = await call("POST", "/corrective-actions", eng.token, { quality_issue_id: raised.body.id, title: "Engineer action", code: uid("CR"), owner_user_id: eng.id });
      assert.equal(action.status, 201, JSON.stringify(action.body));
      assert.equal((await call("GET", "/corrective-actions?pageSize=5", eng.token)).status, 200);
      const started = await call("POST", `/corrective-actions/${action.body.code}/transition`, eng.token, { action: "start", version: action.body.version });
      assert.equal(started.status, 200);
      const inv = await call("POST", `/issues/${raised.body.code}/transition`, eng.token, { action: "start_investigation", version: raised.body.version });
      assert.equal(inv.status, 200);
      // what the console would offer them: routine actions only
      const offered = (await call("GET", `/issues/${raised.body.code}`, eng.token)).body.allowed_transitions.map((x) => x.action);
      assert.ok(offered.includes("resolve") && !offered.includes("cancel") && !offered.includes("close") && !offered.includes("reopen"));
      // governed steps are refused
      for (const [path, body] of [
        [`/issues/${raised.body.code}/transition`, { action: "cancel", version: inv.body.version, reason: "Raised against the wrong product" }],
        [`/corrective-actions/${action.body.code}/transition`, { action: "cancel", version: started.body.version, reason: "Raised against the wrong product" }],
      ]) assert.equal((await call("POST", path, eng.token, body)).status, 403, path);
      // and nothing outside issues and actions is open to them
      assert.equal((await call("GET", "/inspections", eng.token)).status, 200, "inspections are open to the engineer since INC-21 stage 5");
      assert.equal((await call("GET", "/readiness", eng.token)).status, 403);
      assert.equal((await call("GET", "/config", eng.token)).status, 403);
    });

    test("a user holding only the Manager role can do all of that and the governed steps, and still meets separation of duties", async () => {
      const mgr = await login(person("mgr", ["quality.manager"]));
      const other = await login(person("mgr2", ["quality.manager"]));
      const eng = await login(person("eng", ["quality.engineer"]));
      const raised = await call("POST", "/issues", mgr.token, { title: "Raised by the manager", code: uid("QR"), severity: "LOW" });
      assert.equal(raised.status, 201);
      const resolved = await call("POST", `/issues/${raised.body.code}/transition`, mgr.token, { action: "resolve", version: raised.body.version, disposition: "REWORK" });
      assert.equal(resolved.status, 200);
      // the same manager may not close what they resolved...
      const own = await call("POST", `/issues/${raised.body.code}/transition`, mgr.token, { action: "close", version: resolved.body.version });
      assert.equal(own.status, 403);
      assert.match(JSON.stringify(own.body), /cannot also close/);
      // ...an engineer cannot close at all...
      assert.equal((await call("POST", `/issues/${raised.body.code}/transition`, eng.token, { action: "close", version: resolved.body.version })).status, 403);
      // ...a second manager can, and may then reopen with a reason
      const closed = await call("POST", `/issues/${raised.body.code}/transition`, other.token, { action: "close", version: resolved.body.version });
      assert.equal(closed.status, 200);
      const reopened = await call("POST", `/issues/${raised.body.code}/transition`, other.token, { action: "reopen", version: closed.body.version, reason: "Defect returned on the next batch" });
      assert.equal(reopened.status, 200);
      assert.equal(reopened.body.status, "INVESTIGATING");
      // actions: engineer implements, manager verifies and closes; the verifier is not the implementer
      let a = (await call("POST", "/corrective-actions", eng.token, { quality_issue_id: raised.body.id, title: "Fix", code: uid("CR"), owner_user_id: eng.id })).body;
      a = (await call("POST", `/corrective-actions/${a.code}/transition`, eng.token, { action: "start", version: a.version })).body;
      a = (await call("POST", `/corrective-actions/${a.code}/transition`, eng.token, { action: "implement", version: a.version })).body;
      const verified = await call("POST", `/corrective-actions/${a.code}/transition`, mgr.token, { action: "verify", version: a.version, effectiveness: "EFFECTIVE" });
      assert.equal(verified.status, 200);
      assert.equal(verified.body.verified_by, mgr.id);
      assert.equal((await call("POST", `/corrective-actions/${a.code}/transition`, mgr.token, { action: "close", version: verified.body.version })).status, 200);
      // a manager who implemented cannot verify their own work
      let b = (await call("POST", "/corrective-actions", mgr.token, { quality_issue_id: raised.body.id, title: "Own work", code: uid("CR"), owner_user_id: mgr.id })).body;
      b = (await call("POST", `/corrective-actions/${b.code}/transition`, mgr.token, { action: "start", version: b.version })).body;
      b = (await call("POST", `/corrective-actions/${b.code}/transition`, mgr.token, { action: "implement", version: b.version })).body;
      assert.equal((await call("POST", `/corrective-actions/${b.code}/transition`, mgr.token, { action: "verify", version: b.version, effectiveness: "EFFECTIVE" })).status, 403);
    });

    test("the Engineer progresses work but is refused every governed step; the Manager does them (sync and HTTP)", async () => {
      const eng = await login(person("eng", ["quality.engineer"]));
      const mgr = await login(person("mgr", ["quality.manager"]));
      // routine
      const i = newIssue();
      const inv = await call("POST", `/issues/${i.code}/transition`, eng.token, { action: "start_investigation", version: i.version });
      assert.equal(inv.status, 200, JSON.stringify(inv.body));
      // governed refusals for the Engineer, audited
      const denied = await call("POST", `/issues/${i.code}/transition`, eng.token, { action: "cancel", version: inv.body.version, reason: "Raised against the wrong product" });
      assert.equal(denied.status, 403);
      assert.equal(queryOne(db, "SELECT status FROM quality_issues WHERE id = ?", [i.id]).status, "INVESTIGATING");
      assert.equal(queryAll(db, "SELECT id FROM audit_logs WHERE action = 'manufacturing-quality.issue.transition.denied' AND resource_id = ? AND actor_username = ?", [i.issue_ref, eng.username]).length, 1);
      // the Manager may
      const cancelled = await call("POST", `/issues/${i.code}/transition`, mgr.token, { action: "cancel", version: inv.body.version, reason: "Raised against the wrong product" });
      assert.equal(cancelled.status, 200);
      // actions: Engineer starts, implements; cannot verify; Manager can
      const issue = newIssue();
      let a = Quality.createCorrectiveAction(db, tenant, { quality_issue_id: issue.id, title: "Role action", code: uid("CR"), owner_user_id: eng.id }, admin, IP);
      a = Quality.updateCorrectiveAction(db, tenant, a.code, { status: "IN_PROGRESS", version: a.version }, eng.actor, IP);
      a = Quality.updateCorrectiveAction(db, tenant, a.code, { status: "IMPLEMENTED", version: a.version }, eng.actor, IP);
      assert.throws(() => Quality.updateCorrectiveAction(db, tenant, a.code, { status: "VERIFIED", effectiveness: "EFFECTIVE", version: a.version }, eng.actor, IP), (e) => e.status === 403);
      const v = Quality.updateCorrectiveAction(db, tenant, a.code, { status: "VERIFIED", effectiveness: "EFFECTIVE", version: a.version }, mgr.actor, IP);
      assert.equal(v.status, "VERIFIED");
      assert.equal(v.verified_by, mgr.id);
    });

    test("the Manager does not gain unrelated Quality administration", async () => {
      const mgr = await login(person("mgr", ["quality.manager"]));
      assert.equal((await call("PUT", "/config/separation_of_duties", mgr.token, { value: false })).status, 403, "configuration is an administrator action");
      assert.equal((await call("POST", "/readiness/evaluate", mgr.token, { subject_type: "PRODUCT_REVISION", subject_ref: "1" })).status, 403);
    });

    test("without a role, update and execute are refused; a read-only IAM role gives no authority", async () => {
      const plain = await login(person("plain", []));
      const auditor = await login(person("aud", ["iam.auditor"]));
      const i = newIssue();
      for (const p of [plain, auditor]) {
        assert.throws(() => Quality.updateQualityIssue(db, tenant, i.code, { status: "INVESTIGATING", version: i.version }, p.actor, IP), (e) => e.status === 403);
        assert.throws(() => Quality.updateQualityIssue(db, tenant, i.code, { status: "CANCELLED", version: i.version, reason: "Raised against the wrong product" }, p.actor, IP), (e) => e.status === 403);
      }
      assert.equal(queryOne(db, "SELECT status FROM quality_issues WHERE id = ?", [i.id]).status, "OPEN");
    });
  });

  describe("scoping to a tenant and an organization", () => {
    function org(parent, code) {
      return run(db, "INSERT INTO organizations (code, name, kind, parent_id, tenant_id) VALUES (?, ?, 'department', ?, ?)", [uid(code), code, parent, tenant]).lastInsertId;
    }

    test("a role assigned in one organization covers records of that organization and below, not the rest of the tenant", async () => {
      const plant = org(tenant, "plant");
      const line = org(plant, "line");
      const sibling = org(tenant, "sibling");
      const mgr = await login(person("scoped", ["quality.manager"], { orgId: plant }));
      const inPlant = newIssue({ organization_id: plant });
      const inLine = newIssue({ organization_id: line });
      const elsewhere = newIssue({ organization_id: sibling });
      const tenantWide = newIssue();
      for (const [rec, ok] of [[inPlant, true], [inLine, true], [elsewhere, false], [tenantWide, false]]) {
        const res = await call("POST", `/issues/${rec.code}/transition`, mgr.token, { action: "cancel", version: rec.version, reason: "Raised against the wrong product" });
        // A record outside the user's organizations is hidden from them, so it answers "not found" (404), not "forbidden":
        // the existence of other departments' issues is not revealed (docs/ACCESS_MANAGEMENT.md).
        assert.equal(res.status, ok ? 200 : 404, `${rec.code} ok=${ok} got ${res.status}`);
        assert.equal(queryOne(db, "SELECT status FROM quality_issues WHERE id = ?", [rec.id]).status, ok ? "CANCELLED" : "OPEN");
      }
    });

    test("naming a permitted organization in the request does not widen the grant", async () => {
      const plant = org(tenant, "plant");
      const sibling = org(tenant, "sibling");
      const mgr = await login(person("scoped", ["quality.manager"], { orgId: plant }));
      const elsewhere = newIssue({ organization_id: sibling });
      const res = await call("POST", `/issues/${elsewhere.code}/transition`, mgr.token, { action: "cancel", version: elsewhere.version, reason: "Raised against the wrong product", organization_id: plant });
      assert.equal(res.status, 404, "the issue is in another organization, so it is hidden from this user");
      const viaPut = await call("PUT", `/issues/${elsewhere.code}`, mgr.token, { status: "CANCELLED", version: elsewhere.version, reason: "Raised against the wrong product", organization_id: plant });
      assert.ok([403, 404].includes(viaPut.status), String(viaPut.status));
      assert.equal(queryOne(db, "SELECT status FROM quality_issues WHERE id = ?", [elsewhere.id]).status, "OPEN");
    });

    test("holding the role in another tenant gives nothing here", async () => {
      const other = (await request(port, "POST", "/api/tenants", { token: (await request(port, "POST", "/api/auth/login", { body: { username: "admin", password: "HelixAdmin!42" } })).body.token, body: { code: uid("ot"), name: "Other Roles Co" } })).body;
      const outsider = person("out", ["quality.manager"], { userOrg: other.id });
      await login(outsider);
      const i = newIssue();
      assert.equal((await call("GET", `/issues/${i.code}`, outsider.token)).status, 404);
      assert.equal((await call("POST", `/issues/${i.code}/transition`, outsider.token, { action: "cancel", version: i.version, reason: "Raised against the wrong product" })).status, 404);
      assert.equal(queryOne(db, "SELECT status FROM quality_issues WHERE id = ?", [i.id]).status, "OPEN");
    });
  });
});
