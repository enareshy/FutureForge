process.env.FILE_STORAGE_PROVIDER = "memory";

// Advanced Planning over HTTP: every route, the permissions behind it, and the department rules.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { queryAll, run } from "../db.js";
import * as roles from "../services/roles.js";
import { startAccessHarness } from "./access-harness.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = { "iam.advanced-planning.overview": ["read"], "iam.advanced-planning.demand": ALL, "iam.advanced-planning.parameters": ALL, "iam.advanced-planning.runs": [...ALL, "execute"], "iam.advanced-planning.settings": ALL, "iam.mes-core.overview": ["read"], "iam.mes-core.factory": ALL, "iam.pdm.items": ["read"] };
const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

describe("Advanced Planning: API", () => {
  let h;
  const base = "/api/v1/advanced-planning";
  const api = (who, method, path, body) => h.api(who, method, `${base}${path}`, body);
  before(async () => {
    h = await startAccessHarness({ prefix: "apapi", grants: GRANTS });
    for (const m of ["mes_core", "advanced_planning"]) assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/${m}`, { enabled: true, source: "contract" })).status, 200);
    for (const n of ["AA-GEAR", "AA-BOLT"]) run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, ?, ?, 'PART', 'RELEASED')", [h.tenant, h.DESIGN, n, `Name ${n}`]);
    run(h.db, "INSERT INTO mes_process_plans (tenant_id, organization_id, code, revision, name, status) VALUES (?, ?, 'PP-AA', 1, 'Route', 'RELEASED')", [h.tenant, h.DESIGN]);
  });
  after(() => h?.close());

  test("demand: create, read, list, update and cancel over HTTP", async () => {
    const made = await api("designer", "POST", "/demand", { item: "AA-GEAR", quantity: 12, due_date: day(20), customer: "Acme", priority: 2 });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal(made.body.number, "DM-000001");
    assert.equal((await api("designer", "GET", `/demand/${made.body.number}`)).body.customer, "Acme");
    assert.equal((await api("designer", "GET", "/demand?customer=acme")).body.total, 1);
    assert.equal((await api("designer", "PATCH", `/demand/${made.body.number}`, { quantity: 15 })).body.quantity, 15);
    assert.equal((await api("designer", "POST", "/demand", { item: "NOPE", quantity: 1, due_date: day(1) })).status, 422);
    assert.equal((await api("designer", "GET", "/demand/DM-999999")).status, 404);
    assert.equal((await api("designer", "POST", `/demand/${made.body.number}/cancel`)).body.status, "CANCELLED");
    assert.equal((await api("designer", "PATCH", `/demand/${made.body.number}`, { quantity: 1 })).status, 409);
  });

  test("import: a dry run saves nothing, the real run saves, and the same call can be made as the API", async () => {
    const text = `item,qty,due_date,order,line\nAA-GEAR,5,${day(10)},SO-1,1\nAA-BOLT,9,${day(11)},SO-1,2\nNOPE,1,${day(12)},SO-1,3`;
    const dry = await api("designer", "POST", "/demand/import", { format: "csv", text, dry_run: true });
    assert.equal(dry.status, 200, JSON.stringify(dry.body));
    assert.deepEqual([dry.body.dry_run, dry.body.created, dry.body.failed], [true, 2, 1]);
    assert.equal((await api("designer", "GET", "/demand?q=SO-1")).body.total, 0);
    const real = await api("designer", "POST", "/demand/import", { format: "csv", text });
    assert.deepEqual([real.body.created, real.body.failed], [2, 1]);
    const again = await api("designer", "POST", "/demand/import", { format: "json", source: "API", rows: [{ item: "AA-GEAR", quantity: 5, due_date: day(10), external_ref: "SO-1", line_ref: "1" }, { item: "AA-GEAR", quantity: 7, due_date: day(30), external_ref: "SO-2", line_ref: "1" }] });
    assert.deepEqual([again.body.unchanged, again.body.created], [1, 1]);
    assert.equal((await api("designer", "GET", "/demand?q=SO-2")).body.items[0].source, "API");
    assert.equal((await api("designer", "POST", "/demand/import", { format: "csv", text: "" })).status, 422);
    assert.equal((await api("designer", "POST", "/demand/import", { format: "json", source: "OTHER", rows: [{}] })).status, 422);
  });

  test("item parameters: save, read, list and the missing list", async () => {
    assert.equal((await api("designer", "GET", "/item-params/AA-GEAR")).body.configured, false);
    const saved = await api("designer", "PUT", "/item-params/AA-GEAR", { supply: "MAKE", make_plan_code: "PP-AA", lead_time_days: 4 });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.deepEqual([saved.body.supply, saved.body.make_plan_code], ["MAKE", "PP-AA"]);
    assert.equal((await api("designer", "PUT", "/item-params/AA-GEAR", { supply: "MAKE", make_plan_code: "NO" })).status, 422);
    assert.deepEqual((await api("designer", "GET", "/item-params?supply=MAKE")).body.items.map((r) => r.item), ["AA-GEAR"]);
    assert.deepEqual((await api("designer", "GET", "/item-params?missing=true")).body.items.map((r) => r.item), ["AA-BOLT"]);
  });

  test("coverage and capacity answer in the documented shape", async () => {
    const c = await api("designer", "GET", "/coverage");
    assert.equal(c.status, 200, JSON.stringify(c.body));
    assert.deepEqual(Object.keys(c.body).sort(), ["as_of", "kpis", "lines", "purchasing_available"]);
    assert.ok(c.body.lines.length >= 2);
    for (const k of ["number", "item", "quantity", "due_date", "covered", "covered_quantity", "shortfall", "available_by", "status", "reasons", "customer"]) assert.ok(k in c.body.lines[0], k);
    assert.equal((await api("designer", "GET", "/coverage?item=AA-BOLT")).body.lines.every((l) => l.item === "AA-BOLT"), true);
    const cap = await api("designer", "GET", `/capacity?from=${day(0)}&to=${day(14)}&bucket=week`);
    assert.equal(cap.status, 200, JSON.stringify(cap.body));
    assert.deepEqual(Object.keys(cap.body).sort(), ["bucket", "buckets", "centres", "from", "to"]);
    assert.equal((await api("designer", "GET", "/capacity?bucket=month")).status, 422);
  });

  test("settings can be read and changed with validation", async () => {
    assert.equal((await api("designer", "GET", "/settings")).body.bucket, "week");
    assert.equal((await api("designer", "PUT", "/settings", { bucket: "day", horizon_days: 45 })).body.horizon_days, 45);
    assert.equal((await api("designer", "PUT", "/settings", { bucket: "month" })).status, 422);
    await api("designer", "PUT", "/settings", { bucket: "week", horizon_days: 90 });
  });

  test("saved runs: create, list, get, compare two, discard", async () => {
    const a = await api("designer", "POST", "/runs", { name: "All demand" });
    assert.equal(a.status, 201, JSON.stringify(a.body));
    assert.deepEqual([a.body.kind, a.body.status], ["COVERAGE", "SAVED"]);
    const b = await api("designer", "POST", "/runs", { name: "Bolts", scope: { item: "AA-BOLT" } });
    assert.equal((await api("designer", "GET", "/runs")).body.items.length, 2);
    assert.equal((await api("designer", "GET", `/runs/${a.body.id}`)).body.results.lines.length >= 2, true);
    const cmp = await api("designer", "GET", `/runs/compare?ids=${a.body.id},${b.body.id}`);
    assert.deepEqual(cmp.body.runs.map((r) => r.name), ["All demand", "Bolts"]);
    assert.equal((await api("designer", "GET", `/runs/compare?ids=${a.body.id}`)).status, 422);
    assert.equal((await api("designer", "POST", `/runs/${b.body.id}/discard`)).body.status, "DISCARDED");
    assert.equal((await api("designer", "POST", `/runs/${b.body.id}/discard`)).status, 409);
    assert.equal((await api("designer", "GET", "/runs/999999")).status, 404);
    assert.equal((await api("designer", "POST", "/runs", { scope: { nodeId: 5 } })).status, 422, "only the known scope filters");
  });

  test("a user without a grant is refused everywhere; a read-only user can look but not change anything", async () => {
    const routes = [["GET", "/demand"], ["POST", "/demand", { item: "AA-GEAR", quantity: 1, due_date: day(1) }], ["POST", "/demand/import", { format: "csv", text: "x" }], ["GET", "/item-params"], ["PUT", "/item-params/AA-GEAR", { supply: "STOCK" }], ["GET", "/coverage"], ["GET", "/capacity"], ["GET", "/settings"], ["PUT", "/settings", {}], ["GET", "/runs"], ["POST", "/runs", {}]];
    for (const [m, p, b] of routes) assert.equal((await api("nobody", m, p, b)).status, 403, `${m} ${p}`);
    const reader = roles.createRole(h.db, { code: "apapi.reader", name: "Planning reader", description: "" }, null, null);
    for (const row of queryAll(h.db, "SELECT p.id FROM permissions p JOIN resources r ON r.id = p.resource_id WHERE r.code IN ('iam.advanced-planning.overview', 'iam.advanced-planning.demand', 'iam.advanced-planning.parameters', 'iam.advanced-planning.runs', 'iam.advanced-planning.settings', 'iam.mes-core.overview', 'iam.pdm.items') AND p.action = 'read'")) run(h.db, "INSERT INTO role_permissions (role_id, permission_id, effect, organization_id) VALUES (?, ?, 'allow', 0)", [reader.id, row.id]);
    roles.assignUserRole(h.db, h.people.nobody.id, reader.id, 0, null, null);
    for (const p of ["/demand", "/item-params", "/coverage", "/capacity", "/settings", "/runs"]) assert.equal((await api("nobody", "GET", p)).status, 200, p);
    for (const [m, p, b] of [["POST", "/demand", { item: "AA-GEAR", quantity: 1, due_date: day(1) }], ["POST", "/demand/import", { format: "csv", text: "x" }], ["PUT", "/item-params/AA-GEAR", { supply: "STOCK" }], ["PUT", "/settings", { bucket: "day" }], ["POST", "/runs", {}], ["POST", "/demand/DM-000002/cancel"]]) assert.equal((await api("nobody", m, p, b)).status, 403, `${m} ${p}`);
  });

  test("department rules: another department's planner sees none of the demand, and its coverage is empty", async () => {
    assert.equal((await api("mfg", "GET", "/demand")).body.total, 0);
    assert.equal((await api("mfg", "GET", "/demand/DM-000002")).status, 404);
    assert.equal((await api("mfg", "GET", "/coverage")).body.lines.length, 0);
    assert.equal((await api("mfg", "PATCH", "/demand/DM-000002", { quantity: 1 })).status, 404);
  });

  test("a saved run shows another department only the lines it may see", async () => {
    const made = await api("designer", "POST", "/runs", { name: "Everything" });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.ok((await api("designer", "GET", `/runs/${made.body.id}`)).body.results.lines.length > 0);
    const theirs = await api("mfg", "GET", `/runs/${made.body.id}`);
    assert.equal(theirs.status, 200);
    assert.deepEqual([theirs.body.results.lines.length, theirs.body.results.kpis.lines], [0, 0]);
  });

  test("a JSON file can be sent as text", async () => {
    const text = JSON.stringify([{ item: "AA-GEAR", quantity: 3, due_date: day(30), external_ref: "SO-J", line_ref: "1" }]);
    const r = await api("designer", "POST", "/demand/import", { format: "json", text });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.created, 1);
    assert.equal((await api("designer", "POST", "/demand/import", { format: "json", text: "{not json" })).status, 422);
  });
});
