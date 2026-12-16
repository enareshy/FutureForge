process.env.FILE_STORAGE_PROVIDER = "memory";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { queryAll, queryOne, run } from "../db.js";
import { startAccessHarness } from "./access-harness.js";
import * as registry from "../services/registry/index.ts";

// D7: the operator finishes work orders step by step (a step not done holds the next ones and raises an alert, issuing a lot is recorded in the
// genealogy, progress is told live), and dispatch prints each customer's own form from the same record.

const ALL = ["read", "create", "update", "delete"];
const GRANTS = {
  "iam.mes-core.overview": ["read"],
  "iam.mes-core.factory": ALL,
  "iam.mes-core.resources": ALL,
  "iam.mes-core.plans": ALL,
  "iam.mes-core.work-orders": ALL,
  "iam.mes-core.execution": ["read", "create", "update"],
  "iam.mes-core.tracking": ["read", "update"],
  "iam.mes-core.identities": ALL,
  "iam.mes-core.dispatch": ALL,
  "iam.pdm.items": ["read"],
  "iam.bom.boms": ["read"],
  "iam.bom.revisions": ["read"],
};
const MIN = 60_000;
const example = (name) => JSON.parse(readFileSync(new URL(`../services/registry/examples/${name}`, import.meta.url), "utf8"));

describe("D7: shop floor steps and customer dispatch forms", () => {
  let h, cell, asha, plan, day = 0;
  const api = (who, method, path, body) => h.api(who, method, `/api/v1/mes-core${path}`, body);
  const item = (n) => Number(run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, ?, ?, 'PART', 'RELEASED')", [h.tenant, h.DESIGN, n, n]).lastInsertId);
  const events = (code) => queryAll(h.db, "SELECT payload_json FROM event_outbox WHERE tenant_id = ? AND event_type_code = ? ORDER BY id", [h.tenant, code]).map((r) => (typeof r.payload_json === "string" ? JSON.parse(r.payload_json) : r.payload_json));
  const floorAlerts = (status) => queryAll(h.db, "SELECT * FROM plan_alerts WHERE tenant_id = ? AND dedupe_key LIKE 'floor|step|%' AND status = ?", [h.tenant, status]);

  const order = async (quantity = 2) => {
    const wo = (await api("designer", "POST", "/work-orders", { plan: "PP-D7", quantity, reference: "SO-77" })).body;
    assert.equal((await api("designer", "POST", `/work-orders/${wo.id}/release`)).status, 200);
    day += 1;
    const booked = await api("designer", "POST", `/work-orders/${wo.id}/operations/OP10/schedule`, { start: `2027-11-${String(day).padStart(2, "0")}T05:00:00Z`, resource_ids: [asha.id], allow_overlap: true });
    assert.equal(booked.status, 200, JSON.stringify(booked.body));
    return wo;
  };
  const start = async (wo) => {
    const started = await api("designer", "POST", `/work-orders/${wo.id}/operations/OP10/executions`, {});
    assert.equal(started.status, 201, JSON.stringify(started.body));
    return started.body.execution;
  };

  before(async () => {
    h = await startAccessHarness({ prefix: "d7floor", grants: GRANTS });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    const site = (await api("englead", "POST", "/factory/nodes", { node_type: "SITE", code: "D7-SITE", name: "Site" })).body;
    const area = (await api("englead", "POST", "/factory/nodes", { node_type: "AREA", code: "D7-HALL", name: "Hall", parent_id: site.id, organization_id: h.DESIGN })).body;
    cell = (await api("designer", "POST", "/factory/nodes", { node_type: "CELL", code: "D7-C1", name: "Cell", parent_id: area.id })).body;
    asha = (await api("designer", "POST", "/resources", { code: "D7-ASHA", name: "Asha", resource_type: "OPERATOR", node_id: cell.id, user_id: h.people.designer.id })).body;
    item("D7-PART");
    item("D7-BAR");
    assert.equal((await api("designer", "PUT", "/items/D7-BAR/tracking", { mode: "LOT" })).status, 200);
    plan = (await api("designer", "POST", "/process-plans", { code: "PP-D7", name: "Shaft", item: "D7-PART" })).body;
    await api("designer", "POST", `/process-plans/${plan.id}/operations`, { name: "Turn", node_id: cell.id, run_minutes_per_unit: 1 });
    await api("designer", "POST", `/process-plans/${plan.id}/operations/OP10/resources`, { resource_type: "OPERATOR" });
    const add = (body) => api("designer", "POST", `/process-plans/${plan.id}/operations/OP10/steps`, body);
    assert.equal((await add({ text: "Load the bar" })).status, 201);
    const check = await add({ text: "Finish turn and measure the seat", quality_check: true });
    assert.equal(check.status, 201);
    assert.equal(check.body.quality_check, true);
    assert.equal((await add({ text: "Clean the part" })).status, 201);
    const ch = await api("designer", "POST", `/process-plans/${plan.id}/operations/OP10/characteristics`, { ref: "D1", description: "Seat diameter", nominal: 25, min: 24.98, max: 25.02, uom: "mm", mandatory: true });
    assert.equal(ch.status, 201, JSON.stringify(ch.body));
    assert.equal((await api("designer", "POST", `/process-plans/${plan.id}/release`)).status, 200);
  });
  after(() => h?.close());

  // Goes first: an operator cannot start (even in the past) before work of theirs that has already ended.
  test("steps recorded offline, including one not done, sync once; sending the batch again changes nothing", async () => {
    const wo = await order();
    const device = (agoMs) => new Date(Date.now() - agoMs).toISOString();
    const B = 86_400_000;
    const batch = (actions) => api("designer", "POST", "/terminal/batch", { operator_user_id: h.people.designer.id, sent_at: new Date().toISOString(), actions });
    const steps = (await api("designer", "GET", "/my-work")).body.items.find((i) => i.work_order === wo.number).instructions.steps;
    const ex = "client:d7-s";
    const actions = [
      { client_id: "d7-s", type: "START", device_time: device(B + 60 * MIN), payload: { work_order: wo.number, operation: "OP10" } },
      { client_id: "d7-n1", type: "STEP_NOT_DONE", device_time: device(B + 55 * MIN), payload: { execution: ex, step: steps[0].id, reason: "Bar is bent" } },
      { client_id: "d7-d2", type: "STEP", device_time: device(B + 50 * MIN), payload: { execution: ex, step: steps[1].id } }, // held by step 1: refused
      { client_id: "d7-d1", type: "STEP", device_time: device(B + 45 * MIN), payload: { execution: ex, step: steps[0].id } },
      { client_id: "d7-m", type: "MEASURE", device_time: device(B + 40 * MIN), payload: { execution: ex, characteristic: "D1", actual: 25.0 } },
      { client_id: "d7-d2b", type: "STEP", device_time: device(B + 35 * MIN), payload: { execution: ex, step: steps[1].id } },
      { client_id: "d7-d3", type: "STEP", device_time: device(B + 30 * MIN), payload: { execution: ex, step: steps[2].id } },
      { client_id: "d7-e", type: "END", device_time: device(B + 20 * MIN), payload: { execution: ex, accepted: 2 } },
    ];
    const first = await batch(actions);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.deepEqual(first.body.results.map((r) => r.status), ["applied", "applied", "rejected", "applied", "applied", "applied", "applied", "applied"], JSON.stringify(first.body.results));
    assert.match(first.body.results[2].reason, /Step 1 was not done/);
    const again = await batch(actions);
    assert.equal(again.body.applied, 0);
    assert.equal(again.body.duplicate, actions.length);
    const rows = queryAll(h.db, "SELECT x.outcome, x.reason FROM mes_execution_steps x JOIN mes_operation_executions e ON e.id = x.execution_id JOIN mes_work_orders w ON w.id = e.work_order_id WHERE w.number = ? ORDER BY x.step_id", [wo.number]);
    assert.deepEqual(rows.map((r) => r.outcome), ["DONE", "DONE", "DONE"], "each step is recorded once, and the not-done mark was replaced by the step being done");
    assert.equal(floorAlerts("open").length, 0, "the alert closed when the step was done");
    assert.equal(floorAlerts("cleared").length, 1, "and it was raised once, not once per send");
  });

  test("a step marked not done holds the next step and the end, and raises one alert that clears when it is done", async () => {
    const wo = await order(1);
    const ex = await start(wo);
    const steps = (await api("designer", "GET", `/executions/${ex.id}/steps`)).body.items;
    const notDone = (step, body) => api("designer", "POST", `/executions/${ex.id}/steps/${step}/not-done`, body);
    const done = (step, body = {}) => api("designer", "POST", `/executions/${ex.id}/steps/${step}/complete`, body);
    assert.equal((await notDone(steps[0].id, {})).status, 422, "the reason is required");
    assert.equal((await notDone(steps[0].id, { reason: "  " })).status, 422);
    const marked = await notDone(steps[0].id, { reason: "No bar in the cell" });
    assert.equal(marked.status, 200, JSON.stringify(marked.body));
    assert.deepEqual([marked.body.not_done, marked.body.blocked, marked.body.held_steps], [true, true, [2, 3]]);
    // the next step is held, and so is the end
    const held = await done(steps[2].id);
    assert.equal(held.status, 422);
    assert.match(held.body.error, /Step 1 was not done \(No bar in the cell\)/);
    const end = await api("designer", "POST", `/executions/${ex.id}/end`, { accepted: 1 });
    assert.equal(end.status, 409, "the End waits for the mandatory step");
    // one alert, in words, for the people who follow the floor; the same step marked again is the same alert
    assert.equal((await notDone(steps[0].id, { reason: "Still no bar" })).status, 200);
    const open = floorAlerts("open");
    assert.equal(open.length, 1);
    assert.match(open[0].title, new RegExp(`Work order ${wo.number}.*step 1 was not done`));
    assert.equal(events("PlanAlertRaised").filter((e) => e.work_order === wo.number).length, 1);
    const blocked = events("MesOperationBlocked").filter((e) => e.work_order === wo.number);
    assert.ok(blocked.length >= 1);
    assert.equal(blocked[0].event, "operation.blocked");
    assert.equal(blocked[0].step, 1);
    // doing the step releases the rest and clears the alert
    assert.equal((await done(steps[0].id)).status, 200);
    assert.equal(floorAlerts("open").length, 0);
    assert.equal(events("PlanAlertCleared").filter((e) => e.reason === "step_done").length >= 1, true);
    assert.equal((await notDone(steps[0].id, { reason: "late" })).status, 409, "a step that is done stays done");
    // the quality-check step (2) waits for the mandatory measurement; the third needs nothing
    const check = await done(steps[1].id);
    assert.equal(check.status, 422);
    assert.match(check.body.error, /quality check: measure D1/);
    assert.equal((await api("designer", "POST", `/executions/${ex.id}/measurements`, { characteristic: "D1", actual: 25.01 })).status, 201);
    assert.equal((await done(steps[1].id)).status, 200);
    assert.equal((await done(steps[2].id)).status, 200);
    const finished = await api("designer", "POST", `/executions/${ex.id}/end`, { accepted: 1 });
    assert.equal(finished.status, 200, JSON.stringify(finished.body));
    // progress was told: started and done, to personas
    assert.ok(events("MesOperationStarted").some((e) => e.work_order === wo.number && e.event === "operation.started"));
    assert.ok(events("MesOperationDone").some((e) => e.work_order === wo.number && e.event === "operation.done"));
  });

  test("issuing a lot records it in the genealogy and draws the lot down", async () => {
    assert.equal((await api("designer", "POST", "/lots", { item: "D7-BAR", lot_number: "BAR-1", quantity: 50 })).status, 201);
    const wo = await order(1);
    const ex = await start(wo);
    const used = await api("designer", "POST", `/executions/${ex.id}/consume`, { item: "D7-BAR", lot_number: "BAR-1", quantity: 3 });
    assert.equal(used.status, 201, JSON.stringify(used.body));
    assert.equal((await api("designer", "GET", "/lots?q=BAR-1")).body.items[0].quantity_remaining, 47);
    const trace = await api("designer", "GET", "/trace/lots/BAR-1?item=D7-BAR");
    assert.equal(trace.status, 200, JSON.stringify(trace.body));
    assert.match(JSON.stringify(trace.body), new RegExp(wo.number), "the lot is traced to the work order that used it");
    const steps = (await api("designer", "GET", `/executions/${ex.id}/steps`)).body.items;
    await api("designer", "POST", `/executions/${ex.id}/measurements`, { characteristic: "D1", actual: 25 });
    for (const s of steps) assert.equal((await api("designer", "POST", `/executions/${ex.id}/steps/${s.id}/complete`, {})).status, 200);
    assert.equal((await api("designer", "POST", `/executions/${ex.id}/end`, { accepted: 1 })).status, 200);
  });

  describe("customer dispatch forms", () => {
    let listNo;
    before(async () => {
      const a = example("customer-a.json").definitions.at(-1);
      const b = example("customer-b.json").definitions.at(-1);
      await registry.loadBundle(h.db, h.tenant, { namespace: { key: "d7-forms", name: "D7 forms" }, definitions: [a, b] }, { by: "test" });
      const made = await api("designer", "POST", "/dispatch-lists", { customer: "Customer A", customer_ref: "PO-7788", ship_to: "Dock 4, Plant 2", carrier: "Fast Freight" });
      assert.equal(made.status, 201, JSON.stringify(made.body));
      listNo = made.body.number;
    });
    const form = async (query = "") => (await api("designer", "GET", `/dispatch-lists/${listNo}/form${query}`)).body;
    const labels = (f) => f.sections.flatMap((s) => s.fields.map((x) => x.label));

    test("Customer A and Customer B show different fields of the same dispatch record", async () => {
      const a = await form();
      assert.equal(a.form.key, "a_dispatch_form");
      assert.equal(labels(a)[0], "PO number", "Customer A: the PO number comes first");
      assert.ok(labels(a).includes("Pallet labels") && labels(a).includes("Net weight (kg)"));
      assert.ok(!labels(a).includes("Test certificate"));
      assert.equal(a.sections[0].fields[0].value, "PO-7788", "the PO number is the list's own customer reference");
      const b = await form("?customer=Customer%20B");
      assert.equal(b.form.key, "b_dispatch_form");
      assert.deepEqual(labels(b).filter((l) => /Serial|certificate|Delivery note/i.test(l)), ["Delivery note number", "Serial numbers", "Test certificate"]);
      assert.ok(!labels(b).includes("Pallet labels"));
      assert.equal(b.previewing, "Customer B");
      assert.equal(b.list.customer, "Customer A", "previewing changes nothing on the list");
      assert.equal((await form("")).form.key, "a_dispatch_form");
      // a customer with no form of its own gets the plain delivery note
      assert.equal((await form("?customer=Somebody%20Else")).form.generic, true);
    });

    test("typed values are kept on the record, required fields that are empty are warned about, and switching the customer changes the form", async () => {
      assert.deepEqual((await form()).missing.sort(), ["Net weight (kg)", "Pallet labels"], "a missing required field is a warning, never a block");
      const saved = await api("designer", "PUT", `/dispatch-lists/${listNo}/form-values`, { values: { pallet_labels: ["PAL-1", "PAL-2"], net_weight: 412.5, test_certificate: "TC-2027-9", delivery_note_no: "DN-5" } });
      assert.equal(saved.status, 200, JSON.stringify(saved.body));
      const a = await form();
      assert.deepEqual(a.missing, []);
      const pallets = a.sections.flatMap((s) => s.fields).find((f) => f.key === "pallet_labels");
      assert.deepEqual(pallets.value, ["PAL-1", "PAL-2"]);
      // the same record, switched to Customer B, prints B's form with B's values
      assert.equal((await api("designer", "PATCH", `/dispatch-lists/${listNo}`, { customer: "Customer B" })).status, 200);
      const b = await form();
      assert.equal(b.form.key, "b_dispatch_form");
      const byKey = Object.fromEntries(b.sections.flatMap((s) => s.fields).map((f) => [f.key, f.value]));
      assert.equal(byKey.test_certificate, "TC-2027-9");
      assert.equal(byKey.delivery_note_no, "DN-5");
      assert.equal((await api("designer", "PUT", `/dispatch-lists/${listNo}/form-values`, { values: { "Bad Key": "x" } })).status, 422);
      assert.equal((await api("nobody", "GET", `/dispatch-lists/${listNo}/form`)).status, 403);
    });

    test("the form designer is the registry: a customer's form is validated as data, and only the registry's writers change it", async () => {
      const bad = { kind: "form", key: "bad_form", name: "Bad", body: { target: "dispatch", sections: [{ title: "S", fields: [{ key: "x", label: "X", source: "list.nope" }] }] } };
      await registry.openSandbox(h.db, h.tenant);
      await registry.saveDefinition(h.db, h.tenant, bad);
      const problems = await registry.validateSandbox(h.db, h.tenant);
      assert.ok(problems.some((p) => p.key === "bad_form" && /source must be one of/.test(p.message)));
      await registry.discardSandbox(h.db, h.tenant);
      assert.equal((await h.api("designer", "PUT", "/api/v1/registry/definitions/form/c_form", { name: "C", body: {} })).status, 403, "an operator or planner cannot design forms");
    });
  });
});
