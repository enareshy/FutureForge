// A small make-to-order shop (the sample company has these settings on): a released work order is scheduled at once and its machines booked; an operator
// may take an operation nobody is booked for; a part whose tracking was never set is tracked by lot once a plan that makes it is released; planning treats a
// part a released plan makes as made; and goods go out only with the customer's dispatch form complete. Each is a company setting, off for a new customer.
// Uses the sample company. REQUIRES the dedicated PostgreSQL test instance.
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { migrate, openTestDatabase, queryOne } from "../db.js";
import { seedDatabase } from "../seed.js";
import { createApp } from "../app.js";
import { seedSampleCompany } from "../../scripts/sample/seed-sample-company.ts";

const PASSWORD = "Sample!Pass42";
const ADMIN = { adminUser: "admin", adminPassword: "HelixAdmin!42" };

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

describe("small-shop settings", { timeout: 900000 }, () => {
  let db, server, port, tenant;
  const tokens = {};
  const as = (user) => async (method, path, body) => request(port, method, path, { token: tokens[user] ??= (await request(port, "POST", "/api/auth/login", { body: { username: user, password: PASSWORD } })).body.token, body });
  const MES = "/api/v1/mes-core";

  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    tenant = (await seedSampleCompany(db, { password: PASSWORD, ...ADMIN, log: (l) => process.env.SEED_LOG && console.log(`[seed] ${l}`) })).tenant_id;
    if (process.env.SEED_LOG) console.log("[seed] returned");
    server = http.createServer(createApp(db));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    port = server.address().port;
  });
  after(async () => { server?.close(); await db.close(); });

  test("a released work order is scheduled at once on the machines of its work centres; release with schedule: false leaves it to the planner", async () => {
    const sup = as("sample.supervisor");
    const made = await sup("POST", `${MES}/work-orders`, { plan: "MP-SHF-100", quantity: 2, due_date: "2999-01-01" });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const rel = await sup("POST", `${MES}/work-orders/${made.body.number}/release`, {});
    assert.equal(rel.status, 200, JSON.stringify(rel.body));
    assert.equal(rel.body.scheduled.not_scheduled.length, 0, JSON.stringify(rel.body.scheduled));
    const ops = (await sup("GET", `${MES}/work-orders/${made.body.number}`)).body.operations;
    assert.equal(rel.body.scheduled.operations.length, ops.length);
    assert.ok(ops.every((o) => o.planned_start), "every operation has a start");
    for (let i = 1; i < ops.length; i += 1) assert.ok(Date.parse(ops[i].planned_start) >= Date.parse(ops[i - 1].planned_end), "one after the other");
    const booked = Number(queryOne(db, "SELECT count(*) AS n FROM mes_resource_bookings b JOIN mes_resources r ON r.id = b.resource_id JOIN mes_work_order_operations o ON o.id = b.work_order_operation_id WHERE o.work_order_id = ? AND r.resource_type = 'MACHINE'", [made.body.id]).n);
    assert.equal(booked, ops.length, "a machine is booked for each operation");

    const other = await sup("POST", `${MES}/work-orders`, { plan: "MP-SHF-100", quantity: 1, due_date: "2999-01-01" });
    const quiet = await sup("POST", `${MES}/work-orders/${other.body.number}/release`, { schedule: false });
    assert.equal(quiet.status, 200);
    assert.equal(quiet.body.scheduled, undefined);
    assert.ok((await sup("GET", `${MES}/work-orders/${other.body.number}`)).body.operations.every((o) => !o.planned_start));
  });

  test("an operator may take an operation nobody is booked for, but not one booked for someone else", async () => {
    const sup = as("sample.supervisor"), op = as("sample.operator");
    // the operator is on the roster (an operator resource for the person), as the living-factory loader puts the sample's people
    const userId = queryOne(db, "SELECT id FROM users WHERE username = 'sample.operator'").id;
    const saw = (await as("sample.admin")("GET", "/api/mes-core/factory/nodes/SAW")).body.id;
    const roster = await as("sample.admin")("POST", "/api/mes-core/resources", { code: "OPR-TEST-1", name: "Test operator", resource_type: "OPERATOR", user_id: userId, node_id: saw });
    assert.equal(roster.status, 201, JSON.stringify(roster.body));
    const made = await sup("POST", `${MES}/work-orders`, { plan: "MP-SHF-100", quantity: 1, due_date: "2999-01-01" });
    await sup("POST", `${MES}/work-orders/${made.body.number}/release`, {});
    const first = (await sup("GET", `${MES}/work-orders/${made.body.number}`)).body.operations[0];
    const tried = await op("POST", `${MES}/work-orders/${made.body.number}/operations/${first.id}/executions`, {});
    const blockers = tried.body?.details?.blockers ?? [];
    assert.ok(tried.status === 201 || !blockers.includes("you are not assigned to this operation"), JSON.stringify(tried.body));
    // booked for another operator: still refused for this one
    const otherUser = queryOne(db, "SELECT id FROM users WHERE username = 'sample.supervisor'").id;
    const anna = (await as("sample.admin")("POST", "/api/mes-core/resources", { code: "OPR-TEST-2", name: "Another operator", resource_type: "OPERATOR", user_id: otherUser, node_id: saw })).body;
    {
      const second = await sup("POST", `${MES}/work-orders`, { plan: "MP-SHF-100", quantity: 1, due_date: "2999-01-01" });
      await sup("POST", `${MES}/work-orders/${second.body.number}/release`, { schedule: false });
      const o = (await sup("GET", `${MES}/work-orders/${second.body.number}`)).body.operations[0];
      const machine = queryOne(db, "SELECT id FROM mes_resources WHERE tenant_id = ? AND node_id = ? AND resource_type = 'MACHINE' LIMIT 1", [tenant, o.node_id]);
      // a time the machine is free: the first work order is booked on it from now, and over a weekend that runs into the next week
      const busy = queryOne(db, "SELECT MAX(end_at) AS e FROM mes_resource_bookings WHERE tenant_id = ? AND resource_id = ?", [tenant, Number(machine.id)])?.e;
      const freeFrom = busy ? new Date(String(busy).replace(" ", "T").replace(/(\d)$/, "$1Z")).getTime() + 3600000 : 0;
      const start = new Date(Math.max(Date.now() + 86400000, freeFrom)).toISOString();
      const placed = await as("sample.admin")("POST", `${MES}/work-orders/${second.body.number}/operations/${o.id}/schedule`, { start, resource_ids: [Number(machine.id), Number(anna.id)], allow_overlap: true });
      assert.equal(placed.status, 200, JSON.stringify(placed.body));
      const refused = await op("POST", `${MES}/work-orders/${second.body.number}/operations/${o.id}/executions`, {});
      assert.equal(refused.status, 409);
      assert.ok(refused.body.details.blockers.includes("you are not assigned to this operation"));
    }
  });

  test("a new part made on a released plan is tracked by lot, and planning plans it as made", async () => {
    const pe = as("sample.product-engineer");
    assert.equal((await pe("POST", "/api/v1/pdm/items", { item_number: "SS-BRK-1", name: "Test bracket", item_type: "PART" })).status, 201);
    const bom = await pe("POST", "/api/v1/bom/boms", { bom_number: "MBOM-SS-BRK-1", name: "Test bracket", bom_type: "MBOM" });
    await pe("POST", `/api/v1/bom/boms/${bom.body.id}/revisions`, { revision_number: "A1" });
    const rev = (await pe("GET", `/api/v1/bom/boms/${bom.body.id}/revisions`)).body.items[0];
    assert.equal((await pe("POST", `/api/v1/bom/revisions/${rev.id}/lines`, { child_object_id: "PLATE-MS", quantity: 1, uom: "EA" })).status, 201);
    for (const st of ["IN_REVIEW", "RELEASED"]) assert.equal((await pe("POST", `/api/v1/bom/revisions/${rev.id}/status`, { status: st })).status, 200);
    const plan = await pe("POST", "/api/mes-core/process-plans", { code: "MP-SS-BRK-1", name: "Test bracket", mbom_revision_id: rev.id, item: "SS-BRK-1" });
    assert.equal(plan.status, 201, JSON.stringify(plan.body));
    const saw = (await pe("GET", "/api/mes-core/factory/nodes/SAW")).body.id;
    await pe("POST", `/api/mes-core/process-plans/${plan.body.id}/operations`, { name: "Saw", node_id: saw, setup_minutes: 5, run_minutes_per_unit: 1 });
    assert.equal((await pe("POST", `/api/mes-core/process-plans/${plan.body.id}/release`, {})).status, 200);
    const item = queryOne(db, "SELECT id FROM pdm_items WHERE tenant_id = ? AND item_number = 'SS-BRK-1'", [tenant]).id;
    assert.equal(queryOne(db, "SELECT mode FROM mes_item_tracking WHERE tenant_id = ? AND item_id = ?", [tenant, item]).mode, "LOT");
    // its first planning inputs: made, on that plan
    const saved = await as("sample.planner")("PUT", `/api/advanced-planning/plan-inputs/items/SS-BRK-1`, { lead_time_days: 2 });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const params = (await as("sample.planner")("GET", "/api/v1/advanced-planning/item-params/SS-BRK-1")).body;
    assert.deepEqual([params.supply, params.make_plan_code], ["MAKE", "MP-SS-BRK-1"]);
  });

  test("goods go out only with the customer's dispatch form complete", async () => {
    const sup = as("sample.supervisor");
    // a plan that names the part it makes (the previous test's bracket), so its work order has a part and its finished lot one
    const made = await sup("POST", `${MES}/work-orders`, { plan: "MP-SS-BRK-1", quantity: 1, due_date: "2999-01-01", customer: "Form Test Co" });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const lot = `LOT-${made.body.number}`;
    // the finished lot, as the last operation's End makes it
    const item = queryOne(db, "SELECT item_id FROM mes_work_orders WHERE id = ?", [made.body.id]).item_id;
    await (await import("../db-async.js")).runAsync(db, "INSERT INTO mes_lots (tenant_id, organization_id, item_id, lot_number, source, quantity_initial, quantity_remaining, uom, status, work_order_id) SELECT tenant_id, organization_id, item_id, ?, 'PRODUCED', 1, 1, uom, 'AVAILABLE', id FROM mes_work_orders WHERE id = ?", [lot, made.body.id]);
    const d = as("sample.dispatcher");
    const list = await d("POST", `${MES}/dispatch-lists`, { customer: "Form Test Co", lines: [{ item: queryOne(db, "SELECT item_number FROM pdm_items WHERE id = ?", [item]).item_number, lot_number: lot, quantity: 1 }] });
    assert.equal(list.status, 201, JSON.stringify(list.body));
    assert.equal((await d("POST", `${MES}/dispatch-lists/${list.body.number}/release`, {})).status, 200);
    const refused = await d("POST", `${MES}/dispatch-lists/${list.body.number}/dispatch`, {});
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.match(refused.body.error, /PO number/);
    // back to draft to complete it: the customer's PO number and the packing details, then ready again
    assert.equal((await d("POST", `${MES}/dispatch-lists/${list.body.number}/reopen`, {})).status, 200);
    const patched = await d("PATCH", `${MES}/dispatch-lists/${list.body.number}`, { customer_ref: "PO-123" });
    assert.equal(patched.status, 200, JSON.stringify(patched.body));
    const typed = await d("PUT", `${MES}/dispatch-lists/${list.body.number}/form-values`, { values: { pallet_labels: ["P1"], net_weight: 12 } });
    assert.equal(typed.status, 200, JSON.stringify(typed.body));
    assert.equal((await d("POST", `${MES}/dispatch-lists/${list.body.number}/release`, {})).status, 200);
    const sent = await d("POST", `${MES}/dispatch-lists/${list.body.number}/dispatch`, {});
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
  });
});
