process.env.FILE_STORAGE_PROVIDER = "memory";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { run } from "../db.js";
import { startAccessHarness } from "./access-harness.js";
import { renderSerial, validatePattern } from "../services/mes-core/tracking.js";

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
  "iam.pdm.items": ["read"],
  "iam.bom.boms": ["read"],
  "iam.bom.revisions": ["read"],
};

describe("serial pattern", () => {
  test("accepts the tokens and refuses the rest", () => {
    assert.equal(validatePattern("{item}-{yy}-{seq:4}"), "{item}-{yy}-{seq:4}");
    assert.equal(validatePattern("SN{seq}"), "SN{seq}");
    assert.equal(validatePattern(""), "");
    for (const bad of ["SN-001", "{item}-{seq:0}", "{item}-{seq:13}", "{seq:2:3}", "{nope}-{seq}", "{yy:2}-{seq}", "A#{seq}", "{seq", `${"x".repeat(80)}{seq}`]) {
      assert.throws(() => validatePattern(bad), (e) => e.status === 422, bad);
    }
  });
  test("renders the tokens, zero-padding the sequence", () => {
    const at = new Date(Date.UTC(2031, 5, 1));
    assert.equal(renderSerial("{item}-{yy}-{seq:4}", { item: "PUMP", sequence: 7, now: at }), "PUMP-31-0007");
    assert.equal(renderSerial("{wo}/{yyyy}/{seq}", { item: "PUMP", workOrder: "WO-000012", sequence: 42, now: at }), "WO-000012/2031/00042");
  });
});

describe("MES core: tracking, serials and lots", () => {
  let h;
  const base = "/api/v1/mes-core";
  const api = (who, method, path, body) => h.api(who, method, `${base}${path}`, body);
  let cell, asha, serialItem, lotItem, plainItem, planS, planL, planN;
  const today = new Date().toISOString().slice(0, 10);
  const inDays = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

  const item = (number) => Number(run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, ?, ?, 'PART', 'RELEASED')", [h.tenant, h.DESIGN, number, `${number} item`]).lastInsertId);

  // A one-operation plan for an item, released.
  const makePlan = async (code, itemNumber) => {
    const created = await api("designer", "POST", "/process-plans", { code, name: code, ...(itemNumber ? { item: itemNumber } : {}) });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal((await api("designer", "POST", `/process-plans/${created.body.id}/operations`, { name: "Make", node_id: cell.id, run_minutes_per_unit: 1 })).status, 201);
    assert.equal((await api("designer", "POST", `/process-plans/${created.body.id}/operations/OP10/resources`, { resource_type: "OPERATOR" })).status, 201);
    const released = await api("designer", "POST", `/process-plans/${created.body.id}/release`);
    assert.equal(released.status, 200, JSON.stringify(released.body));
    return released.body;
  };
  // A released work order with its only operation booked; returns it ready to start.
  let day = 0;
  const order = async (planCode, quantity) => {
    const created = await api("designer", "POST", "/work-orders", { plan: planCode, quantity });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const wo = created.body;
    assert.equal((await api("designer", "POST", `/work-orders/${wo.id}/release`)).status, 200);
    day += 1; // a day apart, so the operator is never double-booked
    const booked = await api("designer", "POST", `/work-orders/${wo.id}/operations/OP10/schedule`, { start: `2027-04-${String(day).padStart(2, "0")}T05:00:00Z`, resource_ids: [asha.id], allow_overlap: true });
    assert.equal(booked.status, 200, JSON.stringify(booked.body));
    return wo;
  };
  // One execution, start to end, with whatever the End takes.
  const make = async (wo, endBody) => {
    const started = await api("designer", "POST", `/work-orders/${wo.id}/operations/OP10/executions`, {});
    assert.equal(started.status, 201, JSON.stringify(started.body));
    const ended = await api("designer", "POST", `/executions/${started.body.execution.id}/end`, endBody);
    return { started: started.body.execution, ended };
  };

  before(async () => {
    h = await startAccessHarness({ prefix: "mestrack", grants: GRANTS });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    const site = (await api("englead", "POST", "/factory/nodes", { node_type: "SITE", code: "TR-SITE", name: "Site" })).body;
    const area = (await api("englead", "POST", "/factory/nodes", { node_type: "AREA", code: "TR-HALL", name: "Hall", parent_id: site.id, organization_id: h.DESIGN })).body;
    cell = (await api("designer", "POST", "/factory/nodes", { node_type: "CELL", code: "TR-C1", name: "Cell", parent_id: area.id })).body;
    asha = (await api("designer", "POST", "/resources", { code: "TR-ASHA", name: "Asha", resource_type: "OPERATOR", node_id: cell.id, user_id: h.people.designer.id })).body;
    serialItem = item("PUMP-100");
    lotItem = item("NUT-M8");
    plainItem = item("LABEL-1");
  });
  after(() => h?.close());

  test("an item's tracking is set per item, with a pattern for serial numbers and a shelf life for lots", async () => {
    assert.equal((await api("nobody", "GET", "/tracking")).status, 403);
    assert.equal((await api("designer", "GET", `/items/PUMP-100/tracking`)).body.mode, "NONE"); // never configured = untracked
    assert.equal((await api("designer", "PUT", `/items/PUMP-100/tracking`, { mode: "SERIAL", serial_pattern: "{item}-{seq:4" })).status, 422);
    assert.equal((await api("designer", "PUT", `/items/PUMP-100/tracking`, { mode: "LOT", serial_pattern: "{seq}" })).status, 422); // a pattern is for serials
    assert.equal((await api("designer", "PUT", `/items/PUMP-100/tracking`, { mode: "NONE", shelf_life_days: 5 })).status, 422);
    const serial = await api("designer", "PUT", `/items/${serialItem}/tracking`, { mode: "SERIAL", serial_pattern: "{item}-{seq:4}" });
    assert.equal(serial.status, 200, JSON.stringify(serial.body));
    assert.equal(serial.body.serial_pattern, "{item}-{seq:4}");
    assert.equal(serial.body.item_number, "PUMP-100");
    const lot = await api("designer", "PUT", `/items/NUT-M8/tracking`, { mode: "LOT", shelf_life_days: 30 });
    assert.equal(lot.status, 200, JSON.stringify(lot.body));
    assert.equal(lot.body.shelf_life_days, 30);
    assert.equal((await api("designer", "PUT", `/items/${lotItem}/tracking`, { mode: "LOT", shelf_life_days: 0 })).status, 422);
    assert.equal((await api("designer", "GET", "/items/NOPE/tracking")).status, 404);
    const listed = await api("designer", "GET", "/tracking?mode=SERIAL");
    assert.deepEqual(listed.body.items.map((i) => i.item_number), ["PUMP-100"]);
    assert.equal((await api("designer", "GET", "/tracking?configured=true")).body.total, 2);
  });

  test("a plan takes the item it makes; release marks the producing operation of a tracked item, and only one operation may produce", async () => {
    planS = await makePlan("PP-S", "PUMP-100");
    assert.equal(planS.item_id, serialItem);
    const ops = (await api("designer", "GET", `/process-plans/${planS.id}/operations`)).body.items;
    assert.equal(ops[0].produces_item, true); // the last (here the only) operation, marked at release
    planL = await makePlan("PP-L", "NUT-M8");
    planN = await makePlan("PP-N", "LABEL-1");
    assert.equal((await api("designer", "GET", `/process-plans/${planN.id}/operations`)).body.items[0].produces_item, false); // untracked: nothing to record
    // Two producing operations in one plan are refused.
    const draft = (await api("designer", "POST", "/process-plans", { code: "PP-TWO", name: "Two", item: "PUMP-100" })).body;
    assert.equal((await api("designer", "POST", `/process-plans/${draft.id}/operations`, { name: "A", node_id: cell.id, produces_item: true })).status, 201);
    const second = await api("designer", "POST", `/process-plans/${draft.id}/operations`, { name: "B", node_id: cell.id, produces_item: true });
    assert.equal(second.status, 409, JSON.stringify(second.body));
    assert.equal((await api("designer", "POST", "/process-plans", { code: "PP-BAD", name: "Bad", item: "NOPE" })).status, 404);
    // A revision keeps the item and the producing operation; a work order copies them.
    const revised = (await api("designer", "POST", `/process-plans/${planS.id}/revise`)).body;
    assert.equal(revised.item_id, serialItem);
    assert.equal((await api("designer", "GET", `/process-plans/${revised.id}/operations`)).body.items[0].produces_item, true);
    const wo = (await api("designer", "POST", "/work-orders", { plan: "PP-S@1", quantity: 1 })).body;
    const copied = (await api("designer", "GET", `/work-orders/${wo.id}`)).body;
    assert.equal(copied.item_id, serialItem);
    assert.equal(copied.operations[0].produces_item, true);
    // Later tests order from the released revision, so the draft one goes.
    assert.equal((await api("designer", "DELETE", `/process-plans/${revised.id}`)).status, 200);
  });

  test("serial numbers: entered or generated, one per accepted unit, unique per item", async () => {
    const wo = await order("PP-S", 10);
    // Accepted units need serial numbers; the End is refused, and nothing is recorded, when they are missing or do not fit.
    const open = (await api("designer", "POST", `/work-orders/${wo.id}/operations/OP10/executions`, {})).body.execution;
    // The terminal learns what this operation makes and how it is identified.
    const onList = (await api("designer", "GET", "/my-work")).body.items.find((i) => i.work_order === wo.number);
    assert.deepEqual([onList.produces.item_number, onList.produces.mode, onList.produces.can_generate_serials], ["PUMP-100", "SERIAL", true]);
    const endIt = (body) => api("designer", "POST", `/executions/${open.id}/end`, body);
    const missing = await endIt({ accepted: 3 });
    assert.equal(missing.status, 422, JSON.stringify(missing.body));
    assert.equal(missing.body.code, "MES_INVALID_IDENTITY");
    assert.equal((await endIt({ accepted: 3, serials: ["a1", "a2"] })).status, 422); // two numbers for three units
    assert.equal((await endIt({ accepted: 2, serials: ["a1", "A1"] })).status, 422); // the same number twice
    assert.equal((await endIt({ accepted: 1.5, serials: ["a1"] })).status, 422); // a unit is whole
    assert.equal((await endIt({ accepted: 2, serials: ["a1", "a2"], generate_serials: true })).status, 422);
    assert.equal((await endIt({ accepted: 1, serials: ["bad%number"] })).status, 422);
    assert.equal((await api("designer", "GET", `/executions/${open.id}`)).body.status, "OPEN"); // all refusals left it open
    assert.equal((await api("designer", "GET", `/work-orders/${wo.id}/identities`)).body.serials.length, 0);
    const done = await endIt({ accepted: 3, serials: ["a1", "a2", "a3"] });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.deepEqual(done.body.serials.map((s) => s.serial_number), ["A1", "A2", "A3"]); // stored upper-case
    assert.equal(done.body.serials[0].status, "IN_PROCESS");
    assert.equal(done.body.serials[0].produced_by_execution_id, open.id);
    // A number that exists is refused for the same item, and the End rolls back.
    const dup = await make(wo, { accepted: 1, serials: ["a1"] });
    assert.equal(dup.ended.status, 409, JSON.stringify(dup.ended.body));
    assert.equal(dup.ended.body.code, "MES_IDENTITY_CONFLICT");
    assert.equal((await api("designer", "GET", `/executions/${dup.started.id}`)).body.status, "OPEN");
    // Generated from the pattern: consecutive numbers of the item, never reused.
    const gen = await api("designer", "POST", `/executions/${dup.started.id}/end`, { accepted: 2, generate_serials: true });
    assert.equal(gen.status, 200, JSON.stringify(gen.body));
    assert.deepEqual(gen.body.serials.map((s) => s.serial_number), ["PUMP-100-0001", "PUMP-100-0002"]);
    const gen2 = await make(wo, { accepted: 1, generate_serials: true });
    assert.deepEqual(gen2.ended.body.serials.map((s) => s.serial_number), ["PUMP-100-0003"]);
    const listed = (await api("designer", "GET", `/serials?item=PUMP-100&work_order=${wo.number}`)).body;
    assert.equal(listed.total, 6);
    assert.equal((await api("designer", "GET", `/serials/${listed.items[0].id}`)).body.item_number, "PUMP-100");
    assert.equal((await api("designer", "GET", "/serials?q=0002")).body.total, 1);
    // The mode cannot change under existing serials.
    assert.equal((await api("designer", "PUT", `/items/PUMP-100/tracking`, { mode: "LOT" })).status, 409);
  });

  test("when the work order completes its serials are finished goods", async () => {
    const wo = await order("PP-S", 2);
    const made = await make(wo, { accepted: 2, serials: ["fin-1", "fin-2"] });
    assert.equal(made.ended.status, 200, JSON.stringify(made.ended.body));
    assert.equal(made.ended.body.work_order_status, "COMPLETED");
    assert.deepEqual((await api("designer", "GET", `/serials?work_order=${wo.number}`)).body.items.map((s) => s.status), ["FINISHED", "FINISHED"]);
  });

  test("an untracked item records nothing, and refuses numbers that would be ignored", async () => {
    const wo = await order("PP-N", 5);
    const refused = await make(wo, { accepted: 2, serials: ["x1", "x2"] });
    assert.equal(refused.ended.status, 422, JSON.stringify(refused.ended.body));
    const ok = await api("designer", "POST", `/executions/${refused.started.id}/end`, { accepted: 2 });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.deepEqual(ok.body.serials, []);
    assert.deepEqual(ok.body.lots, []);
  });

  test("lots made by an operation: one per work order by default, extended by later executions, or split", async () => {
    const wo = await order("PP-L", 10);
    const first = await make(wo, { accepted: 4 });
    assert.equal(first.ended.status, 200, JSON.stringify(first.ended.body));
    const lot = first.ended.body.lots[0];
    assert.equal(lot.lot_number, `LOT-${wo.number}`);
    assert.equal(lot.quantity_remaining, 4);
    assert.equal(lot.source, "PRODUCED");
    assert.equal(lot.expires_on, inDays(30)); // the item's shelf life
    const second = await make(wo, { accepted: 3 });
    assert.equal(second.ended.body.lots[0].id, lot.id); // the same lot grows
    assert.equal(second.ended.body.lots[0].quantity_remaining, 7);
    // A split: lots that add up to what was accepted, for example one per pallet.
    const started = (await api("designer", "POST", `/work-orders/${wo.id}/operations/OP10/executions`, {})).body.execution;
    const endIt = (body) => api("designer", "POST", `/executions/${started.id}/end`, body);
    assert.equal((await endIt({ accepted: 3, lots: [{ lot_number: "PAL-1", quantity: 2 }, { lot_number: "PAL-2", quantity: 2 }] })).status, 422); // adds up to 4
    assert.equal((await endIt({ accepted: 3, lots: [{ lot_number: "PAL-1", quantity: 2 }, { lot_number: "pal-1", quantity: 1 }] })).status, 422); // same number twice
    assert.equal((await endIt({ accepted: 3, lots: [{ lot_number: "PAL-1", quantity: 0 }] })).status, 422);
    assert.equal((await endIt({ accepted: 3, serials: ["s1", "s2", "s3"] })).status, 422); // a lot item has no serial numbers
    const split = await endIt({ accepted: 3, lots: [{ lot_number: "pal-1", quantity: 2, expires_on: "2031-01-31" }, { lot_number: "PAL-2", quantity: 1 }] });
    assert.equal(split.status, 200, JSON.stringify(split.body));
    assert.deepEqual(split.body.lots.map((l) => [l.lot_number, l.quantity_initial, l.expires_on]), [["PAL-1", 2, "2031-01-31"], ["PAL-2", 1, inDays(30)]]);
    assert.equal(split.body.work_order_status, "COMPLETED");
    assert.equal((await api("designer", "GET", `/work-orders/${wo.id}/identities`)).body.lots.length, 3);
    assert.equal((await api("designer", "GET", `/lots?work_order=${wo.number}&source=PRODUCED`)).body.total, 3);
  });

  test("a lot can arrive as an input (nuts and bolts), with its own expiry, and be quarantined", async () => {
    const received = await api("designer", "POST", "/lots", { item: "NUT-M8", lot_number: "rcv-2027-01", quantity: 500, supplier_ref: "PO-1234" });
    assert.equal(received.status, 201, JSON.stringify(received.body));
    assert.equal(received.body.lot_number, "RCV-2027-01");
    assert.equal(received.body.source, "RECEIVED");
    assert.equal(received.body.quantity_remaining, 500);
    assert.equal(received.body.expires_on, inDays(30));
    assert.equal(received.body.expired, false);
    assert.equal((await api("designer", "POST", "/lots", { item: "NUT-M8", lot_number: "RCV-2027-01", quantity: 5 })).status, 409);
    assert.equal((await api("designer", "POST", "/lots", { item: "PUMP-100", lot_number: "X1", quantity: 5 })).status, 422); // serial item
    assert.equal((await api("designer", "POST", "/lots", { item: "LABEL-1", lot_number: "X1", quantity: 5 })).status, 422); // untracked
    assert.equal((await api("designer", "POST", "/lots", { item: "NUT-M8", lot_number: "X1", quantity: 0 })).status, 422);
    assert.equal((await api("designer", "POST", "/lots", { item: "NUT-M8", lot_number: "X 1", quantity: 1 })).status, 422);
    // A produced lot's number cannot be taken by a received one, nor the other way round.
    const old = await api("designer", "POST", "/lots", { item: "NUT-M8", lot_number: "OLD-1", quantity: 10, expires_on: "2020-01-01" });
    assert.equal(old.body.expired, true);
    assert.deepEqual((await api("designer", "GET", "/lots?expired=true")).body.items.map((l) => l.lot_number), ["OLD-1"]);
    assert.equal((await api("designer", "GET", `/lots?expiring_before=${inDays(40)}&source=RECEIVED`)).body.total, 2); // the received one and OLD-1
    const held = await api("designer", "PATCH", `/lots/${received.body.id}`, { status: "QUARANTINED", notes: "Awaiting inspection" });
    assert.equal(held.status, 200, JSON.stringify(held.body));
    assert.equal(held.body.status, "QUARANTINED");
    assert.equal((await api("designer", "PATCH", `/lots/${received.body.id}`, { quantity: 5 })).status, 422); // quantity moves with stock, not by editing
    assert.equal((await api("designer", "PATCH", `/lots/${received.body.id}`, { status: "CONSUMED" })).status, 422);
    assert.equal((await api("designer", "PATCH", `/lots/${received.body.id}`, { status: "SCRAPPED" })).status, 200);
    assert.equal((await api("designer", "PATCH", `/lots/${received.body.id}`, { notes: "again" })).status, 409); // scrapped lots are closed
    assert.equal((await api("designer", "GET", `/lots/${received.body.id}`)).body.status, "SCRAPPED");
    assert.equal((await api("designer", "GET", "/lots?q=PO-1234")).body.total, 1);
  });

  test("lots and serials follow the access rules", async () => {
    assert.equal((await api("nobody", "GET", "/lots")).status, 403);
    assert.equal((await api("nobody", "GET", "/serials")).status, 403);
    assert.equal((await api("nobody", "POST", "/lots", { item: "NUT-M8", lot_number: "N1", quantity: 1 })).status, 403);
    assert.equal((await api("nobody", "PUT", "/items/NUT-M8/tracking", { mode: "NONE" })).status, 403);
    assert.equal((await api("designer", "GET", "/lots/999999")).status, 404);
  });
});
