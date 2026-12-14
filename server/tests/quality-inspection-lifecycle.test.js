// INC-21 stage 4: inspection lifecycle transitions (POST /inspections/:ref/transition), over HTTP on PostgreSQL.
//
// Organization layout (tenant "helix"):  helix (root, 0) -> company C -> plant P1 -> department D
//                                                                    -> plant P2
// A second tenant has company OC. People hold custom roles on the inspections resource only (the Quality roles carry no
// inspection grants until stage 5):
//   atP1     read+create+update at P1                 execP1    read+update+execute at P1
//   execOnly read+execute at P1 (no update)           readerP1  read only at P1
//   atD      read+update+execute at department D      atP2      read+update+execute at P2
//   denied   everything at C, explicit deny of update and execute at P2
//   none     no role                                  foreign   everything, second tenant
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
import { Quality, Foundation, Readiness } from "../services/manufacturing-quality/index.js";

const IP = "127.0.0.1";
const PW = "Inspection-Life-21!x";
const RES = "iam.manufacturing-quality.inspections";
const API = "/api/v1/manufacturing-quality";
const EVENT = "QualityInspectionStatusChanged";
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

describe("inspection lifecycle transitions (PostgreSQL)", () => {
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
  const uid = (p) => `${p}${Date.now().toString(36)}${(n += 1)}`;
  const call = (method, path, who, body) => request(port, method, `${API}${path}`, { token: who ? P[who]?.token ?? who : undefined, body });
  const org = (kind, parent, label) => orgs.createOrganization(db, { code: uid(label.toLowerCase()), name: label, kind, parent_id: parent }, admin, IP).id;
  const permissionId = (action) => queryOne(db, "SELECT p.id FROM permissions p JOIN resources r ON r.id = p.resource_id WHERE r.code = ? AND p.action = ?", [RES, action]).id;
  const roleWith = (effects) => {
    const role = roles.createRole(db, { code: uid("insplife"), name: "Inspection lifecycle (test)" }, admin, IP);
    for (const [action, effect, organization_id] of effects) grants.grantRolePermission(db, role.id, { permission_id: permissionId(action), effect, organization_id }, admin, IP);
    return role;
  };
  const all = (extra = []) => [["read", "allow", 0], ["create", "allow", 0], ["update", "allow", 0], ["execute", "allow", 0], ...extra];
  function person(label, role, assignedAt, userOrg) {
    const username = uid(label);
    const user = users.createUser(db, { username, email: `${username}@example.test`, employee_id: username.slice(0, 30), display_name: username, organization_id: userOrg, password: PW });
    if (role) roles.assignUserRole(db, user.id, role.id, assignedAt, admin, IP);
    P[label] = { id: user.id, username, token: null };
  }
  const login = async (label) => (P[label].token = (await request(port, "POST", "/api/auth/login", { body: { username: P[label].username, password: PW } })).body.token);
  const row = (label) => queryOne(db, "SELECT * FROM quality_inspections WHERE id = ?", [fx[label].id]);
  const count = (sql, ...params) => Number(queryOne(db, sql, params).c);
  const history = (label) => queryAll(db, "SELECT * FROM quality_status_history WHERE entity_type = 'quality_inspection' AND entity_id = ? ORDER BY id", [fx[label].id]);
  const events = (label) => queryAll(db, "SELECT * FROM event_records WHERE event_type_code = ? AND source_object_type = 'quality_inspection' AND source_object_id = ? ORDER BY id", [EVENT, String(fx[label].id)]);
  const auditCount = (action, label) => count("SELECT COUNT(*) AS c FROM audit_logs WHERE action = ? AND resource_id = ?", action, fx[label].inspection_ref);
  const successAudits = (label) => auditCount("manufacturing-quality.inspection.transition", label);
  const denials = (label) => auditCount("manufacturing-quality.inspection.transition.denied", label);
  // Everything a transition may write, for "nothing changed" assertions.
  const footprint = (label) => JSON.stringify([row(label), history(label).length, events(label).length, successAudits(label)]);
  const make = (label, organization_id, { status, ...extra } = {}) => {
    const created = Quality.createInspection(db, tenant, { title: `Lifecycle ${label}`, code: uid(`L${label}`), organization_id, ...extra }, admin, IP);
    if (status && status !== "PLANNED") run(db, "UPDATE quality_inspections SET status = ? WHERE id = ?", [status, created.id]);
    fx[label] = queryOne(db, "SELECT * FROM quality_inspections WHERE id = ?", [created.id]);
  };
  const go = (label, who, body, query = "") => call("POST", `/inspections/${fx[label].id}/transition${query}`, who, body);
  const v = (label) => Number(row(label).version);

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

    person("atP1", roleWith([["read", "allow", 0], ["create", "allow", 0], ["update", "allow", 0]]), P1, tenant);
    person("execP1", roleWith([["read", "allow", 0], ["update", "allow", 0], ["execute", "allow", 0]]), P1, tenant);
    person("execOnly", roleWith([["read", "allow", 0], ["execute", "allow", 0]]), P1, tenant);
    person("readerP1", roleWith([["read", "allow", 0]]), P1, tenant);
    person("atD", roleWith(all()), D, tenant);
    person("atP2", roleWith(all()), P2, tenant);
    person("denied", roleWith(all([["update", "deny", P2], ["execute", "deny", P2]])), C, tenant);
    person("none", null, 0, tenant);
    person("foreign", roleWith(all()), 0, OC);

    // Counts here are stored values the completion rules may use.
    make("flow", P1, { sample_size: 10 });
    make("fail", P1, { sample_size: 6, status: "IN_PROGRESS" });
    make("note", P1, { sample_size: 3, status: "IN_PROGRESS" });
    make("cancel", P1);
    make("waive", P1);
    make("waiveProg", P1, { status: "IN_PROGRESS" });
    make("failedOne", P1, { status: "FAILED", sample_size: 4, passed_count: 3, failed_count: 1 });
    make("deniedP1", P1);
    make("deniedP2", P2);
    make("p2", P2);
    make("dept", D);
    make("noorg", null);
    make("race", P1);
    make("race2", P1, { status: "IN_PROGRESS", sample_size: 5, passed_count: 5, failed_count: 0 });
    make("stale", P1);
    make("rollbackHist", P1);
    make("rollbackAudit", P1);
    make("bypass", P1, { status: "IN_PROGRESS", sample_size: 5 });
    make("terminalDone", P1, { status: "WAIVED" });
    make("byref", P1);
    make("notif", P1);
    make("notifFail", P1);
    make("rdy", P1);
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

  test("the event type is registered", () => {
    assert.ok(queryOne(db, "SELECT id FROM event_registry WHERE code = ?", [EVENT]), "QualityInspectionStatusChanged must be a registered event type");
  });

  describe("the happy path: start, pass, reopen, pass again", () => {
    test("requires authentication", async () => {
      assert.equal((await go("flow", null, { action: "start", version: 1 })).status, 401);
    });

    test("start: server-assigned inspector, history, audit and event", async () => {
      const res = await go("flow", "atP1", { action: "start", version: 1, performed_by: admin.id, performed_at: "2001-01-01 00:00:00", status: "PASSED", organization_id: P2, tenant_id: otherTenant, created_by: admin.id });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.status, "IN_PROGRESS");
      assert.equal(res.body.version, 2);
      assert.equal(res.body.performed_by, P.atP1.id, "the authenticated starter, never the body value");
      assert.equal(res.body.performed_at, null);
      assert.equal(res.body.organization_id, P1);
      assert.ok(Array.isArray(res.body.allowed_transitions));
      assert.deepEqual(res.body.allowed_transitions.map((t) => t.action).sort(), ["fail", "pass"], "update holder: no governed actions offered");
      const [h] = history("flow");
      assert.equal(history("flow").length, 1);
      assert.equal(h.action, "start");
      assert.equal(h.from_status, "PLANNED");
      assert.equal(h.to_status, "IN_PROGRESS");
      assert.equal(Number(h.version_before), 1);
      assert.equal(Number(h.version_after), 2);
      assert.equal(Number(h.actor_user_id), P.atP1.id);
      assert.equal(successAudits("flow"), 1);
      const ev = events("flow");
      assert.equal(ev.length, 1);
      const payload = JSON.parse(ev[0].payload_json);
      assert.equal(payload.inspection_ref, fx.flow.inspection_ref);
      assert.equal(payload.action, "start");
      assert.equal(payload.from, "PLANNED");
      assert.equal(payload.to, "IN_PROGRESS");
      assert.equal(payload.version, 2);
      assert.equal(Number(ev[0].tenant_id), tenant);
      assert.equal(Number(ev[0].organization_id), P1);
      assert.doesNotMatch(ev[0].payload_json, /Customer|reason/i, "no reason or findings in the event");
    });

    test("pass: counts are validated and the server assigns the completion time", async () => {
      const before = footprint("flow");
      for (const body of [{ passed_count: 4, failed_count: 0 }, { sample_size: 10, passed_count: 9, failed_count: 0 }, { sample_size: 10, passed_count: 9, failed_count: 1 }, { sample_size: 10, passed_count: 11, failed_count: 0 }, { sample_size: "abc", passed_count: 10, failed_count: 0 }, { sample_size: 10, passed_count: -1, failed_count: 0 }]) {
        const res = await go("flow", "atP1", { action: "pass", version: v("flow"), ...body });
        assert.equal(res.status, 400, JSON.stringify(body));
      }
      assert.equal(footprint("flow"), before, "rejected completions write nothing");
      const res = await go("flow", "atP1", { action: "pass", version: v("flow"), sample_size: 10, passed_count: 10, failed_count: 0, performed_at: "2001-01-01 00:00:00", performed_by: admin.id });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.status, "PASSED");
      assert.equal(res.body.version, 3);
      assert.equal(res.body.passed_count, 10);
      assert.equal(res.body.performed_by, P.atP1.id);
      assert.ok(res.body.performed_at && !res.body.performed_at.startsWith("2001"), "server time, not the body value");
      assert.deepEqual(res.body.allowed_transitions, [], "update holder cannot reopen");
      assert.equal(history("flow").length, 2);
      assert.equal(events("flow").length, 2);
    });

    test("a completed inspection cannot be completed again, started again or cancelled by an update holder", async () => {
      const before = footprint("flow");
      assert.equal((await go("flow", "atP1", { action: "pass", version: v("flow"), sample_size: 10, passed_count: 10, failed_count: 0 })).status, 409);
      assert.equal((await go("flow", "atP1", { action: "start", version: v("flow") })).status, 409);
      assert.equal((await go("flow", "execP1", { action: "cancel", version: v("flow"), reason: REASON })).status, 409);
      assert.equal((await go("flow", "execP1", { action: "waive", version: v("flow"), reason: REASON })).status, 409);
      assert.equal(footprint("flow"), before);
    });

    test("reopen needs execute and a meaningful reason, keeps the inspector and counts, and preserves the previous result", async () => {
      const prior = row("flow");
      assert.equal((await go("flow", "atP1", { action: "reopen", version: v("flow"), reason: REASON })).status, 403, "update is not enough");
      for (const reason of [undefined, "", "   ", "short", "!!!!!!!!!!!!!", 12345]) {
        assert.equal((await go("flow", "execP1", { action: "reopen", version: v("flow"), reason })).status, 400, String(reason));
      }
      assert.equal(row("flow").status, "PASSED");
      const res = await go("flow", "execP1", { action: "reopen", version: v("flow"), reason: REASON });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.status, "IN_PROGRESS");
      assert.equal(res.body.performed_at, null);
      assert.equal(res.body.performed_by, P.atP1.id, "the original inspector stays");
      assert.equal(res.body.passed_count, 10, "counts are kept for correction");
      const h = history("flow").at(-1);
      assert.equal(h.action, "reopen");
      assert.equal(h.reason, REASON);
      const detail = JSON.parse(h.detail_json);
      assert.equal(detail.previous.status, "PASSED");
      assert.equal(detail.previous.passed_count, 10);
      assert.equal(detail.previous.performed_at, prior.performed_at);
      assert.equal(Number(detail.previous.performed_by), P.atP1.id);
      const payload = JSON.parse(events("flow").at(-1).payload_json);
      assert.equal(payload.action, "reopen");
      assert.equal(payload.reopened, true);
      assert.deepEqual(res.body.allowed_transitions.map((t) => t.action).sort(), ["cancel", "fail", "pass", "waive"]);
    });

    test("after a reopen the inspection completes again and the Stage 2 history lists every step in order", async () => {
      const res = await go("flow", "execP1", { action: "pass", version: v("flow") });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.status, "PASSED");
      const hist = await call("GET", `/inspections/${fx.flow.id}/history`, "execP1");
      assert.equal(hist.status, 200);
      assert.deepEqual(hist.body.items.map((i) => i.action), ["start", "pass", "reopen", "pass"]);
      assert.deepEqual(hist.body.items.map((i) => `${i.from_status}>${i.to_status}`), ["PLANNED>IN_PROGRESS", "IN_PROGRESS>PASSED", "PASSED>IN_PROGRESS", "IN_PROGRESS>PASSED"]);
      assert.equal(successAudits("flow"), 4);
      assert.equal(events("flow").length, 4);
      assert.equal(Number(row("flow").version), 5);
    });
  });

  describe("failing, cancelling and waiving", () => {
    test("fail needs a failed count or a meaningful finding note", async () => {
      const before = footprint("note");
      assert.equal((await go("note", "atP1", { action: "fail", version: v("note"), sample_size: 3, passed_count: 3, failed_count: 0 })).status, 400);
      assert.equal((await go("note", "atP1", { action: "fail", version: v("note"), sample_size: 3, passed_count: 3, failed_count: 0, finding_note: "bad" })).status, 400);
      assert.equal((await go("note", "atP1", { action: "fail", version: v("note"), sample_size: 3, passed_count: 3, failed_count: 0, finding_note: 5 })).status, 400);
      assert.equal(footprint("note"), before);
      const ok = await go("note", "atP1", { action: "fail", version: v("note"), sample_size: 3, passed_count: 3, failed_count: 0, finding_note: "Surface scratch found on one unit" });
      assert.equal(ok.status, 200, JSON.stringify(ok.body));
      assert.equal(ok.body.status, "FAILED");
      assert.equal(JSON.parse(history("note").at(-1).detail_json).finding_note, "Surface scratch found on one unit");
      assert.equal(ok.body.performed_by, P.atP1.id, "set to the completing user when nobody started it");
    });

    test("fail with a failed count", async () => {
      const res = await go("fail", "atP1", { action: "fail", version: v("fail"), sample_size: 6, passed_count: 4, failed_count: 2 });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.status, "FAILED");
      assert.equal(res.body.failed_count, 2);
      assert.ok(res.body.performed_at);
      assert.equal(JSON.parse(events("fail").at(-1).payload_json).to, "FAILED");
    });

    test("cancel needs execute (not update) and a meaningful reason; the result is terminal", async () => {
      assert.equal((await go("cancel", "atP1", { action: "cancel", version: v("cancel"), reason: REASON })).status, 403);
      assert.equal((await go("cancel", "readerP1", { action: "cancel", version: v("cancel"), reason: REASON })).status, 403);
      assert.equal((await go("cancel", "execOnly", { action: "cancel", version: v("cancel") })).status, 400);
      assert.equal((await go("cancel", "execOnly", { action: "cancel", version: v("cancel"), reason: "too short" })).status, 400);
      assert.equal(row("cancel").status, "PLANNED");
      const res = await go("cancel", "execOnly", { action: "cancel", version: v("cancel"), reason: REASON });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.status, "CANCELLED");
      assert.equal(res.body.performed_by, null, "a cancelled inspection was never performed");
      assert.equal(history("cancel").at(-1).reason, REASON);
      assert.equal(JSON.parse(events("cancel").at(-1).payload_json).action, "cancel");
      // terminal: nothing moves it and the ordinary update refuses it
      const before = footprint("cancel");
      for (const body of [{ action: "start" }, { action: "reopen", reason: REASON }, { action: "waive", reason: REASON }, { action: "cancel", reason: REASON }, { action: "pass", sample_size: 1, passed_count: 1, failed_count: 0 }]) {
        assert.equal((await go("cancel", "execP1", { ...body, version: v("cancel") })).status, 409, body.action);
      }
      assert.equal((await call("PUT", `/inspections/${fx.cancel.id}`, "execP1", { title: "x", version: v("cancel") })).status, 409);
      assert.equal(footprint("cancel"), before);
    });

    test("waive from PLANNED and from IN_PROGRESS, with a reason; WAIVED is terminal", async () => {
      assert.equal((await go("waive", "atP1", { action: "waive", version: v("waive"), reason: REASON })).status, 403);
      assert.equal((await go("waive", "execP1", { action: "waive", version: v("waive"), reason: " " })).status, 400);
      const res = await go("waive", "execP1", { action: "waive", version: v("waive"), reason: REASON });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.status, "WAIVED");
      assert.equal(history("waive").at(-1).reason, REASON);
      const prog = await go("waiveProg", "execP1", { action: "waive", version: v("waiveProg"), reason: REASON });
      assert.equal(prog.status, 200);
      assert.equal(prog.body.status, "WAIVED");
      for (const label of ["waive", "waiveProg", "terminalDone"]) {
        const before = footprint(label);
        assert.equal((await go(label, "execP1", { action: "reopen", version: v(label), reason: REASON })).status, 409, label);
        assert.equal((await go(label, "execP1", { action: "start", version: v(label) })).status, 409, label);
        assert.equal(footprint(label), before);
      }
    });

    test("a FAILED inspection cannot be waived, but it can be reopened", async () => {
      const before = footprint("failedOne");
      const res = await go("failedOne", "execP1", { action: "waive", version: v("failedOne"), reason: REASON });
      assert.equal(res.status, 409);
      assert.match(res.body.error, /cannot be waived/i);
      assert.equal(footprint("failedOne"), before);
      assert.equal((await go("failedOne", "execP1", { action: "reopen", version: v("failedOne"), reason: REASON })).status, 200);
    });
  });

  describe("action and version handling", () => {
    test("unknown, missing and invalid actions are 400; an action from the wrong state is 409", async () => {
      const before = footprint("stale");
      for (const action of [undefined, "", "complete", "PASS", "__missing__", 5, {}, "toString"]) {
        const res = await go("stale", "execP1", { action, version: 1 });
        assert.equal(res.status, 400, String(action));
      }
      assert.equal((await go("stale", "execP1", { action: "pass", version: 1, sample_size: 1, passed_count: 1, failed_count: 0 })).status, 409, "pass from PLANNED");
      assert.equal((await go("stale", "execP1", { action: "reopen", version: 1, reason: REASON })).status, 409, "reopen from PLANNED");
      assert.equal((await go("stale", "execP1", [1])).status, 400);
      assert.equal(footprint("stale"), before);
    });

    test("a missing or malformed version is 400 and a stale one is 409; nothing is written", async () => {
      const before = footprint("stale");
      for (const version of [undefined, null, "", "x", 0, -1, 1.5, {}]) {
        assert.equal((await go("stale", "execP1", { action: "start", version })).status, 400, String(version));
      }
      const stale = await go("stale", "execP1", { action: "start", version: 99 });
      assert.equal(stale.status, 409);
      assert.equal(stale.body.code, "MANUFACTURING_QUALITY_INSPECTION_CONFLICT");
      assert.equal(footprint("stale"), before);
      assert.equal((await go("stale", "execP1", { action: "start", expected_version: v("stale") })).status, 200, "expected_version is accepted as the alias");
      assert.equal((await go("stale", "execP1", { action: "start", version: 1 })).status, 409, "the same request cannot be replayed");
      assert.equal(history("stale").length, 1);
      assert.equal(events("stale").length, 1);
    });

    test("two simultaneous starts with the same version: exactly one wins, one of everything is written", async () => {
      const ver = v("race");
      const results = await Promise.all([go("race", "execP1", { action: "start", version: ver }), go("race", "atP1", { action: "start", version: ver }), go("race", "execP1", { action: "start", version: ver })]);
      assert.deepEqual(results.map((r) => r.status).sort(), [200, 409, 409]);
      assert.equal(Number(row("race").version), ver + 1);
      assert.equal(history("race").length, 1);
      assert.equal(events("race").length, 1);
      assert.equal(successAudits("race"), 1);
    });

    test("a completion and a cancellation racing on the same version: exactly one wins", async () => {
      const ver = v("race2");
      const results = await Promise.all([
        go("race2", "execP1", { action: "pass", version: ver }),
        go("race2", "execP1", { action: "cancel", version: ver, reason: REASON }),
        go("race2", "execP1", { action: "waive", version: ver, reason: REASON }),
      ]);
      assert.deepEqual(results.map((r) => r.status).sort(), [200, 409, 409]);
      assert.equal(history("race2").length, 1);
      assert.equal(events("race2").length, 1);
      assert.equal(successAudits("race2"), 1);
      assert.equal(history("race2")[0].to_status, row("race2").status);
    });

    test("an inspection resolves by id, by inspection_ref and by code", async () => {
      for (const key of [fx.byref.id, fx.byref.inspection_ref, fx.byref.code]) {
        const current = row("byref");
        const action = current.status === "PLANNED" ? { action: "start" } : { action: "reopen", reason: REASON };
        if (current.status === "PLANNED") run(db, "UPDATE quality_inspections SET status = 'PLANNED' WHERE id = ?", [current.id]);
        const res = await call("POST", `/inspections/${encodeURIComponent(key)}/transition`, "execP1", { ...action, version: Number(current.version) });
        assert.equal(res.status, 200, `${key}: ${JSON.stringify(res.body)}`);
        assert.equal(res.body.id, fx.byref.id);
        run(db, "UPDATE quality_inspections SET status = 'PLANNED' WHERE id = ?", [fx.byref.id]);
      }
    });
  });

  describe("authorization uses the persisted organization", () => {
    test("no permission, wrong organization, unrelated ancestor and other tenant", async () => {
      const labels = ["deniedP1", "p2", "dept", "noorg", "x"];
      const before = labels.map(footprint);
      assert.equal((await go("deniedP1", "readerP1", { action: "start", version: 1 })).status, 403, "read without update");
      assert.equal((await go("p2", "atP1", { action: "start", version: 1 })).status, 404, "a P2 record is invisible to a P1 holder");
      assert.equal((await go("deniedP1", "atP2", { action: "start", version: 1 })).status, 404, "a sibling plant holder");
      assert.equal((await go("deniedP1", "atD", { action: "start", version: 1 })).status, 404, "a holder at a child of the record's organization has no grant at the record");
      assert.equal((await go("noorg", "atP1", { action: "start", version: 1 })).status, 404, "no organization means the tenant root");
      assert.equal((await go("deniedP1", "none", { action: "start", version: 1 })).status, 404);
      assert.equal((await go("x", "execP1", { action: "start", version: 1 })).status, 404);
      assert.equal((await go("x", "admin", { action: "start", version: 1 })).status, 404, "no administrator bypass across tenants");
      assert.equal((await go("deniedP1", "foreign", { action: "start", version: 1 })).status, 404);
      assert.deepEqual(labels.map(footprint), before);
    });

    test("a denied governed action is audited with its reason and no record content", async () => {
      const d = denials("deniedP1");
      assert.equal((await go("deniedP1", "atP1", { action: "waive", version: 1, reason: REASON })).status, 403);
      assert.equal((await go("deniedP1", "execOnly", { action: "start", version: 1 })).status, 403, "execute is not update");
      assert.equal(denials("deniedP1"), d + 2);
      const entry = queryOne(db, "SELECT details FROM audit_logs WHERE action = 'manufacturing-quality.inspection.transition.denied' AND resource_id = ? AND actor_id = ?", [fx.deniedP1.inspection_ref, P.atP1.id]);
      assert.equal(JSON.parse(entry.details).reason, "permission");
      assert.doesNotMatch(entry.details, /Customer concession/);
    });

    test("an explicit deny is honoured and does not spill over to other organizations", async () => {
      assert.equal((await go("deniedP2", "denied", { action: "start", version: 1 })).status, 403);
      assert.equal((await go("deniedP1", "denied", { action: "start", version: 1 })).status, 200);
    });

    test("forged organization, tenant and identity parameters cannot change the decision", async () => {
      const before = footprint("p2");
      assert.equal((await go("p2", "atP1", { action: "start", version: 1, organization_id: P1, organizationId: P1, tenant_id: tenant }, `?organization_id=${P1}&organizationId=${P1}&tenant_id=${tenant}`)).status, 404);
      assert.equal((await go("p2", "readerP1", { action: "start", version: 1 }, `?organization_id=${P1}`)).status, 404);
      assert.equal((await go("p2", "execP1", { action: "start", version: 1, organization_id: P2 })).status, 404);
      assert.equal(footprint("p2"), before);
      // and the forgery does not lock out the real holder
      assert.equal((await go("p2", "atP2", { action: "start", version: 1, organization_id: P1, tenant_id: otherTenant }, `?organization_id=${P1}&tenant_id=${otherTenant}`)).status, 200);
      assert.equal(Number(row("p2").organization_id), P2);
      assert.equal(row("p2").performed_by, P.atP2.id);
      // a customer named on the request is ignored: the other customer's record is still not reachable (404), as without the hint
      assert.equal((await go("x", "execP1", { action: "start", version: 1 }, `?tenantId=${otherTenant}`)).status, 404);
    });
  });

  describe("atomicity", () => {
    const ddl = (sql) => run(db, sql);
    const install = (name, table, when) => {
      ddl(`CREATE OR REPLACE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $fn$ BEGIN RAISE EXCEPTION 'injected failure'; END; $fn$`);
      ddl(`CREATE TRIGGER ${name} BEFORE INSERT ON ${table} FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION ${name}()`);
    };
    const remove = (name, table) => {
      ddl(`DROP TRIGGER IF EXISTS ${name} ON ${table}`);
      ddl(`DROP FUNCTION IF EXISTS ${name}()`);
    };

    test("a failure writing the history row rolls the inspection change back completely", async () => {
      const name = "t_fail_history";
      install(name, "quality_status_history", `NEW.entity_ref = '${fx.rollbackHist.inspection_ref}'`);
      try {
        const before = footprint("rollbackHist");
        const res = await go("rollbackHist", "execP1", { action: "start", version: v("rollbackHist") });
        assert.ok(res.status >= 500, `status ${res.status}`);
        assert.equal(footprint("rollbackHist"), before, "no state, history, audit or event");
      } finally {
        remove(name, "quality_status_history");
      }
      assert.equal((await go("rollbackHist", "execP1", { action: "start", version: v("rollbackHist") })).status, 200, "and the retry succeeds once, with one of everything");
      assert.equal(history("rollbackHist").length, 1);
      assert.equal(events("rollbackHist").length, 1);
      assert.equal(successAudits("rollbackHist"), 1);
    });

    test("a failure writing the audit record rolls back the state change and the history row", async () => {
      const name = "t_fail_audit";
      install(name, "audit_logs", `NEW.action = 'manufacturing-quality.inspection.transition' AND NEW.resource_id = '${fx.rollbackAudit.inspection_ref}'`);
      try {
        const before = footprint("rollbackAudit");
        const res = await go("rollbackAudit", "execP1", { action: "start", version: v("rollbackAudit") });
        assert.ok(res.status >= 500, `status ${res.status}`);
        assert.equal(footprint("rollbackAudit"), before);
      } finally {
        remove(name, "audit_logs");
      }
      assert.equal((await go("rollbackAudit", "execP1", { action: "start", version: v("rollbackAudit") })).status, 200);
      assert.equal(history("rollbackAudit").length, 1);
      assert.equal(events("rollbackAudit").length, 1);
    });
  });


  describe("follow-up work after commit", () => {
    const notifications = (label, action) => queryAll(db, "SELECT recipient_id FROM notifications WHERE object_type = 'quality_inspection' AND object_id = ? AND idempotency_key LIKE ?", [String(fx[label].id), `quality:inspection:${fx[label].id}:${action}:%`]);

    test("cancel, waive and reopen notify the creator, never the actor; start does not notify", async () => {
      assert.equal((await go("notif", "execP1", { action: "start", version: v("notif") })).status, 200);
      assert.equal(notifications("notif", "start").length, 0);
      const res = await go("notif", "execP1", { action: "waive", version: v("notif"), reason: REASON });
      assert.equal(res.status, 200);
      const rows = notifications("notif", "waive");
      assert.deepEqual(rows.map((r) => Number(r.recipient_id)).sort(), [admin.id, P.execP1.id].filter((id) => id !== P.execP1.id).sort(), "the creator (admin) and the starter (the actor is excluded)");
    });

    test("a notification failure does not undo a valid transition", async () => {
      const name = "t_fail_notification";
      run(db, `CREATE OR REPLACE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $fn$ BEGIN RAISE EXCEPTION 'injected failure'; END; $fn$`);
      run(db, `CREATE TRIGGER ${name} BEFORE INSERT ON notifications FOR EACH ROW EXECUTE FUNCTION ${name}()`);
      try {
        const res = await go("notifFail", "execP1", { action: "cancel", version: v("notifFail"), reason: REASON });
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.equal(res.body.status, "CANCELLED");
      } finally {
        run(db, `DROP TRIGGER IF EXISTS ${name} ON notifications`);
        run(db, `DROP FUNCTION IF EXISTS ${name}()`);
      }
      assert.equal(row("notifFail").status, "CANCELLED");
      assert.equal(history("notifFail").length, 1);
      assert.equal(events("notifFail").length, 1);
      assert.equal(successAudits("notifFail"), 1);
    });

    test("a change across the readiness boundary marks the product's evaluation stale; one inside it does not", async () => {
      const product = queryOne(db, "SELECT id FROM objects WHERE tenant_id = ? ORDER BY id LIMIT 1", [tenant]);
      run(db, "UPDATE quality_inspections SET product_object_id = ?, sample_size = 4 WHERE id = ?", [product.id, fx.rdy.id]);
      const ev = Readiness.evaluateReadiness(db, tenant, { subject_type: "PRODUCT_REVISION", subject_ref: product.id }, admin, IP).evaluation;
      const stale = () => Number(queryOne(db, "SELECT stale FROM quality_readiness_evaluations WHERE id = ?", [ev.id]).stale);
      assert.equal(stale(), 0);
      assert.equal((await go("rdy", "execP1", { action: "start", version: v("rdy") })).status, 200);
      assert.equal(stale(), 0, "PLANNED to IN_PROGRESS is still pending");
      assert.equal((await go("rdy", "execP1", { action: "pass", version: v("rdy"), passed_count: 4, failed_count: 0 })).status, 200);
      assert.equal(stale(), 1, "pending to passed");
      const ref = queryOne(db, "SELECT evaluation_ref FROM quality_readiness_evaluations WHERE id = ?", [ev.id]).evaluation_ref;
      const entry = queryOne(db, "SELECT details, before_values, after_values FROM audit_logs WHERE action = 'manufacturing-quality.evaluation.invalidated' AND resource_id = ?", [ref]);
      assert.ok(entry, "the staleness has audit evidence");
      assert.match(JSON.stringify(entry), new RegExp(fx.rdy.inspection_ref));
    });
  });

  describe("the ordinary update cannot bypass a lifecycle transition", () => {
    const put = (label, who, body) => call("PUT", `/inspections/${fx[label].id}`, who, body);
    test("status, action, inspector and completion time are refused by PUT", async () => {
      const before = footprint("bypass");
      const ver = v("bypass");
      for (const body of [{ status: "PASSED" }, { status: "FAILED" }, { status: "WAIVED" }, { status: "CANCELLED" }, { status: "PLANNED" }, { action: "pass" }, { action: "waive", reason: REASON }, { performed_by: P.atP1.id }, { performed_at: "2030-01-01 00:00:00" }]) {
        const res = await put("bypass", "execP1", { ...body, passed_count: 5, failed_count: 0, version: ver });
        assert.ok(res.status === 400 || res.status === 409, `${JSON.stringify(body)} -> ${res.status}`);
      }
      assert.equal(footprint("bypass"), before);
    });
    test("an ordinary edit still works and leaves no lifecycle history or status event", async () => {
      const histories = history("bypass").length;
      const evs = events("bypass").length;
      const res = await put("bypass", "execP1", { title: "Edited while in progress", version: v("bypass") });
      assert.equal(res.status, 200);
      assert.equal(res.body.status, "IN_PROGRESS");
      assert.equal(history("bypass").length, histories);
      assert.equal(events("bypass").length, evs);
    });
    test("and a lifecycle transition does not touch descriptive fields", async () => {
      const prior = row("bypass");
      const res = await go("bypass", "execP1", { action: "pass", version: v("bypass"), sample_size: 5, passed_count: 5, failed_count: 0, title: "Hijacked", characteristic_ref: "X", inspection_type: "AUDIT", metadata: { a: 1 } });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const after = row("bypass");
      for (const col of ["title", "characteristic_ref", "inspection_type", "metadata_json", "requirement_text", "code", "organization_id", "created_by"]) assert.equal(after[col], prior[col], col);
    });
  });
});
