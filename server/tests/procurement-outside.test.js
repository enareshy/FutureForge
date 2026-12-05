process.env.FILE_STORAGE_PROVIDER = "memory";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { queryAll, queryOne, run } from "../db.js";
import * as roles from "../services/roles.js";
import { startAccessHarness } from "./access-harness.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = {
  "iam.procurement.overview": ["read"],
  "iam.procurement.admin": ALL,
  "iam.procurement.vendors": ALL,
  "iam.procurement.orders": [...ALL, "execute"],
  "iam.procurement.order-approval": ["execute"],
  "iam.procurement.receipts": ["read", "update"],
  "iam.mes-core.overview": ["read"],
  "iam.mes-core.factory": ALL,
  "iam.mes-core.resources": ALL,
  "iam.mes-core.plans": ALL,
  "iam.mes-core.work-orders": ALL,
  "iam.mes-core.tracking": ["read", "update"],
  "iam.mes-core.identities": ALL,
  "iam.mes-core.inventory": ALL,
  "iam.mes-core.execution": ["read"],
  "iam.pdm.items": ["read"],
};

describe("Procurement phase 5: outside processing", () => {
  let h;
  let LEAD;
  let wo; // work order of 100 with operations MACHINE, HEAT and GRIND
  let ops = {};
  const mes = (who, method, path, body) => h.api(who, method, `/api/v1/mes-core${path}`, body);
  const api = (who, method, path, body) => h.api(who, method, `/api/v1/procurement${path}`, body);
  const item = (number) => Number(run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, ?, ?, 'PART', 'RELEASED')", [h.tenant, h.DESIGN, number, number]).lastInsertId);
  const opStatus = (code) => queryOne(h.db, "SELECT status FROM mes_work_order_operations WHERE work_order_id = ? AND code = ?", [wo.id, code]).status;
  const onHand = (lot, loc = "OS-STORES") => Number(queryOne(h.db, "SELECT COALESCE(SUM(m.quantity), 0) AS q FROM mes_stock_movements m JOIN mes_lots l ON l.id = m.lot_id JOIN mes_stock_locations s ON s.id = m.location_id WHERE l.lot_number = ? AND s.code = ?", [lot, loc]).q);
  const rule = async () => {
    run(h.db, "DELETE FROM proc_approval_rules WHERE tenant_id = ? AND record_kind = 'purchase_order'", [h.tenant]);
    assert.equal((await api("designer", "POST", "/approval-rules", { record_kind: "purchase_order", name: "One", priority: 100, stages: [{ role: LEAD, label: "Lead" }] })).status, 201);
  };
  /** An order for the operation, approved and sent. */
  const outsideOrder = async (operation, quantity = 100, extra = {}) => {
    await rule();
    const made = await api("designer", "POST", "/orders", { vendor: "OS-V1", lines: [{ item: "OS-GEAR", quantity, unit_price_minor: 5000, due_date: "2999-03-01", outside: { work_order: wo.number, operation }, ...extra }] });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal((await api("designer", "POST", `/orders/${made.body.number}/steps/submit`, {})).status, 200);
    assert.equal((await api("englead", "POST", `/orders/${made.body.number}/decide`, { decision: "approve" })).status, 200);
    const sent = await api("englead", "POST", `/orders/${made.body.number}/steps/send`, {});
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    return sent.body;
  };
  const send = (who, number, body) => api(who, "POST", `/orders/${number}/outside/send`, { line: 1, location: "OS-STORES", ...body });
  const back = (who, number, body) => api(who, "POST", `/orders/${number}/outside/return`, { line: 1, location: "OS-STORES", ...body });

  before(async () => {
    h = await startAccessHarness({ prefix: "procos", grants: GRANTS, supervisorGrants: { "iam.procurement.vendor-approval": ["execute"] } });
    const lead = roles.createRole(h.db, { code: "procos.lead", name: "Lead", description: "" }, null, null);
    LEAD = "procos.lead";
    for (const row of queryAll(h.db, "SELECT p.id FROM permissions p JOIN resources r ON r.id = p.resource_id WHERE r.code IN ('iam.procurement.order-approval', 'iam.procurement.orders') AND p.action = 'execute'")) {
      run(h.db, "INSERT INTO role_permissions (role_id, permission_id, effect, organization_id) VALUES (?, ?, 'allow', 0)", [lead.id, row.id]);
    }
    roles.assignUserRole(h.db, h.people.englead.id, lead.id, h.ENG, null, null);
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/procurement`, { enabled: true, source: "contract" })).status, 200);
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    const site = (await mes("englead", "POST", "/factory/nodes", { node_type: "SITE", code: "OS-SITE", name: "Site" })).body;
    const area = (await mes("englead", "POST", "/factory/nodes", { node_type: "AREA", code: "OS-HALL", name: "Hall", parent_id: site.id, organization_id: h.DESIGN })).body;
    const cell = (await mes("designer", "POST", "/factory/nodes", { node_type: "CELL", code: "OS-C1", name: "Cell", parent_id: area.id })).body;
    item("OS-GEAR");
    assert.equal((await mes("designer", "PUT", "/items/OS-GEAR/tracking", { mode: "LOT", stock_controlled: true })).status, 200);
    const plan = (await mes("designer", "POST", "/process-plans", { code: "PP-OS", name: "Plan" })).body;
    for (const name of ["Machine", "Heat treat", "Grind"]) await mes("designer", "POST", `/process-plans/${plan.id}/operations`, { name, node_id: cell.id, run_minutes_per_unit: 1 });
    assert.equal((await mes("designer", "POST", `/process-plans/${plan.id}/release`)).status, 200);
    const created = await mes("designer", "POST", "/work-orders", { plan: "PP-OS", quantity: 100 });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal((await mes("designer", "POST", `/work-orders/${created.body.id}/release`)).status, 200);
    wo = (await mes("designer", "GET", `/work-orders/${created.body.id}`)).body;
    queryAll(h.db, "SELECT code FROM mes_work_order_operations WHERE work_order_id = ? ORDER BY sequence", [wo.id]).forEach((o, i) => { ops[i + 1] = o.code; });
    // the first operation is done in the plant: all 100 accepted
    run(h.db, "INSERT INTO mes_operation_executions (tenant_id, organization_id, work_order_id, work_order_operation_id, operator_user_id, kind, status, started_at, ended_at, ended_by, qty_accepted, qty_rejected, time_source) SELECT ?, ?, ?, o.id, ?, 'NORMAL', 'ENDED', '2026-01-01 08:00:00', '2026-01-01 09:00:00', ?, 100, 0, 'SERVER' FROM mes_work_order_operations o WHERE o.work_order_id = ? AND o.code = ?", [h.tenant, h.DESIGN, wo.id, h.people.designer.id, h.people.designer.id, wo.id, ops[1]]);
    run(h.db, "UPDATE mes_work_order_operations SET status = 'COMPLETED' WHERE work_order_id = ? AND code = ?", [wo.id, ops[1]]);
    assert.equal((await mes("designer", "POST", "/stock/locations", { code: "OS-STORES", name: "Stores" })).status, 201);
    assert.equal((await mes("designer", "POST", "/lots", { item: "OS-GEAR", lot_number: "G-1", quantity: 100 })).status, 201);
    assert.equal((await mes("designer", "POST", "/stock/receipts", { item: "OS-GEAR", lot_number: "G-1", quantity: 100, location: "OS-STORES" })).status, 201);
    assert.equal((await api("designer", "POST", "/vendors", { code: "OS-V1", name: "Heat treater" })).status, 201);
    assert.equal((await api("englead", "POST", "/vendors/OS-V1/status", { status: "QUALIFIED" })).status, 200);
  });
  after(() => h?.close());

  test("an order line can name the operation the vendor does; operations that cannot be done outside are refused", async () => {
    const line = (outside, extra = {}) => ({ vendor: "OS-V1", lines: [{ item: "OS-GEAR", quantity: 10, unit_price_minor: 100, outside, ...extra }] });
    assert.equal((await api("designer", "POST", "/orders", line({ work_order: "WO-NOPE", operation: ops[2] }))).status, 422);
    assert.equal((await api("designer", "POST", "/orders", line({ work_order: wo.number, operation: "99" }))).status, 422);
    assert.equal((await api("designer", "POST", "/orders", line({ work_order: wo.number, operation: ops[1] }))).status, 409, "the first operation is already completed");
    run(h.db, "UPDATE mes_work_order_operations SET produces_item = true WHERE work_order_id = ? AND code = ?", [wo.id, ops[3]]);
    const makes = await api("designer", "POST", "/orders", line({ work_order: wo.number, operation: ops[3] }));
    assert.equal(makes.status, 422, "an operation that makes the lot or serial numbers stays in the plant");
    assert.match(makes.body.error, /lot or serial numbers/);
    run(h.db, "UPDATE mes_work_order_operations SET produces_item = false WHERE work_order_id = ? AND code = ?", [wo.id, ops[3]]);
    assert.equal((await api("designer", "POST", "/orders", { vendor: "OS-V1", lines: [{ kind: "SERVICE", description: "x", quantity: 1, outside: { work_order: wo.number, operation: ops[2] } }] })).status, 422, "an item line, not a service");
    const ok = await api("designer", "POST", "/orders", line({ work_order: wo.number, operation: ops[2] }));
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.equal(ok.body.lines[0].outside.work_order, wo.number);
    assert.equal(ok.body.lines[0].outside.operation, ops[2]);
    assert.equal(ok.body.lines[0].outside.at_vendor, 0);
    // the link survives an edit of the draft
    const edited = await api("designer", "PATCH", `/orders/${ok.body.number}`, { lines: [{ item: "OS-GEAR", quantity: 20, unit_price_minor: 100, outside: { work_order: wo.number, operation: ops[2] } }] });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    assert.equal(edited.body.lines[0].outside.operation, ops[2]);
  });

  test("an order is made straight from the operation, for the quantity it has available", async () => {
    const made = await api("designer", "POST", "/orders/from-operation", { work_order: wo.number, operation: ops[2], vendor: "OS-V1", item: "OS-GEAR", unit_price_minor: 4500, due_date: "2999-04-01" });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal(made.body.lines[0].quantity, 100, "the first operation accepted 100");
    assert.equal(made.body.lines[0].unit_price_minor, 4500);
    assert.match(made.body.lines[0].description, /Heat treat for WO-/);
    assert.equal(made.body.lines[0].outside.operation, ops[2]);
    assert.equal((await api("designer", "POST", "/orders/from-operation", { work_order: wo.number, operation: ops[3], vendor: "OS-V1", item: "OS-GEAR" })).status, 422, "operation 3 has nothing available yet");
    assert.equal((await api("designer", "POST", "/orders/from-operation", { work_order: wo.number, operation: ops[2], vendor: "OS-V1" })).status, 422, "the work order names no item");
  });

  test("material goes out and comes back in batches; the operation is accounted for and completes when everything is", async () => {
    const o = await outsideOrder(ops[2], 100);
    // material out: stock falls, the vendor holds it, the operation starts
    const out1 = await send("designer", o.number, { lot_number: "G-1", quantity: 60, note: "Truck 7" });
    assert.equal(out1.status, 201, JSON.stringify(out1.body));
    assert.equal(out1.body.lines[0].outside.sent, 60);
    assert.equal(out1.body.lines[0].outside.at_vendor, 60);
    assert.equal(onHand("G-1"), 40);
    assert.equal(opStatus(ops[2]), "IN_PROGRESS");
    assert.equal((await send("designer", o.number, { lot_number: "G-1", quantity: 50 })).status, 409, "only 40 are in stock");
    const out2 = await send("designer", o.number, { lot_number: "G-1", quantity: 40 });
    assert.equal(out2.body.lines[0].outside.at_vendor, 100);
    assert.equal(onHand("G-1"), 0);
    // checks on what comes back
    assert.equal((await back("designer", o.number, { accepted: 0, rejected: 0 })).status, 422, "say how many");
    assert.equal((await back("designer", o.number, { accepted: 10 })).status, 422, "the returned parts need a lot");
    assert.equal((await back("designer", o.number, { accepted: 10, rejected: 2, lot_number: "HT-X" })).status, 422, "spoiled parts need a reason");
    assert.equal((await back("designer", o.number, { line: 9, accepted: 1, lot_number: "HT-X" })).status, 422);
    // first batch back: 58 good, 2 spoiled
    const b1 = await back("designer", o.number, { accepted: 58, rejected: 2, reject_reason: "Cracked in the furnace", lot_number: "HT-1" });
    assert.equal(b1.status, 201, JSON.stringify(b1.body));
    assert.equal(b1.body.lines[0].outside.returned_good, 58);
    assert.equal(b1.body.lines[0].outside.returned_rejected, 2);
    assert.equal(b1.body.lines[0].outside.at_vendor, 40);
    assert.equal(b1.body.lines[0].received_quantity, 58, "the good parts are received against the order line");
    assert.equal(b1.body.status, "PARTLY_RECEIVED");
    assert.equal(b1.body.operation.completed, false);
    assert.equal(b1.body.non_conformance_suggested, true);
    assert.equal(onHand("HT-1"), 58);
    assert.equal(opStatus(ops[2]), "IN_PROGRESS");
    // more than the operation has left to account for is refused and leaves nothing behind
    const tooMany = await back("designer", o.number, { accepted: 500, lot_number: "HT-9" });
    assert.equal(tooMany.status, 409, JSON.stringify(tooMany.body));
    assert.equal(onHand("HT-9"), 0, "the receipt was rolled back");
    assert.equal((await api("designer", "GET", `/orders/${o.number}`)).body.lines[0].received_quantity, 58);
    // the rest comes back: the operation is complete, and the next one has its quantity
    const b2 = await back("designer", o.number, { accepted: 40, lot_number: "HT-2" });
    assert.equal(b2.status, 201, JSON.stringify(b2.body));
    assert.equal(b2.body.operation.completed, true);
    assert.equal(b2.body.lines[0].outside.at_vendor, 0);
    assert.equal(b2.body.status, "RECEIVED");
    assert.equal(opStatus(ops[2]), "COMPLETED");
    const rows = queryAll(h.db, "SELECT e.qty_accepted, e.qty_rejected, e.status, e.time_source FROM mes_operation_executions e JOIN mes_work_order_operations o ON o.id = e.work_order_operation_id WHERE o.work_order_id = ? AND o.code = ? ORDER BY e.id", [wo.id, ops[2]]);
    assert.deepEqual(rows.map((r) => [Number(r.qty_accepted), Number(r.qty_rejected)]), [[58, 2], [40, 0]]);
    assert.equal(rows.every((r) => r.status === "ENDED" && r.time_source === "MANUAL"), true);
    const nextRes = await mes("designer", "GET", `/work-orders/${wo.id}/operations/${ops[3]}/executions`);
    assert.equal(nextRes.status, 200, JSON.stringify(nextRes.body));
    const next = nextRes.body;
    assert.equal(next.balance.received, 98, "the next operation receives what the vendor accepted");
    const history = (await api("designer", "GET", `/orders/${o.number}`)).body.history.map((x) => x.action);
    assert.ok(history.includes("OUTSIDE_SENT") && history.includes("OUTSIDE_RETURNED"));
  });

  test("an operation can be closed short with a reason; the last operation of the work order completes it", async () => {
    const o = await outsideOrder(ops[3], 98);
    assert.equal((await send("designer", o.number, { lot_number: "HT-1", quantity: 58 })).status, 201);
    assert.equal((await send("designer", o.number, { lot_number: "HT-2", quantity: 40 })).status, 201);
    const short = await back("designer", o.number, { accepted: 90, lot_number: "GR-1", complete: true });
    assert.equal(short.status, 422, "closing short needs a reason");
    assert.match(short.body.error, /short_close_reason/);
    assert.equal(onHand("GR-1"), 0);
    const done = await back("designer", o.number, { accepted: 90, rejected: 4, reject_reason: "Ground undersize", lot_number: "GR-1", complete: true, short_close_reason: "4 lost in grinding, 4 still being reworked at the vendor" });
    assert.equal(done.status, 201, JSON.stringify(done.body));
    assert.equal(done.body.operation.completed, true);
    assert.equal(done.body.operation.work_order_completed, true);
    assert.equal(opStatus(ops[3]), "COMPLETED");
    assert.equal(queryOne(h.db, "SELECT status FROM mes_work_orders WHERE id = ?", [wo.id]).status, "COMPLETED");
    assert.equal(done.body.lines[0].outside.at_vendor, 4, "four are still unaccounted for at the vendor");
  });

  test("sending before approval, too much, or more back than was sent are warnings that are recorded", async () => {
    // a new work order so the first one's accounting does not interfere
    const created = await mes("designer", "POST", "/work-orders", { plan: "PP-OS", quantity: 20 });
    assert.equal((await mes("designer", "POST", `/work-orders/${created.body.id}/release`)).status, 200);
    const w2 = (await mes("designer", "GET", `/work-orders/${created.body.id}`)).body;
    run(h.db, "INSERT INTO mes_operation_executions (tenant_id, organization_id, work_order_id, work_order_operation_id, operator_user_id, kind, status, started_at, ended_at, ended_by, qty_accepted, qty_rejected, time_source) SELECT ?, ?, ?, o.id, ?, 'NORMAL', 'ENDED', '2026-01-02 08:00:00', '2026-01-02 09:00:00', ?, 20, 0, 'SERVER' FROM mes_work_order_operations o WHERE o.work_order_id = ? AND o.code = ?", [h.tenant, h.DESIGN, w2.id, h.people.designer.id, h.people.designer.id, w2.id, ops[1]]);
    run(h.db, "UPDATE mes_work_order_operations SET status = 'COMPLETED' WHERE work_order_id = ? AND code = ?", [w2.id, ops[1]]);
    assert.equal((await mes("designer", "POST", "/lots", { item: "OS-GEAR", lot_number: "G-2", quantity: 50 })).status, 201);
    assert.equal((await mes("designer", "POST", "/stock/receipts", { item: "OS-GEAR", lot_number: "G-2", quantity: 50, location: "OS-STORES" })).status, 201);
    const draft = await api("designer", "POST", "/orders", { vendor: "OS-V1", lines: [{ item: "OS-GEAR", quantity: 20, unit_price_minor: 100, outside: { work_order: w2.number, operation: ops[2] } }] });
    const early = await send("designer", draft.body.number, { lot_number: "G-2", quantity: 30 });
    assert.equal(early.status, 201, "nothing blocks it");
    const text = early.body.outside_warnings.join(" | ");
    assert.match(text, /not approved yet/);
    assert.match(text, /would be at vendors for operation .* which has 20 to process/);
    assert.match(text, /30 sent against 20 on the order line/);
    // the order has not been sent to the vendor, so goods cannot be received yet: a state, said plainly
    const notSent = await back("designer", draft.body.number, { accepted: 5, lot_number: "HT-W2" });
    assert.equal(notSent.status, 409);
    assert.match(notSent.body.error, /not been sent to the vendor/);
  });

  test("what is out at vendors can be listed, and late work is flagged", async () => {
    const open = (await api("designer", "GET", "/outside?view=at_vendor")).body.items;
    assert.ok(open.some((i) => i.at_vendor === 4 && i.operation === ops[3]), JSON.stringify(open));
    assert.ok(open.some((i) => i.at_vendor === 30), "the early shipment of the second work order");
    assert.ok(open.every((i) => i.vendor === "OS-V1"));
    const forWo = (await api("designer", "GET", `/outside?work_order=${wo.number}`)).body.items;
    assert.deepEqual([...new Set(forWo.map((i) => i.work_order))], [wo.number]);
    assert.equal(forWo.length, 4, "the two drafts made while checking links and the two orders that were sent");
    const late = (await api("designer", "GET", "/outside?view=late")).body.items;
    assert.ok(late.every((i) => i.late === true));
    assert.equal((await api("designer", "GET", "/outside?view=nonsense")).status, 422);
  });

  test("permissions and departments apply", async () => {
    assert.equal((await api("nobody", "GET", "/outside")).status, 403);
    assert.equal((await api("mfg", "POST", "/orders/from-operation", { work_order: wo.number, operation: ops[2], vendor: "OS-V1", item: "OS-GEAR" })).status === 201, false);
    const types = queryAll(h.db, "SELECT code FROM event_registry WHERE code LIKE 'ProcOutside%' ORDER BY code").map((r) => r.code);
    assert.deepEqual(types, ["ProcOutsideReturned", "ProcOutsideSent"]);
  });
});
