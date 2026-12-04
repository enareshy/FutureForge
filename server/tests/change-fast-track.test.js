process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { migrate, openTestDatabase, queryAll, queryOne, run } from "../db.js";
import { seedDatabase } from "../seed.js";
import { createApp } from "../app.js";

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

describe("Change Management fast track (FR-004)", () => {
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

  const post = (path, body) => request(port, "POST", `/api/v1/change${path}`, { token: adminToken, body });
  const newRequest = async (title) => (await post("/requests", { title, category: "DESIGN", priority: "URGENT" })).body;

  test("a fast track needs a written justification and changes nothing without one", async () => {
    const req = await newRequest("FT no reason");
    raisedBy("change_requests", req.id, otherUserId());
    for (const body of [{}, { reason: "" }, { reason: "  " }, { reason: "!!" }]) {
      const res = await post(`/requests/${req.request_ref}/fast-track`, body);
      assert.equal(res.status, 400);
    }
    assert.equal((await request(port, "GET", `/api/v1/change/requests/${req.request_ref}`, { token: adminToken })).body.status, "DRAFT");
  });

  test("the person who raised the request cannot fast track it", async () => {
    const req = await newRequest("FT own");
    const res = await post(`/requests/${req.request_ref}/fast-track`, { reason: "Line is stopped" });
    assert.equal(res.status, 403);
    assert.equal((await request(port, "GET", `/api/v1/change/requests/${req.request_ref}`, { token: adminToken })).body.status, "DRAFT");
  });

  test("a reader without board rights cannot fast track", async () => {
    const req = await newRequest("FT reader");
    assert.equal((await request(port, "POST", `/api/v1/change/requests/${req.request_ref}/fast-track`, { token: readerToken, body: { reason: "x y z" } })).status, 403);
  });

  test("fast track takes a draft straight to approved in one step, recorded and justified; the order still needs its own decision", async () => {
    const req = await newRequest("FT happy path");
    raisedBy("change_requests", req.id, otherUserId());
    const ft = await post(`/requests/${req.request_ref}/fast-track`, { reason: "Safety defect, line stopped" });
    assert.equal(ft.status, 200);
    assert.equal(ft.body.status, "APPROVED");
    assert.match(ft.body.reason, /FAST TRACK: Safety defect/);
    assert.equal(ft.body.metadata.fast_track.reason, "Safety defect, line stopped");

    const history = (await request(port, "GET", `/api/v1/change/requests/${req.request_ref}/history`, { token: adminToken })).body;
    const text = JSON.stringify(history);
    assert.ok(text.includes("fast_track"), "history marks the fast track");
    // The skipped steps are not replayed as if they happened: the history records one skip, naming what was skipped, who and why.
    const skip = history.items.find((h) => h.action === "STEP_SKIPPED");
    assert.ok(skip, "history records a skip");
    assert.deepEqual(skip.details.skipped, ["Submit", "Start screening"]);
    assert.equal(skip.details.reason, "Safety defect, line stopped");
    assert.equal(skip.status, "APPROVED");

    // It cannot be fast tracked twice.
    assert.equal((await post(`/requests/${req.request_ref}/fast-track`, { reason: "again please" })).status, 400);

    const promoted = await post(`/requests/${req.request_ref}/promote`, {});
    assert.equal(promoted.status, 201);
    const order = promoted.body.order;
    // The order is not fast tracked: it cannot be released without a board decision.
    assert.equal(order.status, "DRAFT");
    assert.equal((await post(`/orders/${order.order_ref}/release`, {})).status, 400);
  });

  test("fast track also works on a submitted request, and not on one already decided", async () => {
    const req = await newRequest("FT submitted");
    await post(`/requests/${req.request_ref}/submit`, {});
    raisedBy("change_requests", req.id, otherUserId());
    assert.equal((await post(`/requests/${req.request_ref}/fast-track`, { reason: "Customer escalation" })).status, 200);

    const rejected = await newRequest("FT rejected");
    await post(`/requests/${rejected.request_ref}/submit`, {});
    raisedBy("change_requests", rejected.id, otherUserId());
    assert.equal((await post(`/requests/${rejected.request_ref}/screen`, { decision: "REJECTED", reason: "Not needed" })).status, 200);
    assert.equal((await post(`/requests/${rejected.request_ref}/fast-track`, { reason: "Try anyway" })).status, 400);
  });

  test("the full path, no fast track: request, screen, promote, affected item, approve, release, notice, acknowledge", async () => {
    const req = await newRequest("Full path");
    await post(`/requests/${req.request_ref}/submit`, {});
    raisedBy("change_requests", req.id, otherUserId());
    assert.equal((await post(`/requests/${req.request_ref}/screen`, { decision: "APPROVED", notes: "Agreed" })).body.status, "APPROVED");
    const order = (await post(`/requests/${req.request_ref}/promote`, {})).body.order;
    assert.equal((await post(`/orders/${order.order_ref}/affected-items`, { object_type: "pdm_item", object_id: "DEMO-SEAL-004", disposition: "NEW_REVISION" })).status, 201);
    assert.equal((await post(`/orders/${order.order_ref}/submit`, {})).body.status, "IN_REVIEW");
    raisedBy("change_orders", order.id, otherUserId());
    assert.equal((await post(`/orders/${order.order_ref}/decide`, { decision: "APPROVED" })).body.status, "APPROVED");
    assert.equal((await post(`/orders/${order.order_ref}/release`, {})).body.order.status, "RELEASED");
    const notice = (await post("/notices", { change_order_id: order.id, distribution: ["engineering"] })).body;
    assert.equal((await post(`/notices/${notice.notice_ref}/issue`, {})).body.status, "ISSUED");
    assert.equal((await post(`/notices/${notice.notice_ref}/acknowledge`, {})).body.status, "ACKNOWLEDGED");
  });
});
