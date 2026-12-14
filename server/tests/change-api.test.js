process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { migrate, openTestDatabase, queryAll, queryOne, run } from "../db.js";
import { seedDatabase } from "../seed.js";
import { createApp } from "../app.js";
import { inTenant } from "./tenant-session.js";

function listen(app) {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

function request(port, method, path, { token, body, headers } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method,
        headers: {
          ...(payload !== null ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(headers || {}),
        },
      },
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
          resolve({ status: res.statusCode, body: parsed, text, headers: res.headers });
        });
      }
    );
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

describe("Change Management REST APIs", () => {
  let db;
  let server;
  let port;
  let adminToken;
  let readerToken;

  // The board cannot decide a change its own requester raised. These tests raise changes as the administrator,
  // so where a different decider is needed the change is recorded as raised by another user.
  const raisedBy = (table, id, userId) => run(db, `UPDATE ${table} SET requested_by = ?, created_by = ? WHERE id = ?`, [userId, userId, id]);
  const otherUserId = () => queryOne(db, "SELECT id FROM users WHERE username = 'j.patel'").id;

  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    const started = await listen(createApp(db));
    server = started.server;
    port = started.port;
    adminToken = (await request(port, "POST", "/api/auth/login", { body: { username: "admin", password: "HelixAdmin!42" } })).body.token;
    readerToken = (await request(port, "POST", "/api/auth/login", { body: { username: "j.patel", password: "HelixUser!42" } })).body.token;
  });

  after(() => {
    server?.close();
    db?.close();
  });

  test("requires authentication", async () => {
    const res = await request(port, "GET", "/api/v1/change/meta");
    assert.equal(res.status, 401);
  });

  test("denies a reader without Change Management privileges", async () => {
    const res = await request(port, "GET", "/api/v1/change/requests", { token: readerToken });
    assert.equal(res.status, 403);
  });

  test("serves the capability vocabulary", async () => {
    const res = await request(port, "GET", "/api/v1/change/meta", { token: adminToken });
    assert.equal(res.status, 200);
    assert.equal(res.body.source_module, "change");
    assert.ok(res.body.vocabulary.order_statuses.includes("RELEASED"));
  });

  test("reports health", async () => {
    const res = await request(port, "GET", "/api/v1/change/health", { token: adminToken });
    assert.equal(res.status, 200);
    assert.ok(res.body.counts);
  });

  test("drives an ECR through the full lifecycle: create, submit, screen, promote to ECO", async () => {
    const created = await request(port, "POST", "/api/v1/change/requests", {
      token: adminToken,
      body: { title: "API test ECR", category: "DESIGN", priority: "HIGH" },
    });
    assert.equal(created.status, 201);
    assert.ok(created.body.request_number.startsWith("ECR-"));
    const ref = created.body.request_ref;

    const submitted = await request(port, "POST", `/api/v1/change/requests/${ref}/submit`, { token: adminToken });
    assert.equal(submitted.status, 200);
    assert.equal(submitted.body.status, "SUBMITTED");
    raisedBy("change_requests", created.body.id, otherUserId());

    const screened = await request(port, "POST", `/api/v1/change/requests/${ref}/screen`, { token: adminToken, body: { decision: "APPROVED", notes: "CCB approves" } });
    assert.equal(screened.status, 200);
    assert.equal(screened.body.status, "APPROVED");

    const promoted = await request(port, "POST", `/api/v1/change/requests/${ref}/promote`, { token: adminToken, body: { title: "API test ECO" } });
    assert.equal(promoted.status, 201);
    assert.equal(promoted.body.request.status, "PROMOTED");
    assert.ok(promoted.body.order.order_number.startsWith("ECO-"));

    const history = await request(port, "GET", `/api/v1/change/requests/${ref}/history`, { token: adminToken });
    assert.equal(history.status, 200);
    assert.ok(history.body.total >= 3);
  });

  test("drives an ECO through affected items, approval and release, producing an effectivity and baseline", async () => {
    const order = (await request(port, "POST", "/api/v1/change/orders", { token: adminToken, body: { title: "API test release order" } })).body;
    const orderRef = order.order_ref;

    const blocked = await request(port, "POST", `/api/v1/change/orders/${orderRef}/release`, { token: adminToken });
    assert.equal(blocked.status, 400);

    const affected = await request(port, "POST", `/api/v1/change/orders/${orderRef}/affected-items`, {
      token: adminToken,
      body: { object_type: "pdm_item", object_id: "DEMO-SEAL-004", disposition: "NEW_REVISION" },
    });
    assert.equal(affected.status, 201);

    await request(port, "POST", `/api/v1/change/orders/${orderRef}/submit`, { token: adminToken });
    raisedBy("change_orders", order.id, otherUserId());
    const approved = await request(port, "POST", `/api/v1/change/orders/${orderRef}/decide`, { token: adminToken, body: { decision: "APPROVED" } });
    assert.equal(approved.status, 200);
    assert.equal(approved.body.status, "APPROVED");

    const released = await request(port, "POST", `/api/v1/change/orders/${orderRef}/release`, { token: adminToken });
    assert.equal(released.status, 200);
    assert.equal(released.body.order.status, "RELEASED");
    assert.equal(released.body.effectivity.length, 1);

    const items = await request(port, "GET", `/api/v1/change/orders/${orderRef}/affected-items`, { token: adminToken });
    assert.equal(items.status, 200);
    assert.equal(items.body.items.length, 1);

    const notice = await request(port, "POST", "/api/v1/change/notices", { token: adminToken, body: { change_order_id: order.id, distribution: ["engineering"] } });
    assert.equal(notice.status, 201);
    assert.ok(notice.body.notice_number.startsWith("ECN-"));
    const issued = await request(port, "POST", `/api/v1/change/notices/${notice.body.notice_ref}/issue`, { token: adminToken });
    assert.equal(issued.status, 200);
    assert.equal(issued.body.status, "ISSUED");
  });

  test("404s on an unknown order and rejects an out-of-sequence decision", async () => {
    const missing = await request(port, "GET", "/api/v1/change/orders/does-not-exist", { token: adminToken });
    assert.equal(missing.status, 404);

    const order = (await request(port, "POST", "/api/v1/change/orders", { token: adminToken, body: { title: "Out of sequence" } })).body;
    raisedBy("change_orders", order.id, otherUserId());
    const decide = await request(port, "POST", `/api/v1/change/orders/${order.order_ref}/decide`, { token: adminToken, body: { decision: "APPROVED" } });
    assert.equal(decide.status, 409);
  });

  describe("Change Board decisions (INC-18B.2)", () => {
    const post = (path, body, query = "") => request(port, "POST", `/api/v1/change${path}${query}`, { token: adminToken, body });
    const requestInScreening = async (title) => {
      const created = (await post("/requests", { title, category: "DESIGN", priority: "HIGH" })).body;
      await post(`/requests/${created.request_ref}/submit`);
      return created;
    };
    const orderInReview = async (title) => {
      const order = (await post("/orders", { title })).body;
      await post(`/orders/${order.order_ref}/affected-items`, { object_type: "pdm_item", object_id: "DEMO-SEAL-004", disposition: "NEW_REVISION" });
      await post(`/orders/${order.order_ref}/submit`);
      return order;
    };
    const status = (table, id) => queryOne(db, `SELECT status FROM ${table} WHERE id = ?`, [id]).status;
    const audited = (action, resourceId) =>
      queryAll(db, "SELECT * FROM audit_logs WHERE action = ? AND resource_id = ?", [action, String(resourceId)]);
    const history = (entityType, entityId) =>
      queryAll(db, "SELECT * FROM change_history WHERE entity_type = ? AND entity_id = ? ORDER BY id", [entityType, entityId]);

    test("a missing or mistyped decision is a 400 and nothing changes, including the submitted-to-screening step", async () => {
      const req = await requestInScreening("Bad decisions");
      raisedBy("change_requests", req.id, otherUserId());
      for (const body of [{}, { decision: "" }, { decision: "APROVED" }, { decision: "request_changes" }, { decision: 1 }, { decision: ["APPROVED"] }]) {
        const res = await post(`/requests/${req.request_ref}/screen`, { ...body, notes: "a reason" });
        assert.equal(res.status, 400, JSON.stringify(body));
        assert.equal(res.body.code, "CHANGE_INVALID_DECISION");
      }
      assert.equal(status("change_requests", req.id), "SUBMITTED");
      assert.equal(history("REQUEST", req.id).filter((h) => h.action === "STATUS_CHANGED").length, 1, "only the submit transition");
    });

    test("RETURNED is refused for a change request", async () => {
      const req = await requestInScreening("No return for ECRs");
      raisedBy("change_requests", req.id, otherUserId());
      const res = await post(`/requests/${req.request_ref}/screen`, { decision: "RETURNED", notes: "rework please" });
      assert.equal(res.status, 400);
      assert.equal(status("change_requests", req.id), "SUBMITTED");
    });

    test("a change request rejection needs a reason; with one it is recorded in history and audit", async () => {
      const req = await requestInScreening("Reject with reason");
      raisedBy("change_requests", req.id, otherUserId());
      const noReason = await post(`/requests/${req.request_ref}/screen`, { decision: "REJECTED" });
      assert.equal(noReason.status, 400);
      assert.equal(noReason.body.code, "CHANGE_DECISION_REASON_REQUIRED");
      assert.equal(status("change_requests", req.id), "SUBMITTED");
      const ok = await post(`/requests/${req.request_ref}/screen`, { decision: "REJECTED", reason: "Duplicates ECR-12" });
      assert.equal(ok.status, 200);
      assert.equal(ok.body.status, "REJECTED");
      const last = history("REQUEST", req.id).filter((h) => h.action === "STATUS_CHANGED").at(-1);
      assert.equal(JSON.parse(last.details_json).reason, "Duplicates ECR-12");
      assert.ok(audited("change.status_changed", req.id).length >= 1);
    });

    test("the requester - even a platform administrator - cannot decide their own request, which stays unchanged and the refusal is audited", async () => {
      const req = await requestInScreening("Self approval");
      const before = status("change_requests", req.id);
      const res = await post(`/requests/${req.request_ref}/screen`, { decision: "APPROVED", notes: "approve my own" });
      assert.equal(res.status, 403);
      assert.equal(res.body.code, "CHANGE_SELF_DECISION");
      assert.equal(status("change_requests", req.id), before);
      assert.equal(audited("change.request.decision.denied", req.id).length, 1);
      const successRows = history("REQUEST", req.id).filter((h) => h.action === "STATUS_CHANGED" && ["APPROVED", "REJECTED"].includes(h.status));
      assert.equal(successRows.length, 0);
    });

    test("a change order can be returned to draft with a reason; the reason is persisted and the order can be resubmitted", async () => {
      const order = await orderInReview("Return me");
      raisedBy("change_orders", order.id, otherUserId());
      const noReason = await post(`/orders/${order.order_ref}/decide`, { decision: "RETURNED" });
      assert.equal(noReason.status, 400);
      assert.equal(status("change_orders", order.id), "IN_REVIEW");
      const res = await post(`/orders/${order.order_ref}/decide`, { decision: "RETURNED", reason: "Add the bracket drawing" });
      assert.equal(res.status, 200);
      assert.equal(res.body.status, "DRAFT");
      assert.equal(status("change_orders", order.id), "DRAFT");
      const last = history("ORDER", order.id).filter((h) => h.action === "STATUS_CHANGED").at(-1);
      const details = JSON.parse(last.details_json);
      assert.deepEqual([details.decision, details.from, details.to, details.reason], ["RETURNED", "IN_REVIEW", "DRAFT", "Add the bracket drawing"]);
      assert.equal((await post(`/orders/${order.order_ref}/submit`)).status, 200);
    });

    test("a change order cannot be returned from any state except IN_REVIEW", async () => {
      const order = (await post("/orders", { title: "Draft cannot be returned" })).body;
      raisedBy("change_orders", order.id, otherUserId());
      const res = await post(`/orders/${order.order_ref}/decide`, { decision: "RETURNED", reason: "nothing to return" });
      assert.equal(res.status, 409);
      assert.equal(status("change_orders", order.id), "DRAFT");
    });

    test("an invalid decision on a change order is a 400 and the order is unchanged", async () => {
      const order = await orderInReview("Bad ECO decision");
      raisedBy("change_orders", order.id, otherUserId());
      for (const body of [{}, { decision: "approve" + "d!" }, { decision: "maybe" }, { decision: null }]) {
        assert.equal((await post(`/orders/${order.order_ref}/decide`, body)).status, 400, JSON.stringify(body));
      }
      assert.equal(status("change_orders", order.id), "IN_REVIEW");
    });

    test("the requester cannot approve, reject or return their own change order", async () => {
      const order = await orderInReview("Own order");
      for (const decision of ["APPROVED", "REJECTED", "RETURNED"]) {
        const res = await post(`/orders/${order.order_ref}/decide`, { decision, reason: "my own order" });
        assert.equal(res.status, 403, decision);
      }
      assert.equal(status("change_orders", order.id), "IN_REVIEW");
      assert.equal(audited("change.order.decision.denied", order.id).length, 3);
    });

    test("the person who promoted a change request into an order cannot decide that order", async () => {
      const req = await requestInScreening("Origin requester");
      raisedBy("change_requests", req.id, otherUserId());
      assert.equal((await post(`/requests/${req.request_ref}/screen`, { decision: "APPROVED", notes: "go" })).status, 200);
      const promoted = (await post(`/requests/${req.request_ref}/promote`, { title: "ECO from it" })).body;
      // The order was created (promoted) by the administrator, so the administrator may not decide it.
      // The "originating requester" rule is covered by change-board-decisions.test.js (DB-free).
      const order = promoted.order;
      await post(`/orders/${order.order_ref}/affected-items`, { object_type: "pdm_item", object_id: "DEMO-SEAL-004", disposition: "NEW_REVISION" });
      await post(`/orders/${order.order_ref}/submit`);
      const asAdmin = await post(`/orders/${order.order_ref}/decide`, { decision: "APPROVED" });
      assert.equal(asAdmin.status, 403);
    });

    test("another tenant's context cannot see or decide this tenant's change", async () => {
      const req = await requestInScreening("Tenant isolation");
      raisedBy("change_requests", req.id, otherUserId());
      const other = (await request(port, "POST", "/api/tenants", { token: adminToken, body: { code: `ccb-iso-${Date.now().toString(36)}`, name: "CCB Isolation Co" } })).body;
      // Working inside the other customer (selected on the session, as the console does), this tenant's change is not there.
      const send = (method, path, tok, body) => request(port, method, path, { token: tok, body });
      const res = await inTenant(send, adminToken, other.id, () => post(`/requests/${req.request_ref}/screen`, { decision: "APPROVED", notes: "cross" }));
      assert.equal(res.status, 404);
      assert.equal(status("change_requests", req.id), "SUBMITTED");
    });

    test("valid approvals by someone other than the requester succeed and are audited", async () => {
      const req = await requestInScreening("Happy path");
      raisedBy("change_requests", req.id, otherUserId());
      const res = await post(`/requests/${req.request_ref}/screen`, { decision: "approved", notes: "Looks right" });
      assert.equal(res.status, 200);
      assert.equal(res.body.status, "APPROVED");
      assert.equal(JSON.parse(history("REQUEST", req.id).filter((h) => h.action === "STATUS_CHANGED").at(-1).details_json).decision, "APPROVED");
    });
  });
});
