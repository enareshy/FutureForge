// INC-21 stage 2: inspection retrieval, organization-scoped listing and status history, over HTTP on PostgreSQL.
//
// Organization layout (tenant "helix"):
//     helix (tenant root, 0) -> company C -> plant P1 -> department D
//                                         -> plant P2
// Inspections: U (no organization), C, P1 (two), D, P2. A second tenant holds one more.
// Users hold only a custom role with inspections:read (the Quality roles do not carry inspection grants yet):
//   atP1 (assigned at P1), atC (at C), atRoot (at 0), none (no role), foreign (second tenant, assigned at 0),
//   denied (read at C but an explicit deny on P2).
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
const PW = "Inspection-Read-19!x";
const RES = "iam.manufacturing-quality.inspections";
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

describe("inspection read path (PostgreSQL)", () => {
  let db;
  let server;
  let port;
  let tenant;
  let otherTenant;
  let admin;
  let n = 0;
  let C, P1, P2, D, OC; // organization ids
  const insp = {}; // fixtures by label
  const P = {}; // people by label
  const uid = (p) => `${p}${Date.now().toString(36)}${(n += 1)}`;
  const call = (method, path, who, body) => request(port, method, `${API}${path}`, { token: who ? P[who]?.token ?? who : undefined, body });
  const org = (kind, parent, label) => orgs.createOrganization(db, { code: uid(label.toLowerCase()), name: label, kind, parent_id: parent }, admin, IP).id;
  const permissionId = (action) => queryOne(db, "SELECT p.id FROM permissions p JOIN resources r ON r.id = p.resource_id WHERE r.code = ? AND p.action = ?", [RES, action]).id;
  const roleWith = (effects) => {
    const role = roles.createRole(db, { code: uid("inspread"), name: "Inspection reader (test)" }, admin, IP);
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
  // INC-21 stage 3: creation is always PLANNED. A fixture that needs a finished inspection sets the status directly;
  // there is no transition API until stage 4.
  // A record of another tenant cannot be created by this tenant's administrator (organization validation), so it is
  // created here and then moved by SQL, as a fixture.
  const make = (tenantId, label, organization_id, { status, ...extra } = {}) => {
    const foreign = Number(tenantId) !== Number(tenant);
    const created = Quality.createInspection(db, tenant, { title: `Inspection ${label}`, code: uid(`I${label}`), organization_id: foreign ? null : organization_id, ...extra }, admin, IP);
    if (foreign) run(db, "UPDATE quality_inspections SET tenant_id = ?, organization_id = ? WHERE id = ?", [tenantId, organization_id, created.id]);
    if (status && status !== "PLANNED") run(db, "UPDATE quality_inspections SET status = ? WHERE id = ?", [status, created.id]);
    insp[label] = queryOne(db, "SELECT * FROM quality_inspections WHERE id = ?", [created.id]);
    return insp[label];
  };
  const addHistory = (inspection, action, from, to, extra = {}) =>
    run(
      db,
      `INSERT INTO quality_status_history (tenant_id, organization_id, entity_type, entity_id, entity_ref, action, from_status, to_status, reason, detail_json, version_before, version_after, actor_user_id, actor_username)
       VALUES (?, ?, 'quality_inspection', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [inspection.tenant_id, inspection.organization_id ?? null, inspection.id, inspection.inspection_ref, action, from, to, extra.reason || "", JSON.stringify(extra.detail || {}), extra.v ?? 1, (extra.v ?? 1) + 1, admin.id, "admin"]
    );
  const refs = (res) => res.body.items.map((i) => i.id).sort((a, b) => a - b);
  const ids = (...labels) => labels.map((l) => insp[l].id).sort((a, b) => a - b);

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

    make(tenant, "U", null, { status: "PLANNED", inspection_type: "INCOMING" });
    make(tenant, "C", C, { status: "PLANNED", inspection_type: "FINAL" });
    make(tenant, "P1a", P1, { status: "PLANNED", inspection_type: "INCOMING" });
    make(tenant, "P1b", P1, { status: "PASSED", inspection_type: "FINAL", sample_size: 5, passed_count: 5, failed_count: 0 });
    make(tenant, "D", D, { status: "FAILED", inspection_type: "AUDIT", sample_size: 4, passed_count: 2, failed_count: 2 });
    make(tenant, "P2", P2, { status: "PLANNED", inspection_type: "SUPPLIER" });
    make(otherTenant, "X", OC, { status: "PLANNED" });

    const reader = roleWith([["read", "allow", 0]]);
    const denyP2 = roleWith([["read", "allow", 0], ["read", "deny", P2]]);
    person("atP1", reader, P1, tenant);
    person("atC", reader, C, tenant);
    person("atRoot", reader, 0, tenant);
    person("none", null, 0, tenant);
    person("foreign", reader, 0, OC);
    person("denied", denyP2, C, tenant);

    // History: three rows for P1a (oldest first by id), one for P1b, and an issue-entity row sharing P1a's numeric id.
    addHistory(insp.P1a, "start", "PLANNED", "IN_PROGRESS", { v: 1 });
    addHistory(insp.P1a, "waive", "IN_PROGRESS", "WAIVED", { v: 2, reason: "Customer concession on file", detail: { note: "x" } });
    addHistory(insp.P1b, "pass", "IN_PROGRESS", "PASSED", { v: 1 });
    run(db, "INSERT INTO quality_status_history (tenant_id, entity_type, entity_id, entity_ref, action, from_status, to_status, version_before, version_after) VALUES (?, 'quality_issue', ?, 'ISSUE', 'close', 'RESOLVED', 'CLOSED', 1, 2)", [tenant, insp.P1a.id]);
  });
  after(() => new Promise((resolve) => server.close(resolve)));
  // The server is created lazily so fixtures exist first.
  before(async () => {
    server = http.createServer(createApp(db));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    port = server.address().port;
    for (const label of Object.keys(P)) await login(label);
    P.admin = { token: (await request(port, "POST", "/api/auth/login", { body: { username: "admin", password: "HelixAdmin!42" } })).body.token };
  });

  describe("authentication", () => {
    test("all three routes require authentication", async () => {
      for (const path of ["/inspections", `/inspections/${insp.P1a.id}`, `/inspections/${insp.P1a.id}/history`]) {
        assert.equal((await call("GET", path, null)).status, 401, path);
      }
    });
  });

  describe("retrieval by reference", () => {
    test("an authorized same-organization read returns the complete representation, by id, ref and code", async () => {
      for (const key of [String(insp.P1a.id), insp.P1a.inspection_ref, insp.P1a.code]) {
        const res = await call("GET", `/inspections/${encodeURIComponent(key)}`, "atP1");
        assert.equal(res.status, 200, key);
        assert.equal(res.body.id, insp.P1a.id);
        assert.equal(res.body.organization_id, P1);
        // The base representation unchanged, plus the caller's allowed_transitions (INC-21 follow-up).
        const base = Quality.publicInspection(queryOne(db, "SELECT * FROM quality_inspections WHERE id = ?", [insp.P1a.id]));
        assert.deepEqual(Object.keys(res.body).sort(), [...Object.keys(base), "allowed_transitions"].sort());
        assert.ok(Array.isArray(res.body.allowed_transitions));
        const { allowed_transitions, ...fields } = res.body;
        assert.deepEqual(fields, JSON.parse(JSON.stringify(base)), "every existing field is unchanged");
      }
    });
    test("a role held higher in the tree reads descendants; the tenant root reads everything including unassigned records", async () => {
      assert.equal((await call("GET", `/inspections/${insp.D.id}`, "atP1")).status, 200, "department below the plant");
      assert.equal((await call("GET", `/inspections/${insp.D.id}`, "atC")).status, 200);
      assert.equal((await call("GET", `/inspections/${insp.U.id}`, "atRoot")).status, 200, "no organization -> tenant root");
    });
    test("a missing inspection is 404", async () => {
      const res = await call("GET", "/inspections/99999999", "atRoot");
      assert.equal(res.status, 404);
    });
    test("a cross-tenant inspection is 404, even for a user whose role is assigned at organization 0", async () => {
      assert.equal((await call("GET", `/inspections/${insp.X.id}`, "atRoot")).status, 404);
      assert.equal((await call("GET", `/inspections/${insp.X.id}`, "admin")).status, 404, "no administrator bypass across tenants");
      assert.equal((await call("GET", `/inspections/${insp.P1a.id}`, "foreign")).status, 404, "and the other direction");
    });
    test("cross-tenant and missing answer identically, so existence is not disclosed", async () => {
      const a = await call("GET", `/inspections/${insp.X.id}`, "atRoot");
      const b = await call("GET", "/inspections/99999999", "atRoot");
      assert.equal(a.status, b.status);
      assert.equal(a.body.code, b.body.code);
      assert.doesNotMatch(JSON.stringify(a.body), new RegExp(insp.X.code));
    });
    test("same tenant, organization the caller cannot read: 404, identical to a missing record", async () => {
      for (const label of ["P2", "C", "U"]) {
        const res = await call("GET", `/inspections/${insp[label].id}`, "atP1");
        assert.equal(res.status, 404, label);
        assert.doesNotMatch(JSON.stringify(res.body), new RegExp(insp[label].code));
      }
      assert.equal((await call("GET", `/inspections/${insp.P1a.id}`, "none")).status, 404, "no role at all");
    });
    test("an explicit deny on the record's organization wins over an allow above it", async () => {
      assert.equal((await call("GET", `/inspections/${insp.P2.id}`, "denied")).status, 404);
      assert.equal((await call("GET", `/inspections/${insp.P1a.id}`, "denied")).status, 200);
    });
    test("forged organization parameters change nothing", async () => {
      const q = `organization_id=${P1}&organizationId=${P1}&tenant_id=${tenant}`;
      assert.equal((await call("GET", `/inspections/${insp.P2.id}?${q}`, "atP1")).status, 404, "claiming P1 for a P2 record");
      assert.equal((await call("GET", `/inspections/${insp.P1a.id}?organization_id=${P2}`, "atP1")).status, 200, "claiming P2 for a P1 record does not lock out the real reader");
      assert.equal((await call("GET", `/inspections/${insp.X.id}?tenant_id=${otherTenant}&organization_id=${OC}`, "atRoot")).status, 404);
    });
    test("naming another customer on the request is ignored: the answer is the one without the hint, and never the other customer's record", async () => {
      for (const path of [`/inspections/${insp.X.id}`, `/inspections`, `/inspections/${insp.X.id}/history`]) {
        const plain = await call("GET", path, "atRoot");
        const named = await call("GET", `${path}?tenantId=${otherTenant}`, "atRoot");
        assert.equal(named.status, plain.status, path);
        assert.doesNotMatch(JSON.stringify(named.body), new RegExp(insp.X.code));
      }
      assert.equal((await call("GET", `/inspections/${insp.X.id}?tenantId=${otherTenant}`, "atRoot")).status, 404);
    });
    test("invalid references are 404 and never error", async () => {
      for (const ref of ["abc", "-1", "0", "1e3", "1.5", "%20", "x".repeat(300), "1%3B%20DROP%20TABLE%20quality_inspections", "%27%20OR%20%271%27%3D%271", "null", "undefined"]) {
        const res = await call("GET", `/inspections/${ref}`, "atRoot");
        assert.equal(res.status, 404, ref);
      }
      assert.ok(queryOne(db, "SELECT COUNT(*) AS c FROM quality_inspections").c > 0);
    });
  });

  describe("organization-scoped listing", () => {
    test("each caller sees exactly the organizations they may read", async () => {
      assert.deepEqual(refs(await call("GET", "/inspections?pageSize=100", "atP1")), ids("P1a", "P1b", "D"), "plant and its department; not sibling plant, company or unassigned");
      assert.deepEqual(refs(await call("GET", "/inspections?pageSize=100", "atC")), ids("C", "P1a", "P1b", "D", "P2"), "company subtree; not unassigned records");
      assert.deepEqual(refs(await call("GET", "/inspections?pageSize=100", "atRoot")), ids("U", "C", "P1a", "P1b", "D", "P2"));
      assert.deepEqual(refs(await call("GET", "/inspections?pageSize=100", "denied")), ids("C", "P1a", "P1b", "D"), "deny on P2 removes P2 from the list");
    });
    test("no sibling-organization records appear for a plant-scoped user", async () => {
      const res = await call("GET", "/inspections?pageSize=100", "atP1");
      assert.ok(!refs(res).includes(insp.P2.id));
      assert.ok(!refs(res).includes(insp.C.id));
    });
    test("cross-tenant isolation in both directions", async () => {
      const mine = await call("GET", "/inspections?pageSize=100", "atRoot");
      assert.ok(!refs(mine).includes(insp.X.id));
      const admins = await call("GET", "/inspections?pageSize=500", "admin");
      assert.ok(!refs(admins).includes(insp.X.id), "an administrator of another tenant does not see it either");
      assert.ok(admins.body.items.every((i) => Number(i.tenant_id) === tenant));
      assert.deepEqual(refs(await call("GET", "/inspections?pageSize=100", "foreign")), ids("X"), "the other tenant's reader sees only their own tenant's record, none of this tenant's");
    });
    test("the other tenant's reader can read their own tenant's inspection and nothing of this tenant's", async () => {
      assert.equal((await call("GET", `/inspections/${insp.X.id}`, "foreign")).status, 200);
      assert.equal((await call("GET", `/inspections/${insp.U.id}`, "foreign")).status, 404);
    });
    test("filters apply inside the authorized set", async () => {
      assert.deepEqual(refs(await call("GET", "/inspections?status=PLANNED&pageSize=100", "atP1")), ids("P1a"));
      assert.deepEqual(refs(await call("GET", "/inspections?status=PLANNED&pageSize=100", "atC")), ids("C", "P1a", "P2"));
      assert.deepEqual(refs(await call("GET", "/inspections?inspection_type=FINAL&pageSize=100", "atC")), ids("C", "P1b"));
      assert.deepEqual(refs(await call("GET", "/inspections?inspectionType=AUDIT&pageSize=100", "atP1")), ids("D"));
      assert.deepEqual(refs(await call("GET", "/inspections?status=FAILED&pageSize=100", "atP1")), ids("D"));
      assert.deepEqual(refs(await call("GET", "/inspections?inspection_type=SUPPLIER&pageSize=100", "atP1")), [], "P2's record is filtered out by authorization, not only by the filter");
    });
    test("forged organization parameters do not widen or narrow the list", async () => {
      const base = refs(await call("GET", "/inspections?pageSize=100", "atP1"));
      for (const q of [`organization_id=${P2}`, `organizationId=${P2}`, `organization_ids=${P2},${C}`, `tenant_id=${otherTenant}`, `organization_id=0`]) {
        assert.deepEqual(refs(await call("GET", `/inspections?pageSize=100&${q}`, "atP1")), base, q);
      }
    });
    test("pagination and total describe the authorized set, newest first", async () => {
      const all = await call("GET", "/inspections?pageSize=100", "atC");
      assert.equal(all.body.total, 5);
      assert.deepEqual(all.body.items.map((i) => i.id), [...all.body.items.map((i) => i.id)].sort((a, b) => b - a), "id descending, as before");
      const p1 = await call("GET", "/inspections?page=1&pageSize=2", "atC");
      const p2 = await call("GET", "/inspections?page=2&pageSize=2", "atC");
      const p3 = await call("GET", "/inspections?page=3&pageSize=2", "atC");
      for (const p of [p1, p2, p3]) assert.equal(p.body.total, 5, "total is the authorized count, not the tenant count (6)");
      assert.deepEqual([p1.body.items.length, p2.body.items.length, p3.body.items.length], [2, 2, 1]);
      assert.deepEqual([...p1.body.items, ...p2.body.items, ...p3.body.items].map((i) => i.id), all.body.items.map((i) => i.id));
      assert.equal((await call("GET", "/inspections?pageSize=100", "atP1")).body.total, 3);
      assert.equal((await call("GET", "/inspections?pageSize=100", "atRoot")).body.total, 6);
    });
    test("a page past the end is empty with the same total", async () => {
      const res = await call("GET", "/inspections?page=9&pageSize=2", "atP1");
      assert.equal(res.status, 200);
      assert.deepEqual(res.body.items, []);
      assert.equal(res.body.total, 3);
    });
    test("a reader with nothing to read in this tenant gets an empty page, not an error", async () => {
      const res = await call("GET", "/inspections?status=CANCELLED&pageSize=100", "atRoot");
      assert.equal(res.status, 200);
      assert.deepEqual([res.body.items, res.body.total], [[], 0]);
    });
    test("a user with no inspection permission anywhere is refused 403 and the refusal is audited", async () => {
      const before = queryOne(db, "SELECT COUNT(*) AS c FROM audit_logs WHERE action = 'authz.deny' AND actor_id = ?", [P.none.id]).c;
      const res = await call("GET", "/inspections", "none");
      assert.equal(res.status, 403);
      assert.equal(queryOne(db, "SELECT COUNT(*) AS c FROM audit_logs WHERE action = 'authz.deny' AND actor_id = ?", [P.none.id]).c, before + 1);
    });
    test("a plant-scoped reader is not locked out by the route (the old gate used an organization from the request)", async () => {
      assert.equal((await call("GET", "/inspections", "atP1")).status, 200);
    });
    test("the administrator reads through ordinary grants only: they see this tenant's six", async () => {
      const res = await call("GET", "/inspections?pageSize=100", "admin");
      assert.equal(res.body.total, 6);
    });
  });

  describe("history", () => {
    test("an authorized read returns only that inspection's rows, oldest first, with every field", async () => {
      const res = await call("GET", `/inspections/${insp.P1a.id}/history`, "atP1");
      assert.equal(res.status, 200);
      assert.equal(res.body.inspection_ref, insp.P1a.inspection_ref);
      assert.equal(res.body.total, 2, "the issue-entity row with the same numeric id and P1b's row are not included");
      assert.deepEqual(res.body.items.map((i) => i.action), ["start", "waive"]);
      const ids2 = res.body.items.map((i) => i.id);
      assert.deepEqual(ids2, [...ids2].sort((a, b) => a - b));
      const waive = res.body.items[1];
      assert.deepEqual(
        { from: waive.from_status, to: waive.to_status, reason: waive.reason, detail: waive.detail, actor: waive.actor_username, actorId: waive.actor_user_id, vb: waive.version_before, va: waive.version_after, entity: waive.entity_type },
        { from: "IN_PROGRESS", to: "WAIVED", reason: "Customer concession on file", detail: { note: "x" }, actor: "admin", actorId: admin.id, vb: 2, va: 3, entity: "quality_inspection" }
      );
      assert.ok(waive.created_at);
    });
    test("is reachable by id, ref and code", async () => {
      for (const key of [String(insp.P1a.id), insp.P1a.inspection_ref, insp.P1a.code]) assert.equal((await call("GET", `/inspections/${encodeURIComponent(key)}/history`, "atP1")).body.total, 2, key);
    });
    test("an inspection with no history has an empty list", async () => {
      const res = await call("GET", `/inspections/${insp.D.id}/history`, "atP1");
      assert.equal(res.status, 200);
      assert.deepEqual([res.body.items, res.body.total], [[], 0]);
    });
    test("each inspection gets its own rows", async () => {
      const res = await call("GET", `/inspections/${insp.P1b.id}/history`, "atP1");
      assert.deepEqual(res.body.items.map((i) => i.action), ["pass"]);
    });
    test("pagination keeps chronological order", async () => {
      const a = await call("GET", `/inspections/${insp.P1a.id}/history?page=1&pageSize=1`, "atP1");
      const b = await call("GET", `/inspections/${insp.P1a.id}/history?page=2&pageSize=1`, "atP1");
      assert.deepEqual([a.body.items[0].action, b.body.items[0].action, a.body.total], ["start", "waive", 2]);
    });
    test("a missing inspection is 404", async () => {
      assert.equal((await call("GET", "/inspections/99999999/history", "atRoot")).status, 404);
      assert.equal((await call("GET", "/inspections/abc/history", "atRoot")).status, 404);
    });
    test("cross-tenant, unreadable-organization and no-role requests are 404 and disclose nothing", async () => {
      addHistory(insp.X, "start", "PLANNED", "IN_PROGRESS", { reason: "FOREIGN-SECRET-REASON" });
      addHistory(insp.P2, "start", "PLANNED", "IN_PROGRESS", { reason: "SIBLING-SECRET-REASON" });
      const cases = [
        ["atRoot", insp.X, "FOREIGN-SECRET-REASON"],
        ["admin", insp.X, "FOREIGN-SECRET-REASON"],
        ["foreign", insp.P1a, "Customer concession"],
        ["atP1", insp.P2, "SIBLING-SECRET-REASON"],
        ["none", insp.P1a, "Customer concession"],
        ["denied", insp.P2, "SIBLING-SECRET-REASON"],
      ];
      for (const [who, target, secret] of cases) {
        const res = await call("GET", `/inspections/${target.id}/history`, who);
        assert.equal(res.status, 404, `${who} -> ${target.code}`);
        assert.doesNotMatch(JSON.stringify(res.body), new RegExp(secret));
      }
    });
    test("forged organization parameters do not expose history", async () => {
      assert.equal((await call("GET", `/inspections/${insp.P2.id}/history?organization_id=${P1}&organizationId=${P1}`, "atP1")).status, 404);
      assert.equal((await call("GET", `/inspections/${insp.X.id}/history?tenant_id=${otherTenant}`, "atRoot")).status, 404);
    });
  });

  describe("read-only and unchanged behaviour", () => {
    test("history cannot be modified or removed through the API", async () => {
      for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
        const res = await call(method, `/inspections/${insp.P1a.id}/history`, "atRoot", { action: "x" });
        assert.ok([404, 405].includes(res.status), `${method} ${res.status}`);
      }
      assert.equal(queryAll(db, "SELECT id FROM quality_status_history WHERE entity_type = 'quality_inspection' AND entity_id = ?", [insp.P1a.id]).length, 2);
    });
    test("only PUT writes an inspection by id, and a reader cannot use it", async () => {
      for (const method of ["PATCH", "DELETE", "POST"]) {
        const res = await call(method, `/inspections/${insp.P1a.id}`, "atRoot", { title: "changed" });
        assert.ok([404, 405].includes(res.status), `${method} ${res.status}`);
      }
      assert.equal((await call("PUT", `/inspections/${insp.P1a.id}`, "atRoot", { title: "changed", version: 1 })).status, 403, "read without update");
      assert.equal(queryOne(db, "SELECT title FROM quality_inspections WHERE id = ?", [insp.P1a.id]).title, "Inspection P1a");
    });
    test("reading writes no inspection, history or Quality audit rows", async () => {
      const count = () => [queryOne(db, "SELECT COUNT(*) AS c FROM quality_status_history").c, queryOne(db, "SELECT COUNT(*) AS c FROM audit_logs WHERE action LIKE 'manufacturing-quality.%'").c, queryOne(db, "SELECT SUM(version) AS v FROM quality_inspections").v];
      const before = count();
      await call("GET", "/inspections?pageSize=100", "atRoot");
      await call("GET", `/inspections/${insp.P1a.id}`, "atRoot");
      await call("GET", `/inspections/${insp.P1a.id}/history`, "atRoot");
      assert.deepEqual(count(), before);
    });
  });
});
