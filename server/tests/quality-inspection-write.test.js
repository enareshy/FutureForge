// INC-21 stage 3: inspection creation hardening and controlled routine updates, over HTTP on PostgreSQL.
//
// Organization layout (tenant "helix"):  helix (root, 0) -> company C -> plant P1 -> department D
//                                                                    -> plant P2
// A second tenant has company OC. People (custom roles on inspections only; the Quality roles carry no inspection
// grants until stage 5):
//   atP1     read+create+update, assigned at P1          readerP1  read only, assigned at P1
//   atC      read+create+update, assigned at C           denied    read+create+update at C with explicit deny of
//   none     no role                                               create and update at P2
//   foreign  all three, second tenant, assigned at its root
// Statuses other than PLANNED are set by SQL: there is no transition API until stage 4.
// REQUIRES the dedicated PostgreSQL test instance.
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
import { Quality, Foundation } from "../services/manufacturing-quality/index.js";

const IP = "127.0.0.1";
const PW = "Inspection-Write-21!x";
const RES = "iam.manufacturing-quality.inspections";
const API = "/api/v1/manufacturing-quality";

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

describe("inspection creation and routine updates (PostgreSQL)", () => {
  let db;
  let server;
  let port;
  let tenant;
  let otherTenant;
  let admin;
  let n = 0;
  let C, P1, P2, OC;
  const P = {};
  const fx = {}; // inspections by label (re-read with row())
  const uid = (p) => `${p}${Date.now().toString(36)}${(n += 1)}`;
  const call = (method, path, who, body) => request(port, method, `${API}${path}`, { token: who ? P[who]?.token ?? who : undefined, body });
  const org = (kind, parent, label) => orgs.createOrganization(db, { code: uid(label.toLowerCase()), name: label, kind, parent_id: parent }, admin, IP).id;
  const permissionId = (action) => queryOne(db, "SELECT p.id FROM permissions p JOIN resources r ON r.id = p.resource_id WHERE r.code = ? AND p.action = ?", [RES, action]).id;
  const roleWith = (effects) => {
    const role = roles.createRole(db, { code: uid("inspwrite"), name: "Inspection writer (test)" }, admin, IP);
    for (const [action, effect, organization_id] of effects) grants.grantRolePermission(db, role.id, { permission_id: permissionId(action), effect, organization_id }, admin, IP);
    return role;
  };
  function person(label, role, assignedAt, userOrg) {
    const username = uid(label);
    const user = users.createUser(db, { username, email: `${username}@example.test`, employee_id: username.slice(0, 30), display_name: username, organization_id: userOrg, password: PW });
    if (role) roles.assignUserRole(db, user.id, role.id, assignedAt, admin, IP);
    P[label] = { id: user.id, username, token: null };
  }
  const login = async (label) => (P[label].token = (await request(port, "POST", "/api/auth/login", { body: { username: P[label].username, password: PW } })).body.token);
  const row = (label) => queryOne(db, "SELECT * FROM quality_inspections WHERE id = ?", [fx[label].id]);
  const count = (sql, ...params) => Number(queryOne(db, sql, params).c);
  const inspectionRows = () => count("SELECT COUNT(*) AS c FROM quality_inspections");
  const audits = (action, ref) => count("SELECT COUNT(*) AS c FROM audit_logs WHERE action = ? AND resource_id = ?", action, ref);
  const make = (label, organization_id, { status, ...extra } = {}) => {
    const created = Quality.createInspection(db, tenant, { title: `Inspection ${label}`, code: uid(`W${label}`), organization_id, ...extra }, admin, IP);
    if (status && status !== "PLANNED") run(db, "UPDATE quality_inspections SET status = ? WHERE id = ?", [status, created.id]);
    fx[label] = queryOne(db, "SELECT * FROM quality_inspections WHERE id = ?", [created.id]);
  };
  const newBody = (extra = {}) => ({ title: "New inspection", code: uid("C"), organization_id: P1, ...extra });

  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    Foundation.ensureManufacturingQualityFoundation(db);
    tenant = queryOne(db, "SELECT id FROM organizations WHERE code = 'helix'").id;
    admin = { ...queryOne(db, "SELECT id, username FROM users WHERE username = 'admin'"), tenant_id: tenant };
    C = org("company", tenant, "C");
    P1 = org("plant", C, "P1");
    P2 = org("plant", C, "P2");
    otherTenant = orgs.createOrganization(db, { code: uid("tn"), name: "Other tenant", kind: "tenant" }, admin, IP).id;
    OC = org("company", otherTenant, "OC");

    const writer = roleWith([["read", "allow", 0], ["create", "allow", 0], ["update", "allow", 0]]);
    const reader = roleWith([["read", "allow", 0]]);
    const denyP2 = roleWith([["read", "allow", 0], ["create", "allow", 0], ["update", "allow", 0], ["create", "deny", P2], ["update", "deny", P2]]);
    person("atP1", writer, P1, tenant);
    person("atC", writer, C, tenant);
    person("readerP1", reader, P1, tenant);
    person("denied", denyP2, C, tenant);
    person("none", null, 0, tenant);
    person("foreign", writer, 0, OC);

    make("plan", P1, { requirement_text: "Keep me", characteristic_ref: "CH-1", sample_size: 10, metadata: { keep: true }, result: { note: "n" } });
    make("plan2", P1);
    make("noorg", null);
    make("p2", P2);
    make("prog", P1, { status: "IN_PROGRESS", sample_size: 8, characteristic_ref: "CH-2" });
    for (const s of ["PASSED", "FAILED", "WAIVED", "CANCELLED"]) make(s.toLowerCase(), P1, { status: s, sample_size: 4, passed_count: 4, failed_count: 0 });
    run(db, "UPDATE quality_inspections SET performed_by = ?, performed_at = '2026-01-01 10:00:00' WHERE id = ?", [admin.id, fx.passed.id]);
    fx.passed = row("passed");
    // A record of the other tenant.
    // Created through the service for this tenant, then moved by SQL (this tenant's administrator cannot create there).
    const x = Quality.createInspection(db, tenant, { title: "Foreign", code: uid("X") }, admin, IP);
    run(db, "UPDATE quality_inspections SET tenant_id = ?, organization_id = ? WHERE id = ?", [otherTenant, OC, x.id]);
    fx.x = queryOne(db, "SELECT * FROM quality_inspections WHERE id = ?", [x.id]);
  });
  after(() => new Promise((resolve) => server.close(resolve)));
  before(async () => {
    server = http.createServer(createApp(db));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    port = server.address().port;
    for (const label of Object.keys(P)) await login(label);
    P.admin = { token: (await request(port, "POST", "/api/auth/login", { body: { username: "admin", password: "HelixAdmin!42" } })).body.token };
  });

  describe("creation", () => {
    test("requires authentication", async () => {
      assert.equal((await call("POST", "/inspections", null, newBody())).status, 401);
    });
    test("creates a PLANNED inspection in an authorized organization, stamped from the session", async () => {
      const res = await call("POST", "/inspections", "atP1", newBody());
      assert.equal(res.status, 201, JSON.stringify(res.body));
      assert.equal(res.body.status, "PLANNED");
      assert.equal(res.body.organization_id, P1);
      assert.equal(res.body.performed_by, null);
      assert.equal(res.body.performed_at, null);
      assert.equal(res.body.version, 1);
      const stored = queryOne(db, "SELECT * FROM quality_inspections WHERE id = ?", [res.body.id]);
      assert.equal(Number(stored.tenant_id), tenant);
      assert.equal(Number(stored.created_by), P.atP1.id);
      assert.equal(Number(stored.updated_by), P.atP1.id);
      assert.equal(audits("manufacturing-quality.inspection.create", stored.inspection_ref), 1);
    });
    test("a descendant organization is covered by a grant at its ancestor; the status may be named PLANNED", async () => {
      const res = await call("POST", "/inspections", "atC", newBody({ organization_id: P2, status: "planned" }));
      assert.equal(res.status, 201);
      assert.equal(res.body.status, "PLANNED");
    });
    test("creation in every other status is refused and writes nothing", async () => {
      const before = inspectionRows();
      for (const status of ["IN_PROGRESS", "PASSED", "FAILED", "WAIVED", "CANCELLED", "BOGUS"]) {
        const res = await call("POST", "/inspections", "atP1", newBody({ status }));
        assert.equal(res.status, 400, status);
        assert.equal(res.body.details?.reason, "initial_state", status);
      }
      assert.equal(inspectionRows(), before);
    });
    test("caller-supplied identity, completion and audit fields are ignored", async () => {
      const res = await call("POST", "/inspections", "atP1", newBody({ performed_by: admin.id, performed_at: "2001-01-01 00:00:00", created_by: admin.id, updated_by: admin.id, version: 99, id: 1 }));
      assert.equal(res.status, 201);
      const stored = queryOne(db, "SELECT * FROM quality_inspections WHERE id = ?", [res.body.id]);
      assert.equal(stored.performed_by, null);
      assert.equal(stored.performed_at, null);
      assert.equal(Number(stored.created_by), P.atP1.id);
      assert.equal(Number(stored.updated_by), P.atP1.id);
      assert.equal(Number(stored.version), 1);
      assert.notEqual(Number(stored.id), 1);
    });
    test("an organization of another tenant, a missing one and a malformed one are all refused", async () => {
      const before = inspectionRows();
      for (const organization_id of [OC, otherTenant, 99999999, "abc", -1, 0, 1.5, {}]) {
        const res = await call("POST", "/inspections", "admin", newBody({ organization_id }));
        assert.equal(res.status, 400, `${JSON.stringify(organization_id)} -> ${res.status}`);
      }
      assert.equal((await call("POST", "/inspections", "foreign", newBody({ organization_id: P1 }))).status, 400, "and the other direction");
      assert.equal(inspectionRows(), before);
    });
    test("no create permission at the target organization is a 403", async () => {
      const before = inspectionRows();
      for (const [who, organization_id] of [["atP1", P2], ["atP1", C], ["atP1", null], ["readerP1", P1], ["none", P1], ["denied", P2]]) {
        const res = await call("POST", "/inspections", who, newBody({ organization_id }));
        assert.equal(res.status, 403, `${who} @ ${organization_id}`);
      }
      assert.equal(inspectionRows(), before);
    });
    test("explicit deny at one organization does not remove the grant elsewhere", async () => {
      assert.equal((await call("POST", "/inspections", "denied", newBody({ organization_id: P1 }))).status, 201);
    });
    test("forged tenant and organization hints cannot change the decision", async () => {
      const before = inspectionRows();
      // The query string claims P1 (permitted) while the body targets P2 (not permitted): the body target is judged.
      assert.equal((await call("POST", `/inspections?organization_id=${P1}&organizationId=${P1}&tenant_id=${tenant}`, "atP1", newBody({ organization_id: P2 }))).status, 403);
      // The query string claims P2 while the body targets P1: the persisted organization is P1.
      const ok = await call("POST", `/inspections?organization_id=${P2}&organizationId=${P2}&tenant_id=${otherTenant}`, "atP1", newBody({ organization_id: P1 }));
      assert.equal(ok.status, 201);
      assert.equal(ok.body.organization_id, P1);
      // A customer named on the request (?tenantId) is ignored: the same refusal as without it, not a write into that customer.
      const withoutHint = await call("POST", "/inspections", "atP1", newBody({ organization_id: P2 }));
      assert.equal(withoutHint.status, 403);
      assert.equal((await call("POST", `/inspections?tenantId=${otherTenant}`, "atP1", newBody({ organization_id: P2 }))).status, withoutHint.status);
      // Body hints: another tenant, or a contradicting organizationId.
      assert.equal((await call("POST", "/inspections", "atP1", newBody({ tenant_id: otherTenant }))).status, 400);
      assert.equal((await call("POST", "/inspections", "atP1", newBody({ tenantId: otherTenant }))).status, 400);
      assert.equal((await call("POST", "/inspections", "atP1", newBody({ organizationId: P2 }))).status, 400);
      assert.equal(inspectionRows(), before + 1);
    });
    test("existing validation is intact", async () => {
      const before = inspectionRows();
      assert.equal((await call("POST", "/inspections", "atP1", newBody({ title: "" }))).status, 400);
      assert.equal((await call("POST", "/inspections", "atP1", newBody({ inspection_type: "BOGUS" }))).status, 400);
      assert.equal((await call("POST", "/inspections", "atP1", newBody({ sample_size: 2, passed_count: 2, failed_count: 2 }))).status, 400);
      assert.equal((await call("POST", "/inspections", "atP1", newBody({ sample_size: "abc" }))).status, 400);
      assert.equal((await call("POST", "/inspections", "atP1", newBody({ quality_issue_id: 99999999 }))).status >= 400, true);
      const code = uid("DUP");
      assert.equal((await call("POST", "/inspections", "atP1", newBody({ code }))).status, 201);
      assert.equal((await call("POST", "/inspections", "atP1", newBody({ code }))).status, 409);
      assert.equal(inspectionRows(), before + 1);
    });
    test("a creator without an organization needs create at the tenant root", async () => {
      assert.equal((await call("POST", "/inspections", "admin", newBody({ organization_id: null }))).status, 201);
    });
  });

  describe("service layer (no HTTP)", () => {
    test("creation without an actor is refused and with an unauthorized actor is 403", () => {
      assert.throws(() => Quality.createInspection(db, tenant, newBody(), null, IP), (e) => e.status === 401);
      assert.throws(() => Quality.createInspection(db, tenant, newBody({ organization_id: P2 }), { id: P.atP1.id, username: "x" }, IP), (e) => e.status === 403);
      assert.throws(() => Quality.createInspection(db, tenant, newBody({ organization_id: OC }), admin, IP), (e) => e.status === 400);
      assert.throws(() => Quality.createInspection(db, tenant, newBody({ status: "PASSED" }), admin, IP), (e) => e.status === 400);
    });
    test("the asynchronous twin enforces the same rules", async () => {
      await assert.rejects(Quality.createInspectionAsync(db, tenant, newBody({ organization_id: P2 }), { id: P.atP1.id, username: "x" }, IP), (e) => e.status === 403);
      await assert.rejects(Quality.createInspectionAsync(db, tenant, newBody({ organization_id: OC }), admin, IP), (e) => e.status === 400);
      await assert.rejects(Quality.createInspectionAsync(db, tenant, newBody({ status: "FAILED" }), admin, IP), (e) => e.status === 400);
      const ok = await Quality.createInspectionAsync(db, tenant, newBody({ performed_by: P.none.id }), { id: P.atP1.id, username: "x" }, IP);
      assert.equal(ok.status, "PLANNED");
      assert.equal(ok.performed_by, null);
    });
  });

  describe("routine updates", () => {
    const put = (label, who, body, query = "") => call("PUT", `/inspections/${fx[label].id}${query}`, who, body);
    const unchanged = (label) => assert.deepEqual(row(label), fx[label], `${label} must be untouched`);

    test("requires authentication", async () => {
      assert.equal((await put("plan", null, { title: "x", version: 1 })).status, 401);
    });

    test("an authorized update changes only the supplied fields and bumps the version", async () => {
      const res = await put("plan", "atP1", { title: "Renamed", version: 1 });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.title, "Renamed");
      assert.equal(res.body.version, 2);
      assert.equal(res.body.status, "PLANNED");
      const after = row("plan");
      for (const keep of ["requirement_text", "characteristic_ref", "sample_size", "metadata_json", "result_json", "inspection_type", "organization_id", "code", "created_by", "performed_by", "performed_at"]) {
        assert.equal(after[keep], fx.plan[keep], keep);
      }
      assert.equal(Number(after.updated_by), P.atP1.id);
      assert.equal(audits("manufacturing-quality.inspection.update", after.inspection_ref), 1);
      const entry = queryOne(db, "SELECT details FROM audit_logs WHERE action = 'manufacturing-quality.inspection.update' AND resource_id = ?", [after.inspection_ref]);
      assert.deepEqual(JSON.parse(entry.details).fields, ["title"]);
      assert.doesNotMatch(entry.details, /Renamed/, "field names, not values");
      fx.plan = row("plan");
    });

    test("several fields, objects and clearing a count in one update", async () => {
      const res = await put("plan", "atC", { requirement_text: "Updated", metadata: { a: 1 }, result: {}, sample_size: 12, passed_count: 5, failed_count: 1, inspection_type: "AUDIT", version: 2 });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.inspection_type, "AUDIT");
      assert.deepEqual(res.body.metadata, { a: 1 });
      assert.equal(res.body.sample_size, 12);
      assert.equal(res.body.title, "Renamed", "unrelated field preserved");
      assert.equal(res.body.characteristic_ref, "CH-1");
      const cleared = await put("plan", "atC", { passed_count: null, failed_count: "", version: 3 });
      assert.equal(cleared.status, 200);
      assert.equal(cleared.body.passed_count, null);
      assert.equal(cleared.body.failed_count, null);
      assert.equal(cleared.body.sample_size, 12);
      fx.plan = row("plan");
    });

    test("an update that changes nothing writes nothing", async () => {
      const auditBefore = audits("manufacturing-quality.inspection.update", fx.plan.inspection_ref);
      const res = await put("plan", "atP1", { title: fx.plan.title, version: Number(fx.plan.version) });
      assert.equal(res.status, 200);
      assert.equal(res.body.version, Number(fx.plan.version));
      unchanged("plan");
      assert.equal(audits("manufacturing-quality.inspection.update", fx.plan.inspection_ref), auditBefore);
    });

    test("a GET payload can be sent back with one change", async () => {
      const got = await call("GET", `/inspections/${fx.plan2.id}`, "atP1");
      const res = await put("plan2", "atP1", { ...got.body, title: "Round trip" });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.title, "Round trip");
      assert.equal(Number(row("plan2").performed_by ?? 0), 0);
      fx.plan2 = row("plan2");
    });

    test("the version is required (400) and a stale one is a 409", async () => {
      assert.equal((await put("plan2", "atP1", { title: "No version" })).status, 400);
      assert.equal((await put("plan2", "atP1", { title: "Bad version", version: "x" })).status, 400);
      const stale = await put("plan2", "atP1", { title: "Stale", version: 1 });
      assert.equal(stale.status, 409);
      assert.equal(stale.body.code, "MANUFACTURING_QUALITY_INSPECTION_CONFLICT");
      unchanged("plan2");
    });

    test("two simultaneous updates with the same version: exactly one wins", async () => {
      const v = Number(row("plan2").version);
      const auditBefore = audits("manufacturing-quality.inspection.update", fx.plan2.inspection_ref);
      const results = await Promise.all([put("plan2", "atP1", { title: "Racer A", version: v }), put("plan2", "atC", { title: "Racer B", version: v })]);
      assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
      assert.equal(Number(row("plan2").version), v + 1);
      assert.equal(audits("manufacturing-quality.inspection.update", fx.plan2.inspection_ref), auditBefore + 1);
      fx.plan2 = row("plan2");
    });

    test("record-level authorization uses the persisted organization", async () => {
      assert.equal((await put("plan2", "readerP1", { title: "x", version: Number(fx.plan2.version) })).status, 403, "read without update");
      assert.equal((await put("p2", "atP1", { title: "x", version: 1 })).status, 404, "a record the caller cannot read looks absent");
      assert.equal((await put("plan2", "none", { title: "x", version: Number(fx.plan2.version) })).status, 404);
      assert.equal((await put("noorg", "atP1", { title: "x", version: 1 })).status, 404, "no organization means the tenant root, outside a P1 assignment");
      assert.equal((await put("noorg", "admin", { title: "Admin edit", version: 1 })).status, 200, "grants, not a bypass: admin holds the grant at the root");
      unchanged("p2");
      const denial = queryOne(db, "SELECT details FROM audit_logs WHERE action = 'manufacturing-quality.inspection.transition.denied' AND resource_id = ? AND actor_id = ?", [fx.plan2.inspection_ref, P.readerP1.id]);
      assert.equal(JSON.parse(denial.details).reason, "permission");
    });

    test("tenants are isolated in both directions, administrator included", async () => {
      assert.equal((await put("x", "atC", { title: "x", version: 1 })).status, 404);
      assert.equal((await put("x", "admin", { title: "x", version: 1 })).status, 404);
      assert.equal((await put("plan2", "foreign", { title: "x", version: Number(fx.plan2.version) })).status, 404);
      unchanged("x");
    });

    test("an explicit deny is honoured and does not spill over", async () => {
      assert.equal((await put("p2", "denied", { title: "x", version: 1 })).status, 403);
      unchanged("p2");
      assert.equal((await put("plan2", "denied", { title: "Allowed elsewhere", version: Number(fx.plan2.version) })).status, 200);
      fx.plan2 = row("plan2");
    });

    test("forged organization and tenant parameters cannot change the decision or the record", async () => {
      const v = Number(fx.plan2.version);
      assert.equal((await put("p2", "atP1", { title: "x", organization_id: P1, version: 1 }, `?organization_id=${P1}&organizationId=${P1}`)).status, 404);
      assert.equal((await put("plan2", "readerP1", { title: "x", version: v }, `?organization_id=${C}&organizationId=${C}&tenant_id=${tenant}`)).status, 403);
      for (const body of [{ organization_id: P2 }, { organizationId: P2 }, { tenant_id: otherTenant }, { tenantId: otherTenant }, { organization_id: null }]) {
        const res = await put("plan2", "atP1", { ...body, title: "Forged", version: v });
        assert.equal(res.status, 400, JSON.stringify(body));
      }
      assert.equal((await put("plan2", "atP1", { title: fx.plan2.title, version: v }, `?organization_id=${P2}&tenant_id=${otherTenant}`)).status, 200, "query hints do not lock out the real holder");
      unchanged("plan2");
    });

    test("a status change through an ordinary update is refused", async () => {
      const v = Number(fx.plan2.version);
      for (const status of ["IN_PROGRESS", "PASSED", "FAILED", "WAIVED", "CANCELLED"]) {
        const res = await put("plan2", "atP1", { status, version: v });
        assert.equal(res.status, 409, status);
      }
      assert.equal((await put("plan2", "atP1", { action: "start", version: v })).status, 409);
      assert.equal((await put("plan2", "atP1", { status: "PLANNED", version: v })).status, 200, "the current status is not a change");
      unchanged("plan2");
    });

    test("inspector and completion time cannot be written; a stored value may be echoed back", async () => {
      const v = Number(fx.plan2.version);
      assert.equal((await put("plan2", "atP1", { performed_by: P.atP1.id, version: v })).status, 400);
      assert.equal((await put("plan2", "atP1", { performed_at: "2030-01-01 00:00:00", version: v })).status, 400);
      assert.equal((await put("plan2", "atP1", { created_by: P.atP1.id, updated_by: 1, code: "HACK", version: v })).status, 400);
      unchanged("plan2");
      const progV = Number(fx.prog.version);
      assert.equal((await put("prog", "atP1", { performed_by: admin.id, performed_at: "2030-01-01", version: progV })).status, 400);
      unchanged("prog");
    });

    test("completed, failed, waived and cancelled inspections cannot be edited at all", async () => {
      for (const label of ["passed", "failed", "waived", "cancelled"]) {
        const auditBefore = count("SELECT COUNT(*) AS c FROM audit_logs WHERE action = 'manufacturing-quality.inspection.transition.denied' AND resource_id = ?", fx[label].inspection_ref);
        const res = await put(label, "atP1", { title: "Edit attempt", version: Number(fx[label].version) });
        assert.equal(res.status, 409, label);
        assert.equal(res.body.details?.reason, "immutable", label);
        unchanged(label);
        assert.equal(count("SELECT COUNT(*) AS c FROM audit_logs WHERE action = 'manufacturing-quality.inspection.transition.denied' AND resource_id = ?", fx[label].inspection_ref), auditBefore + 1);
      }
      assert.equal(row("passed").performed_by, fx.passed.performed_by, "the recorded inspector is untouched");
      assert.equal(row("passed").performed_at, fx.passed.performed_at);
    });

    test("an inspection in progress keeps its type, characteristic and subject but accepts results and notes", async () => {
      const v = () => Number(row("prog").version);
      for (const body of [{ inspection_type: "AUDIT" }, { characteristic_ref: "CH-OTHER" }, { product_revision: "B" }]) {
        const res = await put("prog", "atP1", { ...body, version: v() });
        assert.equal(res.status, 409, JSON.stringify(body));
        assert.equal(res.body.details?.reason, "immutable");
      }
      const ok = await put("prog", "atP1", { title: "Measuring", sample_size: 8, passed_count: 6, failed_count: 1, result: { dims: [1, 2] }, version: v() });
      assert.equal(ok.status, 200, JSON.stringify(ok.body));
      assert.equal(ok.body.status, "IN_PROGRESS");
      assert.equal(ok.body.passed_count, 6);
      assert.equal(ok.body.characteristic_ref, "CH-2");
      assert.equal(queryOne(db, "SELECT performed_by FROM quality_inspections WHERE id = ?", [fx.prog.id]).performed_by, fx.prog.performed_by);
    });

    test("invalid field values are refused and change nothing", async () => {
      const v = Number(row("plan2").version);
      const bodies = [
        { title: "" }, { title: "   " }, { title: "x".repeat(301) }, { title: 5 }, { title: { a: 1 } },
        { inspection_type: "BOGUS" }, { inspection_type: "" },
        { sample_size: "abc" }, { sample_size: -1 }, { sample_size: 1.5 },
        { sample_size: 2, passed_count: 2, failed_count: 2 },
        { passed_count: 3 },
        { metadata: "text" }, { metadata: [1] }, { result: "text" }, { result: null },
        { requirement_text: "x".repeat(4001) }, { characteristic_ref: "x".repeat(121) }, { characteristic_ref: [] },
        { quality_issue_id: 99999999 },
        { product_object_id: 99999999 },
      ];
      for (const b of bodies) {
        const res = await put("plan2", "atP1", { ...b, version: v });
        assert.ok(res.status >= 400 && res.status < 500, `${JSON.stringify(b).slice(0, 60)} -> ${res.status}`);
      }
      unchanged("plan2");
      assert.equal((await put("plan2", "atP1", [1, 2, 3])).status, 400);
    });

    test("ordinary updates leave no lifecycle history, status event or status change", async () => {
      for (const label of ["plan", "plan2", "prog", "noorg"]) {
        assert.equal(count("SELECT COUNT(*) AS c FROM quality_status_history WHERE entity_type = 'quality_inspection' AND entity_id = ?", fx[label].id), 0, label);
      }
      assert.equal(row("plan").status, "PLANNED");
      assert.equal(row("prog").status, "IN_PROGRESS");
      assert.equal(count("SELECT COUNT(*) AS c FROM event_records WHERE source_object_type = 'quality_inspection' AND source_object_id = ?", String(fx.plan.id)), 0);
    });

    test("a reference (inspection_ref or code) resolves the same record", async () => {
      const v = Number(row("noorg").version);
      const res = await call("PUT", `/inspections/${encodeURIComponent(fx.noorg.inspection_ref)}`, "admin", { title: "By reference", version: v });
      assert.equal(res.status, 200);
      assert.equal(res.body.id, fx.noorg.id);
    });
  });
});
