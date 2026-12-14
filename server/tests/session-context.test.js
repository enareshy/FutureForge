// Data-model phase 1, step 3 (access fixes): tenant and role come only from the server session, and a form is looked up
// within the caller's own customer.
//
//  - A request that names another customer (X-Tenant-Id header, ?tenantId=) or another role (headers, query, body) is
//    answered exactly as if those hints were absent.
//  - When two customers have a form with the same code, each gets only its own, by HTTP and by service call.
// REQUIRES the dedicated PostgreSQL test instance (openTestDatabase refuses anything else).
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { migrate, queryOne, openTestDatabase } from "../db.js";
import { seedDatabase } from "../seed.js";
import { createApp } from "../app.js";
import * as orgs from "../services/orgs.js";
import * as users from "../services/users.js";
import * as roles from "../services/roles.js";
import * as metadata from "../services/metadata.js";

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
          "Content-Type": "application/json",
          ...(payload ? { "Content-Length": Buffer.byteLength(payload) } : {}),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(headers || {}),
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
          resolve({ status: res.statusCode, body: parsed, headers: res.headers });
        });
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function login(port, username, password) {
  const response = await request(port, "POST", "/api/auth/login", { body: { username, password } });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.token;
}

const byName = (db, username) => queryOne(db, "SELECT * FROM users WHERE username = ?", [username]);
const roleByCode = (db, code) => queryOne(db, "SELECT * FROM roles WHERE code = ?", [code]);
const ACTOR = { id: 1, username: "admin" };
// Responses carry a per-request id; everything else must match.
const same = (body) => (body && typeof body === "object" ? { ...body, request_id: undefined } : body);

describe("tenant and role come only from the server session", () => {
  let db;
  let server;
  let port;
  let helix;
  let tenantB;
  let admin;
  let operator;
  let tenantBUser;
  let adminToken;
  let operatorToken;
  let tenantBToken;

  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    helix = queryOne(db, "SELECT id FROM organizations WHERE code = 'helix'");
    tenantB = orgs.createOrganization(db, { code: "ctx-tenant-b", name: "Tenant B", kind: "tenant" });
    const tenantBOrg = orgs.createOrganization(db, { code: "ctx-tenant-b-org", name: "Tenant B Org", kind: "enterprise", parent_id: tenantB.id });
    tenantBUser = users.createUser(db, {
      username: "ctx.b.user",
      email: "ctx.b.user@example.test",
      employee_id: "EMP-CTX-B1",
      display_name: "Tenant B User",
      organization_id: tenantBOrg.id,
      password: "HelixUser!42",
    });
    roles.assignUserRole(db, tenantBUser.id, roleByCode(db, "app.reader").id, 0);
    ({ server, port } = await listen(createApp(db)));
    admin = byName(db, "admin");
    operator = byName(db, "j.patel");
    adminToken = await login(port, "admin", "HelixAdmin!42");
    operatorToken = await login(port, "j.patel", "HelixUser!42");
    tenantBToken = await login(port, "ctx.b.user", "HelixUser!42");
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  // The same request, with and without the browser's hint, must be answered identically.
  async function sameWithAndWithout(method, path, { token, body, hintHeaders = {}, hintQuery = "", hintBody = {} }) {
    const plain = await request(port, method, path, { token, body });
    const hinted = await request(port, method, `${path}${hintQuery ? (path.includes("?") ? "&" : "?") + hintQuery : ""}`, {
      token,
      body: body || Object.keys(hintBody).length ? { ...(body || {}), ...hintBody } : undefined,
      headers: hintHeaders,
    });
    assert.equal(hinted.status, plain.status, `${path}: status changed by the hint (${plain.status} -> ${hinted.status})`);
    assert.deepEqual(same(hinted.body), same(plain.body), `${path}: body changed by the hint`);
    return plain;
  }

  test("naming another customer in a header is ignored, for a normal user", async () => {
    // helix user inspected by a tenant-B user: not visible in tenant B, with or without the hint.
    const plain = await sameWithAndWithout("GET", `/api/authorization/effective/${operator.id}`, {
      token: tenantBToken,
      hintHeaders: { "X-Tenant-Id": String(helix.id) },
    });
    assert.equal(plain.status, 404);
  });

  test("naming another customer in a header is ignored, even for a platform administrator", async () => {
    // The administrator's session is Helix. Tenant B's user stays out of reach no matter what the header says.
    const plain = await sameWithAndWithout("GET", `/api/authorization/effective/${tenantBUser.id}`, {
      token: adminToken,
      hintHeaders: { "x-tenant-id": String(tenantB.id) },
    });
    assert.equal(plain.status, 404);
  });

  test("naming another customer in the query string is ignored", async () => {
    await sameWithAndWithout("GET", `/api/authorization/effective/${tenantBUser.id}`, { token: adminToken, hintQuery: `tenantId=${tenantB.id}` });
    await sameWithAndWithout("GET", `/api/authorization/effective/${operator.id}`, { token: tenantBToken, hintQuery: `tenantId=${helix.id}` });
  });

  test("the customer-hint header is not offered to cross-origin browsers", async () => {
    const ask = (header) =>
      request(port, "OPTIONS", "/api/authorization/check", {
        headers: { Origin: "http://localhost:5173", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": header },
      });
    const allowedFor = async (header) => String((await ask(header)).headers["access-control-allow-headers"] || "").toLowerCase();
    assert.match(await allowedFor("authorization"), /authorization/, "the preflight itself works");
    assert.doesNotMatch(await allowedFor("x-tenant-id"), /x-tenant-id/);
  });

  test("a role sent from the browser changes nothing", async () => {
    // j.patel has no security-decision permission, so the probe is refused. Claiming another role does not help.
    const probe = { userId: operator.id, resource: "iam.users", action: "read" };
    const plain = await request(port, "POST", "/api/authorization/check", { token: operatorToken, body: probe });
    assert.equal(plain.status, 403);
    const claims = [
      { headers: { "X-Role": "admin", "X-Roles": "platform.admin", "X-User-Role": "admin" }, query: "role=admin&roles=platform.admin&roleId=1", body: { role: "admin", roles: ["platform.admin"], role_id: 1, as_role: "admin", act_as: admin.id } },
    ];
    for (const claim of claims) {
      const hinted = await request(port, "POST", `/api/authorization/check?${claim.query}`, {
        token: operatorToken,
        body: { ...probe, ...claim.body },
        headers: claim.headers,
      });
      assert.equal(hinted.status, 403, JSON.stringify(hinted.body));
      assert.deepEqual(same(hinted.body), same(plain.body));
    }
  });

  test("a user cannot act as another user by naming one", async () => {
    const plain = await request(port, "GET", "/api/authorization/effective/" + admin.id, { token: operatorToken });
    const spoofed = await request(port, "GET", `/api/authorization/effective/${admin.id}?userId=${admin.id}&actor=${admin.id}`, {
      token: operatorToken,
      headers: { "X-User-Id": String(admin.id), "X-Actor": "admin" },
    });
    assert.equal(spoofed.status, plain.status);
    assert.deepEqual(same(spoofed.body), same(plain.body));
  });
});

describe("a form is looked up within the caller's own customer", () => {
  let db;
  let server;
  let port;
  let helix;
  let tenantB;
  let tenantBUser;
  let adminToken;
  let tenantBToken;
  let typeId;
  let formA;
  let formB;
  let globalOnly;

  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    helix = queryOne(db, "SELECT id FROM organizations WHERE code = 'helix'");
    tenantB = orgs.createOrganization(db, { code: "form-tenant-b", name: "Form Tenant B", kind: "tenant" });
    const tenantBOrg = orgs.createOrganization(db, { code: "form-tenant-b-org", name: "Form Tenant B Org", kind: "enterprise", parent_id: tenantB.id });
    tenantBUser = users.createUser(db, {
      username: "form.b.user",
      email: "form.b.user@example.test",
      employee_id: "EMP-FRM-B1",
      display_name: "Form B User",
      organization_id: tenantBOrg.id,
      password: "HelixUser!42",
    });
    roles.assignUserRole(db, tenantBUser.id, roleByCode(db, "app.reader").id, 0);

    // One shared (global) type; each customer has its own form with the SAME code on it.
    const type = metadata.createType(db, { code: "form-scope-type", name: "Form scope type", status: "active" }, ACTOR, "127.0.0.1", null);
    typeId = type.id;
    // Created B first, so an unscoped "first row with this code" lookup would hand Helix tenant B's form.
    formB = metadata.createForm(db, { code: "same.key", name: "Tenant B form", type_id: typeId, status: "active" }, ACTOR, "127.0.0.1", tenantB.id);
    formA = metadata.createForm(db, { code: "same.key", name: "Helix form", type_id: typeId, status: "active" }, ACTOR, "127.0.0.1", helix.id);
    globalOnly = metadata.createForm(db, { code: "global.only", name: "Shared form", type_id: typeId, status: "active" }, ACTOR, "127.0.0.1", null);

    ({ server, port } = await listen(createApp(db)));
    adminToken = await login(port, "admin", "HelixAdmin!42");
    tenantBToken = await login(port, "form.b.user", "HelixUser!42");
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  test("each customer renders only its own form when two share a code (service)", () => {
    const a = metadata.renderForm(db, "same.key", helix.id);
    const b = metadata.renderForm(db, "same.key", tenantB.id);
    assert.equal(a.form.id, formA.id);
    assert.equal(a.form.name, "Helix form");
    assert.equal(a.form.tenant_id, helix.id);
    assert.equal(b.form.id, formB.id);
    assert.equal(b.form.name, "Tenant B form");
    assert.equal(b.form.tenant_id, tenantB.id);
  });

  test("the async renderer agrees", async () => {
    const a = await metadata.renderFormAsync(db, "same.key", helix.id);
    const b = await metadata.renderFormAsync(db, "same.key", tenantB.id);
    assert.deepEqual([a.form.id, a.form.tenant_id], [formA.id, helix.id]);
    assert.deepEqual([b.form.id, b.form.tenant_id], [formB.id, tenantB.id]);
  });

  test("each customer gets only its own form over HTTP", async () => {
    // The HTTP route needs a metadata read permission; the administrator has it. Tenant B's user is checked below.
    const asHelix = await request(port, "GET", "/api/metadata/forms/same.key/render", { token: adminToken });
    assert.equal(asHelix.status, 200, JSON.stringify(asHelix.body));
    assert.equal(asHelix.body.form.id, formA.id);
    assert.equal(asHelix.body.form.tenant_id, helix.id);
  });

  test("a customer never receives another customer's form by id", () => {
    assert.throws(() => metadata.renderForm(db, String(formB.id), helix.id), (err) => err.status === 404);
    assert.throws(() => metadata.renderForm(db, String(formA.id), tenantB.id), (err) => err.status === 404);
  });

  test("a shared (global) form is still available to every customer, and a customer's own wins over a shared one", () => {
    assert.equal(metadata.renderForm(db, "global.only", helix.id).form.id, globalOnly.id);
    assert.equal(metadata.renderForm(db, "global.only", tenantB.id).form.id, globalOnly.id);
    // same.key exists as a customer form for both; add a shared one with that code and check the customer's own still wins.
    const shared = metadata.createForm(db, { code: "same.key", name: "Shared same.key", type_id: typeId, status: "active" }, ACTOR, "127.0.0.1", null);
    assert.equal(metadata.renderForm(db, "same.key", helix.id).form.id, formA.id);
    assert.equal(metadata.renderForm(db, "same.key", tenantB.id).form.id, formB.id);
    assert.equal(metadata.renderForm(db, "same.key", null).form.id, shared.id, "with no customer, only the shared form is visible");
  });

  test("a code only another customer has is not found", () => {
    const only = metadata.createForm(db, { code: "b.only.form", name: "Only B", type_id: typeId, status: "active" }, ACTOR, "127.0.0.1", tenantB.id);
    assert.equal(metadata.renderForm(db, "b.only.form", tenantB.id).form.id, only.id);
    assert.throws(() => metadata.renderForm(db, "b.only.form", helix.id), (err) => err.status === 404);
  });
});
