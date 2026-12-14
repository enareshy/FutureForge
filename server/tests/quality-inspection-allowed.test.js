// INC-21 follow-up: allowed_transitions on GET /inspections/:ref and on the list items, over HTTP on PostgreSQL.
//
// The list is computed by the same planner (allowedInspectionTransitions) and the same permission check
// (inspectionAllowedAsync) as the lifecycle transition response, at the inspection's PERSISTED organization.
//
// Organization layout (tenant "helix"):  helix (root, 0) -> company C -> plant P1 -> department D
//                                                                    -> plant P2
// People hold custom roles on the inspections resource only:
//   manager   read+update+execute at P1       engineer  read+update at P1        reader  read only at P1
//   splitExec read at P1, and update+execute granted by a second role assigned at D only
//   denyExec  read+update+execute at C with an explicit deny of execute at P1
//   atP2      read+update+execute at P2        foreign   everything, second tenant
// REQUIRES the dedicated PostgreSQL test instance.
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { migrate, queryOne, run, openTestDatabase } from "../db.js";
import { seedDatabase } from "../seed.js";
import { createApp } from "../app.js";
import * as users from "../services/users.js";
import * as roles from "../services/roles.js";
import * as grants from "../services/grants.js";
import * as orgs from "../services/orgs.js";
import { Quality, Foundation } from "../services/manufacturing-quality/index.js";
import { qualityPermissions } from "../services/manufacturing-quality/governance.js";

const IP = "127.0.0.1";
const PW = "Inspection-Allowed-21!x";
const RES = "iam.manufacturing-quality.inspections";
const API = "/api/v1/manufacturing-quality";
const REASON = "Customer concession on file, see ticket 4711";
const STATUSES = ["PLANNED", "IN_PROGRESS", "PASSED", "FAILED", "WAIVED", "CANCELLED"];

// What a holder of update (and, for the manager, execute) may do in each status: the approved lifecycle.
const MANAGER = { PLANNED: ["start", "cancel", "waive"], IN_PROGRESS: ["pass", "fail", "cancel", "waive"], PASSED: ["reopen"], FAILED: ["reopen"], WAIVED: [], CANCELLED: [] };
const UPDATE_ONLY = { PLANNED: ["start"], IN_PROGRESS: ["pass", "fail"], PASSED: [], FAILED: [], WAIVED: [], CANCELLED: [] };
const NOTHING = Object.fromEntries(STATUSES.map((s) => [s, []]));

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

describe("allowed_transitions on the inspection read APIs (PostgreSQL)", () => {
  let db;
  let server;
  let port;
  let tenant;
  let otherTenant;
  let admin;
  let n = 0;
  let C, P1, P2, D, OC;
  const P = {};
  const fx = {}; // fx[org][status] = inspection row
  const uid = (p) => `${p}${Date.now().toString(36)}${(n += 1)}`;
  const call = (method, path, who, body) => request(port, method, `${API}${path}`, { token: who ? P[who]?.token ?? who : undefined, body });
  const org = (kind, parent, label) => orgs.createOrganization(db, { code: uid(label.toLowerCase()), name: label, kind, parent_id: parent }, admin, IP).id;
  const permissionId = (action) => queryOne(db, "SELECT p.id FROM permissions p JOIN resources r ON r.id = p.resource_id WHERE r.code = ? AND p.action = ?", [RES, action]).id;
  const roleWith = (effects) => {
    const role = roles.createRole(db, { code: uid("allowed"), name: "Allowed transitions (test)" }, admin, IP);
    for (const [action, effect, organization_id] of effects) grants.grantRolePermission(db, role.id, { permission_id: permissionId(action), effect, organization_id }, admin, IP);
    return role;
  };
  function person(label, assignments, userOrg = tenant) {
    const username = uid(label);
    const user = users.createUser(db, { username, email: `${username}@example.test`, employee_id: username.slice(0, 30), display_name: username, organization_id: userOrg, password: PW });
    for (const [role, at] of assignments) roles.assignUserRole(db, user.id, role.id, at, admin, IP);
    P[label] = { id: user.id, username, token: null };
  }
  const login = async (label) => (P[label].token = (await request(port, "POST", "/api/auth/login", { body: { username: P[label].username, password: PW } })).body.token);
  const actions = (body) => body.allowed_transitions.map((t) => t.action);
  const fetchActions = async (who, record, query = "") => {
    const res = await call("GET", `/inspections/${record.id}${query}`, who);
    assert.equal(res.status, 200, `${who} ${record.status}: ${JSON.stringify(res.body)}`);
    return res.body;
  };
  function make(orgId, status, label) {
    const created = Quality.createInspection(db, tenant, { title: `Allowed ${label} ${status}`, code: uid("A"), organization_id: orgId, sample_size: 10 }, admin, IP);
    if (status !== "PLANNED") run(db, "UPDATE quality_inspections SET status = ? WHERE id = ?", [status, created.id]);
    return queryOne(db, "SELECT * FROM quality_inspections WHERE id = ?", [created.id]);
  }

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
    D = org("department", P1, "D");
    otherTenant = orgs.createOrganization(db, { code: uid("tn"), name: "Other tenant", kind: "tenant" }, admin, IP).id;
    OC = org("company", otherTenant, "OC");

    person("manager", [[roleWith([["read", "allow", 0], ["update", "allow", 0], ["execute", "allow", 0]]), P1]]);
    person("engineer", [[roleWith([["read", "allow", 0], ["update", "allow", 0]]), P1]]);
    person("reader", [[roleWith([["read", "allow", 0]]), P1]]);
    person("splitExec", [[roleWith([["read", "allow", 0]]), P1], [roleWith([["update", "allow", 0], ["execute", "allow", 0]]), D]]);
    person("denyExec", [[roleWith([["read", "allow", 0], ["update", "allow", 0], ["execute", "allow", 0], ["execute", "deny", P1]]), C]]);
    person("atP2", [[roleWith([["read", "allow", 0], ["update", "allow", 0], ["execute", "allow", 0]]), P2]]);
    person("foreign", [[roleWith([["read", "allow", 0], ["update", "allow", 0], ["execute", "allow", 0]]), 0]], OC);

    fx.P1 = {}; fx.D = {}; fx.P2 = {};
    for (const status of STATUSES) {
      fx.P1[status] = make(P1, status, "P1");
      fx.D[status] = make(D, status, "D");
      fx.P2[status] = make(P2, status, "P2");
    }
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

  describe("detail", () => {
    test("a holder of update and execute sees the approved actions for every status", async () => {
      for (const status of STATUSES) assert.deepEqual(actions(await fetchActions("manager", fx.P1[status])), MANAGER[status], status);
    });

    test("a holder of update without execute sees only the routine actions", async () => {
      for (const status of STATUSES) assert.deepEqual(actions(await fetchActions("engineer", fx.P1[status])), UPDATE_ONLY[status], status);
    });

    test("a reader gets an empty list for every status, and still gets the record", async () => {
      for (const status of STATUSES) {
        const body = await fetchActions("reader", fx.P1[status]);
        assert.deepEqual(body.allowed_transitions, [], status);
        assert.equal(body.id, fx.P1[status].id);
      }
    });

    test("each entry has the same shape as in the transition response", async () => {
      const body = await fetchActions("manager", fx.P1.IN_PROGRESS);
      assert.deepEqual(body.allowed_transitions.find((t) => t.action === "cancel"), { action: "cancel", to: "CANCELLED", permission: "execute", requires_reason: true, requires_results: false });
      assert.deepEqual(body.allowed_transitions.find((t) => t.action === "pass"), { action: "pass", to: "PASSED", permission: "update", requires_reason: false, requires_results: true });
    });

    test("permissions are evaluated at the inspection's persisted organization", async () => {
      // splitExec reads at P1 but may update and execute only at the department D (and below).
      assert.deepEqual(actions(await fetchActions("splitExec", fx.P1.IN_PROGRESS)), [], "P1 record: no update or execute there");
      assert.deepEqual(actions(await fetchActions("splitExec", fx.D.IN_PROGRESS)), MANAGER.IN_PROGRESS, "D record: update and execute apply");
      assert.deepEqual(actions(await fetchActions("splitExec", fx.D.PASSED)), ["reopen"]);
      // a P1 manager covers the department below P1
      assert.deepEqual(actions(await fetchActions("manager", fx.D.PLANNED)), MANAGER.PLANNED);
    });

    test("an explicit deny removes only what it denies, and only where it applies", async () => {
      assert.deepEqual(actions(await fetchActions("denyExec", fx.P1.IN_PROGRESS)), ["pass", "fail"], "execute denied at P1");
      assert.deepEqual(actions(await fetchActions("denyExec", fx.D.IN_PROGRESS)), ["pass", "fail"], "and below P1");
      assert.deepEqual(actions(await fetchActions("denyExec", fx.P2.IN_PROGRESS)), MANAGER.IN_PROGRESS, "not at P2");
    });

    test("a sibling plant's holder can neither read nor infer another plant's inspection", async () => {
      assert.equal((await call("GET", `/inspections/${fx.P1.PLANNED.id}`, "atP2")).status, 404);
      assert.equal((await call("GET", `/inspections/${fx.P2.PLANNED.id}`, "manager")).status, 404);
      assert.deepEqual(actions(await fetchActions("atP2", fx.P2.PLANNED)), MANAGER.PLANNED);
    });

    test("another tenant stays isolated in both directions, and the administrator has no bypass", async () => {
      assert.equal((await call("GET", `/inspections/${fx.x.id}`, "manager")).status, 404);
      assert.equal((await call("GET", `/inspections/${fx.x.id}`, "admin")).status, 404);
      assert.equal((await call("GET", `/inspections/${fx.P1.PLANNED.id}`, "foreign")).status, 404);
    });

    test("forged organization and tenant hints do not change the returned actions or the access decision", async () => {
      const hints = `?organization_id=${P2}&organizationId=${P2}&tenant_id=${otherTenant}`;
      assert.deepEqual(actions(await fetchActions("engineer", fx.P1.IN_PROGRESS, hints)), UPDATE_ONLY.IN_PROGRESS, "a hint toward a plant the user cannot execute in");
      assert.deepEqual(actions(await fetchActions("atP2", fx.P2.IN_PROGRESS, `?organization_id=${P1}`)), MANAGER.IN_PROGRESS, "a hint away from the real plant");
      assert.equal((await call("GET", `/inspections/${fx.P1.PLANNED.id}?organization_id=${P2}`, "atP2")).status, 404, "a hint cannot open another plant's record");
      assert.equal((await call("GET", `/inspections/${fx.x.id}?tenant_id=${otherTenant}&organization_id=${OC}`, "manager")).status, 404);
      const plain = await call("GET", `/inspections/${fx.P1.PLANNED.id}`, "manager");
      assert.equal((await call("GET", `/inspections/${fx.P1.PLANNED.id}?tenantId=${otherTenant}`, "manager")).status, plain.status, "a customer named on the request is ignored");
    });

    test("the list in the detail equals the one the lifecycle transition returns", async () => {
      const rec = Quality.createInspection(db, tenant, { title: "Match", code: uid("M"), organization_id: P1, sample_size: 10 }, admin, IP);
      const transition = await call("POST", `/inspections/${rec.id}/transition`, "manager", { action: "start", version: rec.version });
      assert.equal(transition.status, 200, JSON.stringify(transition.body));
      const detail = await call("GET", `/inspections/${rec.id}`, "manager");
      assert.deepEqual(detail.body.allowed_transitions, transition.body.allowed_transitions);
      const engineerTransition = Quality.createInspection(db, tenant, { title: "Match 2", code: uid("M"), organization_id: P1, sample_size: 10 }, admin, IP);
      const t2 = await call("POST", `/inspections/${engineerTransition.id}/transition`, "engineer", { action: "start", version: 1 });
      assert.deepEqual((await call("GET", `/inspections/${engineerTransition.id}`, "engineer")).body.allowed_transitions, t2.body.allowed_transitions);
    });

    test("whatever the detail offers is accepted by the server, and what it withholds is refused", async () => {
      const record = make(P1, "IN_PROGRESS", "probe");
      const offered = actions(await fetchActions("engineer", record));
      assert.deepEqual(offered, ["pass", "fail"]);
      for (const action of ["cancel", "waive"]) {
        const res = await call("POST", `/inspections/${record.id}/transition`, "engineer", { action, version: record.version, reason: REASON });
        assert.equal(res.status, 403, action);
      }
      const pass = await call("POST", `/inspections/${record.id}/transition`, "engineer", { action: "pass", version: record.version, sample_size: 10, passed_count: 10, failed_count: 0 });
      assert.equal(pass.status, 200, JSON.stringify(pass.body));
    });

    test("the existing fields are unchanged and a record without an organization is judged at the tenant root", async () => {
      const body = await fetchActions("manager", fx.P1.PLANNED);
      for (const key of ["id", "inspection_ref", "tenant_id", "organization_id", "code", "title", "inspection_type", "requirement_text", "status", "product_object_id", "quality_issue_id", "performed_by", "performed_at", "sample_size", "passed_count", "failed_count", "result", "metadata", "version", "created_at", "updated_at"]) {
        assert.ok(Object.hasOwn(body, key), key);
      }
      const rootRecord = Quality.createInspection(db, tenant, { title: "Root", code: uid("R") }, admin, IP);
      assert.deepEqual((await call("GET", `/inspections/${rootRecord.id}`, "admin")).body.allowed_transitions.map((t) => t.action).sort(), ["cancel", "start", "waive"]);
      assert.equal((await call("GET", `/inspections/${rootRecord.id}`, "manager")).status, 404, "a plant holder does not reach a tenant-root record");
    });
  });

  describe("list", () => {
    const listFor = async (who, query = "") => {
      const res = await call("GET", `/inspections?pageSize=500${query}`, who);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      return res.body.items;
    };
    const byId = (items) => new Map(items.map((i) => [i.id, i]));

    test("every item carries the list for the caller at the item's own organization", async () => {
      const mgr = byId(await listFor("manager"));
      const eng = byId(await listFor("engineer"));
      for (const status of STATUSES) {
        for (const where of ["P1", "D"]) {
          assert.deepEqual(actions(mgr.get(fx[where][status].id)), MANAGER[status], `manager ${where} ${status}`);
          assert.deepEqual(actions(eng.get(fx[where][status].id)), UPDATE_ONLY[status], `engineer ${where} ${status}`);
        }
      }
    });

    test("items of different organizations are judged separately, and a reader gets empty lists", async () => {
      const split = byId(await listFor("splitExec"));
      assert.deepEqual(actions(split.get(fx.P1.IN_PROGRESS.id)), []);
      assert.deepEqual(actions(split.get(fx.D.IN_PROGRESS.id)), MANAGER.IN_PROGRESS);
      const deny = byId(await listFor("denyExec"));
      assert.deepEqual(actions(deny.get(fx.P1.PLANNED.id)), ["start"]);
      assert.deepEqual(actions(deny.get(fx.P2.PLANNED.id)), MANAGER.PLANNED);
      for (const item of await listFor("reader")) assert.deepEqual(item.allowed_transitions, [], item.inspection_ref);
    });

    test("the list still shows only what the caller may read; a sibling plant and another tenant never appear", async () => {
      const ids = new Set((await listFor("atP2")).map((i) => i.id));
      assert.ok(ids.has(fx.P2.PLANNED.id));
      assert.ok(!ids.has(fx.P1.PLANNED.id));
      assert.ok(!ids.has(fx.x.id));
      assert.ok(!(await listFor("manager")).some((i) => i.id === fx.P2.PLANNED.id));
    });

    test("a forged organization or tenant hint does not change any item's actions", async () => {
      const plain = byId(await listFor("engineer"));
      const hinted = byId(await listFor("engineer", `&organization_id=${P2}&organizationId=${P2}&tenant_id=${otherTenant}`));
      assert.deepEqual([...hinted.keys()].sort(), [...plain.keys()].sort());
      for (const [id, item] of plain) assert.deepEqual(hinted.get(id).allowed_transitions, item.allowed_transitions);
    });

    test("permission checks are made once per distinct organization on the page, not once per item", async () => {
      const original = qualityPermissions.async;
      const seen = [];
      qualityPermissions.async = (dbh, userId, resource, action, ctx) => {
        if (userId === P.manager.id && (action === "update" || action === "execute")) seen.push(`${action}@${ctx.organizationId}`);
        return original(dbh, userId, resource, action, ctx);
      };
      try {
        const items = await listFor("manager");
        const organizations = new Set(items.map((i) => i.organization_id ?? 0));
        assert.ok(items.length > organizations.size * 2, "many more items than organizations");
        assert.equal(seen.filter((s) => s.startsWith("update@")).length, organizations.size);
        assert.equal(seen.filter((s) => s.startsWith("execute@")).length, organizations.size);
        assert.equal(new Set(seen).size, seen.length, "no check repeated");
      } finally {
        qualityPermissions.async = original;
      }
    });

    test("filters and pagination still work and still carry the field", async () => {
      const res = await call("GET", "/inspections?status=IN_PROGRESS&pageSize=2&page=1", "manager");
      assert.equal(res.status, 200);
      assert.ok(res.body.items.length <= 2);
      assert.ok(res.body.total >= 2);
      for (const item of res.body.items) {
        assert.equal(item.status, "IN_PROGRESS");
        assert.deepEqual(actions(item), MANAGER.IN_PROGRESS);
      }
    });
  });
});
