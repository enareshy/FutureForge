process.env.FILE_STORAGE_PROVIDER = "memory";

// Planning runs and planned orders over HTTP: the whole flow, the permissions behind each route, and the department rules.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { queryAll, run } from "../db.js";
import * as roles from "../services/roles.js";
import { startAccessHarness } from "./access-harness.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = { "iam.advanced-planning.overview": ["read"], "iam.advanced-planning.demand": ALL, "iam.advanced-planning.parameters": ALL, "iam.advanced-planning.runs": [...ALL, "execute"], "iam.advanced-planning.release": ["execute"], "iam.mes-core.overview": ["read"], "iam.mes-core.work-orders": [...ALL, "execute"], "iam.mes-core.plans": ["read"], "iam.pdm.items": ["read"] };
const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

describe("Advanced Planning: planned orders API", () => {
  let h;
  const base = "/api/v1/advanced-planning";
  const api = (who, method, path, body) => h.api(who, method, `${base}${path}`, body);
  before(async () => {
    h = await startAccessHarness({ prefix: "applan", grants: GRANTS });
    for (const m of ["mes_core", "advanced_planning"]) assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/${m}`, { enabled: true, source: "contract" })).status, 200);
    for (const n of ["PA-MAKE", "PA-BUY"]) run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, ?, ?, 'PART', 'RELEASED')", [h.tenant, h.DESIGN, n, `Name ${n}`]);
    const plan = Number(run(h.db, "INSERT INTO mes_process_plans (tenant_id, organization_id, code, revision, name, status) VALUES (?, ?, 'PP-PA', 1, 'Route', 'RELEASED')", [h.tenant, h.DESIGN]).lastInsertId);
    run(h.db, "INSERT INTO mes_operations (tenant_id, plan_id, sequence, code, name, setup_minutes, run_minutes_per_unit) VALUES (?, ?, 10, 'OP10', 'Cut', 10, 1)", [h.tenant, plan]);
    assert.equal((await api("designer", "PUT", "/item-params/PA-MAKE", { supply: "MAKE", make_plan_code: "PP-PA", lead_time_days: 2 })).status, 200);
    assert.equal((await api("designer", "PUT", "/item-params/PA-BUY", { supply: "BUY" })).status, 200);
  });
  after(() => h?.close());

  test("plan, review, firm, split, merge and release, over HTTP", async () => {
    for (const [item, q, due] of [["PA-MAKE", 40, day(30)], ["PA-BUY", 10, day(30)]]) assert.equal((await api("designer", "POST", "/demand", { item, quantity: q, due_date: due, customer: "Acme" })).status, 201);
    const made = await api("designer", "POST", "/plan-runs", { name: "Monday" });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.deepEqual([made.body.run.kind, made.body.orders.length], ["MRP", 2]);
    const list = await api("designer", "GET", "/planned-orders?status=PROPOSED");
    assert.equal(list.body.total, 2);
    const mk = made.body.orders.find((o) => o.item === "PA-MAKE");
    assert.equal((await api("designer", "GET", `/planned-orders/${mk.number}`)).body.pegging[0].quantity, 40);
    assert.equal((await api("designer", "PATCH", `/planned-orders/${mk.number}`, { status: "FIRM", quantity: 40 })).body.status, "FIRM");
    const split = await api("designer", "POST", `/planned-orders/${mk.number}/split`, { quantity: 15 });
    assert.equal(split.status, 200, JSON.stringify(split.body));
    assert.deepEqual([split.body.original.quantity, split.body.created.quantity], [25, 15]);
    const merged = await api("designer", "POST", "/planned-orders/merge", { refs: [mk.number, split.body.created.number] });
    assert.deepEqual([merged.status, merged.body.quantity], [200, 40]);
    const rel = await api("designer", "POST", `/planned-orders/${mk.number}/release`);
    assert.equal(rel.status, 200, JSON.stringify(rel.body));
    assert.deepEqual([rel.body.created.kind, rel.body.order.status], ["WORK_ORDER", "RELEASED"]);
    assert.equal((await api("designer", "POST", `/planned-orders/${mk.number}/release`)).status, 409);
    assert.equal((await api("designer", "POST", `/planned-orders/${mk.number}/cancel`)).status, 409);
    const buy = made.body.orders.find((o) => o.item === "PA-BUY");
    assert.equal((await api("designer", "PATCH", `/planned-orders/${buy.number}`, { quantity: 0 })).status, 422);
    assert.equal((await api("designer", "POST", `/planned-orders/${buy.number}/cancel`)).body.status, "CANCELLED");
  });

  test("a plan run is not listed among the saved coverage runs", async () => {
    const runs = await api("designer", "GET", "/runs");
    assert.ok(runs.body.items.every((r) => r.kind === "COVERAGE"));
  });

  test("planning needs the runs permission, release needs its own, and a reader can only look", async () => {
    const routes = [["POST", "/plan-runs", {}], ["GET", "/planned-orders"], ["GET", "/planned-orders/PL-000001"], ["PATCH", "/planned-orders/PL-000001", { notes: "x" }], ["POST", "/planned-orders/PL-000001/cancel"], ["POST", "/planned-orders/merge", { refs: [] }], ["POST", "/planned-orders/PL-000001/split", { quantity: 1 }], ["POST", "/planned-orders/PL-000001/release"]];
    for (const [m, p, b] of routes) assert.equal((await api("nobody", m, p, b)).status, 403, `${m} ${p}`);
    const grant = (role, codes, actions) => { for (const row of queryAll(h.db, `SELECT p.id FROM permissions p JOIN resources r ON r.id = p.resource_id WHERE r.code IN (${codes.map((c) => `'${c}'`).join(",")}) AND p.action IN (${actions.map((a) => `'${a}'`).join(",")})`)) run(h.db, "INSERT INTO role_permissions (role_id, permission_id, effect, organization_id) VALUES (?, ?, 'allow', 0)", [role.id, row.id]); };
    const planner = roles.createRole(h.db, { code: "applan.planner", name: "Planner without release", description: "" }, null, null);
    grant(planner, ["iam.advanced-planning.overview", "iam.advanced-planning.demand", "iam.advanced-planning.parameters", "iam.advanced-planning.runs", "iam.mes-core.overview", "iam.pdm.items"], ["read", "create", "update"]);
    roles.assignUserRole(h.db, h.people.nobody.id, planner.id, 0, null, null);
    assert.equal((await api("nobody", "POST", "/plan-runs", { name: "Mine" })).status, 201);
    const open = (await api("nobody", "GET", "/planned-orders?status=PROPOSED")).body.items[0];
    assert.ok(open, "the planner sees the orders");
    assert.equal((await api("nobody", "POST", `/planned-orders/${open.number}/release`)).status, 403, "release is its own permission");
  });

  test("department rules: another department's planner neither sees nor changes the orders", async () => {
    const mine = (await api("designer", "GET", "/planned-orders?status=PROPOSED")).body.items[0] || (await api("designer", "POST", "/plan-runs", { name: "Again" })).body.orders[0];
    assert.ok(mine, "an order exists");
    const designer = new Set((await api("designer", "GET", "/planned-orders")).body.items.map((o) => o.number));
    const theirs = (await api("mfg", "GET", "/planned-orders")).body.items.map((o) => o.number);
    assert.deepEqual(theirs.filter((n) => designer.has(n)), [], "none of the design department's orders");
    assert.equal((await api("mfg", "GET", `/planned-orders/${mine.number}`)).status, 404);
    assert.equal((await api("mfg", "PATCH", `/planned-orders/${mine.number}`, { notes: "x" })).status, 404);
    assert.equal((await api("mfg", "POST", `/planned-orders/${mine.number}/release`)).status, 404);
  });
});
