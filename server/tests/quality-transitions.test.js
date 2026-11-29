// Quality transition rules without a database (INC-20): the pure planner, the declarative models, the
// allowed-transitions guidance and static guards that keep every service path on the shared planner.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  ACTION_TRANSITIONS,
  ISSUE_TRANSITIONS,
  QualityRefusal,
  REFUSAL,
  actionForActionMove,
  actionForIssueMove,
  allowedTransitions,
  planActionTransition,
  planIssueTransition,
} from "../services/manufacturing-quality/transitions.js";
import { ISSUE_STATUSES, ACTION_STATUSES } from "../services/manufacturing-quality/constants.js";

const issue = (over = {}) => ({ status: "OPEN", severity: "LOW", disposition: "", version: 3, ...over });
const row = (over = {}) => ({ status: "OPEN", owner_user_id: 5, version: 3, ...over });
const plan = (i, action, input = {}, facts = {}) => planIssueTransition({ issue: i, action, input: { version: 3, ...input }, facts: { actorId: 9, linkedActions: [], resolverUserId: 8, separationOfDuties: true, ...facts } });
const aplan = (r, action, input = {}, facts = {}) => planActionTransition({ row: r, action, input: { version: 3, ...input }, facts: { actorId: 9, ownerEligible: true, implementerUserId: 8, separationOfDuties: true, now: "2026-01-01 00:00:00", ...facts } });
const refusal = (fn) => {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof QualityRefusal, String(e));
    return { status: e.status, reason: e.reason };
  }
  return null;
};
const REASON = "A meaningful reason for the change";

describe("issue model", () => {
  test("every transition starts and ends in a known status and names an existing permission", () => {
    for (const [name, t] of Object.entries(ISSUE_TRANSITIONS)) {
      assert.ok(ISSUE_STATUSES.includes(t.to), name);
      for (const f of t.from) assert.ok(ISSUE_STATUSES.includes(f), `${name} from ${f}`);
      assert.ok(["update", "execute"].includes(t.permission), name);
    }
    for (const [name, t] of Object.entries(ACTION_TRANSITIONS)) {
      assert.ok(ACTION_STATUSES.includes(t.to), name);
      for (const f of t.from) assert.ok(ACTION_STATUSES.includes(f), `${name} from ${f}`);
    }
  });

  test("governed steps (close, reopen, cancel, verify) need execute; routine steps need update", () => {
    for (const n of ["close", "reopen", "cancel"]) assert.equal(ISSUE_TRANSITIONS[n].permission, "execute", n);
    for (const n of ["start_investigation", "contain", "resume_investigation", "resolve"]) assert.equal(ISSUE_TRANSITIONS[n].permission, "update", n);
    for (const n of ["verify", "close", "reopen", "cancel"]) assert.equal(ACTION_TRANSITIONS[n].permission, "execute", n);
    for (const n of ["start", "implement", "return_to_work"]) assert.equal(ACTION_TRANSITIONS[n].permission, "update", n);
  });

  test("a status pair maps to exactly one action, or none", () => {
    for (const from of ISSUE_STATUSES) for (const to of ISSUE_STATUSES) {
      const name = actionForIssueMove(from, to);
      if (name) assert.ok(ISSUE_TRANSITIONS[name].from.includes(from) && ISSUE_TRANSITIONS[name].to === to);
    }
    assert.equal(actionForIssueMove("OPEN", "OPEN"), null);
    assert.equal(actionForIssueMove("CLOSED", "OPEN"), null, "a closed issue goes back to investigation, not to OPEN");
    assert.equal(actionForIssueMove("CLOSED", "INVESTIGATING"), "reopen");
    assert.equal(actionForActionMove("OPEN", "CLOSED"), null);
    assert.equal(actionForActionMove("OPEN", "VERIFIED"), null);
    assert.equal(actionForActionMove("IMPLEMENTED", "VERIFIED"), "verify");
  });

  test("terminal CANCELLED has no way out, and every non-terminal status is reachable", () => {
    for (const t of Object.values(ISSUE_TRANSITIONS)) assert.ok(!t.from.includes("CANCELLED"));
    for (const t of Object.values(ACTION_TRANSITIONS)) assert.ok(!t.from.includes("CANCELLED"));
    const reachable = new Set(["OPEN", ...Object.values(ISSUE_TRANSITIONS).map((t) => t.to)]);
    for (const s of ISSUE_STATUSES) assert.ok(reachable.has(s), s);
    const actionReach = new Set(["OPEN", ...Object.values(ACTION_TRANSITIONS).map((t) => t.to)]);
    for (const s of ACTION_STATUSES) assert.ok(actionReach.has(s), s);
  });
});

describe("issue planner", () => {
  test("a status change always needs the current version", () => {
    for (const bad of [undefined, null, "", "abc", 0, -1, 1.5]) {
      assert.equal(refusal(() => planIssueTransition({ issue: issue(), action: "start_investigation", input: { version: bad }, facts: {} })).reason, REFUSAL.VERSION_REQUIRED, String(bad));
    }
  });

  test("LOW and MEDIUM may be resolved from OPEN; HIGH and CRITICAL may not (D2)", () => {
    for (const sev of ["LOW", "MEDIUM"]) assert.equal(plan(issue({ severity: sev }), "resolve", { disposition: "REWORK" }).to, "RESOLVED");
    for (const sev of ["HIGH", "CRITICAL"]) {
      assert.equal(refusal(() => plan(issue({ severity: sev }), "resolve", { disposition: "REWORK" })).reason, REFUSAL.INVESTIGATION_REQUIRED);
      for (const from of ["INVESTIGATING", "CONTAINED"]) assert.equal(plan(issue({ severity: sev, status: from }), "resolve", { disposition: "REWORK" }).to, "RESOLVED");
    }
  });

  test("resolving needs a valid disposition; an existing one is kept", () => {
    assert.equal(refusal(() => plan(issue(), "resolve")).reason, REFUSAL.DISPOSITION_REQUIRED);
    assert.equal(refusal(() => plan(issue(), "resolve", { disposition: "MAGIC" })).reason, REFUSAL.DISPOSITION_REQUIRED);
    assert.equal(plan(issue({ disposition: "SCRAP" }), "resolve").patch.disposition, "SCRAP");
    assert.equal(plan(issue(), "resolve", { disposition: "repair" }).patch.disposition, "REPAIR");
  });

  test("closing: the linked actions decide (every status)", () => {
    const resolved = issue({ status: "RESOLVED" });
    const verdict = { OPEN: false, IN_PROGRESS: false, IMPLEMENTED: false, VERIFIED: true, CLOSED: true, CANCELLED: true };
    for (const [state, ok] of Object.entries(verdict)) {
      const run = () => plan(resolved, "close", {}, { linkedActions: [{ status: state }, { status: "VERIFIED" }] });
      if (ok) assert.equal(run().to, "CLOSED", state);
      else assert.equal(refusal(run).reason, REFUSAL.ACTIONS_UNFINISHED, state);
    }
    assert.equal(plan(resolved, "close", {}, { linkedActions: [] }).to, "CLOSED", "LOW issue with no actions may close");
  });

  test("HIGH and CRITICAL need a corrective action that is not cancelled, and a closure comment (D3, D4)", () => {
    for (const severity of ["HIGH", "CRITICAL"]) {
      const resolved = issue({ status: "RESOLVED", severity });
      const ok = { linkedActions: [{ status: "VERIFIED" }], actorId: 9 };
      assert.equal(refusal(() => plan(resolved, "close", { reason: REASON }, { linkedActions: [] })).reason, REFUSAL.ACTION_REQUIRED);
      assert.equal(refusal(() => plan(resolved, "close", { reason: REASON }, { linkedActions: [{ status: "CANCELLED" }] })).reason, REFUSAL.ACTION_REQUIRED);
      for (const bad of [undefined, "", "   ", "short", "!!!!!!!!!!!!"]) assert.equal(refusal(() => plan(resolved, "close", { reason: bad }, ok)).reason, REFUSAL.REASON_REQUIRED, String(bad));
      const planned = plan(resolved, "close", { reason: `  ${REASON}  ` }, ok);
      assert.equal(planned.reason, REASON, "trimmed and preserved for history");
    }
    assert.equal(plan(issue({ status: "RESOLVED", severity: "MEDIUM" }), "close").reason, "", "no comment needed below HIGH");
  });

  test("the closer must differ from the resolver unless the tenant turns the rule off (D5)", () => {
    const resolved = issue({ status: "RESOLVED" });
    const facts = { resolverUserId: 9, actorId: 9 };
    assert.equal(refusal(() => plan(resolved, "close", {}, facts)).reason, REFUSAL.SEPARATION_OF_DUTIES);
    assert.equal(plan(resolved, "close", {}, { ...facts, separationOfDuties: false }).to, "CLOSED");
    assert.equal(plan(resolved, "close", {}, { resolverUserId: 8, actorId: 9 }).to, "CLOSED");
  });

  test("an unknown resolver (a record that predates the history) is refused, not waved through (INC-20A)", () => {
    const resolved = issue({ status: "RESOLVED" });
    assert.deepEqual(refusal(() => plan(resolved, "close", {}, { resolverUserId: null })), { status: 409, reason: REFUSAL.SEPARATION_UNVERIFIABLE });
    assert.deepEqual(refusal(() => plan(resolved, "close", {}, { resolverUserId: undefined })), { status: 409, reason: REFUSAL.SEPARATION_UNVERIFIABLE });
    // switching the rule off is the tenant's explicit, audited choice
    assert.equal(plan(resolved, "close", {}, { resolverUserId: null, separationOfDuties: false }).to, "CLOSED");
  });

  test("reopen and cancel need a meaningful reason; reopen works from RESOLVED and CLOSED and returns to INVESTIGATING (D6)", () => {
    for (const from of ["RESOLVED", "CLOSED"]) {
      assert.equal(refusal(() => plan(issue({ status: from }), "reopen", { reason: "no" })).reason, REFUSAL.REASON_REQUIRED);
      const p = plan(issue({ status: from }), "reopen", { reason: REASON });
      assert.deepEqual([p.to, p.reopen], ["INVESTIGATING", true]);
    }
    for (const from of ["OPEN", "INVESTIGATING", "CONTAINED"]) {
      assert.equal(refusal(() => plan(issue({ status: from }), "cancel", {})).reason, REFUSAL.REASON_REQUIRED);
      assert.equal(plan(issue({ status: from }), "cancel", { reason: REASON }).to, "CANCELLED");
    }
    assert.equal(refusal(() => plan(issue({ status: "RESOLVED" }), "cancel", { reason: REASON })).reason, REFUSAL.INVALID_STATE);
  });

  test("states outside the graph are refused with 409", () => {
    assert.deepEqual(refusal(() => plan(issue({ status: "CLOSED" }), "start_investigation")), { status: 409, reason: REFUSAL.INVALID_STATE });
    assert.deepEqual(refusal(() => plan(issue({ status: "CANCELLED" }), "reopen", { reason: REASON })), { status: 409, reason: REFUSAL.INVALID_STATE });
    assert.deepEqual(refusal(() => plan(issue(), "explode")), { status: 400, reason: REFUSAL.UNKNOWN_ACTION });
  });

  test("a reason that is too long or not text is refused", () => {
    assert.equal(refusal(() => plan(issue(), "cancel", { reason: "x".repeat(2001) })).reason, REFUSAL.REASON_REQUIRED);
    assert.equal(refusal(() => plan(issue(), "cancel", { reason: { text: "object" } })).reason, REFUSAL.REASON_REQUIRED);
  });
});

describe("corrective action planner", () => {
  test("starting needs an active, eligible owner (D7)", () => {
    assert.equal(refusal(() => aplan(row({ owner_user_id: null }), "start")).reason, REFUSAL.OWNER_REQUIRED);
    assert.equal(refusal(() => aplan(row(), "start", {}, { ownerEligible: false })).reason, REFUSAL.OWNER_INELIGIBLE);
    assert.equal(aplan(row(), "start").to, "IN_PROGRESS");
  });

  test("the action graph has no shortcuts", () => {
    assert.equal(refusal(() => aplan(row(), "verify", { effectiveness: "EFFECTIVE" })).reason, REFUSAL.INVALID_STATE);
    assert.equal(refusal(() => aplan(row(), "close")).reason, REFUSAL.INVALID_STATE);
    assert.equal(refusal(() => aplan(row(), "implement")).reason, REFUSAL.INVALID_STATE);
    assert.equal(aplan(row({ status: "IN_PROGRESS" }), "implement").patch.implemented_at, "2026-01-01 00:00:00");
  });

  test("verification needs EFFECTIVE or NOT_EFFECTIVE and records the actor", () => {
    const r = row({ status: "IMPLEMENTED" });
    for (const bad of [undefined, "", "PENDING", "great"]) assert.equal(refusal(() => aplan(r, "verify", { effectiveness: bad })).reason, REFUSAL.EFFECTIVENESS_REQUIRED, String(bad));
    const p = aplan(r, "verify", { effectiveness: "effective" });
    assert.deepEqual([p.to, p.patch.verified_by, p.patch.verified_at, p.patch.effectiveness], ["VERIFIED", 9, "2026-01-01 00:00:00", "EFFECTIVE"]);
  });

  test("the verifier must differ from the implementer unless the tenant turns the rule off (D5)", () => {
    const r = row({ status: "IMPLEMENTED" });
    const facts = { implementerUserId: 9, actorId: 9 };
    assert.equal(refusal(() => aplan(r, "verify", { effectiveness: "EFFECTIVE" }, facts)).reason, REFUSAL.SEPARATION_OF_DUTIES);
    assert.equal(aplan(r, "verify", { effectiveness: "EFFECTIVE" }, { ...facts, separationOfDuties: false }).to, "VERIFIED");
    assert.equal(aplan(r, "verify", { effectiveness: "EFFECTIVE" }, { implementerUserId: 8, actorId: 9 }).to, "VERIFIED");
  });

  test("an unknown implementer (a record that predates the history) is refused, not waved through (INC-20A)", () => {
    const r = row({ status: "IMPLEMENTED" });
    assert.deepEqual(refusal(() => aplan(r, "verify", { effectiveness: "EFFECTIVE" }, { implementerUserId: null })), { status: 409, reason: REFUSAL.SEPARATION_UNVERIFIABLE });
    assert.deepEqual(refusal(() => aplan(r, "verify", { effectiveness: "NOT_EFFECTIVE", reason: REASON }, { implementerUserId: null })), { status: 409, reason: REFUSAL.SEPARATION_UNVERIFIABLE });
    assert.equal(aplan(r, "verify", { effectiveness: "EFFECTIVE" }, { implementerUserId: null, separationOfDuties: false }).to, "VERIFIED");
  });

  test("NOT_EFFECTIVE returns the action to work, keeps the failed result, and needs a reason and an owner (D10)", () => {
    const r = row({ status: "IMPLEMENTED" });
    assert.equal(refusal(() => aplan(r, "verify", { effectiveness: "NOT_EFFECTIVE" })).reason, REFUSAL.REASON_REQUIRED);
    const p = aplan(r, "verify", { effectiveness: "NOT_EFFECTIVE", reason: REASON });
    assert.deepEqual([p.to, p.action, p.patch.effectiveness, p.patch.verified_by, p.detail.effectiveness], ["IN_PROGRESS", "verify_not_effective", "NOT_EFFECTIVE", 9, "NOT_EFFECTIVE"]);
    assert.equal(refusal(() => aplan(row({ status: "IMPLEMENTED", owner_user_id: null }), "verify", { effectiveness: "NOT_EFFECTIVE", reason: REASON })).reason, REFUSAL.OWNER_REQUIRED);
    // a second verification is impossible until the work is done again
    assert.equal(refusal(() => aplan(row({ status: "IN_PROGRESS" }), "verify", { effectiveness: "EFFECTIVE" })).reason, REFUSAL.INVALID_STATE);
    const again = aplan(row({ status: "IN_PROGRESS" }), "implement");
    assert.deepEqual([again.patch.effectiveness, again.patch.verified_by], ["", null]);
  });

  test("cancel and reopen need a meaningful reason; reopen returns to work and needs an owner", () => {
    for (const from of ["OPEN", "IN_PROGRESS"]) {
      assert.equal(refusal(() => aplan(row({ status: from }), "cancel")).reason, REFUSAL.REASON_REQUIRED);
      assert.equal(aplan(row({ status: from }), "cancel", { reason: REASON }).to, "CANCELLED");
    }
    for (const from of ["VERIFIED", "CLOSED"]) {
      assert.equal(refusal(() => aplan(row({ status: from }), "reopen", { reason: "no" })).reason, REFUSAL.REASON_REQUIRED);
      assert.equal(refusal(() => aplan(row({ status: from, owner_user_id: null }), "reopen", { reason: REASON })).reason, REFUSAL.OWNER_REQUIRED);
      const p = aplan(row({ status: from }), "reopen", { reason: REASON });
      assert.deepEqual([p.to, p.reopen], ["IN_PROGRESS", true]);
    }
    assert.equal(aplan(row({ status: "VERIFIED" }), "close").to, "CLOSED");
  });
});

describe("allowed transitions (guidance only)", () => {
  const names = (list) => list.map((t) => t.action).sort();
  test("a caller sees only what their permissions allow", () => {
    const rec = { status: "INVESTIGATING", severity: "LOW" };
    assert.deepEqual(names(allowedTransitions("issue", rec, { canUpdate: true, canExecute: false })), ["contain", "resolve"]);
    assert.deepEqual(names(allowedTransitions("issue", rec, { canUpdate: true, canExecute: true })), ["cancel", "contain", "resolve"]);
    assert.deepEqual(allowedTransitions("issue", rec, {}), []);
    assert.deepEqual(names(allowedTransitions("issue", rec, { canExecute: true })), ["cancel"]);
  });

  test("HIGH and CRITICAL open issues are not offered a direct resolve", () => {
    for (const severity of ["HIGH", "CRITICAL"]) {
      const list = allowedTransitions("issue", { status: "OPEN", severity }, { canUpdate: true, canExecute: true });
      assert.ok(!list.some((t) => t.action === "resolve"));
      assert.ok(list.some((t) => t.action === "start_investigation"));
    }
  });

  test("entries say what the dialog must collect", () => {
    const close = allowedTransitions("issue", { status: "RESOLVED", severity: "HIGH" }, { canExecute: true }).find((t) => t.action === "close");
    assert.equal(close.requires_reason, true);
    const lowClose = allowedTransitions("issue", { status: "RESOLVED", severity: "LOW" }, { canExecute: true }).find((t) => t.action === "close");
    assert.equal(lowClose.requires_reason, false);
    const verify = allowedTransitions("action", { status: "IMPLEMENTED", owner_user_id: 1 }, { canExecute: true }).find((t) => t.action === "verify");
    assert.equal(verify.requires_effectiveness, true);
    const start = allowedTransitions("action", { status: "OPEN", owner_user_id: null }, { canUpdate: true }).find((t) => t.action === "start");
    assert.ok(start.blocked_reason, "no owner yet");
  });
});

describe("no path bypasses the planner", () => {
  const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const quality = read("../services/manufacturing-quality/quality.js");
  const governance = read("../services/manufacturing-quality/governance.js");
  const router = read("../services/manufacturing-quality/router-manufacturing-quality.js");

  test("all four legacy update functions delegate status changes to the governed path", () => {
    assert.equal((quality.match(/Gov\.transitionRow\(/g) || []).length, 2);
    assert.equal((quality.match(/Gov\.transitionRowAsync\(/g) || []).length, 2);
    assert.equal((quality.match(/Gov\.statusMoveRequest\(/g) || []).length, 4);
  });

  test("identity is never read from the request body in the governed code", () => {
    assert.doesNotMatch(governance, /body\.(actor|user|verified_by|performed_by|detected_by|actor_user_id)/);
    assert.match(governance, /actorId: actor\.id/);
    assert.match(quality, /detected_by: actor\?\.id \?\? null/);
  });

  test("the guarded update checks both the version and the previous status", () => {
    assert.match(governance, /WHERE id = \? AND version = \? AND status = \?/);
    assert.match(governance, /changes \|\| 0\) !== 1/);
  });

  test("authorization is done by the service against the record's organization", () => {
    assert.match(governance, /row\.organization_id/);
    assert.doesNotMatch(governance, /req\.|body\.organization_id.*checkPermission/);
  });

  test("the transition routes have no request-organization gate; the service checks read and update or execute", () => {
    assert.match(router, /"\/issues\/:ref\/transition",\n\s+authAsync,\n\s+wrap/);
    assert.match(router, /"\/corrective-actions\/:ref\/transition",\n\s+authAsync,\n\s+wrap/);
    assert.match(governance, /hasPermission\(db, actor, kind, "read", row\.organization_id\)/);
    assert.match(governance, /hasPermissionAsync\(db, actor, kind, "read", row\.organization_id\)/);
  });

  test("history is written in the same transaction as the status update, and the event only after it", () => {
    const persist = governance.slice(governance.indexOf("function persist("), governance.indexOf("async function persistAsync"));
    assert.match(persist, /transaction\(db, \(\) => \{/);
    assert.ok(persist.indexOf("HISTORY_SQL") > persist.indexOf("guardedSql"));
    assert.doesNotMatch(persist, /publishManufacturingQualityEvent/);
  });
});
