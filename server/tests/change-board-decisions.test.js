// Change Board decision rules, tested without a database.
//
//   1. Pure tests of server/services/change/decisions.js.
//   2. Tests that call the REAL screenRequest / screenRequestAsync / decideOrder / decideOrderAsync against a
//      small stateful stand-in for the database driver. It holds one change request and one change order in
//      memory, applies the UPDATE statements the service issues to them, and records every statement, so the
//      tests can see exactly what was changed and audited. This executes the production service code, but it is
//      NOT a database or HTTP integration test: the SQL is not executed against PostgreSQL. The HTTP tests in
//      change-api.test.js cover that and need an isolated PostgreSQL.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { screenRequest, screenRequestAsync } from "../services/change/requests.js";
import { decideOrder, decideOrderAsync } from "../services/change/orders.js";
import { TEMPLATES } from "../services/change/process.js";
import { planRequestDecision, planOrderDecision, isBarredRequester, isMeaningfulReason } from "../services/change/decisions.js";

// ── pure rules ───────────────────────────────────────────────────────────────
describe("decision validation (pure)", () => {
  test("change request: APPROVED and REJECTED are accepted, case-insensitively", () => {
    assert.deepEqual(planRequestDecision("APPROVED", undefined), { decision: "APPROVED", target: "APPROVED", reason: "" });
    assert.equal(planRequestDecision("approved", "ok").decision, "APPROVED");
    assert.equal(planRequestDecision("  Rejected ", "Does not meet the standard").target, "REJECTED");
  });

  test("change order: APPROVED, REJECTED and RETURNED (to DRAFT) are accepted", () => {
    assert.equal(planOrderDecision("APPROVED").target, "APPROVED");
    assert.equal(planOrderDecision("REJECTED", "Scope is too broad").target, "REJECTED");
    const returned = planOrderDecision("returned", "Add the missing affected items");
    assert.equal(returned.target, "DRAFT");
    assert.equal(returned.eventType, "ChangeOrderReturned");
  });

  test("missing, empty, mistyped, non-string and unsupported decisions are a 400 - never a rejection", () => {
    for (const bad of [undefined, null, "", "   ", "APPROVE", "approved!", "maybe", "request_changes", "REQUEST_CHANGES", 0, 1, true, [], ["APPROVED"], {}, { decision: "APPROVED" }]) {
      for (const plan of [planRequestDecision, planOrderDecision]) {
        assert.throws(() => plan(bad, "a good reason"), (e) => e.status === 400 && e.code === "CHANGE_INVALID_DECISION", JSON.stringify(bad));
      }
    }
  });

  test("a change request cannot be RETURNED, and the message says what to do instead", () => {
    assert.throws(() => planRequestDecision("RETURNED", "Please rework this"), (e) => e.status === 400 && /cannot be returned/.test(e.message));
  });

  test("a rejection needs a meaningful reason (request and order)", () => {
    for (const reason of [undefined, null, "", "   ", "ab", "--", "...", "!!!"]) {
      assert.throws(() => planRequestDecision("REJECTED", reason), (e) => e.status === 400 && e.code === "CHANGE_DECISION_REASON_REQUIRED", JSON.stringify(reason));
      assert.throws(() => planOrderDecision("REJECTED", reason), (e) => e.status === 400 && e.code === "CHANGE_DECISION_REASON_REQUIRED");
    }
  });

  test("a return needs a meaningful reason", () => {
    for (const reason of [undefined, "", "  ", "x", "??"]) {
      assert.throws(() => planOrderDecision("RETURNED", reason), (e) => e.status === 400 && e.code === "CHANGE_DECISION_REASON_REQUIRED");
    }
  });

  test("approval does not need a reason, but one that is given is checked for type and length", () => {
    assert.equal(planOrderDecision("APPROVED").reason, "");
    assert.equal(planRequestDecision("APPROVED", "  fine  ").reason, "fine");
    assert.throws(() => planRequestDecision("APPROVED", 42), (e) => e.status === 400);
    assert.throws(() => planOrderDecision("REJECTED", "x".repeat(2001)), (e) => e.status === 400);
    assert.doesNotThrow(() => planOrderDecision("REJECTED", "x".repeat(2000)));
  });

  test("what counts as a meaningful reason", () => {
    assert.equal(isMeaningfulReason("No"), false);
    assert.equal(isMeaningfulReason("Non-conforming material"), true);
    assert.equal(isMeaningfulReason("Ré-évaluer"), true);
    assert.equal(isMeaningfulReason("   ...   "), false);
  });
});

describe("separation of duties (pure)", () => {
  test("the requester is barred, by either recorded identity, with number or string ids", () => {
    assert.equal(isBarredRequester({ id: 7 }, [7, null]), true);
    assert.equal(isBarredRequester({ id: "7" }, [null, 7]), true);
    assert.equal(isBarredRequester({ id: 7 }, [8, 9]), false);
  });

  test("an administrator role confers no exception", () => {
    assert.equal(isBarredRequester({ id: 7, is_platform_admin: true, roles: ["platform.admin"] }, [7]), true);
  });

  test("callers with no identity (seeders) are not restricted, and missing subjects bar nobody", () => {
    assert.equal(isBarredRequester(null, [7]), false);
    assert.equal(isBarredRequester({}, [7]), false);
    assert.equal(isBarredRequester({ id: 7 }, []), false);
    assert.equal(isBarredRequester({ id: 7 }, [null, undefined]), false);
  });
});

// ── real service functions under a stateful scripted driver ─────────────────
const TENANT = 1;
const REQUESTER = 11; // raised the change
const OTHER = 22; // another CCB member
const ORIGIN = 33; // raised the change request an order was promoted from

function makeStore({ requestStatus = "SUBMITTED", orderStatus = "IN_REVIEW", requestedBy = REQUESTER, createdBy = REQUESTER, originRequestedBy = ORIGIN } = {}) {
  return {
    log: [],
    change_requests: {
      5: { id: 5, request_ref: "ECR-5", tenant_id: TENANT, request_number: "ECR-5", title: "t", description: "", category: "DESIGN", priority: "HIGH", status: requestStatus, requested_by: requestedBy, created_by: createdBy, reason: "", metadata_json: "{}", version: 1, organization_id: null },
      6: { id: 6, request_ref: "ECR-6", tenant_id: TENANT, request_number: "ECR-6", status: "PROMOTED", requested_by: originRequestedBy, created_by: originRequestedBy, version: 1, metadata_json: "{}" },
    },
    change_orders: {
      9: { id: 9, order_ref: "ECO-9", tenant_id: TENANT, order_number: "ECO-9", title: "o", description: "", change_request_id: 6, status: orderStatus, requested_by: requestedBy, created_by: createdBy, effective_strategy: "DATE", effective_context_json: "{}", metadata_json: "{}", version: 1, organization_id: null },
    },
  };
}

// The customer's workflow tables, answered with the shipped template (workflow 1 = requests, 2 = orders).
const WORKFLOW_KINDS = { 1: "request", 2: "order", 3: "notice" };
function workflowRows(sql, params) {
  if (/FROM change_workflows WHERE tenant_id = \? AND record_kind = \? AND state = 'published'/.test(sql)) {
    const id = { request: 1, order: 2, notice: 3 }[params[1]];
    return [{ id, tenant_id: params[0], record_kind: params[1], version: 1, name: TEMPLATES[params[1]].name, state: "published", published_at: null }];
  }
  if (/FROM change_workflows WHERE id = \? AND tenant_id = \?/.test(sql)) {
    const kind = WORKFLOW_KINDS[params[0]];
    return [{ id: params[0], tenant_id: params[1], record_kind: kind, version: 1, name: TEMPLATES[kind].name, state: "published", published_at: null }];
  }
  if (/FROM change_workflow_statuses WHERE workflow_id = \?/.test(sql)) return TEMPLATES[WORKFLOW_KINDS[params[0]]].statuses.map((x, i) => ({ ...x, sort_order: i }));
  if (/FROM change_workflow_steps WHERE workflow_id = \?/.test(sql)) {
    return TEMPLATES[WORKFLOW_KINDS[params[0]]].steps.map((t) => ({ code: t.code, label: t.label, verb: t.verb, from_status: t.from, to_status: t.to, guard: t.guard, roles_json: JSON.stringify(t.roles), requires_reason: t.requires_reason ? 1 : 0, is_skip: t.is_skip ? 1 : 0, skips_json: JSON.stringify(t.skips), approval_roles_json: JSON.stringify(t.approval_roles) }));
  }
  return null;
}

// One handler for both drivers. `kind` is "get" | "all" | "run".
function handle(store, rawSql, params, kind) {
  const sql = rawSql.replace(/\$\d+/g, "?").replace(/\s+/g, " ").trim();
  store.log.push({ sql, params });
  if (kind !== "run") {
    const rows = workflowRows(sql, params);
    if (rows) return kind === "all" ? rows : rows[0];
  }
  const table = /change_requests/.test(sql) ? "change_requests" : /change_orders/.test(sql) ? "change_orders" : null;
  if (kind !== "run" && table) {
    let row;
    if (/SELECT requested_by, created_by FROM change_requests WHERE id = \? AND tenant_id = \?/.test(sql)) {
      row = store.change_requests[params[0]];
      row = row && row.tenant_id === params[1] ? { requested_by: row.requested_by, created_by: row.created_by } : undefined;
    } else if (/SELECT \* FROM change_(requests|orders) WHERE id = \? AND tenant_id = \?/.test(sql)) {
      row = store[table][params[0]];
      if (row && row.tenant_id !== params[1]) row = undefined;
    } else if (/SELECT \* FROM change_(requests|orders) WHERE id = \?$/.test(sql)) {
      row = store[table][params[0]];
    }
    // A database hands back a copy, not the stored object.
    if (row) row = { ...row };
    return kind === "all" ? (row ? [row] : []) : row;
  }
  if (kind === "run" && /^UPDATE change_(requests|orders) SET/.test(sql)) {
    const m = /^UPDATE (change_requests|change_orders) SET (.+) WHERE id = \?$/.exec(sql);
    const cols = m[2].split(", ").map((c) => c.replace(" = ?", ""));
    const row = store[m[1]][params[params.length - 1]];
    cols.forEach((c, i) => (row[c] = params[i]));
    return { changes: 1, lastInsertId: null };
  }
  return kind === "run" ? { changes: 1, lastInsertId: 1 } : kind === "all" ? [] : undefined;
}

function syncDb(store) {
  return {
    prepare(sql) {
      return {
        get: (...p) => handle(store, sql, p, "get"),
        all: (...p) => handle(store, sql, p, "all"),
        run: (...p) => handle(store, sql, p, "run"),
      };
    },
  };
}

function asyncDb(store) {
  return {
    __asyncPool: {
      async query(sql, params = []) {
        const isSelect = /^\s*SELECT/i.test(sql);
        if (isSelect) {
          const rows = handle(store, sql, params, "all");
          return { rows, rowCount: rows.length };
        }
        const r = handle(store, sql, params, "run");
        return { rows: /^\s*INSERT/i.test(sql) ? [{ id: 1 }] : [], rowCount: r.changes ?? 0 };
      },
    },
  };
}

const actorOf = (id, extra = {}) => ({ id, username: `u${id}`, ...extra });

const PATHS = [
  ["sync", {
    request: async (store, decision, reason, actor) => { try { return { result: screenRequest(syncDb(store), TENANT, 5, decision, reason, actor, "127.0.0.1") }; } catch (error) { return { error }; } },
    order: async (store, decision, reason, actor) => { try { return { result: decideOrder(syncDb(store), TENANT, 9, decision, actor, "127.0.0.1", reason) }; } catch (error) { return { error }; } },
  }],
  ["async", {
    request: async (store, decision, reason, actor) => { try { return { result: await screenRequestAsync(asyncDb(store), TENANT, 5, decision, reason, actor, "127.0.0.1") }; } catch (error) { return { error }; } },
    order: async (store, decision, reason, actor) => { try { return { result: await decideOrderAsync(asyncDb(store), TENANT, 9, decision, actor, "127.0.0.1", reason) }; } catch (error) { return { error }; } },
  }],
];

const writes = (store) => store.log.filter((x) => /^(UPDATE|INSERT|DELETE)/i.test(x.sql));
const updates = (store) => writes(store).filter((x) => /^UPDATE change_/i.test(x.sql));
const histories = (store) => writes(store).filter((x) => /^INSERT INTO change_history/i.test(x.sql));
const audits = (store, action) => writes(store).filter((x) => /^INSERT INTO audit_logs/i.test(x.sql) && x.params.some((p) => p === action));
const detailsOf = (h) => JSON.parse(h.params[13]);
const noWrites = (store) => assert.equal(writes(store).length, 0, "nothing was written: " + writes(store).map((w) => w.sql.slice(0, 40)).join(" | "));

for (const [name, svc] of PATHS) {
  describe(`change request decisions (${name} path)`, () => {
    test("approval by another member: status becomes APPROVED, history and the status-change audit carry the decision", async () => {
      const store = makeStore();
      const { result, error } = await svc.request(store, "APPROVED", "Agreed", actorOf(OTHER));
      assert.equal(error, undefined);
      assert.equal(result.status, "APPROVED");
      assert.equal(store.change_requests[5].status, "APPROVED");
      const last = histories(store).at(-1);
      assert.deepEqual({ decision: detailsOf(last).decision, from: detailsOf(last).from, to: detailsOf(last).to, reason: detailsOf(last).reason }, { decision: "APPROVED", from: "SCREENING", to: "APPROVED", reason: "Agreed" });
      assert.ok(audits(store, "change.status_changed").length >= 1, "success audit event written");
      assert.equal(audits(store, "change.request.decision.denied").length, 0);
    });

    test("rejection with a reason: REJECTED, reason recorded in history and appended to the request", async () => {
      const store = makeStore({ requestStatus: "SCREENING" });
      const { result, error } = await svc.request(store, "rejected", "Duplicate of ECR-2", actorOf(OTHER));
      assert.equal(error, undefined);
      assert.equal(result.status, "REJECTED");
      assert.match(store.change_requests[5].reason, /CCB: Duplicate of ECR-2/);
      assert.equal(detailsOf(histories(store).at(-1)).reason, "Duplicate of ECR-2");
    });

    test("rejection without a meaningful reason: 400 and nothing is written", async () => {
      for (const reason of [undefined, "", "  ", "no", "..."]) {
        const store = makeStore();
        const { error } = await svc.request(store, "REJECTED", reason, actorOf(OTHER));
        assert.equal(error.status, 400);
        assert.equal(error.code, "CHANGE_DECISION_REASON_REQUIRED");
        noWrites(store);
        assert.equal(store.change_requests[5].status, "SUBMITTED");
      }
    });

    test("RETURNED is refused for a change request, with nothing written", async () => {
      const store = makeStore();
      const { error } = await svc.request(store, "RETURNED", "Please rework", actorOf(OTHER));
      assert.equal(error.status, 400);
      noWrites(store);
    });

    test("missing and mistyped decisions are a 400, never a rejection, and write nothing (not even the SUBMITTED to SCREENING step)", async () => {
      for (const decision of [undefined, null, "", "APPROVE", "yes", "REQUEST_CHANGES", 1, {}]) {
        const store = makeStore();
        const { error } = await svc.request(store, decision, "a reason", actorOf(OTHER));
        assert.equal(error.status, 400, JSON.stringify(decision));
        noWrites(store);
        assert.equal(store.change_requests[5].status, "SUBMITTED", "still submitted");
      }
    });

    test("the requester cannot decide their own request; an administrator role changes nothing; the refusal is audited, not recorded as a decision", async () => {
      for (const actor of [actorOf(REQUESTER), actorOf(REQUESTER, { is_platform_admin: true, roles: ["platform.admin"] })]) {
        const store = makeStore();
        const { error } = await svc.request(store, "APPROVED", "self", actor);
        assert.equal(error.status, 403);
        assert.equal(error.code, "CHANGE_SELF_DECISION");
        assert.equal(store.change_requests[5].status, "SUBMITTED");
        assert.equal(updates(store).length, 0);
        assert.equal(histories(store).length, 0);
        assert.equal(audits(store, "change.status_changed").length, 0, "no success audit");
        assert.equal(audits(store, "change.request.decision.denied").length, 1, "denial audited once");
      }
    });

    test("the person who created (not only requested) the request is also barred", async () => {
      const store = makeStore({ requestedBy: 99, createdBy: OTHER });
      const { error } = await svc.request(store, "APPROVED", "", actorOf(OTHER));
      assert.equal(error.status, 403);
      assert.equal(updates(store).length, 0);
    });

    test("a decision in the wrong state is a 409 and leaves the request untouched", async () => {
      const store = makeStore({ requestStatus: "DRAFT" });
      const { error } = await svc.request(store, "APPROVED", "", actorOf(OTHER));
      assert.equal(error.status, 409);
      assert.equal(store.change_requests[5].status, "DRAFT");
      assert.equal(updates(store).length, 0);
    });

    test("a request from another tenant is not found, nothing changes", async () => {
      const store = makeStore();
      store.change_requests[5].tenant_id = 2;
      const { error } = await svc.request(store, "APPROVED", "", actorOf(OTHER));
      assert.equal(error.status, 404);
      noWrites(store);
    });

    test("callers without an identity (seeders) can still decide, as before", async () => {
      const store = makeStore();
      const { result, error } = await svc.request(store, "APPROVED", "seed", null);
      assert.equal(error, undefined);
      assert.equal(result.status, "APPROVED");
    });
  });

  describe(`change order decisions (${name} path)`, () => {
    test("approval by another member moves IN_REVIEW to APPROVED with the decision in history", async () => {
      const store = makeStore();
      const { result, error } = await svc.order(store, "APPROVED", undefined, actorOf(OTHER));
      assert.equal(error, undefined);
      assert.equal(result.status, "APPROVED");
      const d = detailsOf(histories(store).at(-1));
      assert.deepEqual([d.decision, d.from, d.to], ["APPROVED", "IN_REVIEW", "APPROVED"]);
    });

    test("rejection with a reason", async () => {
      const store = makeStore();
      const { result } = await svc.order(store, "REJECTED", "Affected items are incomplete", actorOf(OTHER));
      assert.equal(result.status, "REJECTED");
      assert.equal(detailsOf(histories(store).at(-1)).reason, "Affected items are incomplete");
    });

    test("RETURNED with a reason uses the existing IN_REVIEW to DRAFT transition and records the reason", async () => {
      const store = makeStore();
      const { result, error } = await svc.order(store, "RETURNED", "Add the seal drawing", actorOf(OTHER));
      assert.equal(error, undefined);
      assert.equal(result.status, "DRAFT");
      assert.equal(store.change_orders[9].status, "DRAFT");
      const d = detailsOf(histories(store).at(-1));
      assert.deepEqual([d.decision, d.from, d.to, d.reason], ["RETURNED", "IN_REVIEW", "DRAFT", "Add the seal drawing"]);
      assert.ok(audits(store, "change.status_changed").length >= 1);
    });

    test("RETURNED without a reason is a 400 and writes nothing", async () => {
      const store = makeStore();
      const { error } = await svc.order(store, "RETURNED", "", actorOf(OTHER));
      assert.equal(error.status, 400);
      assert.equal(error.code, "CHANGE_DECISION_REASON_REQUIRED");
      noWrites(store);
    });

    test("RETURNED is only valid from IN_REVIEW (a rejected order moving to draft is not a return)", async () => {
      for (const status of ["DRAFT", "APPROVED", "REJECTED", "RELEASED", "CANCELLED"]) {
        const store = makeStore({ orderStatus: status });
        const { error } = await svc.order(store, "RETURNED", "Rework it", actorOf(OTHER));
        assert.equal(error.status, 409, status);
        assert.equal(store.change_orders[9].status, status);
        assert.equal(updates(store).length, 0);
      }
    });

    test("an approval in an invalid state is a 409 and changes nothing", async () => {
      const store = makeStore({ orderStatus: "DRAFT" });
      const { error } = await svc.order(store, "APPROVED", "", actorOf(OTHER));
      assert.equal(error.status, 409);
      assert.equal(store.change_orders[9].status, "DRAFT");
      assert.equal(updates(store).length, 0);
    });

    test("missing or invalid decisions are a 400, never a rejection, and write nothing", async () => {
      for (const decision of [undefined, null, "", "APPROVE", "request changes", "RETURN", 5, []]) {
        const store = makeStore();
        const { error } = await svc.order(store, decision, "reason", actorOf(OTHER));
        assert.equal(error.status, 400, JSON.stringify(decision));
        noWrites(store);
        assert.equal(store.change_orders[9].status, "IN_REVIEW");
      }
    });

    test("the order's requester or creator cannot decide it, whatever their role; refusal audited, no success event", async () => {
      for (const actor of [actorOf(REQUESTER), actorOf(REQUESTER, { is_platform_admin: true, roles: ["platform.admin"] })]) {
        for (const decision of ["APPROVED", "REJECTED", "RETURNED"]) {
          const store = makeStore();
          const { error } = await svc.order(store, decision, "some reason", actor);
          assert.equal(error.status, 403, decision);
          assert.equal(error.code, "CHANGE_SELF_DECISION");
          assert.equal(store.change_orders[9].status, "IN_REVIEW");
          assert.equal(updates(store).length, 0);
          assert.equal(histories(store).length, 0);
          assert.equal(audits(store, "change.status_changed").length, 0);
          assert.equal(audits(store, "change.order.decision.denied").length, 1);
        }
      }
    });

    test("the requester of the change request the order came from also cannot decide the order", async () => {
      const store = makeStore();
      const { error } = await svc.order(store, "APPROVED", "", actorOf(ORIGIN));
      assert.equal(error.status, 403);
      assert.equal(updates(store).length, 0);
      assert.equal(audits(store, "change.order.decision.denied").length, 1);
    });

    test("an order from another tenant is not found", async () => {
      const store = makeStore();
      store.change_orders[9].tenant_id = 2;
      const { error } = await svc.order(store, "APPROVED", "", actorOf(OTHER));
      assert.equal(error.status, 404);
      noWrites(store);
    });

    test("callers without an identity (seeders) can still decide, as before", async () => {
      const store = makeStore();
      const { result } = await svc.order(store, "APPROVED", undefined, null);
      assert.equal(result.status, "APPROVED");
    });
  });
}

describe("sync and async paths behave identically", () => {
  const scenarios = [
    ["request approve", "request", "APPROVED", "ok", OTHER, {}],
    ["request reject with reason", "request", "REJECTED", "Not justified", OTHER, { requestStatus: "SCREENING" }],
    ["request reject no reason", "request", "REJECTED", "", OTHER, {}],
    ["request returned", "request", "RETURNED", "Rework", OTHER, {}],
    ["request typo", "request", "APROVED", "", OTHER, {}],
    ["request self", "request", "APPROVED", "", REQUESTER, {}],
    ["request wrong state", "request", "APPROVED", "", OTHER, { requestStatus: "DRAFT" }],
    ["order approve", "order", "APPROVED", "", OTHER, {}],
    ["order reject", "order", "REJECTED", "Too broad", OTHER, {}],
    ["order return", "order", "RETURNED", "Needs the BOM", OTHER, {}],
    ["order return no reason", "order", "RETURNED", "", OTHER, {}],
    ["order return from approved", "order", "RETURNED", "Rework", OTHER, { orderStatus: "APPROVED" }],
    ["order self", "order", "APPROVED", "", REQUESTER, {}],
    ["order origin requester", "order", "APPROVED", "", ORIGIN, {}],
    ["order missing decision", "order", undefined, "", OTHER, {}],
  ];
  for (const [label, kind, decision, reason, userId, opts] of scenarios) {
    test(`same outcome: ${label}`, async () => {
      const summaries = [];
      for (const [, svc] of PATHS) {
        const store = makeStore(opts);
        const { result, error } = await svc[kind](store, decision, reason, actorOf(userId));
        summaries.push({
          status: error?.status ?? 200,
          code: error?.code ?? null,
          message: error?.message ?? null,
          final: result?.status ?? null,
          requestStatus: store.change_requests[5].status,
          orderStatus: store.change_orders[9].status,
          // (the number of UPDATE statements is not compared: the engine records a decision's reason in the same write as the move)
          histories: histories(store).length,
          denied: audits(store, "change.request.decision.denied").length + audits(store, "change.order.decision.denied").length,
        });
      }
      assert.deepEqual(summaries[0], summaries[1]);
    });
  }
});
