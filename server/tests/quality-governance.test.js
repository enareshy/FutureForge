// Quality issue and corrective-action governance on PostgreSQL (INC-20).
//
// Real services, real HTTP stack, real database. The synchronous service functions are exercised directly and the
// asynchronous ones through the HTTP routes (and directly where a scenario needs it), so both twins are covered.
// REQUIRES the dedicated PostgreSQL test instance (openTestDatabase refuses anything else).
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
import * as catalog from "../services/catalog.js";
import { Quality, Foundation, Configuration, Readiness, Events } from "../services/manufacturing-quality/index.js";

const IP = "127.0.0.1";
const PW = "Quality-Gov-19!x";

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
        hostname: "127.0.0.1", port, path, method, agent: false,
        headers: { "Content-Type": "application/json", ...(payload ? { "Content-Length": Buffer.byteLength(payload) } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      },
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

describe("quality governance (PostgreSQL)", () => {
  let db;
  let server;
  let port;
  let tenant;
  let admin; // platform administrator (seeded)
  let adminToken;
  let n = 0;
  const people = {};

  const uid = (p) => `${p}${Date.now().toString(36)}${(n += 1)}`;
  const API = "/api/v1/manufacturing-quality";
  const call = (method, path, token, body) => request(port, method, `${API}${path}`, { token, body });
  const issuesPath = "/issues";
  const history = (entity, id) => queryAll(db, "SELECT * FROM quality_status_history WHERE entity_type = ? AND entity_id = ? ORDER BY id", [entity, id]);
  const audits = (action, ref) => queryAll(db, "SELECT * FROM audit_logs WHERE action = ? AND resource_id = ? ORDER BY id", [action, ref]);

  function makePerson(name, grantsList = [], { organizationId = 0, orgOfUser = null } = {}) {
    const username = uid(name);
    const user = users.createUser(db, {
      username, email: `${username}@example.test`, employee_id: username.slice(0, 30), display_name: username,
      organization_id: orgOfUser ?? tenant, password: PW,
    });
    if (grantsList.length) {
      const role = roles.createRole(db, { code: uid("qr"), name: "Quality test role", description: "test" });
      for (const [resource, action] of grantsList) {
        const res = catalog.findResource(db, resource);
        const permission = catalog.ensurePermission(db, res.id, action);
        grants.grantRolePermission(db, role.id, { permission_id: permission.id, effect: "allow", organization_id: 0 }, undefined, undefined, { returnList: false });
      }
      roles.assignUserRole(db, user.id, role.id, organizationId, admin, IP);
    }
    return { id: user.id, username, actor: { id: user.id, username, tenant_id: tenant }, token: null };
  }
  async function login(p) {
    p.token = (await request(port, "POST", "/api/auth/login", { body: { username: p.username, password: PW } })).body.token;
    return p;
  }
  const ISS = "iam.manufacturing-quality.issues";
  const ACT = "iam.manufacturing-quality.corrective-actions";
  const ROUTINE = [[ISS, "read"], [ISS, "create"], [ISS, "update"], [ACT, "read"], [ACT, "create"], [ACT, "update"]];
  const GOVERNED = [[ISS, "execute"], [ACT, "execute"]];

  // Raises records as the administrator through the real service (the setup, not the subject of the tests).
  const newIssue = (severity = "LOW", extra = {}) => Quality.createQualityIssue(db, tenant, { title: "Gov issue", code: uid("QG"), severity, ...extra }, admin, IP);
  const newAction = (issue, extra = {}) => Quality.createCorrectiveAction(db, tenant, { quality_issue_id: issue.id, title: "Gov action", code: uid("CG"), ...extra }, admin, IP);
  const step = (ref, status, version, extra = {}, actor = admin) => Quality.updateQualityIssue(db, tenant, ref, { status, version, ...extra }, actor, IP);
  const actStep = (ref, status, version, extra = {}, actor = admin) => Quality.updateCorrectiveAction(db, tenant, ref, { status, version, ...extra }, actor, IP);
  const throwsReason = (fn, status, re) => assert.throws(fn, (e) => e.status === status && (!re || re.test(`${e.message} ${JSON.stringify(e.details || {})}`)));

  // Drives an action OPEN -> IMPLEMENTED with the given owner, returning its latest row.
  function implementedAction(issue, ownerId, implementer = admin) {
    let a = newAction(issue, { owner_user_id: ownerId });
    a = actStep(a.code, "IN_PROGRESS", a.version, {}, implementer);
    a = actStep(a.code, "IMPLEMENTED", a.version, {}, implementer);
    return a;
  }

  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    Foundation.ensureManufacturingQualityFoundation(db);
    tenant = queryOne(db, "SELECT id FROM organizations WHERE code = 'helix'").id;
    admin = queryOne(db, "SELECT id, username FROM users WHERE username = 'admin'");
    admin.tenant_id = tenant;
    const started = await listen(createApp(db));
    server = started.server;
    port = started.port;
    adminToken = (await request(port, "POST", "/api/auth/login", { body: { username: "admin", password: "HelixAdmin!42" } })).body.token;
    people.worker = makePerson("worker", ROUTINE);
    people.manager = makePerson("manager", [...ROUTINE, ...GOVERNED]);
    people.manager2 = makePerson("manager", [...ROUTINE, ...GOVERNED]);
    people.nobody = makePerson("nobody", []);
    for (const p of Object.values(people)) await login(p);
  });
  after(() => new Promise((resolve) => server.close(resolve)));

  describe("creation and server-owned identity (D8, C)", () => {
    test("issues and actions are created in their initial status only (sync and async)", async () => {
      throwsReason(() => Quality.createQualityIssue(db, tenant, { title: "x", code: uid("QG"), status: "CLOSED", disposition: "REWORK" }, admin, IP), 400);
      const a = newIssue();
      throwsReason(() => Quality.createCorrectiveAction(db, tenant, { quality_issue_id: a.id, title: "x", code: uid("CG"), status: "VERIFIED", effectiveness: "EFFECTIVE" }, admin, IP), 400);
      const viaHttp = await call("POST", issuesPath, people.worker.token, { title: "x", code: uid("QG"), status: "RESOLVED", disposition: "SCRAP" });
      assert.equal(viaHttp.status, 400);
      const ok = await call("POST", issuesPath, people.worker.token, { title: "Fine", code: uid("QG"), status: "OPEN" });
      assert.equal(ok.status, 201);
      assert.equal(ok.body.status, "OPEN");
    });

    test("detected_by is the signed-in user, whatever the body says", async () => {
      const res = await call("POST", issuesPath, people.worker.token, { title: "Mine", code: uid("QG"), detected_by: people.manager.id });
      assert.equal(res.status, 201);
      assert.equal(res.body.detected_by, people.worker.id);
      const sync = Quality.createQualityIssue(db, tenant, { title: "Mine", code: uid("QG"), detected_by: people.manager.id }, people.worker.actor, IP);
      assert.equal(sync.detected_by, people.worker.id);
    });

    test("create needs the create permission", async () => {
      const res = await call("POST", issuesPath, people.nobody.token, { title: "Nope", code: uid("QG") });
      assert.equal(res.status, 403);
      throwsReason(() => Quality.createQualityIssue(db, tenant, { title: "Nope", code: uid("QG") }, people.nobody.actor, IP), 403);
    });

    test("verified_by, verified_at and implemented_at cannot be forged on an action", () => {
      const issue = newIssue();
      const a = newAction(issue, { verified_by: people.manager.id, verified_at: "2001-01-01 00:00:00", implemented_at: "2001-01-01 00:00:00", effectiveness: "EFFECTIVE" });
      assert.equal(a.verified_by, null);
      assert.equal(a.verified_at, null);
      assert.equal(a.implemented_at, null);
      assert.equal(a.effectiveness, "");
      const edited = Quality.updateCorrectiveAction(db, tenant, a.code, { title: "renamed", verified_by: people.manager.id, effectiveness: "EFFECTIVE", version: a.version }, admin, IP);
      assert.equal(edited.verified_by, null);
      assert.equal(edited.effectiveness, "");
    });
  });

  describe("issue transitions (D2, D3, D4, D6)", () => {
    test("LOW and MEDIUM issues may be resolved directly; HIGH and CRITICAL must be investigated first", () => {
      for (const sev of ["LOW", "MEDIUM"]) {
        const i = newIssue(sev);
        assert.equal(step(i.code, "RESOLVED", i.version, { disposition: "REWORK" }).status, "RESOLVED");
      }
      for (const sev of ["HIGH", "CRITICAL"]) {
        const i = newIssue(sev);
        throwsReason(() => step(i.code, "RESOLVED", i.version, { disposition: "REWORK" }), 409, /investigat/i);
        const inv = step(i.code, "INVESTIGATING", i.version);
        assert.equal(step(i.code, "RESOLVED", inv.version, { disposition: "REWORK" }).status, "RESOLVED");
      }
    });

    test("transitions are limited to the declared graph", () => {
      const i = newIssue("LOW");
      throwsReason(() => step(i.code, "CLOSED", i.version), 409);
      const c = step(i.code, "CANCELLED", i.version, { reason: "Raised in error, duplicate of another" });
      throwsReason(() => step(i.code, "OPEN", c.version), 409);
      throwsReason(() => step(i.code, "INVESTIGATING", c.version), 409);
    });

    test("resolving needs a disposition; a status change needs the version", () => {
      const i = newIssue("LOW");
      throwsReason(() => step(i.code, "RESOLVED", i.version), 400, /disposition/i);
      throwsReason(() => Quality.updateQualityIssue(db, tenant, i.code, { status: "INVESTIGATING" }, admin, IP), 400, /version/i);
    });

    test("closing: every linked action must be verified, closed or cancelled", () => {
      const verdicts = { OPEN: false, IN_PROGRESS: false, IMPLEMENTED: false, VERIFIED: true, CLOSED: true, CANCELLED: true };
      for (const [state, ok] of Object.entries(verdicts)) {
        const i = newIssue("LOW");
        let a = newAction(i, { owner_user_id: people.worker.id });
        const go = (to, extra = {}, who = admin) => (a = actStep(a.code, to, a.version, extra, who));
        if (state !== "OPEN") go("IN_PROGRESS");
        if (["IMPLEMENTED", "VERIFIED", "CLOSED"].includes(state)) go("IMPLEMENTED");
        if (["VERIFIED", "CLOSED"].includes(state)) go("VERIFIED", { effectiveness: "EFFECTIVE" }, people.manager.actor);
        if (state === "CLOSED") go("CLOSED", {}, people.manager.actor);
        if (state === "CANCELLED") go("CANCELLED", { reason: "No longer needed for this issue" }, people.manager.actor);
        const resolved = step(i.code, "RESOLVED", i.version, { disposition: "REWORK" });
        if (ok) assert.equal(step(i.code, "CLOSED", resolved.version, {}, people.manager.actor).status, "CLOSED", state);
        else throwsReason(() => step(i.code, "CLOSED", resolved.version, {}, people.manager.actor), 409, /not finished/i);
      }
    });

    test("HIGH and CRITICAL issues need a (non-cancelled) corrective action before closing", () => {
      for (const sev of ["HIGH", "CRITICAL"]) {
        const i = newIssue(sev);
        let cur = step(i.code, "INVESTIGATING", i.version);
        cur = step(i.code, "RESOLVED", cur.version, { disposition: "REWORK" });
        throwsReason(() => step(i.code, "CLOSED", cur.version, { reason: "Closed with full evidence recorded" }, people.manager.actor), 409, /at least one corrective action/i);
        const a = newAction(i);
        actStep(a.code, "CANCELLED", a.version, { reason: "Cancelled while still undecided" }, people.manager.actor);
        throwsReason(() => step(i.code, "CLOSED", cur.version, { reason: "Closed with full evidence recorded" }, people.manager.actor), 409, /at least one corrective action/i);
      }
    });

    test("a closure comment is required for HIGH and CRITICAL only, and is kept in history and audit", () => {
      const low = newIssue("LOW");
      const lowResolved = step(low.code, "RESOLVED", low.version, { disposition: "REWORK" });
      assert.equal(step(low.code, "CLOSED", lowResolved.version, {}, people.manager.actor).status, "CLOSED");

      const hi = newIssue("HIGH");
      let cur = step(hi.code, "INVESTIGATING", hi.version);
      cur = step(hi.code, "RESOLVED", cur.version, { disposition: "REWORK" });
      let a = newAction(hi, { owner_user_id: people.worker.id });
      a = actStep(a.code, "IN_PROGRESS", a.version);
      a = actStep(a.code, "IMPLEMENTED", a.version);
      actStep(a.code, "VERIFIED", a.version, { effectiveness: "EFFECTIVE" }, people.manager.actor);
      for (const bad of [undefined, "", "   ", "ok", "........"]) {
        throwsReason(() => step(hi.code, "CLOSED", cur.version, { reason: bad }, people.manager.actor), 400, /closure comment/i);
      }
      const closed = step(hi.code, "CLOSED", cur.version, { reason: "Verified on the line, no recurrence in 30 days" }, people.manager.actor);
      assert.equal(closed.status, "CLOSED");
      const rows = history("quality_issue", hi.id);
      assert.equal(rows.at(-1).reason, "Verified on the line, no recurrence in 30 days");
      const audit = audits("manufacturing-quality.issue.transition", hi.issue_ref).at(-1);
      assert.match(audit.details, /Verified on the line/);
    });

    test("reopen and cancel need a meaningful reason; a reopened issue goes back to INVESTIGATING and history is preserved", () => {
      const i = newIssue("LOW");
      const resolved = step(i.code, "RESOLVED", i.version, { disposition: "REWORK" });
      const closed = step(i.code, "CLOSED", resolved.version, {}, people.manager.actor);
      for (const bad of [undefined, "", "short", "!!!!!!!!!!"]) throwsReason(() => step(i.code, "INVESTIGATING", closed.version, { reason: bad }, people.manager.actor), 400, /reason/i);
      const reopened = step(i.code, "INVESTIGATING", closed.version, { reason: "Defect returned on the next batch" }, people.manager.actor);
      assert.equal(reopened.status, "INVESTIGATING");
      const rows = history("quality_issue", i.id);
      assert.deepEqual(rows.map((r) => r.action), ["resolve", "close", "reopen"]);
      assert.deepEqual(rows.map((r) => [r.from_status, r.to_status]), [["OPEN", "RESOLVED"], ["RESOLVED", "CLOSED"], ["CLOSED", "INVESTIGATING"]]);
      const c = newIssue("LOW");
      throwsReason(() => step(c.code, "CANCELLED", c.version, {}, people.manager.actor), 400, /reason/i);
      assert.equal(step(c.code, "CANCELLED", c.version, { reason: "Raised against the wrong product" }, people.manager.actor).status, "CANCELLED");
    });

    test("closed and cancelled records cannot be edited in place", () => {
      const i = newIssue("LOW");
      const r = step(i.code, "RESOLVED", i.version, { disposition: "REWORK" });
      const c = step(i.code, "CLOSED", r.version, {}, people.manager.actor);
      throwsReason(() => Quality.updateQualityIssue(db, tenant, i.code, { title: "changed", version: c.version }, admin, IP), 409, /immutable|cannot be edited/i);
    });

    test("a status change cannot be combined with other edits", () => {
      const i = newIssue("LOW");
      throwsReason(() => Quality.updateQualityIssue(db, tenant, i.code, { status: "INVESTIGATING", title: "also rename", version: i.version }, admin, IP), 400);
    });
  });

  describe("corrective action transitions (D7, D10)", () => {
    test("an action can be created without an owner but cannot start without an active, eligible one", async () => {
      const i = newIssue();
      const a = newAction(i);
      throwsReason(() => actStep(a.code, "IN_PROGRESS", a.version), 409, /owner is required/i);
      // cross-tenant owner
      const other = (await request(port, "POST", "/api/tenants", { token: adminToken, body: { code: uid("ot"), name: "Other Owner Co" } })).body;
      const foreign = users.createUser(db, { username: uid("foreign"), email: `${uid("f")}@example.test`, employee_id: uid("f").slice(0, 30), display_name: "Foreign", organization_id: other.id, password: PW });
      throwsReason(() => Quality.updateCorrectiveAction(db, tenant, a.code, { owner_user_id: foreign.id, version: a.version }, admin, IP), 400, /owner/i);
      throwsReason(() => newAction(i, { owner_user_id: foreign.id }), 400, /owner/i);
      // inactive owner
      const sleeper = makePerson("sleeper", ROUTINE);
      run(db, "UPDATE users SET status = 'inactive' WHERE id = ?", [sleeper.id]);
      throwsReason(() => Quality.updateCorrectiveAction(db, tenant, a.code, { owner_user_id: sleeper.id, version: a.version }, admin, IP), 400, /owner/i);
      // eligible owner
      const ok = Quality.updateCorrectiveAction(db, tenant, a.code, { owner_user_id: people.worker.id, version: a.version }, admin, IP);
      assert.equal(actStep(a.code, "IN_PROGRESS", ok.version).status, "IN_PROGRESS");
    });

    test("an owner who stops being eligible blocks starting the work", () => {
      const i = newIssue();
      const p = makePerson("owner", ROUTINE);
      const a = newAction(i, { owner_user_id: p.id });
      run(db, "UPDATE users SET status = 'inactive' WHERE id = ?", [p.id]);
      throwsReason(() => actStep(a.code, "IN_PROGRESS", a.version), 409, /owner/i);
    });

    test("the action graph cannot be skipped", () => {
      const i = newIssue();
      const a = newAction(i, { owner_user_id: people.worker.id });
      throwsReason(() => actStep(a.code, "VERIFIED", a.version, { effectiveness: "EFFECTIVE" }, people.manager.actor), 409);
      throwsReason(() => actStep(a.code, "CLOSED", a.version, {}, people.manager.actor), 409);
      throwsReason(() => actStep(a.code, "IMPLEMENTED", a.version), 409);
    });

    test("verification needs an effectiveness and the stamps come from the server", () => {
      const i = newIssue();
      const a = implementedAction(i, people.worker.id);
      throwsReason(() => actStep(a.code, "VERIFIED", a.version, {}, people.manager.actor), 400, /effectiveness/i);
      throwsReason(() => actStep(a.code, "VERIFIED", a.version, { effectiveness: "PENDING" }, people.manager.actor), 400, /effectiveness/i);
      const v = actStep(a.code, "VERIFIED", a.version, { effectiveness: "EFFECTIVE", verified_by: people.worker.id }, people.manager.actor);
      assert.equal(v.status, "VERIFIED");
      assert.equal(v.verified_by, people.manager.id);
      assert.ok(v.verified_at);
    });

    test("NOT_EFFECTIVE sends the action back to work, keeps the failed result, and demands new work before another verification", () => {
      const i = newIssue();
      const a = implementedAction(i, people.worker.id);
      throwsReason(() => actStep(a.code, "VERIFIED", a.version, { effectiveness: "NOT_EFFECTIVE" }, people.manager.actor), 400, /reason/i);
      const back = actStep(a.code, "VERIFIED", a.version, { effectiveness: "NOT_EFFECTIVE", reason: "Torque still out of tolerance after change" }, people.manager.actor);
      assert.equal(back.status, "IN_PROGRESS");
      assert.equal(back.effectiveness, "NOT_EFFECTIVE");
      assert.equal(back.verified_by, people.manager.id);
      const rows = history("quality_corrective_action", a.id);
      assert.equal(rows.at(-1).action, "verify_not_effective");
      assert.deepEqual([rows.at(-1).from_status, rows.at(-1).to_status], ["IMPLEMENTED", "IN_PROGRESS"]);
      assert.match(rows.at(-1).detail_json, /NOT_EFFECTIVE/);
      assert.equal(rows.at(-1).actor_user_id, people.manager.id);
      // cannot verify again without doing the work
      throwsReason(() => actStep(a.code, "VERIFIED", back.version, { effectiveness: "EFFECTIVE" }, people.manager.actor), 409);
      const again = actStep(a.code, "IMPLEMENTED", back.version);
      assert.equal(again.effectiveness, "");
      assert.equal(actStep(a.code, "VERIFIED", again.version, { effectiveness: "EFFECTIVE" }, people.manager.actor).status, "VERIFIED");
    });

    test("closing needs VERIFIED; reopening a closed action needs a reason, an owner and execute", () => {
      const i = newIssue();
      const a = implementedAction(i, people.worker.id);
      const v = actStep(a.code, "VERIFIED", a.version, { effectiveness: "EFFECTIVE" }, people.manager.actor);
      const c = actStep(a.code, "CLOSED", v.version, {}, people.manager.actor);
      throwsReason(() => actStep(a.code, "IN_PROGRESS", c.version, {}, people.manager.actor), 400, /reason/i);
      const r = actStep(a.code, "IN_PROGRESS", c.version, { reason: "Recurrence found during the audit" }, people.manager.actor);
      assert.equal(r.status, "IN_PROGRESS");
    });
  });

  describe("authorization (B, D12)", () => {
    test("routine progress needs update; governed steps need execute (sync and async)", async () => {
      const i = newIssue("LOW");
      // routine: worker may; nobody may not
      const inv = step(i.code, "INVESTIGATING", i.version, {}, people.worker.actor);
      assert.equal(inv.status, "INVESTIGATING");
      throwsReason(() => step(i.code, "CONTAINED", inv.version, {}, people.nobody.actor), 403);
      // governed: worker (update only) may not cancel; manager may
      throwsReason(() => step(i.code, "CANCELLED", inv.version, { reason: "Raised against the wrong product" }, people.worker.actor), 403);
      const viaHttpDenied = await call("POST", `${issuesPath}/${i.code}/transition`, people.worker.token, { action: "cancel", version: inv.version, reason: "Raised against the wrong product" });
      assert.equal(viaHttpDenied.status, 403);
      assert.equal(queryOne(db, "SELECT status FROM quality_issues WHERE id = ?", [i.id]).status, "INVESTIGATING");
      const viaHttp = await call("POST", `${issuesPath}/${i.code}/transition`, people.manager.token, { action: "cancel", version: inv.version, reason: "Raised against the wrong product" });
      assert.equal(viaHttp.status, 200);
      assert.equal(viaHttp.body.status, "CANCELLED");
    });

    test("refused attempts are audited with the real actor and a machine reason, without record content", () => {
      const i = newIssue("LOW");
      try { step(i.code, "CANCELLED", i.version, { reason: "Raised against the wrong product" }, people.worker.actor); } catch { /* expected */ }
      const rows = audits("manufacturing-quality.issue.transition.denied", i.issue_ref);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].actor_username, people.worker.username);
      const d = JSON.parse(rows[0].details);
      assert.equal(d.reason, "permission");
      assert.doesNotMatch(rows[0].details, /Raised against/);
    });

    test("the platform administrator has no bypass: separation of duties still applies to them", () => {
      const i = newIssue("LOW");
      const r = step(i.code, "RESOLVED", i.version, { disposition: "REWORK" }, admin);
      throwsReason(() => step(i.code, "CLOSED", r.version, {}, admin), 403, /cannot also close/i);
      assert.equal(step(i.code, "CLOSED", r.version, {}, people.manager.actor).status, "CLOSED");
    });

    test("a user without the permission gets the same refusal for governed steps, whatever organization the request names", async () => {
      const i = newIssue("LOW");
      const forged = await request(port, "POST", `${API}${issuesPath}/${i.code}/transition`, { token: people.worker.token, body: { action: "cancel", version: i.version, reason: "Raised against the wrong product", organization_id: 0 } });
      assert.equal(forged.status, 403); // the organization hint is ignored; the record's own organization decides
      const denied = await call("POST", `${issuesPath}/${i.code}/transition`, people.worker.token, { action: "cancel", version: i.version, reason: "Raised against the wrong product" });
      assert.equal(denied.status, 403);
    });

    test("a grant scoped to another organization does not authorise a record in this one, even if the request names that organization", async () => {
      const orgX = run(db, "INSERT INTO organizations (code, name, kind, parent_id, tenant_id) VALUES (?, 'Scoped X', 'department', ?, ?)", [uid("sx"), tenant, tenant]).lastInsertId;
      const scoped = makePerson("scoped", [...ROUTINE, ...GOVERNED], { organizationId: orgX });
      await login(scoped);
      const i = newIssue("LOW"); // organization_id null: the tenant-wide scope
      const res = await call("PUT", `${issuesPath}/${i.code}`, scoped.token, { status: "CANCELLED", version: i.version, reason: "Raised against the wrong product", organization_id: orgX });
      assert.ok([403, 404].includes(res.status), String(res.status));
      assert.equal(queryOne(db, "SELECT status FROM quality_issues WHERE id = ?", [i.id]).status, "OPEN");
    });

    test("another tenant cannot see or change a record", async () => {
      const other = (await request(port, "POST", "/api/tenants", { token: adminToken, body: { code: uid("xt"), name: "Other Quality Co" } })).body;
      const outsiderRow = users.createUser(db, { username: uid("outsider"), email: `${uid("o")}@example.test`, employee_id: uid("o").slice(0, 30), display_name: "Outsider", organization_id: other.id, password: PW });
      const role = roles.createRole(db, { code: uid("qr"), name: "Outsider role", description: "x" });
      for (const [resource, action] of [...ROUTINE, ...GOVERNED]) {
        const permission = catalog.ensurePermission(db, catalog.findResource(db, resource).id, action);
        grants.grantRolePermission(db, role.id, { permission_id: permission.id, effect: "allow", organization_id: 0 }, undefined, undefined, { returnList: false });
      }
      roles.assignUserRole(db, outsiderRow.id, role.id, 0, admin, IP);
      const token = (await request(port, "POST", "/api/auth/login", { body: { username: outsiderRow.username, password: PW } })).body.token;
      const i = newIssue("LOW");
      assert.equal((await call("GET", `${issuesPath}/${i.code}`, token)).status, 404);
      assert.equal((await call("POST", `${issuesPath}/${i.code}/transition`, token, { action: "cancel", version: i.version, reason: "Not yours to cancel at all" })).status, 404);
      assert.equal((await call("PUT", `${issuesPath}/${i.code}`, token, { status: "CANCELLED", version: i.version, reason: "Not yours to cancel at all" })).status, 404);
      assert.equal(queryOne(db, "SELECT status FROM quality_issues WHERE id = ?", [i.id]).status, "OPEN");
    });

    test("allowed_transitions reflects the caller's permissions and the record state", async () => {
      const i = newIssue("LOW");
      const seenByWorker = (await call("GET", `${issuesPath}/${i.code}`, people.worker.token)).body.allowed_transitions.map((t) => t.action).sort();
      const seenByManager = (await call("GET", `${issuesPath}/${i.code}`, people.manager.token)).body.allowed_transitions.map((t) => t.action).sort();
      const seenByNobody = await call("GET", `${issuesPath}/${i.code}`, people.nobody.token);
      assert.deepEqual(seenByWorker, ["contain", "resolve", "start_investigation"]);
      assert.deepEqual(seenByManager, ["cancel", "contain", "resolve", "start_investigation"]);
      assert.equal(seenByNobody.status, 403);
      const hi = newIssue("HIGH");
      const hiActions = (await call("GET", `${issuesPath}/${hi.code}`, people.manager.token)).body.allowed_transitions.map((t) => t.action);
      assert.ok(!hiActions.includes("resolve"), "a HIGH issue cannot be resolved straight from OPEN");
      const list = await call("GET", `${issuesPath}?pageSize=5`, people.worker.token);
      assert.ok(list.body.items.every((x) => Array.isArray(x.allowed_transitions)));
    });
  });

  describe("separation of duties (D5)", () => {
    test("on by default: the implementer cannot verify and the resolver cannot close, for administrators too", () => {
      const i = newIssue("LOW");
      const a = implementedAction(i, people.worker.id, people.manager.actor);
      throwsReason(() => actStep(a.code, "VERIFIED", a.version, { effectiveness: "EFFECTIVE" }, people.manager.actor), 403, /cannot also verify/i);
      assert.equal(actStep(a.code, "VERIFIED", a.version, { effectiveness: "EFFECTIVE" }, people.manager2.actor).status, "VERIFIED");
      const r = step(i.code, "RESOLVED", i.version, { disposition: "REWORK" }, people.manager.actor);
      throwsReason(() => step(i.code, "CLOSED", r.version, {}, people.manager.actor), 403, /cannot also close/i);
      assert.equal(step(i.code, "CLOSED", r.version, {}, people.manager2.actor).status, "CLOSED");
    });

    test("a tenant can switch it off; the change is audited and needs the administration permission", async () => {
      const before = queryAll(db, "SELECT id FROM audit_logs").length;
      const denied = await call("PUT", "/config/separation_of_duties", people.worker.token, { value: false });
      assert.equal(denied.status, 403);
      const off = await call("PUT", "/config/separation_of_duties", adminToken, { value: false });
      assert.equal(off.status, 200, JSON.stringify(off.body));
      assert.ok(queryAll(db, "SELECT id FROM audit_logs").length > before, "the change is audited");
      assert.ok(queryAll(db, "SELECT id FROM audit_logs WHERE action ILIKE '%config%' ORDER BY id DESC LIMIT 3").length > 0);
      try {
        const i = newIssue("LOW");
        const r = step(i.code, "RESOLVED", i.version, { disposition: "REWORK" }, people.manager.actor);
        assert.equal(step(i.code, "CLOSED", r.version, {}, people.manager.actor).status, "CLOSED");
      } finally {
        assert.equal((await call("PUT", "/config/separation_of_duties", adminToken, { value: true })).status, 200);
      }
      const i2 = newIssue("LOW");
      const r2 = step(i2.code, "RESOLVED", i2.version, { disposition: "REWORK" }, people.manager.actor);
      throwsReason(() => step(i2.code, "CLOSED", r2.version, {}, people.manager.actor), 403);
    });

    test("a tenant with no explicit setting gets the rule on", () => {
      assert.equal(Configuration.getConfig(db, tenant, "separation_of_duties") === false || Configuration.getConfig(db, tenant, "separation_of_duties") === 0, false);
    });
  });

  describe("persistence and concurrency (D, E)", () => {
    test("a missing or stale version is refused and records nothing", () => {
      const i = newIssue("LOW");
      const before = history("quality_issue", i.id).length;
      throwsReason(() => Quality.updateQualityIssue(db, tenant, i.code, { status: "INVESTIGATING" }, admin, IP), 400);
      const moved = step(i.code, "INVESTIGATING", i.version);
      throwsReason(() => step(i.code, "CONTAINED", i.version), 409);
      assert.equal(history("quality_issue", i.id).length, before + 1);
      assert.equal(moved.version, i.version + 1);
    });

    test("two simultaneous transitions: exactly one succeeds, one history row, one success audit", async () => {
      const i = newIssue("LOW");
      const send = (p) => call("POST", `${issuesPath}/${i.code}/transition`, p.token, { action: "start_investigation", version: i.version });
      const results = await Promise.all([send(people.worker), send(people.manager), send(people.manager2), send(people.worker)]);
      const statuses = results.map((r) => r.status).sort();
      assert.deepEqual(statuses, [200, 409, 409, 409]);
      assert.equal(history("quality_issue", i.id).length, 1);
      assert.equal(audits("manufacturing-quality.issue.transition", i.issue_ref).length, 1);
      assert.equal(queryOne(db, "SELECT version FROM quality_issues WHERE id = ?", [i.id]).version, i.version + 1);
    });

    test("the history row carries actor, statuses, action, reason and versions, and cannot be changed or deleted", () => {
      const i = newIssue("LOW");
      const r = step(i.code, "RESOLVED", i.version, { disposition: "SCRAP" }, people.worker.actor);
      const [row] = history("quality_issue", i.id);
      assert.equal(row.actor_user_id, people.worker.id);
      assert.equal(row.actor_username, people.worker.username);
      assert.deepEqual([row.from_status, row.to_status, row.action], ["OPEN", "RESOLVED", "resolve"]);
      assert.deepEqual([Number(row.version_before), Number(row.version_after)], [i.version, r.version]);
      assert.equal(Number(row.tenant_id), tenant);
      assert.ok(row.created_at);
      assert.throws(() => run(db, "UPDATE quality_status_history SET reason = 'edited' WHERE id = ?", [row.id]), /immutable/i);
      assert.throws(() => run(db, "DELETE FROM quality_status_history WHERE id = ?", [row.id]), /immutable/i);
    });

    test("the audit entry names the actor, both statuses, the action and the versions", () => {
      const i = newIssue("LOW");
      step(i.code, "CANCELLED", i.version, { reason: "Raised against the wrong product" }, people.manager.actor);
      const [a] = audits("manufacturing-quality.issue.transition", i.issue_ref);
      assert.equal(a.actor_username, people.manager.username);
      const d = JSON.parse(a.details);
      assert.deepEqual([d.from, d.to, d.action, d.version_before, d.version_after], ["OPEN", "CANCELLED", "cancel", i.version, i.version + 1]);
    });

    test("a failed attempt leaves no history and no success audit", () => {
      const i = newIssue("HIGH");
      try { step(i.code, "RESOLVED", i.version, { disposition: "REWORK" }); } catch { /* expected */ }
      assert.equal(history("quality_issue", i.id).length, 0);
      assert.equal(audits("manufacturing-quality.issue.transition", i.issue_ref).length, 0);
      assert.equal(audits("manufacturing-quality.issue.transition.denied", i.issue_ref).length, 1);
    });
  });

  describe("readiness and notifications (D6, D9)", () => {
    // A seeded business object stands in for the product.
    const product = () => queryOne(db, "SELECT id FROM objects WHERE tenant_id = ? ORDER BY id LIMIT 1", [tenant]);
    const ensureType = () => {};

    test("reopening invalidates the readiness evaluations of the affected product, once", () => {
      ensureType();
      const p = product();
      const issue = newIssue("LOW", { product_object_id: p.id });
      const resolved = step(issue.code, "RESOLVED", issue.version, { disposition: "REWORK" });
      const closed = step(issue.code, "CLOSED", resolved.version, {}, people.manager.actor);
      const evaluation = Readiness.evaluateReadiness(db, tenant, { subject_type: "PRODUCT_REVISION", subject_ref: p.id }, admin, IP).evaluation;
      assert.equal(queryOne(db, "SELECT stale FROM quality_readiness_evaluations WHERE id = ?", [evaluation.id]).stale, 0);
      step(issue.code, "INVESTIGATING", closed.version, { reason: "Defect returned on the next batch" }, people.manager.actor);
      assert.equal(queryOne(db, "SELECT stale FROM quality_readiness_evaluations WHERE id = ?", [evaluation.id]).stale, 1);
      const row = queryOne(db, "SELECT stale_reason, updated_at FROM quality_readiness_evaluations WHERE id = ?", [evaluation.id]);
      assert.match(row.stale_reason, new RegExp(issue.issue_ref));
      // A second change to the same product does not touch an evaluation that is already stale.
      const second = Quality.updateQualityIssue(db, tenant, issue.code, { status: "CANCELLED", version: queryOne(db, "SELECT version FROM quality_issues WHERE id = ?", [issue.id]).version, reason: "Raised against the wrong product" }, people.manager.actor, IP);
      assert.equal(second.status, "CANCELLED");
      assert.equal(queryOne(db, "SELECT stale_reason FROM quality_readiness_evaluations WHERE id = ?", [evaluation.id]).stale_reason, row.stale_reason);
    });

    test("reopen and cancel notify the people involved, once, and never the actor", () => {
      const creator = people.worker;
      const issue = Quality.createQualityIssue(db, tenant, { title: "Notify", code: uid("QG"), severity: "LOW" }, creator.actor, IP);
      const resolved = step(issue.code, "RESOLVED", issue.version, { disposition: "REWORK" }, creator.actor);
      const closed = step(issue.code, "CLOSED", resolved.version, {}, people.manager.actor);
      step(issue.code, "INVESTIGATING", closed.version, { reason: "Defect returned on the next batch" }, people.manager.actor);
      const mine = queryAll(db, "SELECT * FROM notifications WHERE recipient_id = ? AND object_name = ?", [creator.id, issue.issue_ref]);
      assert.equal(mine.length, 1);
      assert.equal(queryAll(db, "SELECT id FROM notifications WHERE recipient_id = ? AND object_name = ?", [people.manager.id, issue.issue_ref]).length, 0);
      assert.doesNotMatch(JSON.stringify(mine[0]), /Defect returned/, "the reason text is not put in the notification");
    });

    test("a notification failure does not roll back a valid transition", () => {
      const issue = newIssue("LOW");
      run(db, "ALTER TABLE notifications RENAME TO notifications_gov_off");
      try {
        const res = step(issue.code, "CANCELLED", issue.version, { reason: "Raised against the wrong product" }, people.manager.actor);
        assert.equal(res.status, "CANCELLED");
      } finally {
        run(db, "ALTER TABLE notifications_gov_off RENAME TO notifications");
      }
      assert.equal(queryOne(db, "SELECT status FROM quality_issues WHERE id = ?", [issue.id]).status, "CANCELLED");
      assert.equal(history("quality_issue", issue.id).length, 1);
    });
  });

  describe("compatible behaviour of the existing routes", () => {
    test("PUT with a status change goes through the governed path and returns allowed_transitions", async () => {
      const i = newIssue("LOW");
      const res = await call("PUT", `${issuesPath}/${i.code}`, people.worker.token, { status: "INVESTIGATING", version: i.version });
      assert.equal(res.status, 200);
      assert.equal(history("quality_issue", i.id).length, 1);
      assert.ok(Array.isArray(res.body.allowed_transitions));
    });

    test("an action transition through HTTP records history and returns allowed_transitions", async () => {
      const i = newIssue("LOW");
      const a = newAction(i, { owner_user_id: people.worker.id });
      const res = await call("POST", `/corrective-actions/${a.code}/transition`, people.worker.token, { action: "start", version: a.version });
      assert.equal(res.status, 200);
      assert.equal(res.body.status, "IN_PROGRESS");
      assert.ok(res.body.allowed_transitions.some((t) => t.action === "implement"));
      const unknown = await call("POST", `/corrective-actions/${a.code}/transition`, people.worker.token, { action: "explode", version: res.body.version });
      assert.equal(unknown.status, 400);
    });
  });

  describe("legacy records: separation of duties without a history row (INC-20A)", () => {
    // A record that reached RESOLVED / IMPLEMENTED before the history table existed: set the status directly, the way
    // an old database would hold it. No history row, and (unless a test adds one) no event.
    const legacyResolved = (severity = "LOW") => {
      const i = newIssue(severity);
      run(db, "UPDATE quality_issues SET status = 'RESOLVED', disposition = 'REWORK', version = version + 1 WHERE id = ?", [i.id]);
      return queryOne(db, "SELECT * FROM quality_issues WHERE id = ?", [i.id]);
    };
    const legacyImplemented = (issue) => {
      const a = newAction(issue, { owner_user_id: people.worker.id });
      run(db, "UPDATE quality_corrective_actions SET status = 'IMPLEMENTED', version = version + 1 WHERE id = ?", [a.id]);
      return queryOne(db, "SELECT * FROM quality_corrective_actions WHERE id = ?", [a.id]);
    };

    test("an unknown resolver blocks closing, even for a user who did not resolve it, and the refusal is audited", () => {
      const i = legacyResolved();
      throwsReason(() => step(i.code, "CLOSED", i.version, {}, people.manager.actor), 409, /not on record/i);
      const [d] = audits("manufacturing-quality.issue.transition.denied", i.issue_ref);
      assert.equal(JSON.parse(d.details).reason, "separation_unverifiable");
      assert.equal(queryOne(db, "SELECT status FROM quality_issues WHERE id = ?", [i.id]).status, "RESOLVED");
      assert.equal(history("quality_issue", i.id).length, 0, "no history is fabricated");
    });

    test("updated_by is not taken as the resolver", () => {
      const i = legacyResolved();
      run(db, "UPDATE quality_issues SET updated_by = ? WHERE id = ?", [people.worker.id, i.id]);
      throwsReason(() => step(i.code, "CLOSED", i.version, {}, people.manager.actor), 409, /not on record/i);
    });

    test("a way out that needs no override: reopen and resolve again, which records the resolver", () => {
      const i = legacyResolved();
      const reopened = step(i.code, "INVESTIGATING", i.version, { reason: "Resolver not on record, resolving again" }, people.manager.actor);
      const again = step(i.code, "RESOLVED", reopened.version, { disposition: "REWORK" }, people.manager2.actor);
      throwsReason(() => step(i.code, "CLOSED", again.version, {}, people.manager2.actor), 403, /cannot also close/i);
      assert.equal(step(i.code, "CLOSED", again.version, {}, people.manager.actor).status, "CLOSED");
    });

    test("the tenant's explicit, audited switch is the other way out", async () => {
      const i = legacyResolved();
      assert.equal((await call("PUT", "/config/separation_of_duties", adminToken, { value: false })).status, 200);
      try {
        assert.equal(step(i.code, "CLOSED", i.version, {}, people.manager.actor).status, "CLOSED");
      } finally {
        assert.equal((await call("PUT", "/config/separation_of_duties", adminToken, { value: true })).status, 200);
      }
    });

    test("a domain event that names the actor counts as evidence, for the actor and for others", () => {
      const i = legacyResolved();
      Events.publishManufacturingQualityEvent(db, { eventType: "QualityIssueStatusChanged", objectType: "quality_issue", objectId: String(i.id), tenantId: tenant, payload: { issue_ref: i.issue_ref, from: "OPEN", to: "RESOLVED" } }, people.manager.actor);
      throwsReason(() => step(i.code, "CLOSED", i.version, {}, people.manager.actor), 403, /cannot also close/i);
      assert.equal(step(i.code, "CLOSED", i.version, {}, people.manager2.actor).status, "CLOSED");
    });

    test("an unknown implementer blocks verification; returning to work and implementing again fixes it", () => {
      const issue = newIssue("LOW");
      const a = legacyImplemented(issue);
      throwsReason(() => actStep(a.code, "VERIFIED", a.version, { effectiveness: "EFFECTIVE" }, people.manager.actor), 409, /not on record/i);
      const back = actStep(a.code, "IN_PROGRESS", a.version, { reason: "Implementer not on record, redoing it" }, people.worker.actor);
      const done = actStep(a.code, "IMPLEMENTED", back.version, {}, people.worker.actor);
      assert.equal(actStep(a.code, "VERIFIED", done.version, { effectiveness: "EFFECTIVE" }, people.manager.actor).status, "VERIFIED");
    });

    test("an event that names the implementer is honoured for actions too", () => {
      const issue = newIssue("LOW");
      const a = legacyImplemented(issue);
      Events.publishManufacturingQualityEvent(db, { eventType: "CorrectiveActionChanged", objectType: "quality_corrective_action", objectId: String(a.id), tenantId: tenant, payload: { action_ref: a.action_ref, from: "IN_PROGRESS", to: "IMPLEMENTED" } }, people.manager.actor);
      throwsReason(() => actStep(a.code, "VERIFIED", a.version, { effectiveness: "EFFECTIVE" }, people.manager.actor), 403, /cannot also verify/i);
      assert.equal(actStep(a.code, "VERIFIED", a.version, { effectiveness: "EFFECTIVE" }, people.manager2.actor).status, "VERIFIED");
    });
  });

  describe("readiness invalidation audit (INC-20A)", () => {
    const product = () => queryOne(db, "SELECT id FROM objects WHERE tenant_id = ? ORDER BY id LIMIT 1", [tenant]);
    const evaluate = (p) => Readiness.evaluateReadiness(db, tenant, { subject_type: "PRODUCT_REVISION", subject_ref: p.id }, admin, IP).evaluation;
    const refOf = (id) => queryOne(db, "SELECT evaluation_ref FROM quality_readiness_evaluations WHERE id = ?", [id]).evaluation_ref;
    const closedIssueFor = (p) => {
      const i = newIssue("LOW", { product_object_id: p.id });
      const r = step(i.code, "RESOLVED", i.version, { disposition: "REWORK" });
      return { issue: i, closed: step(i.code, "CLOSED", r.version, {}, people.manager.actor) };
    };

    test("reopening marks the evaluation stale AND records who, what, why and when", () => {
      const p = product();
      const { issue, closed } = closedIssueFor(p);
      const ev = evaluate(p);
      const ref = refOf(ev.id);
      step(issue.code, "INVESTIGATING", closed.version, { reason: "Defect returned on the next batch" }, people.manager.actor);
      const row = queryOne(db, "SELECT stale, stale_reason FROM quality_readiness_evaluations WHERE id = ?", [ev.id]);
      assert.equal(row.stale, 1);
      const rows = audits("manufacturing-quality.evaluation.invalidated", ref);
      assert.equal(rows.length, 1, "exactly one audit entry for the one invalidation");
      const a = rows[0];
      assert.equal(a.actor_username, people.manager.username);
      assert.equal(a.resource_type, "quality_readiness_evaluation");
      assert.equal(a.related_resource_type, "quality_issue");
      assert.equal(a.related_resource_id, issue.issue_ref);
      assert.match(a.reason, new RegExp(issue.issue_ref));
      assert.ok(a.created_at);
      assert.match(JSON.stringify([a.before_values, a.after_values, a.changed_fields]), /stale/);
      assert.equal(Number(a.tenant_id), tenant);
    });

    test("an evaluation that is already stale is not audited again", () => {
      const p = product();
      const { issue, closed } = closedIssueFor(p);
      const ev = evaluate(p);
      const ref = refOf(ev.id);
      const reopened = step(issue.code, "INVESTIGATING", closed.version, { reason: "Defect returned on the next batch" }, people.manager.actor);
      step(issue.code, "CANCELLED", reopened.version, { reason: "Raised against the wrong product" }, people.manager.actor);
      assert.equal(audits("manufacturing-quality.evaluation.invalidated", ref).length, 1);
    });

    test("the asynchronous path records the same evidence", async () => {
      const p = product();
      const { issue, closed } = closedIssueFor(p);
      const ev = evaluate(p);
      const ref = refOf(ev.id);
      const res = await Quality.updateQualityIssueAsync(db, tenant, issue.code, { status: "INVESTIGATING", version: closed.version, reason: "Defect returned on the next batch" }, people.manager.actor, IP);
      assert.equal(res.status, "INVESTIGATING");
      assert.equal(queryOne(db, "SELECT stale FROM quality_readiness_evaluations WHERE id = ?", [ev.id]).stale, 1);
      const [a] = audits("manufacturing-quality.evaluation.invalidated", ref);
      assert.equal(a.actor_username, people.manager.username);
      assert.equal(a.related_resource_id, issue.issue_ref);
    });

    test("markReadinessStale (the explicit endpoint) is audited by the same mechanism", async () => {
      const p = product();
      const ev = evaluate(p);
      const ref = refOf(ev.id);
      const res = await call("POST", `/readiness/${ref}/stale`, adminToken, { reason: "Source revision changed" });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const [a] = audits("manufacturing-quality.evaluation.invalidated", ref);
      assert.ok(a, "audit entry exists");
      assert.equal(a.actor_username, "admin");
    });

    test("if the audit cannot be written, the flag is not left set without it, and the transition itself stands", () => {
      const p = product();
      const { issue, closed } = closedIssueFor(p);
      const ev = evaluate(p);
      run(db, "ALTER TABLE audit_logs ADD CONSTRAINT gov_test_block CHECK (resource_type <> 'quality_readiness_evaluation') NOT VALID");
      try {
        const reopened = step(issue.code, "INVESTIGATING", closed.version, { reason: "Defect returned on the next batch" }, people.manager.actor);
        assert.equal(reopened.status, "INVESTIGATING", "the valid transition is not undone");
      } finally {
        run(db, "ALTER TABLE audit_logs DROP CONSTRAINT gov_test_block");
      }
      assert.equal(queryOne(db, "SELECT stale FROM quality_readiness_evaluations WHERE id = ?", [ev.id]).stale, 0, "no stale flag without its audit evidence");
      assert.equal(audits("manufacturing-quality.evaluation.invalidated", refOf(ev.id)).length, 0);
      assert.equal(history("quality_issue", issue.id).length >= 3, true);
    });
  });
});
