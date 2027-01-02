// The gaps the scenario run (S1-S10 on the sample company) left open, now built: a maintenance request for a machine; reporting on purchase orders
// and their late delivery lines; a signed-in person changing their own password; the vendor portal for the buyer and running predictions for
// maintenance; and the sample company's own organization tree (company, plant, departments) under the tenant.
// Uses the sample company. REQUIRES the dedicated PostgreSQL test instance.
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { migrate, openTestDatabase, queryOne, queryAll } from "../db.js";
import { seedDatabase } from "../seed.js";
import { createApp } from "../app.js";
import { seedSampleCompany } from "../../scripts/sample/seed-sample-company.ts";

const PASSWORD = "Sample!Pass42";
const ADMIN = { adminUser: "admin", adminPassword: "HelixAdmin!42" };
const M = "/api/v1/mes-core";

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

describe("gaps from the scenario run", { timeout: 900000 }, () => {
  let db, server, port;
  const tokens = {};
  const login = async (username, password = PASSWORD) => (await request(port, "POST", "/api/auth/login", { body: { username, password } }));
  const as = (user) => async (method, path, body) => request(port, method, path, { token: tokens[user] ??= (await login(user)).body.token, body });

  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    await seedSampleCompany(db, { password: PASSWORD, ...ADMIN, log: (l) => process.env.SEED_LOG && console.log(`[seed] ${l}`) });
    server = http.createServer(createApp(db));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    port = server.address().port;
  });
  after(async () => { server?.close(); await db.close(); });

  test("maintenance logs a request for a machine, works it and completes it; it is listed and reported by machine", async () => {
    const mnt = as("sample.maintenance");
    const made = await mnt("POST", `${M}/service/requests`, { machine: "PAINT-1", title: "Booth fan failed", priority: 2 });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal(made.body.machine.code, "PAINT-1");
    assert.equal(made.body.serial, null);
    assert.equal(made.body.subject, "machine");
    const n = made.body.number;
    assert.equal((await mnt("POST", `${M}/service/requests/${n}/plan`, { planned_start: new Date().toISOString() })).status, 200);
    assert.equal((await mnt("POST", `${M}/service/requests/${n}/start`, {})).status, 200);
    const work = await mnt("POST", `${M}/service/requests/${n}/actions`, { kind: "REPAIR", note: "fan bearing replaced", minutes: 40 });
    assert.equal(work.status, 201, JSON.stringify(work.body));
    const done = await mnt("POST", `${M}/service/requests/${n}/complete`, { summary: "running again" });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.status, "COMPLETED");

    const machines = (await mnt("GET", `${M}/service/requests?kind=machine`)).body.items;
    assert.ok(machines.some((r) => r.number === n));
    assert.ok(machines.every((r) => r.machine && !r.serial), "kind=machine lists machine requests only");
    assert.deepEqual((await mnt("GET", `${M}/service/requests?machine=paint-1`)).body.items.map((r) => r.number), [n]);
    assert.ok((await mnt("GET", `${M}/service/requests?q=PAINT`)).body.items.some((r) => r.number === n), "found by the machine's code");
    const report = (await mnt("GET", `${M}/service/report`)).body;
    assert.deepEqual(report.machines.find((m) => m.code === "PAINT-1"), { code: "PAINT-1", requests: 1 });

    const operator = queryOne(db, "SELECT r.code FROM mes_resources r JOIN organizations o ON o.id = r.tenant_id WHERE o.code = 'sample-pumps' AND r.resource_type = 'OPERATOR' LIMIT 1");
    if (operator) assert.equal((await mnt("POST", `${M}/service/requests`, { machine: operator.code, title: "x" })).status, 422, "an operator is a person, not equipment");
    assert.equal((await mnt("POST", `${M}/service/requests`, { machine: "PAINT-1", serial_id: 1, title: "x" })).status, 422, "a unit or a machine, not both");
    assert.equal((await mnt("POST", `${M}/service/requests`, { machine: "NO-SUCH", title: "x" })).status, 404);
  });

  test("reporting has purchase orders and their delivery lines, with whether they are late", async () => {
    const head = as("sample.planning-head");
    const entities = (await head("GET", "/api/v1/reporting/semantic/entities")).body;
    const codes = (entities.items ?? entities).map((e) => e.code);
    assert.ok(codes.includes("purchase_order") && codes.includes("purchase_order_line"), codes.join(","));

    const tenant = Number(queryOne(db, "SELECT id FROM organizations WHERE code = 'sample-pumps' AND kind = 'tenant'").id);
    const orders = queryAll(db, "SELECT number FROM proc_orders WHERE tenant_id = ?", [tenant]);
    assert.ok(orders.length > 0, "the sample company has purchase orders");
    const byVendor = await head("POST", "/api/v1/reporting/query/execute", { query: { entity: "purchase_order", group_by: ["vendor"], aggregations: [{ function: "COUNT", attribute: null, alias: "orders" }, { function: "SUM", attribute: "late_lines", alias: "late" }] } });
    assert.equal(byVendor.status, 200, JSON.stringify(byVendor.body));
    const rows = byVendor.body.rows ?? byVendor.body.items ?? [];
    assert.ok(rows.length > 0, JSON.stringify(byVendor.body).slice(0, 300));
    assert.equal(rows.reduce((sum, r) => sum + Number(r.orders), 0), orders.length, "every order counted once");

    const lines = await head("POST", "/api/v1/reporting/query/execute", { query: { entity: "purchase_order_line", columns: ["order", "vendor", "item", "due", "outstanding", "late", "days_late"], filters: [{ attribute: "late", operator: "EQ", value: "yes" }] } });
    assert.equal(lines.status, 200, JSON.stringify(lines.body));
    const late = lines.body.rows ?? lines.body.items ?? [];
    const today = new Date().toISOString().slice(0, 10);
    for (const l of late) {
      assert.ok(String(l.due) < today && Number(l.outstanding) > 0 && Number(l.days_late) > 0, JSON.stringify(l));
    }
    // a late line made here: an order sent with a date in the past is late until it arrives
    const lateCount = queryOne(db, `SELECT COUNT(*)::int AS n FROM proc_order_schedules s JOIN proc_order_lines l ON l.id = s.order_line_id JOIN proc_orders o ON o.id = l.order_id
      WHERE o.tenant_id = ? AND o.sent_at IS NOT NULL AND o.closed_at IS NULL AND s.received_quantity < s.quantity AND COALESCE(s.confirmed_date, s.due_date) < ?`, [tenant, today]).n;
    assert.equal(late.length, lateCount);

    // someone without purchase orders sees none of them
    const op = await as("sample.operator")("POST", "/api/v1/reporting/query/execute", { query: { entity: "purchase_order", aggregations: [{ function: "COUNT", attribute: null, alias: "orders" }] } });
    if (op.status === 200) assert.equal(Number((op.body.rows ?? op.body.items ?? [])[0]?.orders ?? 0), 0, JSON.stringify(op.body).slice(0, 200));
    else assert.equal(op.status, 403);
  });

  test("a signed-in person changes their own password; the old one stops working and their other sessions are signed out", async () => {
    const first = (await login("sample.storekeeper")).body.token;
    const second = (await login("sample.storekeeper")).body.token;
    const change = (body, token = first) => request(port, "POST", "/api/authentication/password", { token, body });
    assert.equal((await request(port, "POST", "/api/authentication/password", { body: { current_password: PASSWORD, new_password: "x" } })).status, 401, "signed in only");
    const wrong = await change({ current_password: "not-it", new_password: "Fresh!Pass77" });
    assert.equal(wrong.status, 400);
    assert.match(wrong.body.error, /current password/);
    assert.equal((await change({ current_password: PASSWORD, new_password: "abc" })).status, 400, "the password policy applies");
    assert.equal((await change({ current_password: PASSWORD, new_password: PASSWORD })).status, 400, "it must change");
    const ok = await change({ current_password: PASSWORD, new_password: "Fresh!Pass77" });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal((await login("sample.storekeeper")).status, 401, "the old password no longer works");
    assert.equal((await login("sample.storekeeper", "Fresh!Pass77")).status, 200);
    assert.equal((await request(port, "GET", "/api/auth/me", { token: first })).status, 200, "the session that changed it stays");
    assert.equal((await request(port, "GET", "/api/auth/me", { token: second })).status, 401, "the other session is signed out");
    assert.equal((await change({ current_password: "Fresh!Pass77", new_password: PASSWORD })).status, 400, "a recent password is not used again");
    const audit = queryOne(db, "SELECT count(*)::int AS n FROM audit_logs WHERE action = 'user.change_password'");
    assert.ok(audit.n >= 1);
  });

  test("the buyer works the vendor portal and maintenance runs predictions", async () => {
    const vendor = queryOne(db, "SELECT v.code FROM mes_vendors v JOIN organizations o ON o.id = v.tenant_id WHERE o.code = 'sample-pumps' ORDER BY v.id LIMIT 1").code;
    const buyer = as("sample.buyer");
    const invited = await buyer("POST", `/api/v1/procurement/portal/vendors/${vendor}/users`, { email: "rep@vendor.example", display_name: "Vendor rep" });
    assert.equal(invited.status, 201, JSON.stringify(invited.body));
    assert.equal((await buyer("GET", `/api/v1/procurement/portal/vendors/${vendor}/users`)).status, 200);

    const mnt = as("sample.maintenance");
    const seeded = await mnt("POST", "/api/v1/predictive-intelligence/use-cases/seed", {});
    assert.equal(seeded.status, 200, JSON.stringify(seeded.body));
    const useCase = ((await mnt("GET", "/api/v1/predictive-intelligence/use-cases")).body.items ?? [])[0];
    assert.ok(useCase, "a built-in use case");
    const assessed = await mnt("POST", `/api/v1/predictive-intelligence/use-cases/${useCase.code ?? useCase.id}/evaluations`, {});
    assert.equal(assessed.status, 201, JSON.stringify(assessed.body));
    assert.equal((await mnt("POST", "/api/v1/predictive-intelligence/foundation/ensure", {})).status, 403, "the model set-up stays the administrator's");
  });

  test("the quality inspector works for Production only: the Service workshop's held lot is not theirs to see or decide; receiving sees it", async () => {
    const P = "/api/v1/procurement";
    const workshop = queryOne(db, "SELECT o.number FROM proc_orders o JOIN organizations g ON g.id = o.organization_id WHERE g.code = 'sample-pumps-service'").number;
    const held = queryOne(db, `SELECT i.id FROM proc_receipt_inspections i JOIN proc_orders o ON o.id = i.order_id WHERE o.number = ? AND i.status = 'PENDING'`, [workshop]);
    assert.ok(held, "the workshop's delivery waits for inspection");
    const seen = (await as("sample.receiving")("GET", `${P}/inspections?status=PENDING`)).body.items ?? [];
    assert.ok(seen.some((x) => Number(x.id) === Number(held.id)), "receiving sees every department's deliveries");
    const qi = as("sample.quality-inspector");
    const theirs = (await qi("GET", `${P}/inspections?status=PENDING`)).body.items ?? [];
    assert.ok(!theirs.some((x) => Number(x.id) === Number(held.id)), "the inspector does not see the workshop's lot");
    const decide = await qi("POST", `${P}/inspections/${held.id}/lot-decision`, { decision: "ACCEPT", reason: "try" });
    assert.ok([403, 404].includes(decide.status), `${decide.status} ${JSON.stringify(decide.body)}`);
    // a bad pallet on one of Production's orders is the inspector's to decide
    const pallet = await as("sample.admin")("POST", "/api/advanced-planning/test-events/bad-pallet", {});
    assert.equal(pallet.status, 200, JSON.stringify(pallet.body));
    const mine = ((await qi("GET", `${P}/inspections?status=PENDING`)).body.items ?? []).find((x) => Number(x.id) === Number(pallet.body.inspection_id));
    assert.ok(mine, "Production's held lot is on the inspector's list");
    const ok = await qi("POST", `${P}/inspections/${mine.id}/lot-decision`, { decision: "ACCEPT", reason: "checked" });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
  });

  test("the sample company has its own tree under the tenant: company, plant and departments", async () => {
    const rows = queryAll(db, `WITH RECURSIVE t AS (SELECT id, code, kind, parent_id, 0 AS depth FROM organizations WHERE code = 'sample-pumps' AND kind = 'tenant'
      UNION ALL SELECT o.id, o.code, o.kind, o.parent_id, t.depth + 1 FROM organizations o JOIN t ON o.parent_id = t.id) SELECT code, kind, depth FROM t ORDER BY depth, code`);
    assert.deepEqual(rows.map((r) => [r.code, r.kind, Number(r.depth)]), [
      ["sample-pumps", "tenant", 0],
      ["sample-pumps-ltd", "company", 1],
      ["sample-pumps-main", "plant", 2],
      ["sample-pumps-production", "department", 3],
      ["sample-pumps-service", "department", 3],
    ]);
    // the records are the departments': the sample data was made in Production, the people work in a department (maintenance in the Service workshop)
    const id = (code) => Number(queryOne(db, "SELECT id FROM organizations WHERE code = ?", [code]).id);
    const [production, workshop, tenant] = [id("sample-pumps-production"), id("sample-pumps-service"), id("sample-pumps")];
    const owners = (table) => queryAll(db, `SELECT organization_id, count(*)::int AS n FROM ${table} WHERE tenant_id = ? GROUP BY organization_id`, [tenant]);
    for (const table of ["pdm_items", "mes_process_plans", "mes_resources", "mes_vendors", "ap_demand"]) {
      const rows = owners(table);
      assert.ok(rows.length && rows.every((r) => Number(r.organization_id) === production), `${table}: ${JSON.stringify(rows)}`);
    }
    const orders = owners("proc_orders");
    assert.deepEqual(orders.map((r) => [Number(r.organization_id), r.n]).sort(), [[production, 7], [workshop, 1]].sort());
    const homes = Object.fromEntries(queryAll(db, "SELECT username, organization_id FROM users WHERE username LIKE 'sample.%'").map((u) => [u.username, Number(u.organization_id)]));
    assert.equal(homes["sample.maintenance"], workshop);
    assert.equal(homes["sample.quality-inspector"], production);
    assert.equal(homes["sample.admin"], production);

    // the administrator can add another department where a department may sit
    const plant = queryOne(db, "SELECT id FROM organizations WHERE code = 'sample-pumps-main'").id;
    const dept = await as("sample.admin")("POST", "/api/organizations", { code: "sample-pumps-paint", name: "Paint shop", kind: "department", parent_id: Number(plant) });
    assert.equal(dept.status, 201, JSON.stringify(dept.body));
  });
});
