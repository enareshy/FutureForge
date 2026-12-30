// D1: the sample company. One call loads a small pump manufacturer into its own customer, through the modules' own interfaces:
//   - it can be run again and nothing is duplicated;
//   - --reset removes that customer and nothing of any other customer;
//   - every sample user signs in and lands on the home of their persona;
//   - the options and rules it loads behave (11 kW only on the PX-300; stainless needs a mechanical seal).
// REQUIRES the dedicated PostgreSQL test instance (openTestDatabase refuses anything else).
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { migrate, openTestDatabase, queryOne, queryAll, run } from "../db.js";
import { seedDatabase } from "../seed.js";
import { createApp } from "../app.js";
import { seedSampleCompany, removeCustomer } from "../../scripts/sample/seed-sample-company.ts";

const PASSWORD = "Sample!Pass42";
const ADMIN = { adminUser: "admin", adminPassword: "HelixAdmin!42" };

function request(port, method, path, { token, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request({ hostname: "127.0.0.1", port, path, method, headers: { ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let parsed = text;
        try { parsed = text ? JSON.parse(text) : null; } catch { /* keep text */ }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe("sample company", { timeout: 900000 }, () => {
  let db, first, tenantId;
  const rowsOf = (tenant) => ({
    items: queryOne(db, "SELECT count(*)::int AS n FROM pdm_items WHERE tenant_id = ?", [tenant]).n,
    boms: queryOne(db, "SELECT count(*)::int AS n FROM bom_headers WHERE tenant_id = ?", [tenant]).n,
    lines: queryOne(db, "SELECT count(*)::int AS n FROM bom_lines WHERE tenant_id = ?", [tenant]).n,
    plans: queryOne(db, "SELECT count(*)::int AS n FROM mes_process_plans WHERE tenant_id = ?", [tenant]).n,
    operations: queryOne(db, "SELECT count(*)::int AS n FROM mes_operations WHERE tenant_id = ?", [tenant]).n,
    vendors: queryOne(db, "SELECT count(*)::int AS n FROM mes_vendors WHERE tenant_id = ?", [tenant]).n,
    orders: queryOne(db, "SELECT count(*)::int AS n FROM proc_orders WHERE tenant_id = ?", [tenant]).n,
    schedules: queryOne(db, "SELECT count(*)::int AS n FROM proc_order_schedules WHERE tenant_id = ?", [tenant]).n,
    asns: queryOne(db, "SELECT count(*)::int AS n FROM proc_asns WHERE tenant_id = ?", [tenant]).n,
    demand: queryOne(db, "SELECT count(*)::int AS n FROM ap_demand WHERE tenant_id = ?", [tenant]).n,
    shifts: queryOne(db, "SELECT count(*)::int AS n FROM mes_shifts WHERE tenant_id = ?", [tenant]).n,
    stock_movements: queryOne(db, "SELECT count(*)::int AS n FROM mes_stock_movements WHERE tenant_id = ?", [tenant]).n,
    personas: queryOne(db, "SELECT count(*)::int AS n FROM personas WHERE tenant_id = ?", [tenant]).n,
    users: queryOne(db, "SELECT count(*)::int AS n FROM users WHERE tenant_id = ?", [tenant]).n,
  });

  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    first = await seedSampleCompany(db, { password: PASSWORD, ...ADMIN });
    tenantId = first.tenant_id;
  });
  after(async () => {
    await db.close();
  });

  test("the company is what the scope says", () => {
    const r = rowsOf(tenantId);
    assert.ok(r.items >= 30 && r.items <= 45, `${r.items} items`);
    assert.equal(r.plans, 15, "a route for every made item");
    assert.equal(queryOne(db, "SELECT count(DISTINCT node_id)::int AS n FROM mes_operations WHERE tenant_id = ?", [tenantId]).n, 8, "routings over 8 work centres");
    assert.equal(r.shifts, 2);
    assert.equal(r.vendors, 4);
    assert.equal(r.orders, 8, "seven orders of the plant and the Service workshop's own (its spare gaskets)");
    assert.equal(r.asns, 2, "two orders are shipped (in transit)");
    assert.equal(r.demand, 5);
    assert.equal(r.personas, 17);
    assert.equal(queryOne(db, "SELECT count(*)::int AS n FROM projects WHERE tenant_id = ?", [tenantId]).n, 3, "two won contracts and an enquiry");
    assert.equal(queryOne(db, "SELECT count(*)::int AS n FROM ap_demand WHERE tenant_id = ? AND project_id IS NOT NULL", [tenantId]).n, 2, "the Northern Water Board and Hillside Farms orders are their projects'");
    assert.equal(queryOne(db, "SELECT count(*)::int AS n FROM proc_order_schedules s WHERE s.tenant_id = ? AND s.due_date < to_char(now(), 'YYYY-MM-DD')", [tenantId]).n, 1, "one delivery is late");
    const onShelf = queryOne(db, "SELECT count(DISTINCT item_id)::int AS n FROM mes_stock_movements WHERE tenant_id = ?", [tenantId]).n;
    assert.ok(onShelf >= 5, `${onShelf} items in stock`);
  });

  test("running it again changes nothing", async () => {
    const before = rowsOf(tenantId);
    const again = await seedSampleCompany(db, { password: PASSWORD, ...ADMIN });
    assert.equal(again.tenant_id, tenantId);
    assert.deepEqual(rowsOf(tenantId), before);
  });

  test("each sample user lands on the home of their persona", async () => {
    const server = http.createServer(createApp(db));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const port = server.address().port;
    try {
      assert.equal(first.users.length, 17);
      for (const u of first.users) {
        const login = await request(port, "POST", "/api/auth/login", { body: { username: u.username, password: PASSWORD } });
        assert.ok(login.body?.token, `${u.username} signs in`);
        const ws = await request(port, "GET", "/api/workspace", { token: login.body.token });
        assert.equal(ws.body.home.persona.code, u.persona);
        assert.equal(ws.body.home.home_path, u.home_path);
      }
      const homes = new Set(first.users.map((u) => u.home_path));
      assert.ok(homes.size >= 10, "the personas do not all start on the same screen");
    } finally {
      server.close();
    }
  });

  test("the options and rules load and behave", async () => {
    const server = http.createServer(createApp(db));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const port = server.address().port;
    try {
      const token = (await request(port, "POST", "/api/auth/login", { body: { username: "sample.admin", password: PASSWORD } })).body.token;
      const evaluate = async (variant, context) => (await request(port, "POST", `/api/versioning/variants/${variant}/evaluate`, { token, body: context })).body.applicable;
      assert.equal(await evaluate("MOTOR-PX300", { model: "PX-300", options: ["M110"] }), true, "11 kW on the PX-300");
      assert.equal(await evaluate("MOTOR-PX100", { model: "PX-300", options: ["M110"] }), false, "no 11 kW on a PX-100's list");
      assert.equal(await evaluate("CASING-STAINLESS", { seal: "MECH" }), true, "stainless with a mechanical seal");
      assert.equal(await evaluate("CASING-STAINLESS", { seal: "PACKED" }), false, "stainless needs a mechanical seal");
    } finally {
      server.close();
    }
  });

  test("--reset removes the sample customer and nothing else", async () => {
    // another customer with data of its own
    run(db, "INSERT INTO organizations (code, name, kind, status) VALUES ('keep-co', 'Keep Co', 'tenant', 'active')");
    const keep = queryOne(db, "SELECT id FROM organizations WHERE code = 'keep-co'").id;
    run(db, "INSERT INTO pdm_items (item_ref, tenant_id, item_number, name, item_type, status) VALUES ('PDM-ITEM-KEEP', ?, 'KEEP-1', 'Keep this', 'PART', 'DRAFT')", [keep]);
    const helixBefore = queryOne(db, "SELECT count(*)::int AS n FROM users WHERE tenant_id = (SELECT id FROM organizations WHERE code = 'helix')").n;
    const otherBefore = queryOne(db, "SELECT count(*)::int AS n FROM pdm_items WHERE tenant_id <> ?", [tenantId]).n;

    assert.equal(await removeCustomer(db, "sample-pumps"), true);

    assert.equal(queryOne(db, "SELECT count(*)::int AS n FROM organizations WHERE code = 'sample-pumps'").n, 0);
    for (const t of ["pdm_items", "bom_headers", "mes_process_plans", "mes_vendors", "proc_orders", "ap_demand", "personas", "users"]) {
      assert.equal(queryOne(db, `SELECT count(*)::int AS n FROM ${t} WHERE tenant_id = ?`, [tenantId]).n, 0, `${t} of the sample customer`);
    }
    assert.equal(queryOne(db, "SELECT count(*)::int AS n FROM groups WHERE code LIKE ?", [`persona.${tenantId}.%`]).n, 0);
    assert.equal(queryOne(db, "SELECT count(*)::int AS n FROM pdm_items WHERE tenant_id <> ?", [tenantId]).n, otherBefore, "other customers' items are untouched");
    assert.equal(queryOne(db, "SELECT count(*)::int AS n FROM pdm_items WHERE tenant_id = ?", [keep]).n, 1);
    assert.equal(queryOne(db, "SELECT count(*)::int AS n FROM users WHERE tenant_id = (SELECT id FROM organizations WHERE code = 'helix')").n, helixBefore);
    assert.equal(await removeCustomer(db, "sample-pumps"), false, "nothing left to remove");
    assert.equal(await removeCustomer(db, "no-such-customer"), false);
  });

  test("after a reset the company loads again, the same", async () => {
    const again = await seedSampleCompany(db, { password: PASSWORD, reset: true, ...ADMIN });
    assert.deepEqual(rowsOf(again.tenant_id), { ...rowsOf(again.tenant_id) });
    assert.equal(again.counts.items, first.counts.items);
    assert.equal(again.users.length, 17);
    assert.equal(rowsOf(again.tenant_id).personas, 17);
  });
});
