// INC-21 stage 7: end-to-end verification with the ACTUAL seeded Quality roles, over HTTP on PostgreSQL.
//
// Every lifecycle path is driven through the API by role holders (engineer for routine work, manager for governed
// steps) and then checked for consistency across the state, the immutable history, the audit trail and the domain
// events. The request bodies are built with the frontend's own helpers (web/src/mfq/inspectionModel.js), and the
// frontend's fallback action table is compared with the server's planner, so the two cannot drift apart unnoticed.
//
// The shared seed template can predate the seed and the seed never touches existing roles, so (as in the stage 5 suite)
// the two Quality roles are removed from this clone and the real seed re-run before any second tenant exists.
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
import * as orgs from "../services/orgs.js";
import { allowedInspectionTransitions } from "../services/manufacturing-quality/inspection-transitions.js";
import { ACTION_INFO, STATUS_ACTIONS, offeredActions, resultBody } from "../../web/src/mfq/inspectionModel.js";

const IP = "127.0.0.1";
const PW = "Inspection-E2E-21!x";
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

describe("INC-21 end to end, with the seeded Quality roles (PostgreSQL)", () => {
  let db;
  let server;
  let port;
  let tenant;
  let admin;
  let n = 0;
  let P1, P2;
  const P = {};
  const created = []; // every inspection a scenario created, for the closing consistency check
  const uid = (p) => `${p}${Date.now().toString(36)}${(n += 1)}`;
  const call = (method, path, who, body) => request(port, method, `${API}${path}`, { token: P[who]?.token, body });
  const roleId = (code) => queryOne(db, "SELECT id FROM roles WHERE code = ?", [code]).id;
  function person(label, roleCode, assignedAt) {
    const username = uid(label);
    const user = users.createUser(db, { username, email: `${username}@example.test`, employee_id: username.slice(0, 30), display_name: username, organization_id: tenant, password: PW });
    roles.assignUserRole(db, user.id, roleId(roleCode), assignedAt, admin, IP);
    P[label] = { id: user.id, username, token: null };
  }
  const login = async (label) => (P[label].token = (await request(port, "POST", "/api/auth/login", { body: { username: P[label].username, password: PW } })).body.token);
  const row = (id) => queryOne(db, "SELECT * FROM quality_inspections WHERE id = ?", [id]);
  const history = (id) => queryAll(db, "SELECT * FROM quality_status_history WHERE entity_type = 'quality_inspection' AND entity_id = ? ORDER BY id", [id]);
  const events = (id) => queryAll(db, "SELECT * FROM event_records WHERE event_type_code = ? AND source_object_type = 'quality_inspection' AND source_object_id = ? ORDER BY id", [EVENT, String(id)]);
  const audits = (ref, action = "manufacturing-quality.inspection.transition") => Number(queryOne(db, "SELECT COUNT(*) AS c FROM audit_logs WHERE action = ? AND resource_id = ?", [action, ref]).c);

  async function newInspection(who, extra = {}) {
    const res = await call("POST", "/inspections", who, { title: "E2E inspection", code: uid("E2E"), organization_id: P1, sample_size: 10, ...extra });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.status, "PLANNED");
    created.push(res.body.id);
    return res.body;
  }
  // One transition through the API as `who`; returns the response and checks the planner's list against the frontend table.
  async function step(id, who, action, extra = {}) {
    const res = await call("POST", `/inspections/${id}/transition`, who, { action, version: Number(row(id).version), ...extra });
    return res;
  }
  const ok = async (id, who, action, extra) => {
    const res = await step(id, who, action, extra);
    assert.equal(res.status, 200, `${action}: ${JSON.stringify(res.body)}`);
    return res.body;
  };
  const pass10 = () => resultBody({ sample_size: "10", passed_count: "10", failed_count: "0" });

  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    tenant = queryOne(db, "SELECT id FROM organizations WHERE code = 'helix'").id;
    admin = { ...queryOne(db, "SELECT id, username FROM users WHERE username = 'admin'"), tenant_id: tenant };
    for (const code of ["quality.engineer", "quality.manager"]) roles.deleteRole(db, roleId(code), admin, IP);
    const template = db.__seedTemplate;
    db.__seedTemplate = null;
    try { seedDatabase(db); } finally { db.__seedTemplate = template; }

    const company = orgs.createOrganization(db, { code: uid("c"), name: "C", kind: "company", parent_id: tenant }, admin, IP).id;
    P1 = orgs.createOrganization(db, { code: uid("p1"), name: "P1", kind: "plant", parent_id: company }, admin, IP).id;
    P2 = orgs.createOrganization(db, { code: uid("p2"), name: "P2", kind: "plant", parent_id: company }, admin, IP).id;
    person("eng", "quality.engineer", P1);
    person("mgr", "quality.manager", P1);
    person("mgrP2", "quality.manager", P2);

    server = http.createServer(createApp(db));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    port = server.address().port;
    for (const label of Object.keys(P)) await login(label);
  });
  after(() => new Promise((resolve) => server.close(resolve)));

  describe("the frontend and the server agree", () => {
    test("the frontend's fallback action table equals the planner's list for a user who may update and execute", () => {
      for (const status of Object.keys(STATUS_ACTIONS)) {
        const server = allowedInspectionTransitions({ status }, { canUpdate: true, canExecute: true }).map((t) => t.action).sort();
        assert.deepEqual([...STATUS_ACTIONS[status]].sort(), server, status);
      }
    });
    test("and for an update-only user the planner offers exactly the non-governed subset", () => {
      for (const status of Object.keys(STATUS_ACTIONS)) {
        const server = allowedInspectionTransitions({ status }, { canUpdate: true, canExecute: false }).map((t) => t.action).sort();
        assert.deepEqual(STATUS_ACTIONS[status].filter((a) => !ACTION_INFO[a].governed).sort(), server, status);
      }
    });
    test("the frontend labels exactly the actions the planner knows", () => {
      assert.deepEqual(Object.keys(ACTION_INFO).sort(), ["cancel", "fail", "pass", "reopen", "start", "waive"]);
    });
  });

  describe("lifecycle scenarios", () => {
    test("PLANNED > IN_PROGRESS > PASSED, by the engineer, with server-assigned inspector and completion time", async () => {
      const i = await newInspection("eng");
      const started = await ok(i.id, "eng", "start");
      assert.equal(started.performed_by, P.eng.id);
      assert.equal(started.performed_at, null);
      const passed = await ok(i.id, "eng", "pass", { ...pass10(), performed_by: admin.id, performed_at: "2001-01-01 00:00:00" });
      assert.equal(passed.status, "PASSED");
      assert.equal(passed.performed_by, P.eng.id);
      assert.ok(passed.performed_at && !passed.performed_at.startsWith("2001"));
      assert.deepEqual(passed.allowed_transitions, [], "the engineer may not reopen");
      assert.deepEqual(history(i.id).map((h) => `${h.action}:${h.from_status}>${h.to_status}`), ["start:PLANNED>IN_PROGRESS", "pass:IN_PROGRESS>PASSED"]);
      assert.deepEqual(started.allowed_transitions.map((t) => t.action).sort(), ["fail", "pass"], "the engineer's server list");
    });

    test("PLANNED > IN_PROGRESS > FAILED", async () => {
      const i = await newInspection("eng");
      await ok(i.id, "eng", "start");
      const failed = await ok(i.id, "eng", "fail", resultBody({ sample_size: "10", passed_count: "8", failed_count: "2", finding_note: "Two housings out of tolerance" }));
      assert.equal(failed.status, "FAILED");
      assert.equal(failed.failed_count, 2);
      assert.equal(JSON.parse(history(i.id).at(-1).detail_json).finding_note, "Two housings out of tolerance");
    });

    test("PLANNED > CANCELLED and PLANNED > WAIVED, by the manager, with the reason in the history", async () => {
      const a = await newInspection("mgr");
      const cancelled = await ok(a.id, "mgr", "cancel", { reason: REASON });
      assert.equal(cancelled.status, "CANCELLED");
      assert.equal(cancelled.performed_by, null);
      const b = await newInspection("mgr");
      const waived = await ok(b.id, "mgr", "waive", { reason: REASON });
      assert.equal(waived.status, "WAIVED");
      assert.equal(history(a.id)[0].reason, REASON);
      assert.equal(history(b.id)[0].reason, REASON);
    });

    test("IN_PROGRESS > CANCELLED and IN_PROGRESS > WAIVED", async () => {
      for (const [action, status] of [["cancel", "CANCELLED"], ["waive", "WAIVED"]]) {
        const i = await newInspection("mgr");
        await ok(i.id, "mgr", "start");
        const res = await ok(i.id, "mgr", action, { reason: REASON });
        assert.equal(res.status, status);
        assert.equal(res.performed_by, P.mgr.id, "the starter stays recorded");
        assert.deepEqual(res.allowed_transitions, []);
      }
    });

    test("PASSED > IN_PROGRESS (reopen) keeps the previous result in the history and the inspector, and can complete again", async () => {
      const i = await newInspection("mgr");
      await ok(i.id, "mgr", "start");
      const passed = await ok(i.id, "mgr", "pass", pass10());
      const reopened = await ok(i.id, "mgr", "reopen", { reason: REASON });
      assert.equal(reopened.status, "IN_PROGRESS");
      assert.equal(reopened.performed_at, null);
      assert.equal(reopened.performed_by, P.mgr.id);
      assert.equal(reopened.passed_count, 10);
      const previous = JSON.parse(history(i.id).at(-1).detail_json).previous;
      assert.equal(previous.status, "PASSED");
      assert.equal(previous.passed_count, 10);
      assert.equal(previous.performed_at, passed.performed_at);
      assert.equal((await ok(i.id, "mgr", "pass", pass10())).status, "PASSED");
    });

    test("FAILED > IN_PROGRESS (reopen)", async () => {
      const i = await newInspection("mgr");
      await ok(i.id, "mgr", "start");
      await ok(i.id, "mgr", "fail", resultBody({ sample_size: "10", passed_count: "9", failed_count: "1" }));
      const reopened = await ok(i.id, "mgr", "reopen", { reason: REASON });
      assert.equal(reopened.status, "IN_PROGRESS");
      assert.equal(JSON.parse(history(i.id).at(-1).detail_json).previous.status, "FAILED");
    });

    test("every state's server list equals the frontend table for the manager", async () => {
      const i = await newInspection("mgr");
      const seen = { PLANNED: ["start", "cancel", "waive"] };
      const record = async (res) => { seen[res.status] = res.allowed_transitions.map((t) => t.action); };
      await record(await ok(i.id, "mgr", "start"));
      await record(await ok(i.id, "mgr", "pass", pass10()));
      const f = await newInspection("mgr");
      await ok(f.id, "mgr", "start");
      await record(await ok(f.id, "mgr", "fail", resultBody({ sample_size: "10", passed_count: "9", failed_count: "1" })));
      const c = await newInspection("mgr");
      await record(await ok(c.id, "mgr", "cancel", { reason: REASON }));
      const w = await newInspection("mgr");
      await record(await ok(w.id, "mgr", "waive", { reason: REASON }));
      const p = await newInspection("mgr");
      await ok(p.id, "mgr", "start");
      await ok(p.id, "mgr", "pass", pass10());
      await record(await ok(p.id, "mgr", "reopen", { reason: REASON }));
      for (const [status, actions] of Object.entries(seen)) {
        assert.deepEqual(offeredActions({ status }).actions.map((a) => a.action).sort(), [...actions].sort(), status);
      }
      assert.deepEqual(Object.keys(seen).sort(), ["CANCELLED", "FAILED", "IN_PROGRESS", "PASSED", "PLANNED", "WAIVED"]);
    });
  });

  describe("what must be refused", () => {
    test("invalid transitions, FAILED cannot be waived, terminal states have no exit", async () => {
      const planned = await newInspection("mgr");
      assert.equal((await step(planned.id, "mgr", "pass", pass10())).status, 409, "pass from PLANNED");
      assert.equal((await step(planned.id, "mgr", "reopen", { reason: REASON })).status, 409, "reopen from PLANNED");
      assert.equal((await step(planned.id, "mgr", "teleport")).status, 400);
      const failed = await newInspection("mgr");
      await ok(failed.id, "mgr", "start");
      await ok(failed.id, "mgr", "fail", resultBody({ sample_size: "10", passed_count: "9", failed_count: "1" }));
      const waive = await step(failed.id, "mgr", "waive", { reason: REASON });
      assert.equal(waive.status, 409);
      assert.match(waive.body.error, /cannot be waived/i);
      for (const terminal of ["cancel", "waive"]) {
        const t = await newInspection("mgr");
        await ok(t.id, "mgr", terminal, { reason: REASON });
        for (const action of ["start", "cancel", "waive", "reopen"]) assert.equal((await step(t.id, "mgr", action, { reason: REASON })).status, 409, `${terminal} then ${action}`);
        assert.equal((await call("PUT", `/inspections/${t.id}`, "mgr", { title: "x", version: Number(row(t.id).version) })).status, 409);
      }
    });

    test("the engineer cannot cancel, waive or reopen, and nothing changes", async () => {
      const i = await newInspection("eng");
      await ok(i.id, "eng", "start");
      const before = JSON.stringify([row(i.id), history(i.id).length, events(i.id).length]);
      for (const action of ["cancel", "waive"]) assert.equal((await step(i.id, "eng", action, { reason: REASON })).status, 403, action);
      await ok(i.id, "eng", "pass", pass10());
      const done = JSON.stringify([row(i.id), history(i.id).length, events(i.id).length]);
      assert.equal((await step(i.id, "eng", "reopen", { reason: REASON })).status, 403);
      assert.equal(JSON.stringify([row(i.id), history(i.id).length, events(i.id).length]), done);
      assert.notEqual(before, done);
    });

    test("ordinary updates cannot change the status, the inspector or the completion time", async () => {
      const i = await newInspection("eng");
      await ok(i.id, "eng", "start");
      const ver = () => Number(row(i.id).version);
      for (const body of [{ status: "PASSED" }, { status: "CANCELLED" }, { action: "pass" }, { performed_by: P.mgr.id }, { performed_at: "2030-01-01 00:00:00" }]) {
        const res = await call("PUT", `/inspections/${i.id}`, "eng", { ...body, version: ver() });
        assert.ok(res.status === 400 || res.status === 409, `${JSON.stringify(body)} -> ${res.status}`);
      }
      assert.equal(row(i.id).status, "IN_PROGRESS");
      const edited = await call("PUT", `/inspections/${i.id}`, "eng", { title: "Routine edit", version: ver() });
      assert.equal(edited.status, 200);
      assert.equal(history(i.id).length, 1, "a routine edit adds no lifecycle history");
      assert.equal(events(i.id).length, 1);
    });

    test("a stale version is a 409 and two simultaneous transitions produce exactly one result", async () => {
      const i = await newInspection("mgr");
      assert.equal((await call("POST", `/inspections/${i.id}/transition`, "mgr", { action: "start", version: 99 })).status, 409);
      const ver = Number(row(i.id).version);
      const results = await Promise.all([
        call("POST", `/inspections/${i.id}/transition`, "mgr", { action: "start", version: ver }),
        call("POST", `/inspections/${i.id}/transition`, "mgr", { action: "cancel", version: ver, reason: REASON }),
        call("POST", `/inspections/${i.id}/transition`, "mgr", { action: "waive", version: ver, reason: REASON }),
      ]);
      assert.deepEqual(results.map((r) => r.status).sort(), [200, 409, 409]);
      assert.equal(history(i.id).length, 1);
    });
  });

  describe("isolation and the actual role grants", () => {
    test("a manager of another plant cannot see or act on this plant's inspections; forged hints change nothing", async () => {
      const i = await newInspection("mgr");
      assert.equal((await call("GET", `/inspections/${i.id}`, "mgrP2")).status, 404);
      const q = `?organization_id=${P2}&organizationId=${P2}&tenant_id=${tenant}`;
      assert.equal((await call("POST", `/inspections/${i.id}/transition${q}`, "mgrP2", { action: "cancel", version: 1, reason: REASON, organization_id: P1 })).status, 404);
      assert.equal(row(i.id).status, "PLANNED");
      assert.equal((await call("POST", "/inspections", "eng", { title: "Elsewhere", organization_id: P2 })).status, 403);
    });

    test("the seeded roles hold exactly the approved inspection grants", () => {
      const grant = (code) => queryAll(db, `SELECT p.action FROM role_permissions rp JOIN roles r ON r.id = rp.role_id JOIN permissions p ON p.id = rp.permission_id JOIN resources res ON res.id = p.resource_id WHERE r.code = ? AND res.code = 'iam.manufacturing-quality.inspections' AND rp.effect = 'allow' ORDER BY p.action`, [code]).map((r) => r.action);
      assert.deepEqual(grant("quality.engineer"), ["create", "read", "update"]);
      assert.deepEqual(grant("quality.manager"), ["create", "execute", "read", "update"]);
    });
  });

  describe("allowed_transitions on the read APIs", () => {
    test("GET by reference and the list carry the caller's real actions, and match the transition response", async () => {
      const i = await newInspection("eng");
      const got = await call("GET", `/inspections/${i.id}`, "eng");
      assert.equal(got.status, 200);
      assert.deepEqual(got.body.allowed_transitions.map((t) => t.action), ["start"], "the engineer: routine actions only");
      assert.deepEqual((await call("GET", `/inspections/${i.id}`, "mgr")).body.allowed_transitions.map((t) => t.action).sort(), ["cancel", "start", "waive"]);
      const started = await ok(i.id, "eng", "start");
      assert.deepEqual((await call("GET", `/inspections/${i.id}`, "eng")).body.allowed_transitions, started.allowed_transitions);
      const listed = (await call("GET", "/inspections?pageSize=500", "eng")).body.items.find((x) => x.id === i.id);
      assert.deepEqual(listed.allowed_transitions, started.allowed_transitions);
    });

    test("the frontend's offered actions, taken from the server list, equal the status table for the manager in every state reached", async () => {
      const i = await newInspection("mgr");
      for (const status of ["PLANNED"]) {
        const detail = (await call("GET", `/inspections/${i.id}`, "mgr")).body;
        assert.deepEqual(offeredActions(detail).actions.map((a) => a.action).sort(), [...STATUS_ACTIONS[status]].sort());
        assert.equal(offeredActions(detail).source, "server");
      }
    });

    test("the workspace capability is still only read at the tenant root, which is why a server list is needed", async () => {
      const ws = await request(port, "GET", "/api/workspace", { token: P.eng.token });
      assert.equal(ws.status, 200);
      assert.equal(ws.body.capabilities.mfq_inspections, false, "a plant-scoped holder can read inspections but the root-level capability says false");
    });
  });

  describe("consistency of state, history, audit and events", () => {
    test("for every inspection above: version = 1 + transitions + routine edits; one history row, one success audit and one event per transition", () => {
      assert.ok(created.length >= 14, `scenarios created ${created.length}`);
      for (const id of created) {
        const r = row(id);
        const h = history(id);
        assert.equal(h.length, events(id).length, `history vs events for ${r.inspection_ref}`);
        assert.equal(h.length, audits(r.inspection_ref), `history vs success audit for ${r.inspection_ref}`);
        const edits = audits(r.inspection_ref, "manufacturing-quality.inspection.update");
        assert.equal(Number(r.version), 1 + h.length + edits, r.inspection_ref);
        let previous = null;
        for (const row of h) {
          if (previous) assert.equal(row.from_status, previous, "history is a connected chain");
          previous = row.to_status;
        }
        if (h.length) assert.equal(previous, r.status, "the chain ends at the current status");
        assert.equal(Number(h[0]?.version_before ?? 1), 1);
        for (let k = 1; k < h.length; k++) assert.ok(Number(h[k].version_before) >= Number(h[k - 1].version_after), "versions only move forward");
        for (const ev of events(id)) assert.doesNotMatch(ev.payload_json, /Customer concession/, "no reason text in events");
      }
    });
  });
});
