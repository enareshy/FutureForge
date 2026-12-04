process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { migrate, openTestDatabase, queryOne, queryAll, run } from "../db.js";
import { seedDatabase } from "../seed.js";
import { createApp } from "../app.js";
import * as users from "../services/users.js";
import * as roles from "../services/roles.js";
import { Process } from "../services/change/index.js";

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
      { hostname: "127.0.0.1", port, path, method, headers: { ...(payload !== null ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) } },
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

// A customer's own change workflow: its own statuses and steps, skips with approvers, and the product's rules attached to the kind of
// each status rather than to its name.
describe("customer-defined change workflows", () => {
  let db;
  let server;
  let port;
  let admin;
  let second;
  let reader;
  let tenant;
  const PW = "WfSecond!4242";

  const api = (token, method, path, body) => request(port, method, `/api/v1/change${path}`, { token, body });
  const as = (token) => ({ get: (p) => api(token, "GET", p), post: (p, b) => api(token, "POST", p, b), put: (p, b) => api(token, "PUT", p, b) });
  const raisedBy = (table, id, userId) => run(db, `UPDATE ${table} SET requested_by = ?, created_by = ? WHERE id = ?`, [userId, userId, id]);
  const otherUserId = () => queryOne(db, "SELECT id FROM users WHERE username = 'j.patel'").id;

  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    tenant = queryOne(db, "SELECT id FROM organizations WHERE code = 'helix'").id;
    const platformAdmin = queryOne(db, "SELECT id FROM roles WHERE code = 'platform.admin'").id;
    const made = users.createUser(db, { username: "wf.second", email: "wf.second@example.test", employee_id: "WFSEC1", display_name: "Second approver", organization_id: tenant, password: PW });
    roles.assignUserRole(db, made.id, platformAdmin, tenant, null, null);
    const started = await listen(createApp(db));
    server = started.server;
    port = started.port;
    const login = async (username, password) => (await request(port, "POST", "/api/auth/login", { body: { username, password } })).body.token;
    admin = as(await login("admin", "HelixAdmin!42"));
    second = as(await login("wf.second", PW));
    reader = as(await login("j.patel", "HelixUser!42"));
  });

  after(() => {
    server?.close();
    db?.close();
  });

  const STATUSES = (kinds) => kinds.map(([code, kind]) => ({ code, label: code.charAt(0) + code.slice(1).toLowerCase(), kind }));
  const STEP = (code, from, to, extra = {}) => ({ code, label: code, verb: "", from, to, guard: "update", ...extra });

  async function publish(kind, definition) {
    const saved = await admin.put(`/workflows/${kind}`, definition);
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.body.problems, [], JSON.stringify(saved.body.problems));
    const published = await admin.post(`/workflows/${kind}/publish`, {});
    assert.equal(published.status, 200, JSON.stringify(published.body));
    return published.body;
  }

  test("every customer starts on the shipped workflow, which is exactly today's process", async () => {
    const res = await admin.get("/workflows/request");
    assert.equal(res.status, 200);
    assert.equal(res.body.published.version, 1);
    assert.deepEqual(res.body.published.statuses.map((s) => s.code), ["DRAFT", "SUBMITTED", "SCREENING", "APPROVED", "REJECTED", "WITHDRAWN", "PROMOTED"]);
    assert.deepEqual(res.body.published.statuses.map((s) => s.kind), ["start", "working", "decision", "approved", "closed-negative", "closed-negative", "done"]);
    assert.ok(res.body.published.steps.some((t) => t.verb === "fast_track" && t.is_skip), "Fast Track is a skip rule of the template");
  });

  test("a workflow with problems is saved as a draft, shows every problem, and cannot be published", async () => {
    const bad = {
      name: "Broken",
      statuses: STATUSES([["ONE", "start"], ["TWO", "start"], ["LOST", "working"], ["OK", "approved"], ["END", "done"]]),
      steps: [STEP("go", "ONE", "OK"), STEP("finish", "OK", "END"), STEP("loop", "TWO", "TWO")],
    };
    const saved = await admin.put("/workflows/request", bad);
    assert.equal(saved.status, 200);
    assert.ok(saved.body.problems.some((p) => /exactly one status of kind "start"/.test(p)));
    assert.ok(saved.body.problems.some((p) => /same status/.test(p)));
    const refused = await admin.post("/workflows/request/publish", {});
    assert.equal(refused.status, 400);
    assert.ok(refused.body.details.problems.length >= 2);
    // the published workflow is untouched
    assert.equal((await admin.get("/workflows/request")).body.published.version, 1);
  });

  test("the rules refuse a workflow that breaks them: only an approved status can be promoted or released, final statuses have no way out", async () => {
    const wf = {
      name: "Rule breaker",
      statuses: STATUSES([["NEW", "start"], ["MID", "working"], ["DONE", "done"], ["OK", "approved"]]),
      steps: [STEP("a", "NEW", "MID"), STEP("b", "MID", "DONE"), STEP("c", "MID", "OK"), STEP("d", "DONE", "OK")],
    };
    const saved = await admin.put("/workflows/request", wf);
    assert.ok(saved.body.problems.some((p) => /becomes "done" \(promoted\) only from an "approved"/.test(p)));
    assert.ok(saved.body.problems.some((p) => /which is final/.test(p)));
    const order = await admin.put("/workflows/order", { name: "No release", statuses: STATUSES([["NEW", "start"], ["OK", "approved"]]), steps: [STEP("a", "NEW", "OK")] });
    assert.ok(order.body.problems.some((p) => /status of kind "released"/.test(p)));
  });

  test("a customer defines its own request workflow with its own statuses; records follow it and promotion still raises the order", async () => {
    await publish("request", {
      name: "Intake and triage",
      statuses: STATUSES([["INTAKE", "start"], ["TRIAGE", "decision"], ["GO", "approved"], ["NOGO", "closed-negative"], ["CONVERTED", "done"]]),
      steps: [
        STEP("hand_over", "INTAKE", "TRIAGE"),
        STEP("go", "TRIAGE", "GO", { guard: "board" }),
        STEP("no_go", "TRIAGE", "NOGO", { guard: "board", requires_reason: true }),
        STEP("convert", "GO", "CONVERTED"),
      ],
    });
    const req = (await admin.post("/requests", { title: "Own workflow", category: "DESIGN" })).body;
    assert.equal(req.status, "INTAKE");
    assert.equal((await admin.get(`/requests/${req.request_ref}`)).body.status_kind, "start");

    const steps = (await admin.get(`/requests/${req.request_ref}/steps`)).body;
    assert.deepEqual(steps.steps.map((t) => t.code), ["hand_over"]);
    // the fixed verbs of the old template do not exist in this workflow
    assert.equal((await admin.post(`/requests/${req.request_ref}/submit`, {})).status, 409);

    assert.equal((await admin.post(`/requests/${req.request_ref}/steps/hand_over`, {})).body.status, "TRIAGE");
    // the requester cannot take the board's step; someone else can, and rejecting needs a reason
    assert.equal((await admin.post(`/requests/${req.request_ref}/steps/go`, {})).status, 403);
    raisedBy("change_requests", req.id, otherUserId());
    assert.equal((await admin.post(`/requests/${req.request_ref}/steps/no_go`, {})).status, 400);
    assert.equal((await admin.post(`/requests/${req.request_ref}/steps/go`, {})).body.status, "GO");
    const converted = await admin.post(`/requests/${req.request_ref}/steps/convert`, {});
    assert.equal(converted.status, 200);
    assert.equal(converted.body.status, "CONVERTED");
    assert.equal(converted.body.order.status, "DRAFT", "moving an approved request into a done status raised the change order");
    const history = (await admin.get(`/requests/${req.request_ref}/history`)).body.items.sort((a, b) => a.id - b.id);
    assert.deepEqual(history.filter((h) => h.action === "STATUS_CHANGED").map((h) => h.details.step), ["hand_over", "go", "convert"]);
  });

  test("a record keeps the workflow version it started on", async () => {
    const old = (await admin.post("/requests", { title: "Started on the intake workflow", category: "DESIGN" })).body;
    const v = (await admin.get(`/requests/${old.request_ref}/steps`)).body.workflow.version;
    await publish("request", {
      name: "Next version",
      statuses: STATUSES([["OPEN", "start"], ["REVIEW", "decision"], ["OK", "approved"], ["PROMOTED", "done"]]),
      steps: [STEP("send", "OPEN", "REVIEW"), STEP("pass", "REVIEW", "OK", { guard: "board" }), STEP("promote_it", "OK", "PROMOTED")],
    });
    assert.equal((await admin.get(`/requests/${old.request_ref}/steps`)).body.workflow.version, v, "the record still follows its own version");
    assert.equal((await admin.get(`/requests/${old.request_ref}/steps`)).body.steps[0].code, "hand_over");
    const fresh = (await admin.post("/requests", { title: "Started on the new one", category: "DESIGN" })).body;
    assert.equal(fresh.status, "OPEN");
  });

  test("another customer is not affected by a customer's workflow", async () => {
    run(db, "INSERT INTO organizations (code, name, kind, status) VALUES ('wf-other', 'Other customer', 'tenant', 'active')", []);
    const other = Number(queryOne(db, "SELECT id FROM organizations WHERE code = 'wf-other'").id);
    run(db, "UPDATE organizations SET tenant_id = id WHERE id = ?", [other]);
    const wf = await Process.publishedWorkflowAsync(db, other, "request");
    assert.deepEqual(wf.statuses.map((s) => s.code), ["DRAFT", "SUBMITTED", "SCREENING", "APPROVED", "REJECTED", "WITHDRAWN", "PROMOTED"]);
    assert.equal(wf.tenant_id, other);
  });

  test("a skip names what it skips, needs a reason, and waits for a second person holding the approver role", async () => {
    await publish("order", {
      name: "Order with an emergency path",
      statuses: STATUSES([["DRAFT", "start"], ["REVIEW", "decision"], ["READY", "approved"], ["LIVE", "released"], ["DROPPED", "closed-negative"]]),
      steps: [
        STEP("submit", "DRAFT", "REVIEW", { verb: "submit" }),
        STEP("approve", "REVIEW", "READY", { verb: "approve", guard: "board" }),
        STEP("go_live", "READY", "LIVE", { verb: "release", guard: "execute" }),
        STEP("emergency", "DRAFT", "READY", { is_skip: true, skips: ["submit", "approve"], approval_roles: ["platform.admin"], guard: "board" }),
        STEP("drop", "DRAFT", "DROPPED", { verb: "cancel" }),
      ],
    });
    const order = (await admin.post("/orders", { title: "Emergency change" })).body;
    raisedBy("change_orders", order.id, otherUserId());
    await admin.post(`/orders/${order.order_ref}/affected-items`, { object_type: "pdm_item", object_id: "DEMO-SEAL-004", disposition: "NEW_REVISION" });

    // a skip always needs a reason
    assert.equal((await admin.post(`/orders/${order.order_ref}/steps/emergency`, {})).status, 400);
    // with a reason it only asks: the order does not move, and asking twice is refused
    const asked = await admin.post(`/orders/${order.order_ref}/steps/emergency`, { reason: "Line down, customer shipment at risk" });
    assert.equal(asked.status, 200);
    assert.equal(asked.body.status, "DRAFT");
    assert.ok(asked.body.pending_approval, "it is waiting for approval");
    assert.equal((await admin.post(`/orders/${order.order_ref}/steps/emergency`, { reason: "Line down, customer shipment at risk" })).status, 409);

    // the person who asked cannot approve it; a reader cannot either
    const id = asked.body.pending_approval.id;
    assert.equal((await admin.post(`/approvals/${id}/decide`, { decision: "approved" })).status, 403);
    assert.equal((await reader.post(`/approvals/${id}/decide`, { decision: "approved" })).status, 403);
    assert.equal((await second.get("/approvals")).body.items.find((a) => a.id === id).can_decide, true);

    const done = await second.post(`/approvals/${id}/decide`, { decision: "approved" });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.row.status, "READY");

    // history says it was skipped, what was skipped, who asked, who approved and why
    const history = (await admin.get(`/orders/${order.order_ref}/history`)).body.items;
    const skip = history.find((h) => h.action === "STEP_SKIPPED");
    assert.deepEqual(skip.details.skipped, ["submit", "approve"]);
    assert.equal(skip.details.reason, "Line down, customer shipment at risk");
    assert.ok(skip.details.approved_by && skip.details.requested_by && skip.details.approved_by !== skip.details.requested_by);
    assert.ok(history.some((h) => h.action === "STEP_REQUESTED"));

    // entering the released status is the release, whatever the customer called it: effectivity and the baseline are created
    const live = await admin.post(`/orders/${order.order_ref}/steps/go_live`, {});
    assert.equal(live.status, 200, JSON.stringify(live.body));
    assert.equal(live.body.status, "LIVE");
    assert.ok(live.body.baseline_id, "the baseline was created");
    assert.equal(live.body.effectivity.length, 1);
    assert.equal(live.body.effectivity[0].error, undefined);
    assert.ok(live.body.warnings.length === 0);
  });

  test("a rejected approval leaves the record where it was and says why", async () => {
    const order = (await admin.post("/orders", { title: "Skip refused" })).body;
    raisedBy("change_orders", order.id, otherUserId());
    const asked = await admin.post(`/orders/${order.order_ref}/steps/emergency`, { reason: "Needed urgently please" });
    const id = asked.body.pending_approval.id;
    assert.equal((await second.post(`/approvals/${id}/decide`, { decision: "rejected" })).status, 400, "a refusal needs a reason");
    assert.equal((await second.post(`/approvals/${id}/decide`, { decision: "rejected", reason: "Not an emergency" })).status, 200);
    assert.equal((await admin.get(`/orders/${order.order_ref}`)).body.status, "DRAFT");
    assert.ok((await admin.get(`/orders/${order.order_ref}/history`)).body.items.some((h) => h.action === "STEP_REJECTED" && h.details.reason === "Not an emergency"));
    assert.equal((await admin.post(`/approvals/${id}/decide`, { decision: "approved" })).status, 400, "an approval is decided once");
  });

  test("a step limited to a role cannot be taken by someone without it", async () => {
    await publish("notice", {
      name: "Notice with a controlled release",
      statuses: STATUSES([["DRAFT", "start"], ["SENT", "working"], ["CLOSED", "done"]]),
      steps: [STEP("send", "DRAFT", "SENT", { verb: "issue", roles: ["platform.admin"] }), STEP("close", "SENT", "CLOSED", { verb: "acknowledge" })],
    });
    const orders = (await admin.get("/orders")).body.items;
    const released = orders.find((o) => o.status_kind === "released");
    assert.ok(released, "an order is in a released status");
    const notice = (await admin.post("/notices", { change_order_id: released.id })).body;
    const offered = await admin.get(`/notices/${notice.notice_ref}/steps`);
    assert.deepEqual(offered.body.steps.map((t) => t.code), ["send"], "the person with the role is offered the step");
    assert.ok([403, 404].includes((await reader.post(`/notices/${notice.notice_ref}/steps/send`, {})).status), "someone without the role cannot take it");
    assert.equal((await admin.post(`/notices/${notice.notice_ref}/steps/send`, {})).body.status, "SENT");
  });

  test("my work lists what is in front of the board in the customer's own statuses", async () => {
    const wf = await Process.publishedWorkflowAsync(db, tenant, "order");
    const queue = await Process.boardQueueStatusesAsync(db, tenant, "order");
    assert.deepEqual(queue, ["REVIEW"], `board steps start from REVIEW only (skips are not queue work), got ${queue} in ${wf.name}`);
  });
});

describe("a customer's first workflow is created once, however many requests arrive together", () => {
  test("concurrent first requests all get the same complete workflow", async () => {
    const dbx = openTestDatabase();
    migrate(dbx);
    seedDatabase(dbx);
    try {
      const fresh = Number(run(dbx, "INSERT INTO organizations (code, name, kind, status) VALUES ('wf-race', 'Race customer', 'tenant', 'active')", []).lastInsertId);
      run(dbx, "UPDATE organizations SET tenant_id = id WHERE id = ?", [fresh]);
      const results = await Promise.all(Array.from({ length: 8 }, () => Process.publishedWorkflowAsync(dbx, fresh, "request")));
      assert.equal(new Set(results.map((w) => w.id)).size, 1, "one workflow, not one per request");
      for (const w of results) {
        assert.ok(w.statuses.length === 7 && w.steps.length === 10, "complete: every request sees all its statuses and steps");
        assert.equal(Process.startStatus(w), "DRAFT");
      }
      const rows = queryAll(dbx, "SELECT state FROM change_workflows WHERE tenant_id = ? AND record_kind = 'request'", [fresh]);
      assert.deepEqual(rows.map((r) => r.state), ["published"], "no leftovers");
    } finally {
      dbx.close();
    }
  });
});
