// Records carry their project (docs/superpowers/specs/2026-12-30-projects-design.md, "What belongs to a project"): quotes, customer orders, work
// orders, requirements, products, quality issues and dispatch lists name the project they are for; orders made from a quote take its project, a
// shop-floor issue takes its work order's; lists filter by project; the project moves on by itself; with projects.required on, the records that
// are always on a project cannot be made without one.
// Uses the sample company. REQUIRES the dedicated PostgreSQL test instance.
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { migrate, openTestDatabase, queryOne, run } from "../db.js";
import { seedDatabase } from "../seed.js";
import { createApp } from "../app.js";
import { seedSampleCompany } from "../../scripts/sample/seed-sample-company.ts";

const PASSWORD = "Sample!Pass42";
const ADMIN = { adminUser: "admin", adminPassword: "HelixAdmin!42" };
const J = "/api/v1/projects", M = "/api/v1/mes-core", AP = "/api/advanced-planning";
const L300 = () => ({ model: "PX-300", quantity: 1, options: { motor: "M110", seal: "MECH", casing: "SS" } });
const items = (b) => b?.items ?? (Array.isArray(b) ? b : []);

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

describe("records carry their project", { timeout: 900000 }, () => {
  let db, server, port, tenant;
  const tokens = {};
  const as = (user) => async (method, path, body) => request(port, method, path, { token: tokens[user] ??= (await request(port, "POST", "/api/auth/login", { body: { username: user, password: PASSWORD } })).body.token, body });
  const newProject = async (name) => (await as("sample.sales")("POST", J, { name, customer: `${name} Co` })).body;
  const projectOf = async (path, user = "sample.sales-head") => (await as(user)("GET", path)).body?.project?.number ?? null;

  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    await seedSampleCompany(db, { password: PASSWORD, ...ADMIN, log: (l) => process.env.SEED_LOG && console.log(`[seed] ${l}`) });
    tenant = Number(queryOne(db, "SELECT id FROM organizations WHERE code = 'sample-pumps' AND kind = 'tenant'").id);
    server = http.createServer(createApp(db));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    port = server.address().port;
  });
  after(async () => { server?.close(); await db.close(); });

  test("a quote made in a project carries it, and its orders inherit it when approved", async () => {
    const p = await newProject("Quote project");
    const q = await as("sample.sales")("POST", "/api/v1/sales/quotes", { project_id: p.id, customer: p.customer, lines: [L300()] });
    assert.equal(q.status, 201, JSON.stringify(q.body));
    assert.equal(q.body.project.number, p.number);
    assert.equal((await as("sample.sales")("POST", `/api/v1/sales/quotes/${q.body.number}/submit`, {})).status, 200);
    assert.equal((await as("sample.sales")("GET", `${J}/${p.number}`)).body.status, "QUOTED");
    const won = await as("sample.sales-head")("POST", `/api/v1/sales/quotes/${q.body.number}/approve`, {});
    assert.equal(won.status, 200, JSON.stringify(won.body));
    for (const o of won.body.orders) assert.equal(await projectOf(`${AP}/demand/${o.demand_number}`), p.number);
    assert.equal((await as("sample.sales")("GET", `${J}/${p.number}`)).body.status, "WON");
  });

  test("approving a quote made outside any project can open the project from it", async () => {
    const q = (await as("sample.sales")("POST", "/api/v1/sales/quotes", { customer: "Walk-in Water", lines: [L300()] })).body;
    assert.equal(q.project, null);
    const won = await as("sample.sales-head")("POST", `/api/v1/sales/quotes/${q.number}/approve`, { create_project: true });
    assert.equal(won.status, 200, JSON.stringify(won.body));
    assert.match(won.body.project.number, /^PRJ-\d{6}$/);
    const p = (await as("sample.sales")("GET", `${J}/${won.body.project.number}`)).body;
    assert.equal(p.customer, "Walk-in Water");
    assert.equal(p.status, "WON");
    assert.equal(await projectOf(`${AP}/demand/${won.body.orders[0].demand_number}`), p.number);
  });

  test("a work order, requirement, product and customer order take a project; releasing the work order puts the project in production", async () => {
    const p = await newProject("Make project");
    const wo = await as("sample.supervisor")("POST", `${M}/work-orders`, { plan: "MP-SHF-100", quantity: 1, due_date: "2999-01-01", project_id: p.id });
    assert.equal(wo.status, 201, JSON.stringify(wo.body));
    assert.equal(wo.body.project.number, p.number);
    const req = await as("sample.product-engineer")("POST", "/api/v1/requirements/requirements", { title: "Project requirement", requirement_type: "functional_requirement", priority: "HIGH", project_id: p.id });
    assert.equal(req.status, 201, JSON.stringify(req.body));
    assert.equal(req.body.project.number, p.number);
    const item = await as("sample.product-engineer")("POST", "/api/v1/pdm/items", { item_number: "PRJ-BRK-1", name: "Project bracket", item_type: "PART", project: p.number });
    assert.equal(item.status, 201, JSON.stringify(item.body));
    assert.equal(item.body.project.number, p.number);
    const d = await as("sample.sales")("POST", `${AP}/demand`, { customer: p.customer, item: "PX-100", quantity: 1, due_date: "2999-01-01", project_id: p.id });
    assert.equal(d.status, 201, JSON.stringify(d.body));
    assert.equal(d.body.project.number, p.number);
    assert.equal((await as("sample.supervisor")("POST", `${M}/work-orders/${wo.body.number}/release`, {})).status, 200);
    assert.equal((await as("sample.sales")("GET", `${J}/${p.number}`)).body.status, "IN_PRODUCTION");
  });

  test("a quality issue raised on the shop floor takes its work order's project", async () => {
    const p = await newProject("Issue project");
    const sup = as("sample.supervisor"), op = as("sample.operator"), store = as("sample.storekeeper");
    const wo = (await sup("POST", `${M}/work-orders`, { plan: "MP-SHF-100", quantity: 2, due_date: "2999-01-01", project_id: p.id })).body;
    assert.equal((await sup("POST", `${M}/work-orders/${wo.number}/release`, {})).status, 200);
    const mr = (await op("POST", `${M}/material-requests`, { work_order: wo.number, title: "bar", lines: [{ item: "BAR-EN8", quantity: 2 }] })).body;
    await store("POST", `${M}/material-requests/${mr.number}/approve`, {});
    const lot = items((await store("GET", `${M}/stock?item=BAR-EN8`)).body).find((x) => Number(x.quantity) > 0)?.lot_number;
    await store("POST", `${M}/material-requests/${mr.number}/issue`, { lines: [{ item: "BAR-EN8", quantity: 2, location: "STORES", lot_number: lot }] });
    const first = (await sup("GET", `${M}/work-orders/${wo.number}`)).body.operations[0];
    // the operator is on the roster (an operator resource for their user), so they may take a job nobody is booked for
    const opUser = Number(queryOne(db, "SELECT id FROM users WHERE username = 'sample.operator'").id);
    if (!queryOne(db, "SELECT 1 AS x FROM mes_resources WHERE tenant_id = ? AND resource_type = 'OPERATOR' AND user_id = ?", [tenant, opUser])) run(db, "INSERT INTO mes_resources (tenant_id, code, name, resource_type, status, user_id) VALUES (?, 'OP-PRJ-TEST', 'Test operator', 'OPERATOR', 'ACTIVE', ?)", [tenant, opUser]);
    const started = await op("POST", `${M}/work-orders/${wo.number}/operations/${first.id}/executions`, {});
    assert.ok([200, 201].includes(started.status), `start: ${started.status} ${JSON.stringify(started.body)}`);
    const ex = started.body;
    const exId = (ex.execution ?? ex).id;
    for (const s of items((await op("GET", `${M}/executions/${exId}/steps`)).body)) await op("POST", `${M}/executions/${exId}/steps/${s.id}/complete`, { acknowledged: true });
    await op("POST", `${M}/executions/${exId}/end`, { accepted: 1, rejected: 1, reject_reason: "scratch", complete: true });
    const nc = await op("POST", `${M}/executions/${exId}/non-conformance`, { title: "scratch on shaft", description: "scratch on shaft" });
    assert.equal(nc.status, 201, JSON.stringify(nc.body));
    const issueId = nc.body.issue.id;
    assert.equal(Number(queryOne(db, "SELECT project_id FROM quality_issues WHERE id = ?", [issueId]).project_id), p.id);
  });

  test("an unknown or another customer's project is refused, never stored", async () => {
    const other = Number(queryOne(db, "SELECT id FROM organizations WHERE code = 'helix'").id);
    run(db, "INSERT INTO projects (tenant_id, seq, number, name, customer) VALUES (?, 1, 'PRJ-000001', 'Theirs', 'Them') ON CONFLICT DO NOTHING", [other]);
    const theirs = Number(queryOne(db, "SELECT id FROM projects WHERE tenant_id = ?", [other]).id);
    for (const bad of [999999, theirs]) {
      const tries = [
        ["sample.sales", "/api/v1/sales/quotes", { project_id: bad, customer: "X", lines: [L300()] }],
        ["sample.sales", `${AP}/demand`, { project_id: bad, customer: "X", item: "PX-100", quantity: 1, due_date: "2999-01-01" }],
        ["sample.supervisor", `${M}/work-orders`, { project_id: bad, plan: "MP-SHF-100", quantity: 1, due_date: "2999-01-01" }],
        ["sample.product-engineer", "/api/v1/requirements/requirements", { project_id: bad, title: "X", requirement_type: "functional_requirement", priority: "LOW" }],
        ["sample.product-engineer", "/api/v1/pdm/items", { project_id: bad, item_number: `BAD-${bad}`, name: "X", item_type: "PART" }],
      ];
      for (const [user, path, body] of tries) {
        const r = await as(user)("POST", path, body);
        assert.equal(r.status, 422, `${path} with project ${bad}: ${r.status} ${JSON.stringify(r.body)}`);
        assert.match(r.body.error, /Unknown project/);
      }
    }
    assert.equal(Number(queryOne(db, "SELECT count(*)::int AS n FROM pdm_items WHERE item_number LIKE 'BAD-%'").n), 0);
  });

  test("with projects.required on, a quote, order, work order or requirement without one is refused; a catalogue item is not", async () => {
    run(db, "INSERT INTO config_values (key, scope, scope_id, value) VALUES ('projects.required', 'tenant', ?, '1') ON CONFLICT (key, scope, scope_id) DO UPDATE SET value = '1'", [tenant]);
    try {
      const tries = [
        ["sample.sales", "/api/v1/sales/quotes", { customer: "X", lines: [L300()] }],
        ["sample.sales", `${AP}/demand`, { customer: "X", item: "PX-100", quantity: 1, due_date: "2999-01-01" }],
        ["sample.supervisor", `${M}/work-orders`, { plan: "MP-SHF-100", quantity: 1, due_date: "2999-01-01" }],
        ["sample.product-engineer", "/api/v1/requirements/requirements", { title: "X", requirement_type: "functional_requirement", priority: "LOW" }],
      ];
      for (const [user, path, body] of tries) {
        const r = await as(user)("POST", path, body);
        assert.equal(r.status, 422, `${path}: ${r.status} ${JSON.stringify(r.body)}`);
        assert.match(r.body.error, /Choose the project/);
      }
      const item = await as("sample.product-engineer")("POST", "/api/v1/pdm/items", { item_number: "CAT-ONLY-1", name: "Catalogue part", item_type: "PART" });
      assert.equal(item.status, 201, JSON.stringify(item.body));
      assert.equal(item.body.project, null);
    } finally {
      run(db, "DELETE FROM config_values WHERE key = 'projects.required' AND scope = 'tenant' AND scope_id = ?", [tenant]);
    }
  });

  test("the project moves by itself: delivered once its customers' orders are on delivered dispatch lists", async () => {
    const p = await newProject("Deliver project");
    const d = (await as("sample.sales")("POST", `${AP}/demand`, { customer: p.customer, item: "SHF-100", quantity: 1, due_date: "2999-01-01", project_id: p.id })).body;
    assert.equal(d.project.number, p.number);
    const wo = (await as("sample.supervisor")("POST", `${M}/work-orders`, { plan: "MP-SHF-100", quantity: 1, due_date: "2999-01-01", project_id: p.id })).body;
    await as("sample.supervisor")("POST", `${M}/work-orders/${wo.number}/release`, {});
    // a list already on its way (made here, as the dispatch flow of S1 does for real): one unit of the work order's goods
    const lot = queryOne(db, "SELECT id FROM mes_lots WHERE tenant_id = ? ORDER BY id LIMIT 1", [tenant]);
    run(db, "INSERT INTO mes_dispatch_lists (tenant_id, seq, number, customer, status, project_id) VALUES (?, 99001, 'DSP-099001', ?, 'DISPATCHED', ?)", [tenant, p.customer, p.id]);
    const list = queryOne(db, "SELECT id FROM mes_dispatch_lists WHERE number = 'DSP-099001' AND tenant_id = ?", [tenant]);
    run(db, "INSERT INTO mes_dispatch_lines (tenant_id, dispatch_list_id, lot_id, work_order_id, quantity) VALUES (?, ?, ?, ?, 1)", [tenant, list.id, lot.id, wo.id]);
    const delivered = await as("sample.dispatcher")("POST", `${M}/dispatch-lists/DSP-099001/deliver`, {});
    assert.equal(delivered.status, 200, JSON.stringify(delivered.body));
    assert.equal((await as("sample.sales")("GET", `${J}/${p.number}`)).body.status, "DELIVERED");
  });

  test("lists filter by project", async () => {
    const p = await newProject("List project");
    await as("sample.supervisor")("POST", `${M}/work-orders`, { plan: "MP-SHF-100", quantity: 1, due_date: "2999-01-01", project_id: p.id });
    await as("sample.sales")("POST", `${AP}/demand`, { customer: p.customer, item: "PX-100", quantity: 1, due_date: "2999-01-01", project_id: p.id });
    await as("sample.sales")("POST", "/api/v1/sales/quotes", { project_id: p.id, customer: p.customer, lines: [L300()] });
    for (const [user, path] of [["sample.supervisor", `${M}/work-orders?project=${p.number}`], ["sample.sales", `${AP}/demand?project=${p.number}`], ["sample.sales", `/api/v1/sales/quotes?project=${p.number}`]]) {
      const list = items((await as(user)("GET", path)).body);
      assert.equal(list.length, 1, `${path}: ${list.length}`);
      assert.equal(list[0].project.number, p.number);
    }
    // the sample company's own customer orders were made before projects: they have none
    const none = items((await as("sample.sales")("GET", `${AP}/demand?project=none&page_size=200`)).body);
    assert.ok(none.length > 0 && none.every((d) => d.project === null), JSON.stringify(none.slice(0, 2)));
    assert.equal((await as("sample.sales")("GET", `${AP}/demand?project=PRJ-999999`)).status, 422, "an unknown project is not an empty one");
  });

  // a person the customer has denied a right (the deny wins over the persona grants)
  const deny = async (username, resource, action) => {
    const user = queryOne(db, "SELECT id FROM users WHERE username = ?", [username]);
    const r = await as("sample.admin")("POST", "/api/access/user-grants", { user_id: Number(user.id), resource, action, effect: "deny", reason: "test" });
    assert.ok([201, 409].includes(r.status), JSON.stringify(r.body));
  };

  test("opening a project from a quote needs the right to create projects", async () => {
    const q = (await as("sample.sales")("POST", "/api/v1/sales/quotes", { customer: "No-rights Water", lines: [L300()] })).body;
    await deny("sample.sales-head", "iam.projects.projects", "create");
    const refused = await as("sample.sales-head")("POST", `/api/v1/sales/quotes/${q.number}/approve`, { create_project: true });
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.match(JSON.stringify(refused.body), /iam\.projects\.projects/, "refused for the project right, not another");
    assert.equal(queryOne(db, "SELECT count(*) AS n FROM projects WHERE customer = ?", ["No-rights Water"]).n, 0, "no project was opened");
    assert.notEqual((await as("sample.sales")("GET", `/api/v1/sales/quotes/${q.number}`)).body.status, "APPROVED", "the quote is not approved either");
  });

  test("other direct costs are cost: a person denied project costs cannot list them", async () => {
    const p = await newProject("Costs hidden");
    await as("sample.finance")("POST", `${J}/${p.number}/expenses`, { spent_on: "2027-01-05", kind: "TRAVEL", description: "Visit", amount: 90 });
    assert.equal((await as("sample.planner")("GET", `${J}/${p.number}/expenses`)).status, 200, "with the persona grants the planner sees them");
    await deny("sample.planner", "iam.projects.costs", "read");
    assert.equal((await as("sample.planner")("GET", `${J}/${p.number}/cost`)).status, 403);
    assert.equal((await as("sample.planner")("GET", `${J}/${p.number}/expenses`)).status, 403, "the expenses list follows the cost right");
    assert.equal((await as("sample.planner")("GET", `${J}/${p.number}`)).status, 200, "the project itself stays open to them");
  });

  test("an approval that fails opens no project", async () => {
    const q = (await as("sample.sales")("POST", "/api/v1/sales/quotes", { customer: "Half-done Water", lines: [L300()] })).body;
    // the maker approves here: self-approval on (off by default)
    await run(db, "INSERT INTO config_values (key, scope, scope_id, value, updated_at) VALUES ('sales.self_approval', 'tenant', ?, 'true', now()) ON CONFLICT (key, scope, scope_id) DO UPDATE SET value = 'true'", [tenant]);
    // a line with no promised date stops the approval after the project would have been opened
    await run(db, "UPDATE sales_quote_lines SET promise_date = NULL WHERE quote_id = (SELECT id FROM sales_quotes WHERE number = ?)", [q.number]);
    const refused = await as("sample.sales")("POST", `/api/v1/sales/quotes/${q.number}/approve`, { create_project: true });
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(Number(queryOne(db, "SELECT count(*) AS n FROM projects WHERE customer = ?", ["Half-done Water"]).n), 0, "no project was left behind");
    assert.equal(queryOne(db, "SELECT project_id FROM sales_quotes WHERE number = ?", [q.number]).project_id, null);
  });
});
