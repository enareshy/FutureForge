// Projects in reporting, search and the AI sync (docs/superpowers/specs/2026-12-30-projects-design.md, "Everywhere else"): reporting has a
// project entity (status, customer, value, planned and actual cost, margin) and its cost lines; search finds a project by number, name, customer
// and contract number; the AI snapshot of a project carries no costs and no people.
// Uses the sample company. REQUIRES the dedicated PostgreSQL test instance.
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { migrate, openTestDatabase, queryOne } from "../db.js";
import { seedDatabase } from "../seed.js";
import { createApp } from "../app.js";
import { seedSampleCompany } from "../../scripts/sample/seed-sample-company.ts";
import { reindexTenantAsync } from "../services/search/indexing.js";
import { projectSnapshot } from "../services/projects/snapshot.js";

const PASSWORD = "Sample!Pass42";
const ADMIN = { adminUser: "admin", adminPassword: "HelixAdmin!42" };
const J = "/api/v1/projects", RP = "/api/v1/reporting";
const rowsOf = (b) => b?.rows ?? b?.items ?? [];

function request(port, method, path, { token, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request({ hostname: "127.0.0.1", port, path, method, headers: { ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) } }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => { let parsed = text; try { parsed = text ? JSON.parse(text) : null; } catch { /* text */ } resolve({ status: res.statusCode, body: parsed }); });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe("projects in reporting, search and the AI sync", { timeout: 900000 }, () => {
  let db, server, port, tenant, p;
  const tokens = {};
  const as = (user) => async (method, path, body) => request(port, method, path, { token: tokens[user] ??= (await request(port, "POST", "/api/auth/login", { body: { username: user, password: PASSWORD } })).body.token, body });
  const userId = (name) => Number(queryOne(db, "SELECT id FROM users WHERE username = ?", [name]).id);

  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    await seedSampleCompany(db, { password: PASSWORD, ...ADMIN, log: (l) => process.env.SEED_LOG && console.log(`[seed] ${l}`) });
    tenant = Number(queryOne(db, "SELECT id FROM organizations WHERE code = 'sample-pumps' AND kind = 'tenant'").id);
    server = http.createServer(createApp(db));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    port = server.address().port;
    p = (await as("sample.sales")("POST", J, { name: "Reported pumps", customer: "Lakeside Utilities", contract_ref: "LK-2027-77", manager_user_id: userId("sample.planner") })).body;
    await as("sample.sales")("POST", J, { name: "Another enquiry", customer: "Hilltop" });
    await as("sample.finance")("POST", `${J}/${p.number}/expenses`, { spent_on: "2027-01-05", kind: "TRAVEL", description: "Visit", amount: 210 });
  });
  after(async () => { server?.close(); await db.close(); });

  test("reporting groups projects by status with their margin", async () => {
    const r = await as("sample.planning-head")("POST", `${RP}/query/execute`, { query: { entity: "project", group_by: ["status"], aggregations: [{ function: "COUNT", attribute: null, alias: "projects" }, { function: "SUM", attribute: "margin_actual", alias: "margin" }] } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const enquiry = rowsOf(r.body).find((x) => x.status === "ENQUIRY");
    assert.ok(enquiry && Number(enquiry.projects) >= 2, JSON.stringify(rowsOf(r.body)));
    assert.equal(Math.round(Number(enquiry.margin) * 100), -21000, "no contract value yet, 210 of travel");
  });

  test("project cost lines add up to the project's cost", async () => {
    const cost = (await as("sample.planner")("GET", `${J}/${p.number}/cost`)).body;
    const r = await as("sample.planning-head")("POST", `${RP}/query/execute`, { query: { entity: "project_cost_line", filters: [{ attribute: "project", operator: "EQ", value: p.number }, { attribute: "planned_or_actual", operator: "EQ", value: "actual" }], aggregations: [{ function: "SUM", attribute: "amount", alias: "total" }] } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(Math.round(Number(rowsOf(r.body)[0].total) * 100), Math.round(cost.total.actual * 100));
  });

  test("search finds a project by customer and by contract number", async () => {
    await reindexTenantAsync(db, { tenantId: tenant }, null, null);
    for (const q of ["Lakeside", "LK-2027-77"]) {
      const r = await as("sample.sales")("GET", `/api/search?q=${encodeURIComponent(q)}&page_size=50`);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.ok((r.body.items ?? []).some((x) => x.object_type === "project" && x.code === p.number), `${q}: ${JSON.stringify((r.body.items ?? []).map((x) => `${x.object_type}:${x.code}`))}`);
    }
  });

  test("the AI snapshot of a project carries no costs or people", async () => {
    const row = queryOne(db, "SELECT * FROM projects WHERE id = ?", [p.id]);
    const snap = await projectSnapshot(db, row);
    assert.deepEqual(Object.keys(snap).sort(), ["contract_ref", "customer", "due_date", "id", "name", "number", "organization_id", "start_date", "status", "updated_at"]);
    assert.equal(snap.number, p.number);
  });
});
