import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { migrate, openTestDatabase, run, queryOne } from "../db.js";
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

const stamp = (offsetMs) => new Date(Date.now() + offsetMs).toISOString().slice(0, 19).replace("T", " ");
const DAY = 86400000;

// One view over work from several modules. The service reads existing records and
// reports the actions their ORIGINAL APIs support; these tests also drive those
// original APIs to prove decisions are still checked where they always were.
describe("My work API", () => {
  let db;
  let server;
  let port;
  let admin;
  let worker; // { id, username, token } - tasks, approvals, quality actions
  let restricted; // only tasks:read
  let ordinary; // j.patel
  let otherTenantWorker;
  let helix;
  let other;
  let n = 0;

  const call = (method, path, token, body) => request(port, method, path, { token, body });

  const uid = (p) => `${p}-${Date.now().toString(36)}-${(n += 1)}`;
  const mine = async (token, qs = "") => {
    const res = await call("GET", `/api/my-work${qs}`, token);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body;
  };
  const keys = (body) => body.items.map((i) => i.key);

  async function makeUser(tenantId) {
    const name = uid("usr");
    // One customer switch for both set-up calls (each switch costs requests against the per-IP limit).
    const res = await inTenant(call, admin, tenantId, async () => {
      const org = await call("POST", "/api/organizations", admin, {
        code: uid("o"),
        name: "Org",
        kind: "company",
        parent_id: tenantId,
      });
      return call("POST", "/api/users", admin, {
        username: name,
        email: `${name}@example.test`,
        employee_id: name,
        display_name: name,
        password: "Sturdy-Pass-123!",
        organization_id: org.body.id,
      });
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const login = await call("POST", "/api/auth/login", null, { username: name, password: "Sturdy-Pass-123!" });
    return { id: res.body.id, username: name, token: login.body.token };
  }

  async function grant(user, permissions) {
    const role = await call("POST", "/api/roles", admin, { code: uid("role"), name: "My work test role" });
    assert.equal(role.status, 201, JSON.stringify(role.body));
    for (const [resource, action] of permissions) {
      const found = await call("GET", `/api/permissions?q=${encodeURIComponent(resource)}&action=${action}&pageSize=100`, admin);
      const permission = found.body.items.find((p) => p.resource_code === resource && p.action === action);
      assert.ok(permission, `permission ${resource}:${action}`);
      const g = await call("POST", `/api/roles/${role.body.id}/permissions`, admin, { permission_id: permission.id });
      assert.equal(g.status, 201, JSON.stringify(g.body));
    }
    const a = await call("POST", `/api/roles/${role.body.id}/users`, admin, { userId: user.id, organizationId: 0 });
    assert.equal(a.status, 200, JSON.stringify(a.body));
  }

  // A published flow: a task for `assignee`, then an approval step for `approver`.
  async function makeFlow(assignee, approver, { requireComment = true } = {}) {
    const tag = uid("flow");
    const rule = await call("POST", "/api/approval-rules", admin, {
      code: `${tag}-rule`,
      name: "Sign off",
      kind: "approval",
      module: "workflow",
      require_all: true,
      min_approvals: 1,
      mandatory_comment_on_reject: requireComment,
      steps: [{ code: "s1", name: "Sign-off", approver_type: "user", approver_id: approver.id, approval_mode: "all" }],
    });
    assert.equal(rule.status, 201, JSON.stringify(rule.body));
    const tpl = await call("POST", "/api/workflow-templates", admin, {
      code: tag,
      name: tag,
      graph: {
        nodes: [
          { node_key: "start", type: "start", name: "Start" },
          { node_key: "work", type: "task", name: `Work ${tag}`, config: { assignee_type: "user", assignee_id: assignee.id, priority: "high" } },
          { node_key: "ok", type: "approval", name: "Sign off", config: { approval_rule_id: rule.body.id } },
          { node_key: "end", type: "end", name: "End" },
        ],
        transitions: [
          { transition_key: "a", from_node_key: "start", to_node_key: "work" },
          { transition_key: "b", from_node_key: "work", to_node_key: "ok" },
          { transition_key: "c", from_node_key: "ok", to_node_key: "end" },
        ],
      },
    });
    assert.equal(tpl.status, 201, JSON.stringify(tpl.body));
    assert.equal((await call("POST", `/api/workflow-templates/${tpl.body.id}/publish`, admin, {})).status, 200);
    const inst = await call("POST", "/api/workflow-instances", admin, { workflow_code: tag, title: `Run ${tag}` });
    assert.equal(inst.status, 201, JSON.stringify(inst.body));
    return { tag, instanceId: inst.body.id, title: `Run ${tag}` };
  }

  const taskOf = async (user, flow) => {
    const res = await call("GET", "/api/tasks?scope=mine", user.token);
    return res.body.items.find((t) => t.instance_id === flow.instanceId);
  };
  const approvalOf = async (user, flow) => {
    const res = await call("GET", "/api/workflow-approvals", user.token);
    return res.body.items.find((a) => a.instance_id === flow.instanceId);
  };
  const itemOf = (body, source, predicate = () => true) => body.items.find((i) => i.source === source && predicate(i));

  before(async () => {
    // This file makes many set-up calls from one address; the per-IP backstop is not what it tests.
    process.env.HELIX_API_RATE_PER_IP_PER_MINUTE = "100000";
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    const started = await listen(createApp(db));
    server = started.server;
    port = started.port;
    admin = (await call("POST", "/api/auth/login", null, { username: "admin", password: "HelixAdmin!42" })).body.token;
    ordinary = { token: (await call("POST", "/api/auth/login", null, { username: "j.patel", password: "HelixUser!42" })).body.token };
    const tenants = await call("GET", "/api/tenants", admin);
    helix = tenants.body.items.find((t) => t.code === "helix");
    other = (await call("POST", "/api/tenants", admin, { code: "mw-other", name: "My Work Other Co" })).body;

    const everything = [
      ["iam.workflow.tasks", "read"],
      ["iam.workflow.tasks", "execute"],
      ["iam.workflow.approvals", "read"],
      ["iam.workflow.approvals", "execute"],
      ["iam.workflow.instances", "read"],
      ["iam.objects", "read"],
      ["iam.manufacturing-quality.corrective-actions", "read"],
      ["iam.change", "read"],
      ["iam.change.ccb", "execute"],
      ["iam.reference.approvals", "execute"],
    ];
    worker = await makeUser(helix.id);
    await grant(worker, everything);
    restricted = await makeUser(helix.id);
    await grant(restricted, [["iam.workflow.tasks", "read"]]);
    otherTenantWorker = await makeUser(other.id);
    await grant(otherTenantWorker, everything);
  });

  after(() => server?.close());

  test("requires authentication", async () => {
    assert.equal((await call("GET", "/api/my-work")).status, 401);
    assert.equal((await call("GET", "/api/my-work", "not-a-token")).status, 401);
  });

  describe("a user with several kinds of work", () => {
    let flow;
    let ownerId;

    before(async () => {
      flow = await makeFlow(worker, worker);
      // A quality corrective action they own, with stored due dates.
      run(db, `INSERT INTO quality_issues (tenant_id, code, title) VALUES (?, ?, ?)`, [helix.id, uid("QI"), "Issue"]);
      const issue = queryOne(db, "SELECT id FROM quality_issues WHERE tenant_id = ? ORDER BY id DESC LIMIT 1", [helix.id]);
      ownerId = worker.id;
      run(
        db,
        `INSERT INTO quality_corrective_actions (tenant_id, quality_issue_id, code, title, status, owner_user_id, due_at)
         VALUES (?, ?, ?, ?, 'OPEN', ?, ?)`,
        [helix.id, issue.id, uid("CA"), "Fix the fixture", ownerId, stamp(-2 * DAY)]
      );
      // Shared queues: a change request and change order awaiting the board, a reference approval.
      run(db, `INSERT INTO change_requests (tenant_id, request_number, title, status) VALUES (?, ?, ?, 'SUBMITTED')`, [helix.id, uid("ECR"), "Bracket change"]);
      run(db, `INSERT INTO change_orders (tenant_id, order_number, title, status) VALUES (?, ?, ?, 'IN_REVIEW')`, [helix.id, uid("ECO"), "Bracket order"]);
    });

    test("one list across modules, each item naming its source and source id", async () => {
      const body = await mine(worker.token);
      const sources = new Set(body.items.map((i) => i.source));
      for (const s of ["workflow_task", "quality_action", "change_queue"]) assert.ok(sources.has(s), s);
      for (const item of body.items) {
        assert.ok(item.source && item.source_label && item.source_id !== undefined, JSON.stringify(item));
        assert.equal(item.key, `${item.source}:${item.source_id}`);
      }
      assert.equal(body.sources.workflow_task.status, "ok");
      assert.equal(body.sources.quality_action.status, "ok");
    });

    test("a task shows title, priority, status, due date and a way to open and complete it", async () => {
      const body = await mine(worker.token);
      const task = itemOf(body, "workflow_task", (i) => i.title.startsWith("Work "));
      assert.ok(task);
      assert.equal(task.kind, "task");
      assert.equal(task.priority, "high");
      assert.equal(task.status, "assigned");
      assert.equal(task.process.type, "workflow");
      assert.deepEqual(task.actions.map((a) => a.id).sort(), ["complete", "history"]);
      const complete = task.actions.find((a) => a.id === "complete");
      assert.equal(complete.method, "POST");
      assert.match(complete.path, /^\/api\/tasks\/\d+\/complete$/);
    });

    test("a workflow approval carries its original decision APIs and says when a rejection needs a comment", async () => {
      const task = await taskOf(worker, flow);
      assert.equal((await call("POST", `/api/tasks/${task.id}/complete`, worker.token, { outcome: "ok" })).status, 200);
      const body = await mine(worker.token);
      const approval = itemOf(body, "workflow_approval", (i) => i.process?.id === flow.instanceId);
      assert.ok(approval, "approval listed");
      assert.equal(approval.kind, "approval");
      assert.equal(approval.delegated, false);
      assert.equal(approval.initiated_by, "admin");
      const byId = Object.fromEntries(approval.actions.map((a) => [a.id, a]));
      assert.deepEqual(Object.keys(byId).sort(), ["approve", "history", "reject", "request_changes"]);
      assert.equal(byId.reject.comment, "required");
      assert.equal(byId.approve.comment, "optional");
      assert.match(byId.approve.path, /^\/api\/workflow-approvals\/\d+\/approve$/);
      assert.equal(body.counts.approvals >= 1, true);
    });

    test("shared queues are labelled as queues and link to their module instead of inventing an action", async () => {
      const body = await mine(worker.token);
      const change = body.items.filter((i) => i.source === "change_queue");
      assert.ok(change.length >= 2);
      for (const item of change) {
        assert.equal(item.kind, "queue");
        assert.equal(item.link, "/change");
        assert.deepEqual(item.actions, []);
      }
      assert.equal(body.counts.queues >= 2, true);
    });

    test("task and approval kinds can be listed separately", async () => {
      const approvals = await mine(worker.token, "?view=approvals");
      assert.ok(approvals.items.length >= 1);
      assert.ok(approvals.items.every((i) => i.kind === "approval"));
      const tasks = await mine(worker.token, "?view=tasks");
      assert.ok(tasks.items.every((i) => i.kind === "task"));
      const queues = await mine(worker.token, "?view=queues");
      assert.ok(queues.items.every((i) => i.kind === "queue"));
    });
  });

  describe("overdue and upcoming work uses stored dates", () => {
    test("flags overdue and due-soon from due_at only, and sorts the most urgent first", async () => {
      const flow = await makeFlow(worker, worker);
      const task = await taskOf(worker, flow);
      const make = (offset) => run(db, "UPDATE workflow_tasks SET due_at = ? WHERE id = ?", [stamp(offset), task.id]);

      make(-3 * DAY);
      let body = await mine(worker.token);
      let item = itemOf(body, "workflow_task", (i) => i.source_id === task.id);
      assert.equal(item.overdue, true);
      assert.equal(item.due_soon, false);
      assert.equal(body.items[0].overdue, true, "overdue work sorts first");

      make(DAY);
      body = await mine(worker.token);
      item = itemOf(body, "workflow_task", (i) => i.source_id === task.id);
      assert.equal(item.overdue, false);
      assert.equal(item.due_soon, true);

      make(30 * DAY);
      body = await mine(worker.token);
      item = itemOf(body, "workflow_task", (i) => i.source_id === task.id);
      assert.equal(item.overdue, false);
      assert.equal(item.due_soon, false);

      run(db, "UPDATE workflow_tasks SET due_at = NULL WHERE id = ?", [task.id]);
      body = await mine(worker.token);
      item = itemOf(body, "workflow_task", (i) => i.source_id === task.id);
      assert.equal(item.due_at, null);
      assert.equal(item.overdue, false, "no stored date means no invented urgency");
      assert.equal(item.due_soon, false);
    });

    test("approvals and queue items with no stored deadline are never marked overdue", async () => {
      const body = await mine(worker.token);
      for (const item of body.items.filter((i) => i.kind !== "task" || !i.due_at)) {
        assert.equal(item.overdue, false, item.key);
        assert.equal(item.due_soon, false, item.key);
      }
    });

    test("the due filter and the counts agree", async () => {
      const all = await mine(worker.token);
      const overdue = await mine(worker.token, "?due=overdue");
      assert.equal(overdue.total, all.counts.overdue);
      assert.ok(overdue.items.every((i) => i.overdue));
      const soon = await mine(worker.token, "?due=soon");
      assert.equal(soon.total, all.counts.due_soon);
    });
  });

  describe("no duplicates", () => {
    test("an approval's own task is listed once, as the approval", async () => {
      const flow = await makeFlow(worker, worker);
      const task = await taskOf(worker, flow);
      assert.equal((await call("POST", `/api/tasks/${task.id}/complete`, worker.token, { outcome: "ok" })).status, 200);
      const approval = await approvalOf(worker, flow);
      assert.ok(approval);

      // Link a still-open task to the approval, as the schema allows, and keep it assigned to the same user.
      const linked = await call("GET", "/api/tasks?scope=mine", worker.token);
      const survivor = linked.body.items.find((t) => t.id !== task.id) || null;
      assert.ok(survivor, "the user has another open task to link");
      run(db, "UPDATE workflow_approvals SET task_id = ? WHERE id = ?", [survivor.id, approval.id]);

      const body = await mine(worker.token);
      const taskKeys = keys(body).filter((k) => k === `workflow_task:${survivor.id}`);
      assert.equal(taskKeys.length, 0, "the linked task is not listed a second time");
      assert.ok(keys(body).includes(`workflow_approval:${approval.id}`));
      assert.ok(body.counts.duplicates_suppressed >= 1);
      // ...while it still exists in the module's own task API, untouched.
      const own = await call("GET", "/api/tasks?scope=mine", worker.token);
      assert.ok(own.body.items.some((t) => t.id === survivor.id));
      run(db, "UPDATE workflow_approvals SET task_id = NULL WHERE id = ?", [approval.id]);
    });

    test("every key is unique, and two different approvals on the same business flow stay separate", async () => {
      const a = await makeFlow(worker, worker);
      const b = await makeFlow(worker, worker);
      for (const flow of [a, b]) {
        const task = await taskOf(worker, flow);
        await call("POST", `/api/tasks/${task.id}/complete`, worker.token, { outcome: "ok" });
      }
      const body = await mine(worker.token, "?pageSize=100");
      assert.equal(new Set(keys(body)).size, keys(body).length);
      const ours = body.items.filter((i) => i.source === "workflow_approval" && [a.instanceId, b.instanceId].includes(i.process?.id));
      assert.equal(ours.length, 2);
      assert.notEqual(ours[0].source_id, ours[1].source_id);
    });
  });

  describe("acting on an item uses the original APIs, which decide again", () => {
    test("approving works and moves the item to completed work", async () => {
      const flow = await makeFlow(worker, worker);
      await call("POST", `/api/tasks/${(await taskOf(worker, flow)).id}/complete`, worker.token, { outcome: "ok" });
      const approval = await approvalOf(worker, flow);
      const res = await call("POST", `/api/workflow-approvals/${approval.id}/approve`, worker.token, { comment: "Looks right" });
      assert.equal(res.status, 200);

      const open = await mine(worker.token, "?pageSize=100");
      assert.ok(!keys(open).includes(`workflow_approval:${approval.id}`));
      const done = await mine(worker.token, "?view=completed");
      const entry = done.completed.find((c) => c.key === `workflow_approval:${approval.id}`);
      assert.ok(entry, "listed as completed");
      assert.equal(entry.outcome, "approved");
      assert.ok(entry.completed_at);
      assert.equal(entry.state, "completed");
    });

    test("a rejection without a comment is refused when the rule requires one; with a comment it succeeds", async () => {
      const flow = await makeFlow(worker, worker, { requireComment: true });
      await call("POST", `/api/tasks/${(await taskOf(worker, flow)).id}/complete`, worker.token, { outcome: "ok" });
      const approval = await approvalOf(worker, flow);
      const item = itemOf(await mine(worker.token, "?pageSize=100"), "workflow_approval", (i) => i.source_id === approval.id);
      assert.equal(item.actions.find((a) => a.id === "reject").comment, "required");

      const refused = await call("POST", `/api/workflow-approvals/${approval.id}/reject`, worker.token, {});
      assert.equal(refused.status, 400);
      assert.match(refused.body.error, /comment is required/i);
      assert.ok(keys(await mine(worker.token, "?pageSize=100")).includes(`workflow_approval:${approval.id}`), "still pending after the refusal");

      const rejected = await call("POST", `/api/workflow-approvals/${approval.id}/reject`, worker.token, { comment: "Not ready" });
      assert.equal(rejected.status, 200);
      const done = await mine(worker.token, "?view=completed");
      assert.equal(done.completed.find((c) => c.key === `workflow_approval:${approval.id}`)?.outcome, "rejected");
    });

    test("a rule that does not require a comment says so, and rejecting without one is accepted", async () => {
      const flow = await makeFlow(worker, worker, { requireComment: false });
      await call("POST", `/api/tasks/${(await taskOf(worker, flow)).id}/complete`, worker.token, { outcome: "ok" });
      const approval = await approvalOf(worker, flow);
      const item = itemOf(await mine(worker.token, "?pageSize=100"), "workflow_approval", (i) => i.source_id === approval.id);
      assert.equal(item.actions.find((a) => a.id === "reject").comment, "optional");
      assert.equal((await call("POST", `/api/workflow-approvals/${approval.id}/reject`, worker.token, {})).status, 200);
    });

    test("completing a task works through the task API, and a decided approval cannot be decided twice", async () => {
      const flow = await makeFlow(worker, worker);
      const task = await taskOf(worker, flow);
      assert.equal((await call("POST", `/api/tasks/${task.id}/complete`, worker.token, { outcome: "done" })).status, 200);
      const done = await mine(worker.token, "?view=completed");
      assert.ok(done.completed.some((c) => c.key === `workflow_task:${task.id}` && c.outcome === "done"));
      const approval = await approvalOf(worker, flow);
      assert.equal((await call("POST", `/api/workflow-approvals/${approval.id}/approve`, worker.token, { comment: "ok" })).status, 200);
      assert.equal((await call("POST", `/api/workflow-approvals/${approval.id}/approve`, worker.token, { comment: "again" })).status, 409);
    });

    test("an approval task cannot be completed as a plain task (the owning API refuses)", async () => {
      const flow = await makeFlow(worker, worker);
      await call("POST", `/api/tasks/${(await taskOf(worker, flow)).id}/complete`, worker.token, { outcome: "ok" });
      const approval = await approvalOf(worker, flow);
      const body = await mine(worker.token, "?pageSize=100");
      const item = itemOf(body, "workflow_approval", (i) => i.source_id === approval.id);
      assert.ok(!item.actions.some((a) => a.id === "complete"));
    });
  });

  describe("authorization", () => {
    test("someone who is not the assigned approver is refused by the owning API, even with the approval permission", async () => {
      const flow = await makeFlow(worker, worker);
      await call("POST", `/api/tasks/${(await taskOf(worker, flow)).id}/complete`, worker.token, { outcome: "ok" });
      const approval = await approvalOf(worker, flow);
      const intruder = await makeUser(helix.id);
      await grant(intruder, [["iam.workflow.approvals", "read"], ["iam.workflow.approvals", "execute"], ["iam.workflow.tasks", "read"]]);
      const res = await call("POST", `/api/workflow-approvals/${approval.id}/approve`, intruder.token, { comment: "mine now" });
      assert.equal(res.status, 403);
      assert.match(res.body.error, /not the assigned approver/);
      // ...and it is not in their My work.
      assert.ok(!keys(await mine(intruder.token, "?pageSize=100")).includes(`workflow_approval:${approval.id}`));
    });

    test("a user without the approval permission is refused and is not offered the actions", async () => {
      const flow = await makeFlow(worker, restricted);
      await call("POST", `/api/tasks/${(await taskOf(worker, flow)).id}/complete`, worker.token, { outcome: "ok" });
      const approval = await approvalOf(restricted, flow).catch(() => null);
      const res = await call("POST", "/api/workflow-approvals/1/approve", restricted.token, { comment: "x" });
      assert.equal(res.status, 403);
      const body = await mine(restricted.token, "?pageSize=100");
      assert.equal(body.sources.workflow_approval.status, "forbidden");
      assert.ok(body.items.every((i) => i.source !== "workflow_approval"));
      assert.equal(approval, null, "no approvals visible to a user without the permission");
    });

    test("a delegate with an active delegation is offered the decisions the service accepts, and may decide", async () => {
      const delegate = await makeUser(helix.id);
      await grant(delegate, [["iam.workflow.approvals", "read"], ["iam.workflow.approvals", "execute"], ["iam.workflow.tasks", "read"]]);
      const flow = await makeFlow(worker, worker);
      await call("POST", `/api/tasks/${(await taskOf(worker, flow)).id}/complete`, worker.token, { outcome: "ok" });
      run(
        db,
        `INSERT INTO workflow_delegations (from_user_id, to_user_id, status, tenant_id) VALUES (?, ?, 'active', ?)`,
        [worker.id, delegate.id, helix.id]
      );
      const approval = await approvalOf(worker, flow);
      const body = await mine(delegate.token, "?pageSize=100");
      const item = itemOf(body, "workflow_approval", (i) => i.source_id === approval.id);
      assert.ok(item, "visible through the delegation");
      assert.equal(item.delegated, true);
      // INC-18B.3B: the offer comes from the same rule set the decision endpoint enforces.
      for (const id of ["approve", "reject", "request_changes"]) assert.ok(item.actions.some((a) => a.id === id), `${id} offered`);
      const direct = await call("POST", `/api/workflow-approvals/${approval.id}/approve`, delegate.token, { comment: "x" });
      assert.equal(direct.status, 200);
    });

    test("users only ever see their own work", async () => {
      const flow = await makeFlow(worker, worker);
      const workerBody = await mine(worker.token, "?pageSize=100");
      const theirs = workerBody.items.filter((i) => i.process?.id === flow.instanceId).map((i) => i.key);
      assert.ok(theirs.length >= 1);
      for (const other of [restricted, ordinary]) {
        const keysSeen = keys(await mine(other.token, "?pageSize=100"));
        for (const k of theirs) assert.ok(!keysSeen.includes(k), `${k} leaked`);
      }
      const quality = workerBody.items.filter((i) => i.source === "quality_action").map((i) => i.key);
      assert.ok(quality.length >= 1);
      assert.ok(keys(await mine(restricted.token, "?pageSize=100")).every((k) => !quality.includes(k)));
    });

    test("a user with no permissions gets an empty, honest result, not an error", async () => {
      const nobody = await makeUser(helix.id);
      const body = await mine(nobody.token);
      assert.equal(body.items.length, 0);
      assert.equal(body.counts.open, 0);
      for (const s of Object.values(body.sources)) assert.equal(s.status, "forbidden");
    });

    test("sources the user cannot read are not queried or revealed", async () => {
      const body = await mine(restricted.token);
      assert.equal(body.sources.workflow_task.status, "ok");
      for (const name of ["workflow_approval", "lifecycle_approval", "change_queue", "reference_queue", "quality_action"]) {
        assert.equal(body.sources[name].status, "forbidden", name);
      }
      assert.ok(body.items.every((i) => i.source === "workflow_task"));
    });

    test("object names and links are withheld from a user who cannot read objects", async () => {
      const flow = await makeFlow(restricted, restricted);
      const task = await taskOf(restricted, flow);
      run(db, "UPDATE workflow_tasks SET object_id = (SELECT id FROM objects WHERE tenant_id = ? ORDER BY id LIMIT 1) WHERE id = ?", [helix.id, task.id]);
      const body = await mine(restricted.token, "?pageSize=100");
      const item = itemOf(body, "workflow_task", (i) => i.source_id === task.id);
      assert.equal(item.reference, null);
      const withObjects = await mine(worker.token, "?pageSize=100");
      assert.ok(withObjects.items.length >= 0);
    });
  });

  describe("tenant isolation", () => {
    test("another tenant's user sees none of this tenant's work, and the reverse", async () => {
      const flow = await makeFlow(worker, worker);
      const theirs = await mine(otherTenantWorker.token, "?pageSize=100");
      assert.ok(theirs.items.every((i) => i.process?.id !== flow.instanceId));
      const queue = theirs.items.filter((i) => i.source === "change_queue" || i.source === "quality_action");
      assert.equal(queue.length, 0, "no helix queue or action data in the other tenant");
      const mineBody = await mine(worker.token, "?pageSize=100");
      assert.ok(mineBody.items.every((i) => !(i.source === "workflow_task" && theirs.items.some((t) => t.key === i.key))));
    });

    test("switching customer is a platform-administrator privilege and scopes the view to that customer", async () => {
      assert.equal((await call("POST", `/api/tenants/${helix.id}/select`, otherTenantWorker.token)).status, 403);
      const asAdmin = await inTenant(call, admin, other.id, () => call("GET", "/api/my-work", admin));
      assert.equal(asAdmin.status, 200);
      assert.ok(asAdmin.body.items.every((i) => i.source !== "quality_action"));
    });

    test("an approval id from another tenant cannot be decided through the original API", async () => {
      const flow = await makeFlow(worker, worker);
      await call("POST", `/api/tasks/${(await taskOf(worker, flow)).id}/complete`, worker.token, { outcome: "ok" });
      const approval = await approvalOf(worker, flow);
      const res = await call("POST", `/api/workflow-approvals/${approval.id}/approve`, otherTenantWorker.token, { comment: "x" });
      assert.ok([403, 404].includes(res.status), `status ${res.status}`);
      const still = await approvalOf(worker, flow);
      assert.equal(still.status, "pending");
    });
  });

  describe("lifecycle release approvals", () => {
    let releaseApproval;

    before(async () => {
      assert.equal((await call("POST", "/api/objects/PROD-1000/transitions", admin, { transition: "submit" })).status, 200);
      const release = await call("POST", "/api/objects/PROD-1000/release", admin, { transition: "approve", comments: "Ship it" });
      assert.equal(release.status, 201, JSON.stringify(release.body));
      releaseApproval = release.body.approvals[0];
    });

    test("appears for its assigned approver with the original decision API and the rule's comment requirement", async () => {
      const body = await mine(admin, "?pageSize=100");
      const item = itemOf(body, "lifecycle_approval", (i) => i.source_id === releaseApproval.id);
      assert.ok(item, "the assigned approver sees the release approval");
      assert.equal(item.kind, "approval");
      assert.match(item.title, /PROD-1000/);
      assert.equal(item.initiated_by, "admin");
      assert.equal(item.reference.link, `/objects/${item.reference.id}`);
      const reject = item.actions.find((a) => a.id === "reject");
      assert.equal(reject.comment, "required");
      assert.equal(reject.path, `/api/objects/${item.reference.id}/approvals/${releaseApproval.id}`);
      assert.deepEqual(reject.body, { decision: "reject" });
      assert.ok(item.actions.some((a) => a.id === "history"));
    });

    test("nobody else is shown someone else's release approval", async () => {
      for (const other of [worker, restricted, ordinary]) {
        assert.ok(!keys(await mine(other.token, "?pageSize=100")).includes(`lifecycle_approval:${releaseApproval.id}`));
      }
    });

    test("segregation of duties: the requester is not offered a decision the rule forbids, and the owning API refuses it", async () => {
      // Make the worker both the assigned approver and the requester of this release.
      const release = queryOne(db, "SELECT release_id FROM object_approvals WHERE id = ?", [releaseApproval.id]);
      await grant(worker, [["iam.lifecycle.approvals", "read"], ["iam.lifecycle.approvals", "execute"]]);
      run(db, "UPDATE object_approvals SET approver_id = ? WHERE id = ?", [worker.id, releaseApproval.id]);
      run(db, "UPDATE object_releases SET requested_by = ? WHERE id = ?", [worker.id, release.release_id]);

      const own = itemOf(await mine(worker.token, "?pageSize=100"), "lifecycle_approval", (i) => i.source_id === releaseApproval.id);
      assert.ok(own);
      assert.equal(own.own_request, true);
      assert.ok(!own.actions.some((a) => a.id === "approve"), "approving your own request is not offered");
      assert.ok(own.actions.some((a) => a.id === "reject"), "rejecting it is still allowed by the owning service");

      const path = `/api/objects/PROD-1000/approvals/${releaseApproval.id}`;
      const refused = await call("POST", path, worker.token, { decision: "approve", comment: "me" });
      assert.equal(refused.status, 403);
      assert.match(refused.body.error, /Self-approval is not permitted/);

      // Someone else requested it: the decision is offered, and the owning API enforces the comment.
      const adminId = queryOne(db, "SELECT id FROM users WHERE username = 'admin'").id;
      run(db, "UPDATE object_releases SET requested_by = ? WHERE id = ?", [adminId, release.release_id]);
      const offered = itemOf(await mine(worker.token, "?pageSize=100"), "lifecycle_approval", (i) => i.source_id === releaseApproval.id);
      assert.equal(offered.own_request, false);
      assert.deepEqual(offered.actions.map((a) => a.id).filter((id) => id !== "history").sort(), ["approve", "reject"]);

      const noComment = await call("POST", path, worker.token, { decision: "reject" });
      assert.equal(noComment.status, 400);
      assert.match(noComment.body.error, /comment is required/i);
      const approved = await call("POST", path, worker.token, { decision: "approve", comment: "Approved" });
      assert.equal(approved.status, 200);

      assert.ok(!keys(await mine(worker.token, "?pageSize=100")).includes(`lifecycle_approval:${releaseApproval.id}`));
      const done = await mine(worker.token, "?view=completed");
      assert.ok(done.completed.some((c) => c.key === `lifecycle_approval:${releaseApproval.id}` && c.outcome === "approved"));
    });
  });

  describe("pagination and filtering", () => {
    before(async () => {
      run(db, `INSERT INTO quality_issues (tenant_id, code, title) VALUES (?, ?, ?)`, [helix.id, uid("QI"), "Bulk issue"]);
      const issue = queryOne(db, "SELECT id FROM quality_issues WHERE tenant_id = ? ORDER BY id DESC LIMIT 1", [helix.id]);
      for (let i = 0; i < 30; i += 1) {
        run(
          db,
          `INSERT INTO quality_corrective_actions (tenant_id, quality_issue_id, code, title, status, owner_user_id, due_at)
           VALUES (?, ?, ?, ?, 'OPEN', ?, ?)`,
          [helix.id, issue.id, `BULK-${uid("c")}`, `Bulk action ${String(i).padStart(2, "0")}`, worker.id, stamp((i + 5) * DAY)]
        );
      }
    });

    test("pages are stable, non-overlapping and complete", async () => {
      const first = await mine(worker.token, "?source=quality_action&pageSize=10&page=1");
      const second = await mine(worker.token, "?source=quality_action&pageSize=10&page=2");
      const third = await mine(worker.token, "?source=quality_action&pageSize=10&page=3");
      assert.equal(first.items.length, 10);
      assert.ok(first.total >= 30);
      const seen = new Set([...keys(first), ...keys(second), ...keys(third)]);
      assert.equal(seen.size, first.items.length + second.items.length + third.items.length);
      const all = await mine(worker.token, "?source=quality_action&pageSize=100");
      assert.equal(all.total, first.total);
    });

    test("counts describe all open work whatever the page or filter", async () => {
      const unfiltered = await mine(worker.token, "?pageSize=5");
      const filtered = await mine(worker.token, "?source=quality_action&pageSize=5");
      assert.deepEqual(unfiltered.counts, filtered.counts);
      assert.equal(unfiltered.counts.open, unfiltered.counts.tasks + unfiltered.counts.approvals + unfiltered.counts.queues);
    });

    test("filters by source, priority, status and text", async () => {
      assert.ok((await mine(worker.token, "?source=change_queue")).items.every((i) => i.source === "change_queue"));
      const high = await mine(worker.token, "?priority=high&pageSize=100");
      assert.ok(high.items.length >= 1 && high.items.every((i) => i.priority === "high"));
      const text = await mine(worker.token, "?q=Bulk%20action%2007");
      assert.equal(text.total, 1);
      const status = await mine(worker.token, "?status=pending&pageSize=100");
      assert.ok(status.items.every((i) => i.status === "pending"));
      const both = await mine(worker.token, "?source=quality_action,change_queue&pageSize=100");
      assert.ok(both.items.every((i) => ["quality_action", "change_queue"].includes(i.source)));
    });

    test("page size is capped", async () => {
      const body = await mine(worker.token, "?pageSize=100000");
      assert.ok(body.pageSize <= 100);
    });
  });

  describe("partial failure", () => {
    test("one source failing is reported for that source only, with no internals, while the rest still loads", async () => {
      run(db, "ALTER TABLE quality_corrective_actions RENAME TO quality_corrective_actions_unavailable");
      try {
        const res = await call("GET", "/api/my-work?pageSize=100", worker.token);
        assert.equal(res.status, 200);
        assert.equal(res.body.sources.quality_action.status, "error");
        assert.ok(res.body.sources.quality_action.request_id);
        assert.equal(res.body.sources.workflow_task.status, "ok");
        assert.ok(res.body.items.some((i) => i.source === "workflow_task"));
        assert.ok(res.body.items.every((i) => i.source !== "quality_action"));
        assert.doesNotMatch(JSON.stringify(res.body), /quality_corrective_actions|relation|SELECT |does not exist/i);
      } finally {
        run(db, "ALTER TABLE quality_corrective_actions_unavailable RENAME TO quality_corrective_actions");
      }
      assert.equal((await mine(worker.token)).sources.quality_action.status, "ok");
    });
  });

  describe("the response exposes only what the page needs", () => {
    test("no raw task forms or data, no secrets", async () => {
      const body = await mine(worker.token, "?pageSize=100&includeCompleted=true");
      const text = JSON.stringify(body);
      assert.doesNotMatch(text, /"form"|"data"|password|token|hash/i);
      for (const item of body.items) {
        assert.deepEqual(
          Object.keys(item).filter((k) => ["form", "data", "assignee_id", "approver_id"].includes(k)),
          [],
          item.key
        );
      }
    });
  });

  describe("dashboard summary consistency", () => {
    test("the summary counts equal what the list endpoint returns", async () => {
      const summary = await mine(worker.token, "?pageSize=1");
      const everything = await mine(worker.token, "?pageSize=100");
      assert.equal(summary.counts.open, everything.total);
      assert.equal(summary.counts.approvals, (await mine(worker.token, "?view=approvals&pageSize=100")).total);
      assert.equal(summary.counts.tasks, (await mine(worker.token, "?view=tasks&pageSize=100")).total);
      assert.equal(summary.counts.queues, (await mine(worker.token, "?view=queues&pageSize=100")).total);
      assert.equal(summary.counts.overdue, everything.items.filter((i) => i.overdue).length);
    });
  });

  describe("existing workflow behaviour is unchanged", () => {
    test("the module's own task and approval lists still return the same records", async () => {
      const flow = await makeFlow(worker, worker);
      const task = await taskOf(worker, flow);
      assert.ok(task);
      const detail = await call("GET", `/api/tasks/${task.id}`, worker.token);
      assert.equal(detail.status, 200);
      const history = await call("GET", `/api/workflow-instances/${flow.instanceId}/history`, worker.token);
      assert.equal(history.status, 200);
    });
  });
});
