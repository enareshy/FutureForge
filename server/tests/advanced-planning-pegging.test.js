process.env.FILE_STORAGE_PROVIDER = "memory";

// Pegging both ways (from a demand line down to its orders at every level, and from an order up to its roots and down to its components), and the planning runs' KPIs.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { run } from "../db.js";
import { startAccessHarness } from "./access-harness.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = { "iam.advanced-planning.overview": ["read"], "iam.advanced-planning.demand": ALL, "iam.advanced-planning.parameters": ALL, "iam.advanced-planning.runs": ALL, "iam.mes-core.overview": ["read"], "iam.pdm.items": ["read"] };
const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

describe("Advanced Planning: pegging and run KPIs", () => {
  let h; let demand; let planned;
  const base = "/api/v1/advanced-planning";
  const api = (who, method, path, body) => h.api(who, method, `${base}${path}`, body);
  const route = (code, components) => {
    const bom = Number(run(h.db, "INSERT INTO bom_headers (tenant_id, organization_id, bom_number, name, bom_type, status) VALUES (?, ?, ?, ?, 'MBOM', 'RELEASED')", [h.tenant, h.DESIGN, `MB-${code}`, code]).lastInsertId);
    const rev = Number(run(h.db, "INSERT INTO bom_revisions (tenant_id, organization_id, bom_id, revision_number, status) VALUES (?, ?, ?, 'A', 'RELEASED')", [h.tenant, h.DESIGN, bom]).lastInsertId);
    components.forEach(([child, quantity], i) => run(h.db, "INSERT INTO bom_lines (tenant_id, bom_revision_id, child_object_id, quantity, sequence, line_status) VALUES (?, ?, ?, ?, ?, 'ACTIVE')", [h.tenant, rev, child, quantity, i]));
    run(h.db, "INSERT INTO mes_process_plans (tenant_id, organization_id, code, revision, name, status, mbom_revision_id) VALUES (?, ?, ?, 1, 'Route', 'RELEASED', ?)", [h.tenant, h.DESIGN, code, rev]);
  };
  before(async () => {
    h = await startAccessHarness({ prefix: "appeg", grants: GRANTS });
    for (const m of ["mes_core", "advanced_planning"]) assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/${m}`, { enabled: true, source: "contract" })).status, 200);
    for (const x of ["PG-TOP", "PG-SUB", "PG-PART"]) run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, ?, ?, 'PART', 'RELEASED')", [h.tenant, h.DESIGN, x, `Name ${x}`]);
    route("PP-PGTOP", [["PG-SUB", 2]]);
    route("PP-PGSUB", [["PG-PART", 3]]);
    for (const [item, body] of [["PG-TOP", { supply: "MAKE", make_plan_code: "PP-PGTOP" }], ["PG-SUB", { supply: "MAKE", make_plan_code: "PP-PGSUB" }], ["PG-PART", { supply: "BUY" }]]) assert.equal((await api("designer", "PUT", `/item-params/${item}`, body)).status, 200);
    demand = (await api("designer", "POST", "/demand", { item: "PG-TOP", quantity: 10, due_date: day(60) })).body;
    planned = (await api("designer", "POST", "/plan-runs", { name: "First" })).body;
  });
  after(() => h?.close());
  const orderOf = (item) => planned.orders.find((o) => o.item === item);

  test("from a demand line: every order that serves it, at every level, in level order; a cancelled order is left out", async () => {
    const r = await api("designer", "GET", `/demand/${demand.number}/pegging`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual([r.body.demand.number, r.body.demand.item], [demand.number, "PG-TOP"]);
    assert.deepEqual(r.body.orders.map((o) => [o.item, o.level, o.quantity]), [["PG-TOP", 0, 10], ["PG-SUB", 1, 20], ["PG-PART", 2, 60]]);
    assert.equal((await api("designer", "POST", `/planned-orders/${orderOf("PG-PART").number}/cancel`)).status, 200);
    assert.deepEqual((await api("designer", "GET", `/demand/${demand.number}/pegging`)).body.orders.map((o) => o.item), ["PG-TOP", "PG-SUB"]);
  });

  test("from an order: its root demand, its parents and its components", async () => {
    const sub = (await api("designer", "GET", `/planned-orders/${orderOf("PG-SUB").number}/pegging`)).body;
    assert.deepEqual(sub.roots.map((p) => [p.number, p.quantity, p.kind]), [[demand.number, 20, "DEMAND"]]);
    assert.deepEqual(sub.parents.map((p) => [p.number, p.item, p.level]), [[orderOf("PG-TOP").number, "PG-TOP", 0]]);
    assert.deepEqual(sub.children.map((c) => [c.item, c.level]), [], "the part order was cancelled in the previous test");
    const top = (await api("designer", "GET", `/planned-orders/${orderOf("PG-TOP").number}/pegging`)).body;
    assert.deepEqual([top.parents.length, top.children.map((c) => c.item)], [0, ["PG-SUB"]]);
  });

  test("another department sees none of it, and the routes need the right to read", async () => {
    assert.equal((await api("mfg", "GET", `/demand/${demand.number}/pegging`)).status, 404);
    assert.equal((await api("mfg", "GET", `/planned-orders/${orderOf("PG-SUB").number}/pegging`)).status, 404);
    assert.equal((await api("nobody", "GET", `/demand/${demand.number}/pegging`)).status, 403);
    assert.equal((await api("nobody", "GET", `/planned-orders/${orderOf("PG-SUB").number}/pegging`)).status, 403);
    assert.equal((await api("designer", "GET", "/demand/DM-999999/pegging")).status, 404);
  });

  test("planning runs are listed apart from coverage runs, carry their KPIs, and can be compared", async () => {
    const second = (await api("designer", "POST", "/plan-runs", { name: "Second" })).body;
    const runs = (await api("designer", "GET", "/runs?kind=MRP")).body.items;
    assert.deepEqual(runs.map((r) => r.name).sort(), ["First", "Second"]);
    const cmp = await api("designer", "GET", `/runs/compare?ids=${planned.run.id},${second.run.id}`);
    assert.equal(cmp.status, 200, JSON.stringify(cmp.body));
    assert.deepEqual(cmp.body.runs.map((r) => Object.keys(r.kpis).sort()), [["buy", "late_starts", "levels", "make", "orders", "unplanned", "warnings"], ["buy", "late_starts", "levels", "make", "orders", "unplanned", "warnings"]]);
    assert.equal(cmp.body.runs[0].kpis.levels, 3);
    assert.ok((await api("designer", "GET", "/runs")).body.items.every((r) => r.kind === "COVERAGE"));
  });
});
