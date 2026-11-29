// Inspection transition rules without a database (INC-21 stage 1): the declarative model, the pure planner, creation
// rules, completion validation, the allowed-transitions guidance and static guards on the module's purity.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  INSPECTION_INITIAL_STATUS,
  INSPECTION_NO_EXIT_STATUSES,
  INSPECTION_REFUSAL,
  INSPECTION_RESULT_STATUSES,
  INSPECTION_TRANSITIONS,
  allowedInspectionTransitions,
  planInspectionCreation,
  planInspectionTransition,
} from "../services/manufacturing-quality/inspection-transitions.js";
import { QualityRefusal, REFUSAL } from "../services/manufacturing-quality/transitions.js";
import { INSPECTION_STATUSES } from "../services/manufacturing-quality/constants.js";

const NOW = "2026-01-02 03:04:05";
const REASON = "A meaningful reason for the change";
const row = (over = {}) => ({ status: "PLANNED", sample_size: 10, passed_count: 10, failed_count: 0, performed_by: null, performed_at: null, version: 3, ...over });
const plan = (r, action, input = {}, facts = {}) => planInspectionTransition({ row: r, action, input: { version: 3, ...input }, facts: { actorId: 9, now: NOW, ...facts } });
const refusal = (fn) => {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof QualityRefusal, String(e));
    return { status: e.status, reason: e.reason };
  }
  return null;
};
// Every (status, action) pair, and the inputs that make an otherwise valid call.
const OK_INPUT = { start: {}, pass: {}, fail: { failed_count: 2, passed_count: 8 }, cancel: { reason: REASON }, waive: { reason: REASON }, reopen: { reason: REASON } };

describe("inspection model", () => {
  test("every transition starts and ends in a known status and names an existing permission", () => {
    for (const [name, t] of Object.entries(INSPECTION_TRANSITIONS)) {
      assert.ok(INSPECTION_STATUSES.includes(t.to), name);
      for (const f of t.from) assert.ok(INSPECTION_STATUSES.includes(f), `${name} from ${f}`);
      assert.ok(["update", "execute"].includes(t.permission), name);
    }
  });
  test("the approved matrix, exactly", () => {
    const shape = Object.fromEntries(Object.entries(INSPECTION_TRANSITIONS).map(([k, t]) => [k, [t.from.join("|"), t.to, t.permission, t.reason]]));
    assert.deepEqual(shape, {
      start: ["PLANNED", "IN_PROGRESS", "update", "none"],
      pass: ["IN_PROGRESS", "PASSED", "update", "none"],
      fail: ["IN_PROGRESS", "FAILED", "update", "none"],
      cancel: ["PLANNED|IN_PROGRESS", "CANCELLED", "execute", "required"],
      waive: ["PLANNED|IN_PROGRESS", "WAIVED", "execute", "required"],
      reopen: ["PASSED|FAILED", "IN_PROGRESS", "execute", "required"],
    });
  });
  test("no new status is introduced and WAIVED / CANCELLED have no exit", () => {
    for (const t of Object.values(INSPECTION_TRANSITIONS)) {
      for (const s of INSPECTION_NO_EXIT_STATUSES) assert.ok(!t.from.includes(s));
    }
    assert.deepEqual([...INSPECTION_STATUSES].sort(), ["CANCELLED", "FAILED", "IN_PROGRESS", "PASSED", "PLANNED", "WAIVED"]);
    assert.deepEqual([...INSPECTION_RESULT_STATUSES], ["PASSED", "FAILED"]);
  });
  test("FAILED is never a source of waive", () => {
    assert.ok(!INSPECTION_TRANSITIONS.waive.from.includes("FAILED"));
  });
});

describe("every allowed transition", () => {
  const cases = [
    ["PLANNED", "start", "IN_PROGRESS"],
    ["IN_PROGRESS", "pass", "PASSED"],
    ["IN_PROGRESS", "fail", "FAILED"],
    ["PLANNED", "cancel", "CANCELLED"],
    ["IN_PROGRESS", "cancel", "CANCELLED"],
    ["PLANNED", "waive", "WAIVED"],
    ["IN_PROGRESS", "waive", "WAIVED"],
    ["PASSED", "reopen", "IN_PROGRESS"],
    ["FAILED", "reopen", "IN_PROGRESS"],
  ];
  for (const [from, action, to] of cases) {
    test(`${from} --${action}--> ${to}`, () => {
      const p = plan(row({ status: from }), action, OK_INPUT[action]);
      assert.equal(p.from, from);
      assert.equal(p.to, to);
      assert.equal(p.patch.status, to);
      assert.equal(p.version, 3);
      assert.equal(p.permission, INSPECTION_TRANSITIONS[action].permission);
    });
  }
});

describe("every prohibited transition", () => {
  test("each (status, action) pair outside the matrix is refused 409 invalid_state", () => {
    let checked = 0;
    for (const status of INSPECTION_STATUSES) {
      for (const action of Object.keys(INSPECTION_TRANSITIONS)) {
        if (INSPECTION_TRANSITIONS[action].from.includes(status)) continue;
        assert.deepEqual(refusal(() => plan(row({ status }), action, OK_INPUT[action])), { status: 409, reason: REFUSAL.INVALID_STATE }, `${status} ${action}`);
        checked += 1;
      }
    }
    assert.equal(checked, 6 * 6 - 9);
  });
  test("terminal statuses refuse everything", () => {
    for (const status of INSPECTION_NO_EXIT_STATUSES) {
      for (const action of Object.keys(INSPECTION_TRANSITIONS)) assert.equal(refusal(() => plan(row({ status }), action, OK_INPUT[action])).reason, REFUSAL.INVALID_STATE);
    }
  });
  test("a completed result cannot be started, passed, failed, cancelled or waived", () => {
    for (const status of INSPECTION_RESULT_STATUSES) {
      for (const action of ["start", "pass", "fail", "cancel", "waive"]) assert.equal(refusal(() => plan(row({ status }), action, OK_INPUT[action])).reason, REFUSAL.INVALID_STATE);
    }
  });
  test("unknown, missing and prototype-named actions are refused 400 unknown_action", () => {
    for (const action of ["approve", "", undefined, null, 5, {}, "constructor", "__proto__", "toString", "hasOwnProperty"]) {
      assert.deepEqual(refusal(() => plan(row(), action)), { status: 400, reason: REFUSAL.UNKNOWN_ACTION }, String(action));
    }
  });
  test("an unrecognised or missing current status is refused, never planned", () => {
    for (const status of ["DONE", "planned", "", null, undefined, 7]) assert.equal(refusal(() => plan(row({ status }), "start")).reason, REFUSAL.INVALID_STATE, String(status));
  });
});

describe("FAILED cannot be waived", () => {
  test("refused with a message that points to retest or an issue", () => {
    let message = "";
    try {
      plan(row({ status: "FAILED" }), "waive", { reason: REASON });
    } catch (e) {
      message = e.message;
      assert.equal(e.status, 409);
      assert.equal(e.reason, REFUSAL.INVALID_STATE);
    }
    assert.match(message, /failed inspection cannot be waived/i);
  });
  test("reopening a FAILED inspection first, then waiving, is the only route (and is itself a governed step)", () => {
    const reopened = plan(row({ status: "FAILED" }), "reopen", { reason: REASON });
    assert.equal(reopened.to, "IN_PROGRESS");
    assert.equal(plan(row({ status: reopened.to }), "waive", { reason: REASON }).to, "WAIVED");
  });
});

describe("mandatory reasons", () => {
  for (const action of ["cancel", "waive", "reopen"]) {
    const status = action === "reopen" ? "PASSED" : "PLANNED";
    test(`${action} requires a meaningful reason`, () => {
      for (const reason of [undefined, null, "", "   ", "short", "         ", "!!!!!!!!!!!!", 12345678901]) {
        assert.equal(refusal(() => plan(row({ status }), action, { reason }))?.reason, REFUSAL.REASON_REQUIRED, JSON.stringify(reason));
      }
      assert.equal(plan(row({ status }), action, { reason: REASON }).reason, REASON);
    });
  }
  test("a reason over the maximum length is refused", () => {
    assert.equal(refusal(() => plan(row(), "cancel", { reason: "x".repeat(2001) })).reason, REFUSAL.REASON_REQUIRED);
  });
  test("start, pass and fail do not need a reason", () => {
    assert.equal(plan(row(), "start").reason, "");
    assert.equal(plan(row({ status: "IN_PROGRESS" }), "pass").reason, "");
  });
  test("the reason is trimmed", () => {
    assert.equal(plan(row(), "waive", { reason: `  ${REASON}  ` }).reason, REASON);
  });
});

describe("version", () => {
  test("is required for every action and must be a positive integer", () => {
    for (const version of [undefined, null, "", 0, -1, 1.5, "abc", NaN]) {
      assert.equal(refusal(() => planInspectionTransition({ row: row(), action: "start", input: { version }, facts: { actorId: 9, now: NOW } })).reason, REFUSAL.VERSION_REQUIRED, String(version));
    }
    assert.equal(planInspectionTransition({ row: row(), action: "start", input: { version: "4" }, facts: { actorId: 9, now: NOW } }).version, 4);
  });
});

describe("completion: PASSED", () => {
  const inProgress = (over = {}) => row({ status: "IN_PROGRESS", ...over });
  test("passes when passed + failed = sample_size and nothing failed", () => {
    const p = plan(inProgress({ passed_count: 10, failed_count: 0, sample_size: 10 }), "pass");
    assert.deepEqual([p.patch.sample_size, p.patch.passed_count, p.patch.failed_count], [10, 10, 0]);
    assert.equal(p.patch.performed_at, NOW);
  });
  test("refuses passed + failed < sample_size", () => {
    assert.equal(refusal(() => plan(inProgress({ passed_count: 9 }), "pass")).reason, INSPECTION_REFUSAL.RESULTS_INCONSISTENT);
  });
  test("refuses passed + failed > sample_size", () => {
    assert.equal(refusal(() => plan(inProgress(), "pass", { passed_count: 11 })).reason, INSPECTION_REFUSAL.RESULTS_INCONSISTENT);
  });
  test("refuses any failed items", () => {
    assert.equal(refusal(() => plan(inProgress(), "pass", { passed_count: 9, failed_count: 1 })).reason, INSPECTION_REFUSAL.RESULTS_INCONSISTENT);
  });
  test("supplied counts override the stored ones; stored counts are used when nothing is supplied", () => {
    const p = plan(inProgress({ sample_size: 5, passed_count: 1, failed_count: 0 }), "pass", { sample_size: 20, passed_count: 20 });
    assert.deepEqual([p.patch.sample_size, p.patch.passed_count, p.patch.failed_count], [20, 20, 0]);
  });
  test("is incomplete when any count is missing", () => {
    for (const over of [{ sample_size: null }, { passed_count: null }, { failed_count: null }, { sample_size: undefined }]) {
      assert.equal(refusal(() => plan(inProgress(over), "pass")).reason, INSPECTION_REFUSAL.RESULTS_INCOMPLETE, JSON.stringify(over));
    }
  });
  test("a zero sample size is refused (nothing was inspected)", () => {
    assert.equal(refusal(() => plan(inProgress({ sample_size: 0, passed_count: 0, failed_count: 0 }), "pass")).reason, INSPECTION_REFUSAL.RESULTS_INCONSISTENT);
  });
  test("malformed counts are refused 400 invalid_input", () => {
    for (const bad of [-1, 1.5, "ten", "1e3", "", NaN, Infinity, true, [], {}, 2 ** 60]) {
      const r = refusal(() => plan(inProgress(), "pass", { passed_count: bad })); // "" is malformed; only undefined/null mean "not supplied"
      assert.equal(r.status, 400, JSON.stringify(bad));
      assert.equal(r.reason, INSPECTION_REFUSAL.INVALID_INPUT, JSON.stringify(bad));
    }
  });
  test("digit strings are accepted as counts", () => {
    assert.equal(plan(inProgress(), "pass", { passed_count: "10", sample_size: " 10 " }).patch.passed_count, 10);
  });
});

describe("completion: FAILED", () => {
  const inProgress = (over = {}) => row({ status: "IN_PROGRESS", ...over });
  test("fails with at least one failed item", () => {
    const p = plan(inProgress(), "fail", { passed_count: 7, failed_count: 3 });
    assert.deepEqual([p.patch.passed_count, p.patch.failed_count, p.to], [7, 3, "FAILED"]);
    assert.equal(p.patch.performed_at, NOW);
  });
  test("passed + failed may be less than the sample (inspection stopped at the first failures)", () => {
    assert.equal(plan(inProgress(), "fail", { passed_count: 2, failed_count: 1 }).to, "FAILED");
  });
  test("refuses passed + failed above the sample size", () => {
    assert.equal(refusal(() => plan(inProgress(), "fail", { passed_count: 9, failed_count: 2 })).reason, INSPECTION_REFUSAL.RESULTS_INCONSISTENT);
  });
  test("with no failed items a meaningful finding note is required, and is kept in the detail", () => {
    assert.equal(refusal(() => plan(inProgress(), "fail")).reason, INSPECTION_REFUSAL.RESULTS_INCOMPLETE);
    assert.equal(refusal(() => plan(inProgress(), "fail", { finding_note: "bad" })).reason, INSPECTION_REFUSAL.RESULTS_INCOMPLETE);
    const p = plan(inProgress(), "fail", { finding_note: "  Certificate is missing  " });
    assert.equal(p.detail.finding_note, "Certificate is missing");
  });
  test("a non-text finding note is refused", () => {
    assert.equal(refusal(() => plan(inProgress(), "fail", { failed_count: 1, passed_count: 9, finding_note: 5 })).reason, INSPECTION_REFUSAL.INVALID_INPUT);
  });
  test("is incomplete when counts are missing", () => {
    assert.equal(refusal(() => plan(inProgress({ failed_count: null }), "fail")).reason, INSPECTION_REFUSAL.RESULTS_INCOMPLETE);
  });
});

describe("identity and time are server-owned", () => {
  test("start records the acting user from facts, ignoring a supplied performed_by", () => {
    const p = plan(row(), "start", { performed_by: 777, performed_at: "1999-01-01 00:00:00", status: "PASSED" });
    assert.equal(p.patch.performed_by, 9);
    assert.equal(p.patch.performed_at, null);
    assert.equal(p.patch.status, "IN_PROGRESS");
  });
  test("completion time comes from facts.now, never from the input", () => {
    const p = plan(row({ status: "IN_PROGRESS" }), "pass", { performed_at: "1999-01-01 00:00:00", performed_by: 777 });
    assert.equal(p.patch.performed_at, NOW);
    assert.equal(p.patch.performed_by, 9, "an inspection with no recorded inspector takes the acting user, not the input");
  });
  test("an existing inspector is not replaced on completion", () => {
    const p = plan(row({ status: "IN_PROGRESS", performed_by: 4 }), "pass");
    assert.ok(!("performed_by" in p.patch));
  });
  test("the target status can never be chosen by the caller", () => {
    for (const status of INSPECTION_STATUSES) assert.equal(plan(row(), "start", { status }).to, "IN_PROGRESS");
  });
  test("start without an acting user, or completion without a server time, is a programming error and refused", () => {
    assert.equal(refusal(() => plan(row(), "start", {}, { actorId: undefined })).reason, INSPECTION_REFUSAL.ACTOR_REQUIRED);
    assert.equal(refusal(() => plan(row(), "start", {}, { actorId: "9" })).reason, INSPECTION_REFUSAL.ACTOR_REQUIRED);
    assert.equal(refusal(() => plan(row({ status: "IN_PROGRESS" }), "pass", {}, { now: undefined })).reason, INSPECTION_REFUSAL.ACTOR_REQUIRED);
  });
});

describe("governed reopen", () => {
  test("returns to IN_PROGRESS, clears the completion time, keeps the counts and preserves the previous result", () => {
    const r = row({ status: "PASSED", performed_by: 4, performed_at: "2026-01-01 10:00:00" });
    const p = plan(r, "reopen", { reason: REASON });
    assert.equal(p.to, "IN_PROGRESS");
    assert.equal(p.reopen, true);
    assert.equal(p.permission, "execute");
    assert.equal(p.patch.performed_at, null);
    assert.ok(!("sample_size" in p.patch) && !("passed_count" in p.patch) && !("failed_count" in p.patch), "counts stay for correction");
    assert.deepEqual(p.detail.previous, { status: "PASSED", sample_size: 10, passed_count: 10, failed_count: 0, performed_by: 4, performed_at: "2026-01-01 10:00:00" });
  });
  test("a FAILED result is preserved the same way", () => {
    const p = plan(row({ status: "FAILED", passed_count: 7, failed_count: 3 }), "reopen", { reason: REASON });
    assert.equal(p.detail.previous.status, "FAILED");
    assert.equal(p.detail.previous.failed_count, 3);
  });
  test("only reopen is flagged as a reopen", () => {
    for (const [action, t] of Object.entries(INSPECTION_TRANSITIONS)) assert.equal(!!t.reopen, action === "reopen");
  });
  test("a reopened inspection can be completed again", () => {
    const reopened = plan(row({ status: "PASSED" }), "reopen", { reason: REASON });
    const again = plan(row({ status: reopened.to, version: 4 }), "pass", { version: 4 });
    assert.equal(again.to, "PASSED");
  });
});

describe("planner purity and malformed input", () => {
  test("does not mutate its arguments and is deterministic", () => {
    const r = Object.freeze(row({ status: "IN_PROGRESS" }));
    const input = Object.freeze({ version: 3, passed_count: 10 });
    const facts = Object.freeze({ actorId: 9, now: NOW });
    const a = planInspectionTransition({ row: r, action: "pass", input, facts });
    const b = planInspectionTransition({ row: r, action: "pass", input, facts });
    assert.deepEqual(a, b);
  });
  test("non-object arguments are refused 400 invalid_input, never thrown as TypeErrors", () => {
    for (const input of ["x", 5, [], true]) assert.equal(refusal(() => planInspectionTransition({ row: row(), action: "start", input, facts: { actorId: 9 } })).reason, INSPECTION_REFUSAL.INVALID_INPUT);
    assert.equal(refusal(() => planInspectionTransition({ row: row(), action: "start", input: { version: 3 }, facts: "x" })).reason, INSPECTION_REFUSAL.INVALID_INPUT);
    for (const bad of [null, undefined, "PLANNED", [], 5]) assert.equal(refusal(() => planInspectionTransition({ row: bad, action: "start", input: { version: 3 }, facts: { actorId: 9 } })).reason, REFUSAL.INVALID_STATE);
    assert.equal(refusal(() => planInspectionTransition()).reason, REFUSAL.INVALID_STATE);
  });
  test("missing input and facts are treated as empty (and then fail on their own rule)", () => {
    assert.equal(refusal(() => planInspectionTransition({ row: row(), action: "start" })).reason, REFUSAL.VERSION_REQUIRED);
  });
  test("refusals carry no record content or identity", () => {
    const e = (() => { try { plan(row({ status: "FAILED", performed_by: 4242 }), "waive", { reason: REASON }); } catch (x) { return x; } })();
    assert.doesNotMatch(JSON.stringify(e.details ?? e), /4242|meaningful reason/);
  });
});

describe("creation", () => {
  test("always yields PLANNED", () => {
    assert.equal(INSPECTION_INITIAL_STATUS, "PLANNED");
    for (const input of [undefined, null, {}, { status: undefined }, { status: null }, { status: "" }, { status: "PLANNED" }, { status: " planned " }]) {
      assert.equal(planInspectionCreation({ input }).status, "PLANNED", JSON.stringify(input));
    }
    assert.equal(planInspectionCreation().status, "PLANNED");
  });
  test("any other status is refused 400 initial_state", () => {
    for (const status of ["IN_PROGRESS", "PASSED", "FAILED", "WAIVED", "CANCELLED", "DONE", 5, true, {}, []]) {
      const r = refusal(() => planInspectionCreation({ input: { status } }));
      assert.deepEqual(r, { status: 400, reason: INSPECTION_REFUSAL.INITIAL_STATE }, JSON.stringify(status));
    }
  });
  test("identity and time fields are reported as ignored, never used", () => {
    const p = planInspectionCreation({ input: { performed_by: 5, performed_at: "x", organization_id: 3, tenant_id: 1, created_by: 2, version: 9, title: "T" } });
    assert.deepEqual(p.ignored.sort(), ["created_by", "organization_id", "performed_at", "performed_by", "tenant_id", "version"]);
    assert.deepEqual(Object.keys(p).sort(), ["counts", "ignored", "status"]);
  });
  test("optional counts are validated", () => {
    assert.deepEqual(planInspectionCreation({ input: { sample_size: 10, passed_count: 0, failed_count: 0 } }).counts, { sample_size: 10, passed_count: 0, failed_count: 0 });
    assert.deepEqual(planInspectionCreation({ input: {} }).counts, { sample_size: null, passed_count: null, failed_count: null });
    assert.equal(refusal(() => planInspectionCreation({ input: { sample_size: 5, passed_count: 4, failed_count: 2 } })).reason, INSPECTION_REFUSAL.RESULTS_INCONSISTENT);
    assert.equal(refusal(() => planInspectionCreation({ input: { passed_count: 1 } })).reason, INSPECTION_REFUSAL.RESULTS_INCONSISTENT);
    assert.equal(refusal(() => planInspectionCreation({ input: { sample_size: -1 } })).reason, INSPECTION_REFUSAL.INVALID_INPUT);
  });
  test("a non-object body is refused", () => {
    for (const input of ["x", 5, [], true]) assert.equal(refusal(() => planInspectionCreation({ input })).reason, INSPECTION_REFUSAL.INVALID_INPUT);
  });
});

describe("allowed transitions guidance", () => {
  const names = (status, perms) => allowedInspectionTransitions({ status }, perms).map((a) => a.action);
  test("routine actions need update; governed actions need execute", () => {
    assert.deepEqual(names("PLANNED", { canUpdate: true }), ["start"]);
    assert.deepEqual(names("PLANNED", { canExecute: true }), ["cancel", "waive"]);
    assert.deepEqual(names("PLANNED", { canUpdate: true, canExecute: true }), ["start", "cancel", "waive"]);
    assert.deepEqual(names("IN_PROGRESS", { canUpdate: true, canExecute: true }), ["pass", "fail", "cancel", "waive"]);
    assert.deepEqual(names("PASSED", { canUpdate: true, canExecute: true }), ["reopen"]);
    assert.deepEqual(names("FAILED", { canUpdate: true, canExecute: true }), ["reopen"]);
  });
  test("nothing is offered without permission, from a terminal status, or for malformed records", () => {
    assert.deepEqual(names("PLANNED", {}), []);
    assert.deepEqual(names("WAIVED", { canUpdate: true, canExecute: true }), []);
    assert.deepEqual(names("CANCELLED", { canUpdate: true, canExecute: true }), []);
    assert.deepEqual(allowedInspectionTransitions(null, { canUpdate: true }), []);
    assert.deepEqual(allowedInspectionTransitions({ status: "DONE" }, { canUpdate: true, canExecute: true }), []);
  });
  test("a failed inspection never lists waive", () => {
    assert.ok(!names("FAILED", { canUpdate: true, canExecute: true }).includes("waive"));
  });
  test("each entry says whether a reason and results are required", () => {
    const waive = allowedInspectionTransitions({ status: "PLANNED" }, { canExecute: true }).find((a) => a.action === "waive");
    assert.deepEqual(waive, { action: "waive", to: "WAIVED", permission: "execute", requires_reason: true, requires_results: false });
    const pass = allowedInspectionTransitions({ status: "IN_PROGRESS" }, { canUpdate: true }).find((a) => a.action === "pass");
    assert.equal(pass.requires_results, true);
    assert.equal(pass.requires_reason, false);
  });
});

describe("static guards", () => {
  const src = readFileSync(new URL("../services/manufacturing-quality/inspection-transitions.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const code = src.replace(/^\s*\/\/.*$/gm, "");
  test("the planner module is pure: no database, clock, randomness, environment or I/O", () => {
    for (const forbidden of [/\bdb\b/, /queryAll|queryOne|run\(/, /Date\b/, /Math\.random/, /process\./, /fs\b/, /fetch\(/, /import\s+.*\bdb\.js/]) assert.doesNotMatch(code, forbidden, String(forbidden));
  });
  test("identity and time are never read from the request input", () => {
    assert.doesNotMatch(code, /(body|input)\.(performed_by|performed_at|actor|actorId|now)\b/);
    assert.match(code, /known\.actorId/);
    assert.match(code, /known\.now/);
  });
  test("transitions.js (INC-20) is not modified by this stage's module, only imported", () => {
    assert.match(code, /from "\.\/transitions\.js"/);
  });
});
