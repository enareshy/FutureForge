// Products of several projects (docs/superpowers/specs/2026-12-30-projects-design.md, "Products used by several projects"): a product is owned by
// the project that made it and used unchanged by others (linked, not copied); a project that needs it different copies it into itself, leaving the
// original untouched; a correction to it alerts every project that owns or uses it, and changes nothing in them.
// Uses the sample company. REQUIRES the dedicated PostgreSQL test instance.
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { migrate, openTestDatabase, queryOne, queryAll, run } from "../db.js";
import { seedDatabase } from "../seed.js";
import { createApp } from "../app.js";
import { seedSampleCompany } from "../../scripts/sample/seed-sample-company.ts";
import { notifyCorrection } from "../services/projects/products.js";

const PASSWORD = "Sample!Pass42";
const ADMIN = { adminUser: "admin", adminPassword: "HelixAdmin!42" };
const J = "/api/v1/projects", M = "/api/v1/mes-core";
const L300 = () => ({ model: "PX-300", quantity: 1, options: { motor: "M110", seal: "MECH", casing: "SS" } });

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

describe("products of several projects", { timeout: 900000 }, () => {
  let db, server, port, tenant, A, B;
  const tokens = {};
  const as = (user) => async (method, path, body) => request(port, method, path, { token: tokens[user] ??= (await request(port, "POST", "/api/auth/login", { body: { username: user, password: PASSWORD } })).body.token, body });
  const userId = (name) => Number(queryOne(db, "SELECT id FROM users WHERE username = ?", [name]).id);
  const itemId = (n) => Number(queryOne(db, "SELECT id FROM pdm_items WHERE tenant_id = ? AND item_number = ?", [tenant, n]).id);

  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    await seedSampleCompany(db, { password: PASSWORD, ...ADMIN, log: (l) => process.env.SEED_LOG && console.log(`[seed] ${l}`) });
    tenant = Number(queryOne(db, "SELECT id FROM organizations WHERE code = 'sample-pumps' AND kind = 'tenant'").id);
    server = http.createServer(createApp(db));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    port = server.address().port;
    A = (await as("sample.sales")("POST", J, { name: "Owner A", customer: "Alpha", manager_user_id: userId("sample.planner") })).body;
    B = (await as("sample.sales")("POST", J, { name: "User B", customer: "Beta", manager_user_id: userId("sample.supervisor"), members: [userId("sample.buyer")] })).body;
    // A made the PX-300 and the shaft
    run(db, "UPDATE pdm_items SET project_id = ? WHERE tenant_id = ? AND item_number IN ('PX-300', 'SHF-100')", [A.id, tenant]);
  });
  after(async () => { server?.close(); await db.close(); });

  test("a quote in B naming A's product links it to B unchanged", async () => {
    const q = await as("sample.sales")("POST", "/api/v1/sales/quotes", { project_id: B.id, customer: B.customer, lines: [L300()] });
    assert.equal(q.status, 201, JSON.stringify(q.body));
    const products = (await as("sample.sales")("GET", `${J}/${B.number}/products`)).body;
    const used = products.used.find((u) => u.item.item_number === "PX-300");
    assert.ok(used, JSON.stringify(products));
    assert.equal(used.owner_project.number, A.number);
    assert.ok((await as("sample.sales")("GET", `${J}/${A.number}/products`)).body.owned.some((i) => i.item_number === "PX-300"));
    assert.equal(Number(queryOne(db, "SELECT project_id FROM pdm_items WHERE id = ?", [itemId("PX-300")]).project_id), A.id, "the product stays A's");
    const again = await as("sample.sales")("POST", `${J}/${B.number}/products`, { item: "PX-300" });
    assert.equal(again.status, 200, "using it twice is the same link");
  });

  test("copy for this project: a new item with its BOM and plan; the original is untouched; twice is refused", async () => {
    // an item's process plans name it; their bill is the MBOM revision they build
    const shaft = itemId("SHF-100");
    const plansOf = () => queryAll(db, "SELECT id, revision, status FROM mes_process_plans WHERE item_id = ? ORDER BY id", [shaft]);
    const linesOf = () => Number(queryOne(db, "SELECT count(*)::int AS n FROM bom_lines l WHERE l.bom_revision_id IN (SELECT mbom_revision_id FROM mes_process_plans WHERE item_id = ?)", [shaft]).n);
    const plansBefore = plansOf();
    const linesBefore = linesOf();
    assert.ok(plansBefore.length > 0, "the shaft has a process plan to copy");
    const copied = await as("sample.product-engineer")("POST", `${J}/${B.number}/products/copy`, { item: "SHF-100" });
    assert.equal(copied.status, 201, JSON.stringify(copied.body));
    assert.equal(copied.body.item.item_number, `SHF-100-${B.number}`);
    assert.equal(copied.body.item.project.number, B.number);
    assert.ok(copied.body.plan, "the process plan came along");
    assert.deepEqual(plansOf(), plansBefore, "the original's plans are untouched");
    assert.equal(linesOf(), linesBefore, "and its bill");
    const copiedPlan = queryOne(db, "SELECT p.status, (SELECT count(*)::int FROM mes_operations o WHERE o.plan_id = p.id) AS ops FROM mes_process_plans p WHERE p.code = ?", [copied.body.plan.code]);
    assert.equal(copiedPlan.status, "RELEASED");
    assert.ok(copiedPlan.ops > 0, "with its operations");
    const measured = (code) => Number(queryOne(db, "SELECT count(*)::int AS n FROM mes_characteristics c JOIN mes_operations o ON o.id = c.operation_id JOIN mes_process_plans p ON p.id = o.plan_id WHERE p.code = ?", [code]).n);
    assert.equal(measured(copied.body.plan.code), measured("MP-SHF-100"), "and what is measured at them");
    const wo = await as("sample.supervisor")("POST", `${M}/work-orders`, { plan: copied.body.plan.code, quantity: 1, due_date: "2999-01-01", project_id: B.id });
    assert.equal(wo.status, 201, `the copy can be made: ${JSON.stringify(wo.body)}`);
    if (linesBefore > 0) assert.ok(copied.body.bom, "the bill came along");
    assert.equal((await as("sample.product-engineer")("POST", `${J}/${B.number}/products/copy`, { item: "SHF-100" })).status, 409, "the copy exists");
    assert.equal((await as("sample.operator")("POST", `${J}/${B.number}/products/copy`, { item: "SHF-100" })).status, 403);
  });

  test("a correction to A's product alerts A's and B's manager and team, and changes none of B's work orders", async () => {
    const wo = (await as("sample.supervisor")("POST", `${M}/work-orders`, { plan: "MP-SHF-100", quantity: 1, due_date: "2999-01-01", project_id: B.id })).body;
    await as("sample.sales")("POST", `${J}/${B.number}/products`, { item: "SHF-100" });
    const planBefore = Number(queryOne(db, "SELECT plan_id FROM mes_work_orders WHERE id = ?", [wo.id]).plan_id);
    const sent = await notifyCorrection(db, tenant, { changeOrder: { order_number: "ECO-TEST-1", effective_from: "2027-02-01" }, items: [itemId("SHF-100")] }, null);
    assert.deepEqual(sent.projects.map((p) => p.number).sort(), [A.number, B.number].sort());
    const inbox = queryAll(db, "SELECT recipient_id AS user_id, subject FROM notifications WHERE object_type = 'project' AND idempotency_key LIKE 'project-correction-ECO-TEST-1-%'");
    const to = new Set(inbox.map((n) => Number(n.user_id)));
    for (const u of ["sample.planner", "sample.supervisor", "sample.buyer"]) assert.ok(to.has(userId(u)), `${u} told`);
    const bMessage = inbox.find((n) => Number(n.user_id) === userId("sample.supervisor"));
    assert.match(bMessage.subject, /SHF-100 changes from 2027-02-01: 1 of your open work orders/);
    assert.equal(Number(queryOne(db, "SELECT plan_id FROM mes_work_orders WHERE id = ?", [wo.id]).plan_id), planBefore, "nothing in B changed");
    const again = await notifyCorrection(db, tenant, { changeOrder: { order_number: "ECO-TEST-1", effective_from: "2027-02-01" }, items: [itemId("SHF-100")] }, null);
    assert.equal(queryAll(db, "SELECT 1 FROM notifications WHERE object_type = 'project' AND idempotency_key LIKE 'project-correction-ECO-TEST-1-%'").length, inbox.length, "told once");
    assert.ok(again);
  });
});
