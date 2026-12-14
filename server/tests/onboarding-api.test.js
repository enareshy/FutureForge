import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { migrate, openTestDatabase } from "../db.js";
import { seedDatabase } from "../seed.js";
import { createApp } from "../app.js";
import { inTenant, selectTenant } from "./tenant-session.js";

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

// Customer onboarding: progress lives in the tenant-scoped config store, the
// checklist reflects real tenant data, and every operation is limited to the
// caller's own tenant and to administrators.
describe("onboarding API", () => {
  let port;
  let server;
  let adminToken;
  let userToken;
  let acme;

  // The administrator's session works inside the new customer (selected once in `before`); a customer named on the
  // request itself would be ignored, so `hinted` only exists to prove that.
  const hinted = (path) => `${path}?tenantId=${acme.id}`;
  const send = (method, path, token, body) => request(port, method, path, { token, body });
  const ob = (method, body, token = adminToken) =>
    request(port, method, "/api/onboarding", { token, body });
  const step = (res, id) => res.body.steps.find((s) => s.id === id);

  before(async () => {
    const db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    const started = await listen(createApp(db));
    server = started.server;
    port = started.port;
    const login = (username, password) =>
      request(port, "POST", "/api/auth/login", { body: { username, password } });
    adminToken = (await login("admin", "HelixAdmin!42")).body.token;
    userToken = (await login("j.patel", "HelixUser!42")).body.token;
    const created = await request(port, "POST", "/api/tenants", {
      token: adminToken,
      body: { code: "onboard-co", name: "Onboard Co" },
    });
    assert.equal(created.status, 201);
    acme = created.body;
    await selectTenant(send, adminToken, acme.id);
  });

  after(() => server?.close());

  test("requires authentication", async () => {
    const res = await request(port, "GET", "/api/onboarding");
    assert.equal(res.status, 401);
  });

  test("a brand-new tenant starts with nothing done and required work outstanding", async () => {
    const res = await ob("GET");
    assert.equal(res.status, 200);
    assert.equal(res.body.tenant_id, acme.id);
    assert.equal(res.body.completed, false);
    assert.equal(res.body.can_complete, false);
    assert.equal(res.body.facts.top_orgs, 0);
    assert.equal(res.body.facts.users, 0);
    assert.deepEqual(res.body.required_remaining.sort(), ["admin_review", "modules_review", "org_company"]);
    assert.equal(step(res, "org_company").done, false);
  });

  test("an existing populated organization is recognised from its data, but reviews are still required", async () => {
    const tenants = await request(port, "GET", "/api/tenants", { token: adminToken });
    const helix = tenants.body.items.find((t) => t.code === "helix");
    const res = await inTenant(send, adminToken, helix.id, () => request(port, "GET", "/api/onboarding", { token: adminToken }));
    assert.equal(res.status, 200);
    assert.equal(res.body.tenant_id, helix.id);
    assert.ok(res.body.facts.top_orgs >= 1);
    assert.ok(res.body.facts.users >= 2);
    assert.equal(step(res, "org_company").done, true);
    assert.equal(step(res, "users").done, true);
    // Existing data does not count as an administrator review, and is never auto-completed.
    assert.equal(step(res, "admin_review").done, false);
    assert.equal(res.body.completed, false);
    assert.equal(res.body.can_complete, false);
  });

  test("checklist follows real data, not button clicks", async () => {
    const before = await ob("GET");
    assert.equal(step(before, "org_company").done, false);
    const org = await request(port, "POST", "/api/organizations", {
      token: adminToken,
      body: { code: "onboard-ent", name: "Onboard Enterprise", kind: "enterprise", parent_id: acme.id },
    });
    assert.equal(org.status, 201);
    const after = await ob("GET");
    assert.equal(step(after, "org_company").done, true);
    assert.equal(step(after, "org_company").verified, true);
    assert.equal(after.body.facts.top_orgs, 1);
    assert.equal(step(after, "org_structure").done, false);
  });

  test("verified steps cannot be confirmed by a click, review steps can", async () => {
    const verified = await ob("PUT", { action: "acknowledge", step: "org_company" });
    assert.equal(verified.status, 409);
    const unknown = await ob("PUT", { action: "acknowledge", step: "nope" });
    assert.equal(unknown.status, 400);
    const bad = await ob("PUT", { action: "launch-rockets" });
    assert.equal(bad.status, 400);
    const ok = await ob("PUT", { action: "acknowledge", step: "admin_review" });
    assert.equal(ok.status, 200);
    assert.equal(step(ok, "admin_review").reviewed, true);
    assert.equal(step(ok, "admin_review").done, true);
  });

  test("optional steps can be skipped and restored, required steps cannot", async () => {
    const required = await ob("PUT", { action: "skip", step: "modules_review" });
    assert.equal(required.status, 409);
    const skipped = await ob("PUT", { action: "skip", step: "users" });
    assert.equal(skipped.status, 200);
    assert.equal(step(skipped, "users").skipped, true);
    assert.equal(step(skipped, "users").done, false);
    const restored = await ob("PUT", { action: "unskip", step: "users" });
    assert.equal(step(restored, "users").skipped, false);
  });

  test("onboarding cannot be completed until required setup is done", async () => {
    const early = await ob("PUT", { action: "complete" });
    assert.equal(early.status, 409);
    assert.deepEqual(early.body.details?.remaining, ["modules_review"]);
    await ob("PUT", { action: "acknowledge", step: "modules_review" });
    const done = await ob("PUT", { action: "complete" });
    assert.equal(done.status, 200);
    assert.equal(done.body.completed, true);
    assert.ok(done.body.state.completed_at);
  });

  test("progress persists across sessions and can be reopened", async () => {
    const relogin = await request(port, "POST", "/api/auth/login", {
      body: { username: "admin", password: "HelixAdmin!42" },
    });
    await selectTenant(send, relogin.body.token, acme.id);
    const again = await request(port, "GET", "/api/onboarding", { token: relogin.body.token });
    assert.equal(again.status, 200);
    assert.equal(again.body.completed, true);
    assert.equal(step(again, "admin_review").reviewed, true);
    const reopened = await ob("PUT", { action: "reopen" });
    assert.equal(reopened.body.completed, false);
    assert.equal(step(reopened, "admin_review").reviewed, true);
  });

  test("a client-supplied tenant id in the body is ignored and other tenants are untouched", async () => {
    const tenants = await request(port, "GET", "/api/tenants", { token: adminToken });
    const helix = tenants.body.items.find((t) => t.code === "helix");
    const res = await ob("PUT", { action: "start", tenant_id: helix.id, tenantId: helix.id });
    assert.equal(res.body.tenant_id, acme.id);
    const helixView = await inTenant(send, adminToken, helix.id, () => request(port, "GET", "/api/onboarding", { token: adminToken }));
    assert.equal(helixView.status, 200);
    assert.equal(helixView.body.tenant_id, helix.id);
    assert.equal(helixView.body.state.started_at, null);
    assert.equal(helixView.body.completed, false);
  });

  test("non-administrators cannot read or change onboarding in any tenant", async () => {
    for (const path of ["/api/onboarding", hinted("/api/onboarding")]) {
      const read = await request(port, "GET", path, { token: userToken });
      assert.equal(read.status, 403, `read ${path}`);
      const write = await request(port, "PUT", path, { token: userToken, body: { action: "complete" } });
      assert.equal(write.status, 403, `write ${path}`);
    }
  });

  test("changes are written to the audit log", async () => {
    const events = await request(port, "GET", "/api/audit-logs?action=onboarding.acknowledge", { token: adminToken });
    assert.equal(events.status, 200);
    assert.ok(events.body.items.length >= 1);
  });
});
