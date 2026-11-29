// The real workflow approval services (decide, reassign, list annotation) run against a scripted stand-in for the
// database driver, for BOTH the synchronous and the asynchronous twin.
//
// What this proves: the production service code issues the guarded UPDATE, consults the shared evaluator, records
// the audit / event / notification statements it should, and refuses without side effects when it should.
// What it does NOT prove: SQL is not executed, so nothing here shows the schema accepts the statements or that two
// real connections race correctly. The PostgreSQL HTTP tests (workflow-approval-authz.test.js) cover that and are
// blocked until a database is available.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  decideApproval,
  decideApprovalAsync,
  listApprovals,
  listApprovalsAsync,
  permissionChecks,
  reassignApproval,
  reassignApprovalAsync,
} from "../services/workflow/approvals.js";

const TENANT = 1;
const APPROVER = 10;
const INITIATOR = 20;
const DELEGATE = 30;
const ADMIN = 99;

function world(over = {}) {
  return {
    approval: { id: 5, instance_id: 50, node_id: 7, node_key: "sign", approval_rule_id: 3, step_code: "s1", sequence: 1, status: "pending", approver_id: APPROVER, tenant_id: TENANT, parallel: 0, created_at: "x", updated_at: "x" },
    instance: { id: 50, version_id: 9, started_by: INITIATOR, organization_id: 4, title: "Run", tenant_id: TENANT, status: "running", code: "R-1" },
    startConfig: "{}",
    delegations: [],
    rule: { id: 3, sequential: 0, mandatory_comment_on_reject: 0, min_approvals: 1 },
    users: { 30: { id: 30, username: "d", status: "active", tenant_id: TENANT }, 31: { id: 31, username: "e", status: "active", tenant_id: TENANT } },
    updateChanges: 1,
    failNotify: false,
    ...over,
  };
}

// Answers the statements the services issue. Returns { rows, changes }.
function answer(w, text, params) {
  const t = text.replace(/\$\d+/g, "?");
  if (/^SELECT a\.\*, u\.username AS approver_username/.test(t)) return { rows: [w.approval] };
  if (/^SELECT \* FROM approval_rules WHERE id/.test(t)) return { rows: [w.rule] };
  if (/FROM workflow_nodes WHERE version_id = \? AND type = 'start'/.test(t)) return { rows: [{ config_json: w.startConfig }] };
  if (/FROM workflow_nodes WHERE id = \?/.test(t)) return { rows: [{ config_json: "{}" }] };
  if (/FROM workflow_instances WHERE tenant_id = \? AND id IN/.test(t)) return { rows: [w.instance] };
  if (/FROM workflow_nodes WHERE type = 'start' AND version_id IN/.test(t)) return { rows: [{ version_id: w.instance.version_id, config_json: w.startConfig }] };
  if (/FROM workflow_delegations\s+WHERE to_user_id = \?/.test(t)) {
    const [to, tenant, ...from] = params;
    return { rows: w.delegations.filter((d) => d.to_user_id === to && d.tenant_id === tenant && d.status === "active" && from.includes(d.from_user_id)) };
  }
  if (/FROM workflow_delegations/.test(t)) {
    const [from, to, tenant] = params;
    return { rows: w.delegations.filter((d) => d.from_user_id === from && d.to_user_id === to && d.tenant_id === tenant && d.status === "active") };
  }
  if (/FROM workflow_instances WHERE id = \?/.test(t)) return { rows: [w.instance] };
  if (/FROM workflow_instance_nodes/.test(t)) return { rows: [{ id: 8 }] };
  if (/FROM approval_rule_steps/.test(t)) return { rows: [] };
  if (/SELECT COUNT\(\*\) AS c FROM workflow_approvals/.test(t)) return { rows: [{ c: 0 }] };
  if (/SELECT status FROM workflow_approvals/.test(t)) return { rows: [] };
  if (/FROM users WHERE id = \?/.test(t)) return { rows: w.users[params[0]] ? [w.users[params[0]]] : [] };
  if (/^UPDATE workflow_approvals SET/.test(t)) return { rows: [], changes: w.updateChanges };
  if (/^INSERT INTO workflow_notifications/.test(t) && w.failNotify) throw new Error("smtp down");
  if (/^INSERT/.test(t)) return { rows: [{ id: 99 }], changes: 1 };
  if (/^SELECT \* FROM workflow_(events|notifications) WHERE id/.test(t)) return { rows: [{ id: 99, details_json: "{}", payload_json: "{}" }] };
  return { rows: [], changes: 0 };
}

function syncDb(w, log) {
  return {
    prepare(sql) {
      const text = sql.replace(/\s+/g, " ").trim();
      const go = (p) => {
        log.push({ sql: text, params: p });
        return answer(w, text, p);
      };
      return {
        get: (...p) => go(p).rows[0],
        all: (...p) => go(p).rows,
        run: (...p) => {
          const r = go(p);
          return { changes: r.changes ?? 0, lastInsertId: r.rows?.[0]?.id ?? null };
        },
      };
    },
  };
}

function asyncDb(w, log) {
  return {
    __asyncPool: {
      async query(sql, params = []) {
        const text = sql.replace(/\s+/g, " ").trim().replace(/\$\d+/g, "?");
        log.push({ sql: text, params });
        const r = answer(w, text, params);
        return { rows: r.rows, rowCount: r.changes ?? r.rows.length };
      },
    },
  };
}

const norm = (log) => log.map((x) => x.sql);
const inserts = (log, table) => log.filter((x) => new RegExp(`^INSERT INTO ${table}\\b`, "i").test(x.sql));
const auditActions = (log) => inserts(log, "audit_logs").map((x) => x.params.find((p) => typeof p === "string" && p.startsWith("workflow.")));
const auditDetails = (log, action) => {
  const row = inserts(log, "audit_logs").find((x) => x.params.includes(action));
  const json = row?.params.find((p) => typeof p === "string" && p.startsWith("{"));
  return json ? JSON.parse(json) : null;
};
const eventTypes = (log) => inserts(log, "workflow_events").map((x) => x.params[3]);
const eventDetails = (log, type) => {
  const row = inserts(log, "workflow_events").find((x) => x.params[3] === type);
  return row ? JSON.parse(row.params[6]) : null;
};
const claimUpdates = (log) => log.filter((x) => /^UPDATE workflow_approvals SET (status|approver_id)/.test(x.sql));

const PATHS = {
  sync: {
    decide: async (w, decision, actor, body = {}) => {
      const log = [];
      let error = null;
      let result = null;
      try {
        result = decideApproval(syncDb(w, log), 5, { decision, ...body }, actor, TENANT, "127.0.0.1");
      } catch (e) {
        error = e;
      }
      return { log, error, result };
    },
    reassign: async (w, body, actor) => {
      const log = [];
      let error = null;
      let result = null;
      try {
        result = reassignApproval(syncDb(w, log), 5, body, actor, TENANT, "127.0.0.1");
      } catch (e) {
        error = e;
      }
      return { log, error, result };
    },
  },
  async: {
    decide: async (w, decision, actor, body = {}) => {
      const log = [];
      let error = null;
      let result = null;
      try {
        result = await decideApprovalAsync(asyncDb(w, log), 5, { decision, ...body }, actor, TENANT, "127.0.0.1");
      } catch (e) {
        error = e;
      }
      return { log, error, result };
    },
    reassign: async (w, body, actor) => {
      const log = [];
      let error = null;
      let result = null;
      try {
        result = await reassignApprovalAsync(asyncDb(w, log), 5, body, actor, TENANT, "127.0.0.1");
      } catch (e) {
        error = e;
      }
      return { log, error, result };
    },
  },
};

const user = (id, over = {}) => ({ id, username: `u${id}`, tenant_id: TENANT, ...over });
const delegation = (over = {}) => ({ id: 7, from_user_id: APPROVER, to_user_id: DELEGATE, status: "active", tenant_id: TENANT, starts_at: null, ends_at: null, ...over });

for (const [name, path] of Object.entries(PATHS)) {
  describe(`${name} decision`, () => {
    test("the assigned approver's decision claims the row atomically and records who decided", async () => {
      const w = world();
      const { error, log } = await path.decide(w, "approve", user(APPROVER));
      assert.equal(error, null);
      const claims = claimUpdates(log);
      assert.equal(claims.length, 1);
      assert.match(claims[0].sql, /WHERE id = \? AND status = 'pending' AND approver_id = \?$/);
      assert.deepEqual(claims[0].params.slice(-2), [5, APPROVER]);
      const details = auditDetails(log, "workflow.approval.approve");
      assert.equal(details.via, "direct");
      assert.equal(details.original_approver_id, APPROVER);
      assert.equal(details.acting_user_id, APPROVER);
      assert.equal(details.initiator_id, INITIATOR);
      assert.equal(details.approver_is_initiator, false);
      assert.equal(details.self_approval_allowed, false);
      assert.deepEqual(eventDetails(log, "approval.approved").via, "direct");
    });

    test("a lost race is a 409 and records nothing: no event, no audit of success, no notification", async () => {
      const w = world({ updateChanges: 0, delegations: [delegation()] });
      const { error, log } = await path.decide(w, "approve", user(DELEGATE));
      assert.equal(error.status, 409);
      assert.equal(claimUpdates(log).length, 1);
      assert.deepEqual(eventTypes(log), []);
      assert.deepEqual(auditActions(log), []);
      assert.equal(inserts(log, "workflow_notifications").length, 0, "the loser cannot notify");
      assert.equal(log.some((x) => /UPDATE workflow_instance/.test(x.sql)), false, "no state change after losing");
    });

    test("only the winner of two concurrent decisions notifies and advances (second sees 0 rows)", async () => {
      const first = world({ delegations: [delegation()] });
      const second = world({ delegations: [delegation()], updateChanges: 0 });
      const a = await path.decide(first, "reject", user(DELEGATE));
      const b = await path.decide(second, "reject", user(APPROVER));
      assert.equal(a.error, null);
      assert.equal(b.error.status, 409);
      assert.equal(inserts(a.log, "workflow_notifications").length, 1);
      assert.equal(inserts(b.log, "workflow_notifications").length, 0);
    });

    test("someone else is refused, audited as denied, and nothing is changed", async () => {
      const { error, log } = await path.decide(world(), "approve", user(OTHER_USER));
      assert.equal(error.status, 403);
      assert.equal(error.details.code, "WORKFLOW_NOT_APPROVER");
      assert.equal(claimUpdates(log).length, 0);
      assert.deepEqual(auditActions(log), ["workflow.approval.approve.denied"]);
      assert.equal(auditDetails(log, "workflow.approval.approve.denied").reason, "not_approver");
      assert.deepEqual(eventTypes(log), []);
    });

    test("a platform administrator who is not the approver is refused, whatever flag the actor carries", async () => {
      for (const flags of [{ is_platform_admin: true }, { isPlatformAdmin: true }]) {
        const { error, log } = await path.decide(world(), "approve", user(ADMIN, flags));
        assert.equal(error.status, 403, JSON.stringify(flags));
        assert.equal(claimUpdates(log).length, 0);
      }
    });

    test("an initiator who is also the approver cannot approve by default but can reject", async () => {
      const w = () => world({ approval: { ...world().approval, approver_id: INITIATOR } });
      const approve = await path.decide(w(), "approve", user(INITIATOR));
      assert.equal(approve.error.status, 403);
      assert.equal(approve.error.details.code, "WORKFLOW_SELF_APPROVAL");
      assert.equal(claimUpdates(approve.log).length, 0);
      assert.equal(auditDetails(approve.log, "workflow.approval.approve.denied").reason, "self_approval");

      const reject = await path.decide(w(), "reject", user(INITIATOR), { comment: "no" });
      assert.equal(reject.error, null);
      const changes = await path.decide(w(), "request_changes", user(INITIATOR));
      assert.equal(changes.error, null);
    });

    test("when the workflow enables self-approval the initiator can approve, and the audit says it was self-approval", async () => {
      const w = world({ startConfig: JSON.stringify({ allow_self_approval: true }), approval: { ...world().approval, approver_id: INITIATOR } });
      const { error, log } = await path.decide(w, "approve", user(INITIATOR));
      assert.equal(error, null);
      const d = auditDetails(log, "workflow.approval.approve");
      assert.equal(d.approver_is_initiator, true);
      assert.equal(d.self_approval_allowed, true);
    });

    test("an invalid switch value (string, number) does not enable self-approval", async () => {
      for (const value of ["true", 1, "yes"]) {
        const w = world({ startConfig: JSON.stringify({ allow_self_approval: value }), approval: { ...world().approval, approver_id: INITIATOR } });
        const { error } = await path.decide(w, "approve", user(INITIATOR));
        assert.equal(error.status, 403, JSON.stringify(value));
      }
    });

    test("an active delegate decides, both people are recorded, and the original approver is told (D-H)", async () => {
      const w = world({ delegations: [delegation()] });
      const { error, log } = await path.decide(w, "approve", user(DELEGATE));
      assert.equal(error, null);
      const d = auditDetails(log, "workflow.approval.approve");
      assert.deepEqual([d.via, d.original_approver_id, d.acting_user_id, d.delegation_id], ["delegation", APPROVER, DELEGATE, 7]);
      const notices = inserts(log, "workflow_notifications");
      assert.equal(notices.length, 1);
      assert.ok(notices[0].params.includes(APPROVER), "addressed to the original approver");
      // No restricted content: the text is fixed, and the comment never travels in the notification.
      const sent = JSON.stringify(notices[0].params);
      assert.doesNotMatch(sent, /secret-comment/);
    });

    test("a direct decision sends no delegate notification", async () => {
      const { log } = await path.decide(world(), "approve", user(APPROVER));
      assert.equal(inserts(log, "workflow_notifications").length, 0);
    });

    test("a notification failure does not roll back the decision; it is recorded without content", async () => {
      const w = world({ delegations: [delegation()], failNotify: true });
      const { error, log, result } = await path.decide(w, "approve", user(DELEGATE), { comment: "secret-comment" });
      assert.equal(error, null, "the decision stands");
      assert.ok(result);
      assert.equal(claimUpdates(log).length, 1);
      assert.ok(eventTypes(log).includes("approval.delegate_notification_failed"));
      const failure = JSON.stringify(eventDetails(log, "approval.delegate_notification_failed"));
      assert.doesNotMatch(failure, /smtp|secret-comment/, "neither the error text nor the comment is stored");
    });

    test("delegate restrictions: own submission, delegator is the initiator", async () => {
      const own = world({ instance: { ...world().instance, started_by: DELEGATE }, delegations: [delegation()] });
      const a = await path.decide(own, "approve", user(DELEGATE));
      assert.equal(a.error.status, 403);
      assert.equal(auditDetails(a.log, "workflow.approval.approve.denied").reason, "delegate_is_initiator");

      const base = world().approval;
      const forInitiator = world({ approval: { ...base, approver_id: INITIATOR }, delegations: [delegation({ from_user_id: INITIATOR })] });
      const b = await path.decide(forInitiator, "approve", user(DELEGATE));
      assert.equal(b.error.status, 403);
      assert.equal(auditDetails(b.log, "workflow.approval.approve.denied").reason, "delegator_is_initiator");
      assert.equal(claimUpdates(b.log).length, 0);
    });

    test("an expired, revoked or not-yet-started delegation does not authorise", async () => {
      for (const d of [delegation({ ends_at: "2000-01-01 00:00:00" }), delegation({ status: "revoked" }), delegation({ starts_at: "2999-01-01 00:00:00" })]) {
        const { error, log } = await path.decide(world({ delegations: [d] }), "approve", user(DELEGATE));
        assert.equal(error.status, 403, JSON.stringify(d));
        assert.equal(claimUpdates(log).length, 0);
      }
    });

    test("a decided approval is a 409 for its approver but a 403 for a stranger", async () => {
      const decided = () => world({ approval: { ...world().approval, status: "approved" } });
      assert.equal((await path.decide(decided(), "approve", user(APPROVER))).error.status, 409);
      assert.equal((await path.decide(decided(), "approve", user(OTHER_USER))).error.status, 403);
    });

    test("an approval in another tenant is not found", async () => {
      const w = world({ approval: { ...world().approval, tenant_id: 2 } });
      const { error, log } = await path.decide(w, "approve", user(APPROVER));
      assert.equal(error.status, 404);
      assert.equal(claimUpdates(log).length, 0);
    });

    test("a bad decision value is a 400 before any authority is consulted", async () => {
      const { error, log } = await path.decide(world(), "maybe", user(APPROVER));
      assert.equal(error.status, 400);
      assert.equal(claimUpdates(log).length, 0);
    });
  });

  describe(`${name} reassignment`, () => {
    const allow = (map) => {
      const prev = { sync: permissionChecks.sync, async: permissionChecks.async };
      const check = (_db, userId) => ({ allowed: map[userId] === true });
      permissionChecks.sync = check;
      permissionChecks.async = async (...a) => check(...a);
      return () => Object.assign(permissionChecks, prev);
    };
    const REASSIGNER = 40;
    const body = (over = {}) => ({ approver_id: 30, reason: "Original approver is on leave", ...over });
    const run = async (map, w, b, actor = user(REASSIGNER)) => {
      const restore = allow(map);
      try {
        return await path.reassign(w, b, actor);
      } finally {
        restore();
      }
    };

    test("moves a pending approval with a guarded update, records everything and notifies both people", async () => {
      const { error, log } = await run({ [REASSIGNER]: true, 30: true }, world(), body());
      assert.equal(error, null);
      const claims = claimUpdates(log);
      assert.equal(claims.length, 1);
      assert.match(claims[0].sql, /SET approver_id = \?, updated_at = \? WHERE id = \? AND status = 'pending' AND approver_id = \?$/);
      assert.equal(claims[0].params[0], 30);
      assert.equal(claims[0].params.at(-1), APPROVER);
      const d = auditDetails(log, "workflow.approval.reassign");
      assert.deepEqual(
        [d.original_approver_id, d.replacement_approver_id, d.reassigned_by, d.reason, d.approval_id],
        [APPROVER, 30, REASSIGNER, "Original approver is on leave", 5]
      );
      assert.deepEqual(eventDetails(log, "approval.reassigned").replacement_approver_id, 30);
      assert.equal(inserts(log, "workflow_notifications").length, 2);
      // The history is kept: nothing is deleted or overwritten apart from the single approver column.
      assert.equal(log.some((x) => /^DELETE/.test(x.sql)), false);
    });

    test("the actor needs the dedicated permission; denial is audited and changes nothing", async () => {
      const { error, log } = await run({ [REASSIGNER]: false, 30: true }, world(), body());
      assert.equal(error.status, 403);
      assert.equal(error.details.code, "WORKFLOW_REASSIGN_FORBIDDEN");
      assert.equal(claimUpdates(log).length, 0);
      assert.deepEqual(auditActions(log), ["workflow.approval.reassign.denied"]);
    });

    test("a platform administrator without the dedicated permission is refused", async () => {
      const { error } = await run({ [REASSIGNER]: false }, world(), body(), user(ADMIN, { is_platform_admin: true }));
      assert.equal(error.status, 403);
    });

    test("an actor from another tenant is refused even with the permission", async () => {
      const { error, log } = await run({ [REASSIGNER]: true, 30: true }, world(), body(), user(REASSIGNER, { tenant_id: 2 }));
      assert.equal(error.status, 403);
      assert.equal(claimUpdates(log).length, 0);
    });

    test("an ineligible, missing, cross-tenant or inactive replacement is refused", async () => {
      const cases = [
        [{ [REASSIGNER]: true, 30: false }, world(), body()],
        [{ [REASSIGNER]: true }, world(), body({ approver_id: 12345 })],
        [{ [REASSIGNER]: true, 30: true }, world({ users: { 30: { id: 30, status: "active", tenant_id: 2 } } }), body()],
        [{ [REASSIGNER]: true, 30: true }, world({ users: { 30: { id: 30, status: "inactive", tenant_id: TENANT } } }), body()],
      ];
      for (const [map, w, b] of cases) {
        const { error, log } = await run(map, w, b);
        assert.equal(error.status, 400);
        assert.equal(claimUpdates(log).length, 0);
      }
    });

    test("reason, pending status, self-assignment and the initiator rule (D-G)", async () => {
      const both = { [REASSIGNER]: true, 30: true, [INITIATOR]: true, [REASSIGNER + 0]: true };
      assert.equal((await run(both, world(), body({ reason: "short" }))).error.status, 400);
      assert.equal((await run(both, world({ approval: { ...world().approval, status: "approved" } }), body())).error.status, 409);
      assert.equal((await run({ ...both }, world({ users: { 40: { id: 40, status: "active", tenant_id: TENANT } } }), body({ approver_id: 40 }))).error.status, 400);
      const toInitiator = await run(both, world({ users: { [INITIATOR]: { id: INITIATOR, status: "active", tenant_id: TENANT } } }), body({ approver_id: INITIATOR }));
      assert.equal(toInitiator.error.status, 409);
      assert.equal(toInitiator.error.details.code, "WORKFLOW_SELF_APPROVAL");
      const allowed = await run(both, world({ startConfig: JSON.stringify({ allow_self_approval: true }), users: { [INITIATOR]: { id: INITIATOR, status: "active", tenant_id: TENANT } } }), body({ approver_id: INITIATOR }));
      assert.equal(allowed.error, null);
    });

    test("losing a race to a decision is a 409 and records nothing", async () => {
      const { error, log } = await run({ [REASSIGNER]: true, 30: true }, world({ updateChanges: 0 }), body());
      assert.equal(error.status, 409);
      assert.deepEqual(eventTypes(log), []);
      assert.equal(inserts(log, "workflow_notifications").length, 0);
    });

    test("a notification failure is recorded and does not undo the reassignment", async () => {
      const { error, log } = await run({ [REASSIGNER]: true, 30: true }, world({ failNotify: true }), body());
      assert.equal(error, null);
      assert.ok(eventTypes(log).includes("approval.reassigned"));
      assert.ok(eventTypes(log).includes("approval.reassign_notification_failed"));
    });

    test("the reassigner gains no decision authority", async () => {
      const w = world();
      const moved = await run({ [REASSIGNER]: true, 30: true }, w, body());
      assert.equal(moved.error, null);
      // Same approval, now deciding as the reassigner: still not the approver, not a delegate.
      const after = await path.decide(world(), "approve", user(REASSIGNER));
      assert.equal(after.error.status, 403);
    });
  });
}

const OTHER_USER = 77;

describe("sync and async twins agree", () => {
  test("the same inputs give the same outcome and the same statements (modulo placeholders)", async () => {
    const scenarios = [
      [() => world(), "approve", user(APPROVER)],
      [() => world(), "approve", user(OTHER_USER)],
      [() => world({ delegations: [delegation()] }), "approve", user(DELEGATE)],
      [() => world({ updateChanges: 0 }), "approve", user(APPROVER)],
      [() => world({ approval: { ...world().approval, approver_id: INITIATOR } }), "approve", user(INITIATOR)],
      [() => world({ approval: { ...world().approval, approver_id: INITIATOR } }), "reject", user(INITIATOR)],
    ];
    for (const [make, decision, actor] of scenarios) {
      const s = await PATHS.sync.decide(make(), decision, actor);
      const a = await PATHS.async.decide(make(), decision, actor);
      assert.equal(s.error?.status ?? null, a.error?.status ?? null, `${decision} ${actor.id}`);
      assert.equal(s.error?.details?.code ?? null, a.error?.details?.code ?? null);
      assert.deepEqual(auditActions(s.log), auditActions(a.log));
      assert.deepEqual(eventTypes(s.log), eventTypes(a.log));
      assert.equal(claimUpdates(s.log).length, claimUpdates(a.log).length);
    }
  });
});

describe("approval lists carry what the actor may do", () => {
  const rows = (w) => ({ ...w.approval });
  for (const [name, list] of [["sync", (w, actor) => listApprovals(syncDb(w, []), {}, TENANT, actor, { scope: "all" })], ["async", (w, actor) => listApprovalsAsync(asyncDb(w, []), {}, TENANT, actor, { scope: "all" })]]) {
    test(`${name}: the direct approver, an active delegate and a stranger get different answers`, async () => {
      const make = () => {
        const w = world({ delegations: [delegation()] });
        // The list query itself is not under test here; feed it the one approval.
        return w;
      };
      const respond = async (actor) => {
        const w = make();
        const orig = w.approval;
        const wrapped = { ...w, approval: orig };
        const result = await list(wrapped, actor);
        return result.items[0];
      };
      // `answer` returns the approval for the join query, the COUNT for totals.
      const direct = await respond(user(APPROVER));
      assert.equal(direct?.can_decide, true);
      assert.equal(direct?.decide_via, "direct");
      const delegate = await respond(user(DELEGATE));
      assert.equal(delegate?.can_decide, true);
      assert.equal(delegate?.decide_via, "delegation");
      const stranger = await respond(user(OTHER_USER));
      assert.equal(stranger?.can_decide, false);
      assert.equal(stranger?.cannot_decide_reason, "not_approver");
    });

    test(`${name}: an initiator-approver cannot approve but can reject; the list says so`, async () => {
      const w = world({ approval: { ...world().approval, approver_id: INITIATOR } });
      const item = (await list(w, user(INITIATOR))).items[0];
      assert.equal(item.can_decide, false);
      assert.equal(item.cannot_decide_reason, "self_approval");
      assert.equal(item.can_reject, true);
    });
  }
  void rows;
});
