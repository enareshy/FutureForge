// Who may decide a workflow approval - the pure rule set, tested without a database (INC-18B.3B).
//
// Covers: the evaluator matrix, the self-approval switch parsing, reassignment planning, the designer guard, and
// static guards that keep the other consumers (lifecycle, My Work) on the same rules. Nothing here touches a
// database; the HTTP behaviour is covered by tests that need PostgreSQL.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  AUTHORITY_DENIAL as D,
  DECISIONS,
  REASSIGN_RESOURCE,
  delegationActive,
  evaluateApprovalAuthority,
  planReassignment,
  selfApprovalEnabled,
} from "../services/workflow/approval-authority.js";
import { assessSelfApprovalRequest, scanSelfApprovalRequest } from "../services/workflow/self-approval-guard.js";

const NOW = "2025-06-15 12:00:00";
const APPROVER = 10;
const INITIATOR = 20;
const OTHER = 30;
const TENANT = 1;

const approval = (over = {}) => ({ id: 1, approver_id: APPROVER, status: "pending", tenant_id: TENANT, ...over });
const actor = (id, over = {}) => ({ id, tenant_id: TENANT, ...over });
const delegation = (over = {}) => ({ id: 7, from_user_id: APPROVER, to_user_id: OTHER, status: "active", tenant_id: TENANT, starts_at: null, ends_at: null, ...over });

function decide(over = {}) {
  return evaluateApprovalAuthority({
    decision: DECISIONS.APPROVE,
    approval: approval(),
    actor: actor(APPROVER),
    initiatorId: INITIATOR,
    selfApprovalAllowed: false,
    delegations: [],
    now: NOW,
    ...over,
  });
}

describe("evaluator matrix", () => {
  test("the assigned approver may decide", () => {
    for (const decision of Object.values(DECISIONS)) {
      const r = decide({ decision });
      assert.equal(r.allowed, true, decision);
      assert.equal(r.via, "direct");
      assert.equal(r.original_approver_id, APPROVER);
      assert.equal(r.acting_user_id, APPROVER);
    }
  });

  test("an unassigned approval cannot be decided by anyone", () => {
    const r = decide({ approval: approval({ approver_id: null }), actor: actor(OTHER) });
    assert.deepEqual([r.allowed, r.reason], [false, D.UNASSIGNED]);
  });

  test("someone who is neither the approver nor a delegate is refused", () => {
    const r = decide({ actor: actor(OTHER) });
    assert.deepEqual([r.allowed, r.reason], [false, D.NOT_APPROVER]);
  });

  test("platform-administrator status grants nothing, however it is expressed", () => {
    for (const flags of [{ is_platform_admin: true }, { isPlatformAdmin: true }, { role: "platform.admin" }, { is_tenant_admin: true }]) {
      const r = decide({ actor: actor(OTHER, flags) });
      assert.deepEqual([r.allowed, r.reason], [false, D.NOT_APPROVER], JSON.stringify(flags));
    }
  });

  test("a decision needs the approval to be pending, and a stranger learns nothing about its state", () => {
    const decided = decide({ approval: approval({ status: "approved" }) });
    assert.deepEqual([decided.allowed, decided.reason], [false, D.NOT_PENDING]);
    const stranger = decide({ approval: approval({ status: "approved" }), actor: actor(OTHER) });
    assert.equal(stranger.reason, D.NOT_APPROVER, "same answer as for a pending approval");
  });

  test("another tenant is refused", () => {
    const r = decide({ actor: actor(APPROVER, { tenant_id: 2 }) });
    assert.deepEqual([r.allowed, r.reason], [false, D.CROSS_TENANT]);
  });

  test("no actor", () => {
    assert.equal(decide({ actor: null }).reason, D.NO_ACTOR);
    assert.equal(decide({ actor: {} }).reason, D.NO_ACTOR);
  });

  describe("self-approval", () => {
    const own = { approval: approval({ approver_id: INITIATOR }), actor: actor(INITIATOR) };

    test("an initiator who is also the approver may not approve while the switch is off (D-F default)", () => {
      const r = decide(own);
      assert.deepEqual([r.allowed, r.reason], [false, D.SELF_APPROVAL]);
      assert.equal(r.approver_is_initiator, true);
    });

    test("...but may reject or request changes (D-D)", () => {
      for (const decision of [DECISIONS.REJECT, DECISIONS.REQUEST_CHANGES]) {
        const r = decide({ ...own, decision });
        assert.equal(r.allowed, true, decision);
        assert.equal(r.approver_is_initiator, true);
      }
    });

    test("with the switch on they may approve, and the audit facts say so", () => {
      const r = decide({ ...own, selfApprovalAllowed: true });
      assert.equal(r.allowed, true);
      assert.equal(r.self_approval_allowed, true);
      assert.equal(r.approver_is_initiator, true);
    });

    test("a system-started workflow has no initiator, so the restriction cannot apply", () => {
      const r = decide({ initiatorId: null });
      assert.equal(r.allowed, true);
      assert.equal(r.initiator_id, null);
    });
  });

  describe("delegation", () => {
    const delegate = { actor: actor(OTHER), delegations: [delegation()] };

    test("an active delegate may decide, and the audit names both people", () => {
      for (const decision of Object.values(DECISIONS)) {
        const r = decide({ ...delegate, decision });
        assert.equal(r.allowed, true, decision);
        assert.equal(r.via, "delegation");
        assert.equal(r.delegation_id, 7);
        assert.equal(r.original_approver_id, APPROVER);
        assert.equal(r.acting_user_id, OTHER);
      }
    });

    test("it must be active at decision time: expired, revoked, not yet started", () => {
      const cases = {
        expired: delegation({ ends_at: "2025-06-15 11:59:59" }),
        revoked: delegation({ status: "revoked" }),
        lapsed: delegation({ status: "expired" }),
        future: delegation({ starts_at: "2025-06-15 12:00:01" }),
      };
      for (const [name, d] of Object.entries(cases)) {
        const r = decide({ actor: actor(OTHER), delegations: [d] });
        assert.deepEqual([r.allowed, r.reason], [false, D.NOT_APPROVER], name);
      }
    });

    test("the window edges are inclusive", () => {
      assert.equal(decide({ ...delegate, delegations: [delegation({ starts_at: NOW })] }).allowed, true);
      assert.equal(decide({ ...delegate, delegations: [delegation({ ends_at: NOW })] }).allowed, true);
    });

    test("a delegation from someone else, to someone else, or in another tenant counts for nothing", () => {
      for (const d of [delegation({ from_user_id: 99 }), delegation({ to_user_id: 99 }), delegation({ tenant_id: 2 })]) {
        const r = decide({ actor: actor(OTHER), delegations: [d] });
        assert.equal(r.allowed, false, JSON.stringify(d));
      }
    });

    test("a delegate never approves their own submission, switch on or off (D3)", () => {
      for (const selfApprovalAllowed of [false, true]) {
        const r = decide({ actor: actor(INITIATOR), delegations: [delegation({ to_user_id: INITIATOR })], selfApprovalAllowed });
        assert.deepEqual([r.allowed, r.reason], [false, D.DELEGATE_IS_INITIATOR], String(selfApprovalAllowed));
      }
    });

    test("a delegate cannot approve when the delegator is the initiator (D-E), switch on or off", () => {
      for (const selfApprovalAllowed of [false, true]) {
        const r = decide({ ...delegate, approval: approval({ approver_id: INITIATOR }), delegations: [delegation({ from_user_id: INITIATOR })], selfApprovalAllowed });
        assert.deepEqual([r.allowed, r.reason], [false, D.DELEGATOR_IS_INITIATOR], String(selfApprovalAllowed));
      }
    });

    test("the initiator-related limits apply to approving only: a delegate may still reject (D-D)", () => {
      const r = decide({
        actor: actor(INITIATOR),
        delegations: [delegation({ to_user_id: INITIATOR })],
        decision: DECISIONS.REJECT,
      });
      assert.equal(r.allowed, true);
      const r2 = decide({ ...delegate, approval: approval({ approver_id: INITIATOR }), delegations: [delegation({ from_user_id: INITIATOR })], decision: DECISIONS.REQUEST_CHANGES });
      assert.equal(r2.allowed, true);
    });

    test("a delegate of an approval that is no longer pending is told so only after authority is established", () => {
      const r = decide({ ...delegate, approval: approval({ status: "rejected" }) });
      assert.deepEqual([r.allowed, r.reason], [false, D.NOT_PENDING]);
    });
  });

  describe("reassignment", () => {
    test("the new approver is treated exactly like any assigned approver", () => {
      const moved = approval({ approver_id: OTHER });
      assert.equal(decide({ approval: moved, actor: actor(OTHER) }).allowed, true);
    });
    test("the previous approver loses authority", () => {
      const moved = approval({ approver_id: OTHER });
      assert.equal(decide({ approval: moved, actor: actor(APPROVER) }).allowed, false);
    });
    test("the person who reassigned gains no authority", () => {
      const REASSIGNER = 40;
      const moved = approval({ approver_id: OTHER });
      assert.equal(decide({ approval: moved, actor: actor(REASSIGNER) }).allowed, false);
    });
  });

  test("delegationActive is strict about its inputs", () => {
    const ctx = { approverId: APPROVER, actorId: OTHER, tenantId: TENANT, now: NOW };
    assert.equal(delegationActive(delegation(), ctx), true);
    assert.equal(delegationActive(null, ctx), false);
    assert.equal(delegationActive(delegation({ status: undefined }), ctx), false);
  });
});

describe("self-approval switch parsing (D-F)", () => {
  test("only the JSON boolean true enables it", () => {
    assert.equal(selfApprovalEnabled({ allow_self_approval: true }), true);
    assert.equal(selfApprovalEnabled('{"allow_self_approval": true}'), true);
  });
  test("absent, false and every other value mean disabled", () => {
    for (const config of [undefined, null, {}, "", "{}", "not json", [], { allow_self_approval: false }, { allow_self_approval: "true" }, { allow_self_approval: 1 }, { allow_self_approval: "yes" }, { allow_self_approval: [] }, { allow_self_approval: {} }, { allow_self_approval: null }]) {
      assert.equal(selfApprovalEnabled(config), false, JSON.stringify(config));
    }
  });
});

describe("reassignment planning", () => {
  const base = () => ({
    approval: approval(),
    actor: actor(40),
    replacement: { id: OTHER, status: "active", tenant_id: TENANT },
    replacementEligible: true,
    initiatorId: INITIATOR,
    selfApprovalAllowed: false,
    reason: "Approver is on leave until next month",
  });
  const code = (fn) => {
    try {
      fn();
    } catch (e) {
      return [e.status, e.details?.code];
    }
    return null;
  };

  test("a valid plan returns the target and the trimmed reason", () => {
    const plan = planReassignment({ ...base(), reason: "  Approver is on leave  " });
    assert.deepEqual(plan, { replacement_id: OTHER, reason: "Approver is on leave" });
  });

  test("only a pending approval can move", () => {
    assert.deepEqual(code(() => planReassignment({ ...base(), approval: approval({ status: "approved" }) })), [409, "WORKFLOW_REASSIGN_NOT_PENDING"]);
  });

  test("a meaningful reason is required", () => {
    for (const reason of [undefined, "", "   ", "short", 5, {}]) {
      assert.deepEqual(code(() => planReassignment({ ...base(), reason })), [400, "WORKFLOW_REASSIGN_REASON"], JSON.stringify(reason));
    }
    assert.deepEqual(code(() => planReassignment({ ...base(), reason: "x".repeat(1001) })), [400, "WORKFLOW_REASSIGN_REASON"]);
  });

  test("the replacement must be an active person of the same tenant who may decide approvals", () => {
    for (const replacement of [null, {}, { id: OTHER, status: "inactive", tenant_id: TENANT }, { id: OTHER, status: "locked", tenant_id: TENANT }, { id: OTHER, status: "active", tenant_id: 2 }]) {
      assert.deepEqual(code(() => planReassignment({ ...base(), replacement })), [400, "WORKFLOW_REASSIGN_INVALID_TARGET"], JSON.stringify(replacement));
    }
    assert.deepEqual(code(() => planReassignment({ ...base(), replacementEligible: false })), [400, "WORKFLOW_REASSIGN_INVALID_TARGET"]);
  });

  test("not to the current approver, and not to yourself (the actor gains no decision authority)", () => {
    assert.deepEqual(code(() => planReassignment({ ...base(), replacement: { id: APPROVER, status: "active", tenant_id: TENANT } })), [400, "WORKFLOW_REASSIGN_SAME"]);
    assert.deepEqual(code(() => planReassignment({ ...base(), actor: actor(OTHER) })), [400, "WORKFLOW_REASSIGN_SELF"]);
  });

  test("the initiator cannot become the approver while self-approval is off (D-G), but can when it is on", () => {
    const toInitiator = { replacement: { id: INITIATOR, status: "active", tenant_id: TENANT } };
    assert.deepEqual(code(() => planReassignment({ ...base(), ...toInitiator })), [409, "WORKFLOW_SELF_APPROVAL"]);
    assert.equal(planReassignment({ ...base(), ...toInitiator, selfApprovalAllowed: true }).replacement_id, INITIATOR);
  });

  test("error messages never name the replacement person", () => {
    for (const replacement of [null, { id: 77, username: "carol-secret", status: "inactive", tenant_id: 2 }]) {
      try {
        planReassignment({ ...base(), replacement });
      } catch (e) {
        assert.doesNotMatch(e.message, /carol|secret|77/);
      }
    }
  });

  test("the dedicated permission is a parentless resource that no approver or administrator grant reaches", () => {
    assert.equal(REASSIGN_RESOURCE, "iam.workflow.approval-reassignment");
    const seed = readFileSync(new URL("../seed.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");
    const line = seed.split("\n").find((l) => l.includes(`code: "${REASSIGN_RESOURCE}"`));
    assert.ok(line, "resource is seeded");
    assert.doesNotMatch(line, /parentCode/, "parentless");
    assert.match(seed, /roleByCode\(db, "workflow\.approval\.admin"\)/);
    assert.match(seed, /grantAll\(db, reassignRole\.id, reassignRes, \["execute"\]\)/);
    // It must not be handed to the platform or IAM administrator roles.
    assert.doesNotMatch(seed, /grantAll\(db, (platform|iamAdmin)\.id, reassignRes/);
  });
});

describe("designer guard for the self-approval switch (D-B)", () => {
  const graph = (config, type = "start") => ({ graph: { nodes: [{ node_key: "s", type, name: "S", config }] } });

  test("requests that do not mention the switch pass through untouched", () => {
    for (const body of [{}, graph({}), graph({ other: 1 }), { nodes: [] }, null, undefined]) {
      const scan = scanSelfApprovalRequest(body);
      assert.deepEqual(scan, { values: [], problems: [] });
    }
  });

  test("it finds the switch in every shape a graph can arrive in", () => {
    const node = { node_key: "s", type: "start", config: { allow_self_approval: true } };
    for (const body of [{ graph: { nodes: [node] } }, { nodes: [node] }, { snapshot: { nodes: [node] } }, { version: { graph: { nodes: [node] } } }]) {
      assert.deepEqual(scanSelfApprovalRequest(body).values, [true]);
    }
    assert.deepEqual(scanSelfApprovalRequest({ config: { allow_self_approval: true } }, { nodeEndpoint: true, targetNodeType: "start" }).values, [true]);
  });

  test("only booleans are accepted, and only on the start node", () => {
    for (const value of ["true", 1, 0, null, "yes", [], {}]) {
      const scan = scanSelfApprovalRequest(graph({ allow_self_approval: value }));
      assert.equal(assessSelfApprovalRequest(scan, true).status, 400, JSON.stringify(value));
    }
    const wrongNode = scanSelfApprovalRequest(graph({ allow_self_approval: true }, "task"));
    assert.equal(assessSelfApprovalRequest(wrongNode, true).status, 400);
    const patchOnTask = scanSelfApprovalRequest({ config: { allow_self_approval: true } }, { nodeEndpoint: true, targetNodeType: "approval" });
    assert.equal(assessSelfApprovalRequest(patchOnTask, true).status, 400);
  });

  test("enabling needs iam.workflow.config:update; disabling or leaving it does not", () => {
    const enable = scanSelfApprovalRequest(graph({ allow_self_approval: true }));
    const denied = assessSelfApprovalRequest(enable, false);
    assert.deepEqual([denied.ok, denied.status, denied.code], [false, 403, "WORKFLOW_SELF_APPROVAL_CONFIG_FORBIDDEN"]);
    assert.deepEqual(assessSelfApprovalRequest(enable, true), { ok: true, enabling: true });
    const disable = scanSelfApprovalRequest(graph({ allow_self_approval: false }));
    assert.deepEqual(assessSelfApprovalRequest(disable, false), { ok: true, enabling: false });
  });
});

describe("other consumers use the same rules", () => {
  const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8").replace(/\r\n/g, "\n");

  test("the workflow decision paths call the shared evaluator and have no administrator exemption", () => {
    const src = read("../services/workflow/approvals.js");
    assert.match(src, /authorizeApproval\(db,/);
    assert.match(src, /authorizeApprovalAsync\(db,/);
    assert.doesNotMatch(src, /is_platform_admin/);
    assert.doesNotMatch(src, /isPlatformAdmin/);
    // Both twins claim the row atomically.
    assert.equal((src.match(/AND status = 'pending' AND approver_id = \?/g) || []).length >= 4, true, "decide x2 and reassign x2");
  });

  test("lifecycle release approval has no administrator bypass in either twin", () => {
    const src = read("../services/lifecycle/approvals.js");
    assert.doesNotMatch(src, /isAdmin/);
    assert.doesNotMatch(src, /isPlatformAdmin/);
    // The explicitly configured auto_approve gate is kept (D-A): it lives in the transition engine.
    const engine = read("../services/lifecycle/engine.js");
    assert.equal((engine.match(/transition\.auto_approve === 1/g) || []).length, 2, "sync and async gate still present");
  });

  test("My Work offers decisions from the evaluator, not from its own copy of the rule", () => {
    const src = read("../services/mywork.js");
    assert.match(src, /a\.can_decide/);
    assert.match(src, /a\.can_reject/);
    assert.doesNotMatch(src, /caps\.platform_admin/);
  });

  test("the list queries annotate rows with the evaluator", () => {
    const src = read("../services/workflow/approvals.js");
    assert.match(src, /annotateApprovals\(db, items, actor, tenantId\)/);
    assert.match(src, /annotateApprovalsAsync\(db, items, actor, tenantId\)/);
  });
});
