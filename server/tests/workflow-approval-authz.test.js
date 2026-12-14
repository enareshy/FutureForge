// Workflow approval authority through the real HTTP stack (INC-18B.3B).
//
// REQUIRES POSTGRESQL. These tests were written alongside the implementation but could NOT be run where it was
// written (no database available), so they are unproven until they run. They use openTestDatabase(), which clones
// throwaway template databases and never touches a configured application database.
//
// The DB-free counterparts (rules, adapters under a scripted driver) are workflow-approval-authority.test.js and
// workflow-approval-decide.test.js.
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { migrate, queryAll, queryOne, run, openTestDatabase } from "../db.js";
import { seedDatabase } from "../seed.js";
import { createApp } from "../app.js";
import { inTenant } from "./tenant-session.js";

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
          "Content-Type": "application/json",
          ...(payload ? { "Content-Length": Buffer.byteLength(payload) } : {}),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
      },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => {
          let parsed = data;
          try {
            parsed = data ? JSON.parse(data) : null;
          } catch {
            parsed = data;
          }
          resolve({ status: res.statusCode, body: parsed });
        });
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe("workflow approval authority (HTTP)", () => {
  let db;
  let server;
  let port;
  let admin;
  let adminId;
  let helix;
  let n = 0;
  const call = (method, path, token, body) => request(port, method, path, { token, body });
  // A request cannot name its own customer; set-up inside another customer selects it on the admin session first.
  const callIn = (tenantId, method, path, token, body) => inTenant(call, admin, tenantId, () => call(method, path, token, body));
  const uid = (p) => `${p}-${Date.now().toString(36)}-${(n += 1)}`;

  async function makeUser(tenantId = helix.id) {
    const name = uid("usr");
    const org = await callIn(tenantId, "POST", "/api/organizations", admin, { code: uid("o"), name: "Org", kind: "company", parent_id: tenantId });
    assert.equal(org.status, 201, JSON.stringify(org.body));
    const res = await callIn(tenantId, "POST", "/api/users", admin, {
      username: name, email: `${name}@example.test`, employee_id: name, display_name: name, password: "Sturdy-Pass-123!", organization_id: org.body.id,
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return { id: res.body.id, username: name, password: "Sturdy-Pass-123!" };
  }

  async function grantPermissions(user, permissions) {
    const role = await call("POST", "/api/roles", admin, { code: uid("role"), name: "Approval test role" });
    assert.equal(role.status, 201, JSON.stringify(role.body));
    for (const [resource, action] of permissions) {
      const found = await call("GET", `/api/permissions?q=${encodeURIComponent(resource)}&action=${action}&pageSize=100`, admin);
      const permission = found.body.items.find((p) => p.resource_code === resource && p.action === action);
      assert.ok(permission, `${resource}:${action} exists`);
      assert.equal((await call("POST", `/api/roles/${role.body.id}/permissions`, admin, { permission_id: permission.id })).status, 201);
    }
    assert.equal((await call("POST", `/api/roles/${role.body.id}/users`, admin, { userId: user.id, organizationId: 0 })).status, 200);
  }

  async function approver() {
    const user = await makeUser();
    await grantPermissions(user, [["iam.workflow.approvals", "read"], ["iam.workflow.approvals", "execute"]]);
    user.token = (await call("POST", "/api/auth/login", null, { username: user.username, password: user.password })).body.token;
    return user;
  }

  // start -> approval(step approver) -> end, started by `admin`.
  async function flow(approverUser, { allowSelf = false } = {}) {
    const tag = uid("wf");
    const rule = await call("POST", "/api/approval-rules", admin, {
      code: `${tag}-rule`, name: "Sign off", kind: "approval", module: "workflow", require_all: true, min_approvals: 1,
      steps: [{ code: "s1", name: "Sign-off", approver_type: "user", approver_id: approverUser.id, approval_mode: "all" }],
    });
    assert.equal(rule.status, 201, JSON.stringify(rule.body));
    const start = { node_key: "start", type: "start", name: "Start", ...(allowSelf ? { config: { allow_self_approval: true } } : {}) };
    const tpl = await call("POST", "/api/workflow-templates", admin, {
      code: tag, name: tag,
      graph: {
        nodes: [start, { node_key: "ok", type: "approval", name: "Sign off", config: { approval_rule_id: rule.body.id } }, { node_key: "end", type: "end", name: "End" }],
        transitions: [
          { transition_key: "a", from_node_key: "start", to_node_key: "ok" },
          { transition_key: "b", from_node_key: "ok", to_node_key: "end" },
        ],
      },
    });
    assert.equal(tpl.status, 201, JSON.stringify(tpl.body));
    assert.equal((await call("POST", `/api/workflow-templates/${tpl.body.id}/publish`, admin, {})).status, 200);
    const inst = await call("POST", "/api/workflow-instances", admin, { workflow_code: tag, title: `Run ${tag}` });
    assert.equal(inst.status, 201, JSON.stringify(inst.body));
    const approval = queryOne(db, "SELECT * FROM workflow_approvals WHERE instance_id = ?", [inst.body.id]);
    return { tag, templateId: tpl.body.id, instanceId: inst.body.id, approval };
  }

  const delegate = (from, to) =>
    run(db, "INSERT INTO workflow_delegations (from_user_id, to_user_id, status, tenant_id) VALUES (?, ?, 'active', ?)", [from, to, helix.id]);
  const decide = (user, id, what, body = { comment: "ok" }) => call("POST", `/api/workflow-approvals/${id}/${what}`, user.token, body);
  const auditOf = (action, id) =>
    queryAll(db, "SELECT * FROM audit_logs WHERE action = ? AND resource_id = ?", [action, String(id)]).map((r) => JSON.parse(r.details || "{}"));

  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    const started = await listen(createApp(db));
    server = started.server;
    port = started.port;
    admin = (await call("POST", "/api/auth/login", null, { username: "admin", password: "HelixAdmin!42" })).body.token;
    adminId = queryOne(db, "SELECT id FROM users WHERE username = 'admin'").id;
    helix = (await call("GET", "/api/tenants", admin)).body.items.find((t) => t.code === "helix");
  });

  after(() => new Promise((resolve) => server.close(resolve)));

  test("the assigned approver decides; a platform administrator who is not the approver cannot", async () => {
    const a = await approver();
    const f = await flow(a);
    const refused = await call("POST", `/api/workflow-approvals/${f.approval.id}/approve`, admin, { comment: "override" });
    assert.equal(refused.status, 403);
    assert.equal(queryOne(db, "SELECT status FROM workflow_approvals WHERE id = ?", [f.approval.id]).status, "pending");
    assert.equal((await decide(a, f.approval.id, "approve")).status, 200);
  });

  test("an active delegate decides, both people are audited, and the original approver is notified", async () => {
    const a = await approver();
    const d = await approver();
    delegate(a.id, d.id);
    const f = await flow(a);
    assert.equal((await decide(d, f.approval.id, "approve")).status, 200);
    const [details] = auditOf("workflow.approval.approve", f.approval.id);
    assert.equal(details.via, "delegation");
    assert.equal(details.original_approver_id, a.id);
    assert.equal(details.acting_user_id, d.id);
    const notices = queryAll(db, "SELECT * FROM workflow_notifications WHERE instance_id = ? AND recipient_id = ?", [f.instanceId, a.id]);
    assert.ok(notices.length >= 1);
  });

  test("a delegate cannot approve for a delegator who started the workflow (D-E), nor can the initiator approve by default", async () => {
    const d = await approver();
    delegate(adminId, d.id);
    // `admin` starts the workflow and is also the assigned approver.
    const f = await flow({ id: adminId });
    const viaDelegate = await decide(d, f.approval.id, "approve");
    assert.equal(viaDelegate.status, 403);
    const own = await call("POST", `/api/workflow-approvals/${f.approval.id}/approve`, admin, { comment: "me" });
    assert.equal(own.status, 403);
    assert.equal((own.body.details || {}).code, "WORKFLOW_SELF_APPROVAL");
    // Rejecting your own submission is allowed (D-D).
    assert.equal((await call("POST", `/api/workflow-approvals/${f.approval.id}/reject`, admin, { comment: "withdraw" })).status, 200);
  });

  test("when the start node enables self-approval, the initiator can approve", async () => {
    const f = await flow({ id: adminId }, { allowSelf: true });
    assert.equal((await call("POST", `/api/workflow-approvals/${f.approval.id}/approve`, admin, { comment: "ok" })).status, 200);
    assert.equal(auditOf("workflow.approval.approve", f.approval.id)[0].self_approval_allowed, true);
  });

  test("two simultaneous decisions: exactly one is recorded", async () => {
    const a = await approver();
    const d = await approver();
    delegate(a.id, d.id);
    const f = await flow(a);
    const results = await Promise.all([decide(a, f.approval.id, "approve"), decide(d, f.approval.id, "approve")]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
    const events = queryAll(db, "SELECT * FROM workflow_events WHERE instance_id = ? AND event_type = 'approval.approved'", [f.instanceId]);
    assert.equal(events.length, 1);
  });

  test("approval lists say what the caller may do", async () => {
    const a = await approver();
    const stranger = await approver();
    const f = await flow(a);
    const mine = await call("GET", `/api/workflow-approvals?instance_id=${f.instanceId}`, a.token);
    assert.equal(mine.body.items.find((i) => i.id === f.approval.id).can_decide, true);
    const all = await call("GET", `/api/workflow-approvals?scope=all&instance_id=${f.instanceId}`, stranger.token);
    const row = all.body.items.find((i) => i.id === f.approval.id);
    assert.equal(row.can_decide, false);
    assert.equal(row.cannot_decide_reason, "not_approver");
  });

  describe("reassignment", () => {
    async function reassigner() {
      const user = await makeUser();
      const roles = await call("GET", "/api/roles?q=workflow.approval.admin", admin);
      const role = roles.body.items.find((r) => r.code === "workflow.approval.admin");
      assert.ok(role, "the dedicated role is seeded");
      assert.equal((await call("POST", `/api/roles/${role.id}/users`, admin, { userId: user.id, organizationId: 0 })).status, 200);
      user.token = (await call("POST", "/api/auth/login", null, { username: user.username, password: user.password })).body.token;
      return user;
    }

    test("a platform administrator does not hold the reassignment permission", async () => {
      const a = await approver();
      const next = await approver();
      const f = await flow(a);
      const res = await call("POST", `/api/workflow-approvals/${f.approval.id}/reassign`, admin, { approver_id: next.id, reason: "Approver is on leave" });
      assert.equal(res.status, 403);
      assert.equal(queryOne(db, "SELECT approver_id FROM workflow_approvals WHERE id = ?", [f.approval.id]).approver_id, a.id);
    });

    test("the dedicated role can reassign; the new approver decides, the old one and the reassigner cannot", async () => {
      const a = await approver();
      const next = await approver();
      const who = await reassigner();
      const f = await flow(a);
      const res = await call("POST", `/api/workflow-approvals/${f.approval.id}/reassign`, who.token, { approver_id: next.id, reason: "Approver is on leave" });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const [details] = auditOf("workflow.approval.reassign", f.approval.id);
      assert.deepEqual([details.original_approver_id, details.replacement_approver_id, details.reassigned_by], [a.id, next.id, who.id]);
      assert.equal((await decide(a, f.approval.id, "approve")).status, 403);
      assert.equal((await decide(who, f.approval.id, "approve")).status, 403);
      assert.equal((await decide(next, f.approval.id, "approve")).status, 200);
    });

    test("the initiator cannot be made the approver while self-approval is off (D-G); a decided approval cannot move", async () => {
      const a = await approver();
      const who = await reassigner();
      const f = await flow(a);
      const toInitiator = await call("POST", `/api/workflow-approvals/${f.approval.id}/reassign`, who.token, { approver_id: adminId, reason: "Approver is on leave" });
      assert.ok([400, 409].includes(toInitiator.status));
      assert.equal((await decide(a, f.approval.id, "approve")).status, 200);
      const late = await call("POST", `/api/workflow-approvals/${f.approval.id}/reassign`, who.token, { approver_id: (await approver()).id, reason: "Approver is on leave" });
      assert.equal(late.status, 409);
    });
  });

  describe("enabling self-approval needs iam.workflow.config:update (D-B)", () => {
    test("a designer without it is refused; an administrator with it is allowed; a non-boolean is invalid", async () => {
      const a = await approver();
      const f = await flow(a);
      const designer = await makeUser();
      await grantPermissions(designer, [["iam.workflow.templates", "read"], ["iam.workflow.templates", "update"], ["iam.workflow.designer", "read"], ["iam.workflow.designer", "update"]]);
      designer.token = (await call("POST", "/api/auth/login", null, { username: designer.username, password: designer.password })).body.token;
      // The designer endpoint takes nodes with ids and transitions that refer to them, as the console sends them.
      const graph = (value) => ({ graph: { nodes: [{ id: 1, node_key: "start", type: "start", name: "Start", config: { allow_self_approval: value } }, { id: 2, node_key: "end", type: "end", name: "End" }], transitions: [{ transition_key: "x", from_node_id: 1, to_node_id: 2 }] } });
      const draft = await call("POST", `/api/workflow-templates/${f.templateId}/versions`, admin, { notes: "next" });
      assert.ok([200, 201].includes(draft.status), JSON.stringify(draft.body));
      const denied = await call("PUT", `/api/workflow-templates/${f.templateId}/designer`, designer.token, graph(true));
      assert.equal(denied.status, 403);
      assert.equal((denied.body.details || {}).code, "WORKFLOW_SELF_APPROVAL_CONFIG_FORBIDDEN");
      assert.equal((await call("PUT", `/api/workflow-templates/${f.templateId}/designer`, designer.token, graph("true"))).status, 400);
      const enabled = await call("PUT", `/api/workflow-templates/${f.templateId}/designer`, admin, graph(true));
      assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
      assert.ok(auditOf("workflow.template.self_approval.changed", f.templateId).length >= 1);
    });
  });

  describe("delegation at decision time, tenant isolation, lifecycle", () => {
    // The app caps API throughput at 300 requests/minute per instance; the tests above use most of that window.
    // Wait for it to reset rather than loosen the limiter.
    before(() => new Promise((resolve) => setTimeout(resolve, 62000)));

    test("expired, revoked and not-yet-active delegations do not authorise; an active one does", async () => {
      const a = await approver();
      const past = "2000-01-01 00:00:00";
      const future = "2999-01-01 00:00:00";
      const cases = [
        ["expired", `INSERT INTO workflow_delegations (from_user_id, to_user_id, status, ends_at, tenant_id) VALUES (?, ?, 'active', '${past}', ?)`],
        ["revoked", "INSERT INTO workflow_delegations (from_user_id, to_user_id, status, tenant_id) VALUES (?, ?, 'revoked', ?)"],
        ["not yet active", `INSERT INTO workflow_delegations (from_user_id, to_user_id, status, starts_at, tenant_id) VALUES (?, ?, 'active', '${future}', ?)`],
      ];
      for (const [label, sql] of cases) {
        const d = await approver();
        run(db, sql, [a.id, d.id, helix.id]);
        const f = await flow(a);
        const res = await decide(d, f.approval.id, "approve");
        assert.equal(res.status, 403, label);
        assert.equal(queryOne(db, "SELECT status FROM workflow_approvals WHERE id = ?", [f.approval.id]).status, "pending", label);
        assert.equal(auditOf("workflow.approval.approve.denied", f.approval.id).length, 1, label);
      }
      const d = await approver();
      delegate(a.id, d.id);
      const f = await flow(a);
      assert.equal((await decide(d, f.approval.id, "approve")).status, 200);
    });

    test("a delegation that lapses after it was valid stops working at the next decision", async () => {
      const a = await approver();
      const d = await approver();
      delegate(a.id, d.id);
      const first = await flow(a);
      const second = await flow(a);
      assert.equal((await decide(d, first.approval.id, "approve")).status, 200);
      run(db, "UPDATE workflow_delegations SET status = 'revoked' WHERE from_user_id = ? AND to_user_id = ?", [a.id, d.id]);
      assert.equal((await decide(d, second.approval.id, "approve")).status, 403);
    });

    test("another tenant cannot see or decide an approval", async () => {
      const a = await approver();
      const f = await flow(a);
      const other = (await call("POST", "/api/tenants", admin, { code: uid("xt"), name: "Other Co" })).body;
      const outsider = await makeUser(other.id);
      await grantPermissions(outsider, [["iam.workflow.approvals", "read"], ["iam.workflow.approvals", "execute"]]);
      outsider.token = (await call("POST", "/api/auth/login", null, { username: outsider.username, password: outsider.password })).body.token;
      assert.equal((await decide(outsider, f.approval.id, "approve")).status, 404);
      assert.equal((await call("GET", `/api/workflow-approvals/${f.approval.id}`, outsider.token)).status, 404);
      assert.equal(queryOne(db, "SELECT status FROM workflow_approvals WHERE id = ?", [f.approval.id]).status, "pending");
    });

    test("the dedicated reassignment role cannot be used across tenants", async () => {
      const a = await approver();
      const f = await flow(a);
      const other = (await call("POST", "/api/tenants", admin, { code: uid("xr"), name: "Other Reassign Co" })).body;
      const outsider = await makeUser(other.id);
      const roles = await call("GET", "/api/roles?q=workflow.approval.admin", admin);
      const role = roles.body.items.find((r) => r.code === "workflow.approval.admin");
      assert.equal((await call("POST", `/api/roles/${role.id}/users`, admin, { userId: outsider.id, organizationId: 0 })).status, 200);
      outsider.token = (await call("POST", "/api/auth/login", null, { username: outsider.username, password: outsider.password })).body.token;
      const res = await call("POST", `/api/workflow-approvals/${f.approval.id}/reassign`, outsider.token, { approver_id: (await approver()).id, reason: "Approver is on leave", organization_id: 0, tenant_id: helix.id });
      assert.ok([403, 404].includes(res.status), String(res.status));
      assert.equal(queryOne(db, "SELECT approver_id FROM workflow_approvals WHERE id = ?", [f.approval.id]).approver_id, a.id);
    });

    test("lifecycle: the administrator is gated like anyone else; an explicit auto_approve transition still skips the gate", async () => {
      assert.equal((await call("POST", "/api/objects/PROD-2000/transitions", admin, { transition: "submit" })).status, 200);
      const gated = await call("POST", "/api/objects/PROD-2000/transitions", admin, { transition: "approve" });
      assert.equal(gated.status, 200, JSON.stringify(gated.body));
      assert.equal(gated.body.gated, true, "no auto_approve: even the administrator is gated");
      run(db, "UPDATE lifecycle_transitions SET auto_approve = 1 WHERE code = 'approve'");
      assert.equal((await call("POST", "/api/objects/PROD-1000/transitions", admin, { transition: "submit" })).status, 200);
      const auto = await call("POST", "/api/objects/PROD-1000/transitions", admin, { transition: "approve" });
      assert.equal(auto.status, 200, JSON.stringify(auto.body));
      assert.equal(auto.body.gated, false, "explicit auto_approve is preserved");
    });
  });
});
