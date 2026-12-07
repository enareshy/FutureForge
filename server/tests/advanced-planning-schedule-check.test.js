process.env.FILE_STORAGE_PROVIDER = "memory";

// The finite placement check: would a planned make order fit on the machines, given what is already booked? Read-only: nothing is written to MES.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { queryOne, run } from "../db.js";
import { startAccessHarness } from "./access-harness.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = { "iam.advanced-planning.overview": ["read"], "iam.advanced-planning.demand": ALL, "iam.advanced-planning.parameters": ALL, "iam.advanced-planning.runs": ALL, "iam.mes-core.overview": ["read"], "iam.mes-core.factory": ALL, "iam.mes-core.resources": ALL, "iam.mes-core.plans": ["read"], "iam.pdm.items": ["read"] };
const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

describe("Advanced Planning: finite placement check", () => {
  let h; let machine;
  const base = "/api/v1/advanced-planning";
  const mes = "/api/v1/mes-core";
  const api = (who, method, path, body) => h.api(who, method, `${base}${path}`, body);
  const planOne = async (item, quantity, due) => {
    assert.equal((await api("designer", "POST", "/demand", { item, quantity, due_date: due })).status, 201);
    const r = await api("designer", "POST", "/plan-runs", { name: `Plan ${item}` });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.orders.find((o) => o.item === item);
  };
  const count = (table) => Number(queryOne(h.db, `SELECT COUNT(*) AS c FROM ${table} WHERE tenant_id = ?`, [h.tenant]).c);
  before(async () => {
    h = await startAccessHarness({ prefix: "apsc", grants: GRANTS });
    for (const m of ["mes_core", "advanced_planning"]) assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/${m}`, { enabled: true, source: "contract" })).status, 200);
    const site = (await h.api("englead", "POST", `${mes}/factory/nodes`, { node_type: "SITE", code: "SC-SITE", name: "Site" })).body;
    const area = (await h.api("englead", "POST", `${mes}/factory/nodes`, { node_type: "AREA", code: "SC-HALL", name: "Hall", parent_id: site.id, organization_id: h.DESIGN })).body;
    const cell = (await h.api("designer", "POST", `${mes}/factory/nodes`, { node_type: "CELL", code: "SC-C1", name: "Cell", parent_id: area.id })).body;
    const empty = (await h.api("designer", "POST", `${mes}/factory/nodes`, { node_type: "CELL", code: "SC-C2", name: "Cell without machines", parent_id: area.id })).body;
    for (const n of [cell, empty]) assert.equal((await h.api("designer", "POST", `${mes}/factory/nodes/${n.id}/shifts`, { code: "DAY", name: "Day", weekdays: "1,2,3,4,5", start_time: "08:00", end_time: "16:00" })).status, 201);
    machine = (await h.api("designer", "POST", `${mes}/resources`, { code: "SC-M1", name: "M1", resource_type: "MACHINE", node_id: cell.id })).body;
    for (const n of ["SC-A", "SC-NOM", "SC-B"]) run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, ?, ?, 'PART', 'RELEASED')", [h.tenant, h.DESIGN, n, `Name ${n}`]);
    for (const [code, node] of [["PP-SC", cell.id], ["PP-SC-NOM", empty.id]]) {
      const plan = Number(run(h.db, "INSERT INTO mes_process_plans (tenant_id, organization_id, code, revision, name, status) VALUES (?, ?, ?, 1, 'Route', 'RELEASED')", [h.tenant, h.DESIGN, code]).lastInsertId);
      run(h.db, "INSERT INTO mes_operations (tenant_id, plan_id, sequence, code, name, node_id, setup_minutes, run_minutes_per_unit) VALUES (?, ?, 10, 'OP10', 'Cut', ?, 30, 10)", [h.tenant, plan, node]);
    }
    for (const [item, body] of [["SC-A", { supply: "MAKE", make_plan_code: "PP-SC" }], ["SC-NOM", { supply: "MAKE", make_plan_code: "PP-SC-NOM" }], ["SC-B", { supply: "BUY" }]]) assert.equal((await api("designer", "PUT", `/item-params/${item}`, body)).status, 200);
  });
  after(() => h?.close());

  test("an order that fits reports where it would run, with its machine, and writes nothing", async () => {
    const o = await planOne("SC-A", 12, day(40));
    const bookings = count("mes_resource_bookings"); const wos = count("mes_work_orders");
    const r = await api("designer", "POST", `/planned-orders/${o.number}/schedule-check`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual([r.body.fits, r.body.late_by_days], [true, 0]);
    assert.ok(r.body.finish <= `${day(40)}T23:59:59.000Z`, r.body.finish);
    assert.deepEqual(r.body.operations.map((x) => [x.code, x.resources]), [["OP10", ["SC-M1"]]]);
    assert.deepEqual([count("mes_resource_bookings"), count("mes_work_orders")], [bookings, wos], "nothing was booked or created");
  });

  test("an order whose machine is down until after its due date reports how late it would be", async () => {
    assert.equal((await h.api("designer", "POST", `${mes}/resources/${machine.id}/bookings`, { kind: "MAINTENANCE", start: `${day(-1)}T00:00:00Z`, end: `${day(60)}T00:00:00Z` })).status, 201);
    const o = await planOne("SC-A", 12, day(20));
    const r = (await api("designer", "POST", `/planned-orders/${o.number}/schedule-check`)).body;
    assert.equal(r.fits, false);
    assert.ok(r.late_by_days >= 30, `late by ${r.late_by_days} days`);
  });

  test("an order whose work centre has no machine says so", async () => {
    const o = await planOne("SC-NOM", 5, day(30));
    const r = (await api("designer", "POST", `/planned-orders/${o.number}/schedule-check`)).body;
    assert.equal(r.fits, false);
    assert.ok(r.notes.length > 0, "a reason is given");
  });

  test("only an open make order can be checked; another department sees nothing", async () => {
    const buy = await planOne("SC-B", 3, day(30));
    assert.equal((await api("designer", "POST", `/planned-orders/${buy.number}/schedule-check`)).status, 409);
    const make = (await api("designer", "GET", "/planned-orders?kind=MAKE&status=PROPOSED")).body.items[0];
    assert.equal((await api("mfg", "POST", `/planned-orders/${make.number}/schedule-check`)).status, 404);
    assert.equal((await api("nobody", "POST", `/planned-orders/${make.number}/schedule-check`)).status, 403);
    assert.equal((await api("designer", "POST", `/planned-orders/${make.number}/cancel`)).status, 200);
    assert.equal((await api("designer", "POST", `/planned-orders/${make.number}/schedule-check`)).status, 409);
  });
});
