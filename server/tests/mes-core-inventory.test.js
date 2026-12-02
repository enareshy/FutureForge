process.env.FILE_STORAGE_PROVIDER = "memory";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { run } from "../db.js";
import { startAccessHarness } from "./access-harness.js";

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
  "iam.mes-core.inventory": ALL,
  "iam.mes-core.material-requests": ALL,
  "iam.pdm.items": ["read"],
  "iam.bom.boms": ["read"],
  "iam.bom.revisions": ["read"],
};

describe("MES core: inventory", () => {
  let h;
  const base = "/api/v1/mes-core";
  const api = (who, method, path, body) => h.api(who, method, `${base}${path}`, body);
  let cell, asha, wo, mbomRev;

  const item = (number) => Number(run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, ?, ?, 'PART', 'RELEASED')", [h.tenant, h.DESIGN, number, number]).lastInsertId);
  const receive = (body) => api("designer", "POST", "/stock/receipts", body);
  const stockOf = async (query) => (await api("designer", "GET", `/stock?${query}`)).body.items;

  before(async () => {
    h = await startAccessHarness({ prefix: "mesinv", grants: GRANTS, supervisorGrants: { "iam.mes-core.expiry-override": ["execute"] } });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    const site = (await api("englead", "POST", "/factory/nodes", { node_type: "SITE", code: "IN-SITE", name: "Site" })).body;
    const area = (await api("englead", "POST", "/factory/nodes", { node_type: "AREA", code: "IN-HALL", name: "Hall", parent_id: site.id, organization_id: h.DESIGN })).body;
    cell = (await api("designer", "POST", "/factory/nodes", { node_type: "CELL", code: "IN-C1", name: "Cell", parent_id: area.id })).body;
    asha = (await api("designer", "POST", "/resources", { code: "IN-ASHA", name: "Asha", resource_type: "OPERATOR", node_id: cell.id, user_id: h.people.designer.id })).body;
    item("NUT");
    item("BOLT");
    assert.equal((await api("designer", "PUT", "/items/NUT/tracking", { mode: "LOT", stock_controlled: true })).status, 200);
    // BOLT is not tracked and not stock controlled: it is requested and held, but never blocks a start.
    const header = Number(run(h.db, "INSERT INTO bom_headers (tenant_id, organization_id, bom_number, name, bom_type, status) VALUES (?, ?, 'IN-MBOM', 'MBOM', 'MBOM', 'RELEASED')", [h.tenant, h.DESIGN]).lastInsertId);
    mbomRev = Number(run(h.db, "INSERT INTO bom_revisions (tenant_id, organization_id, bom_id, revision_number, status) VALUES (?, ?, ?, 'A', 'RELEASED')", [h.tenant, h.DESIGN, header]).lastInsertId);
    const line = (child, qty, seq) => Number(run(h.db, "INSERT INTO bom_lines (tenant_id, organization_id, bom_revision_id, child_object_id, quantity, uom, find_number, sequence, line_status) VALUES (?, ?, ?, ?, ?, 'EA', ?, ?, 'ACTIVE')", [h.tenant, h.DESIGN, mbomRev, child, qty, String(seq), seq]).lastInsertId);
    const nutLine = line("NUT", 2, 10);
    line("BOLT", 1, 20);
    line("GHOST", 1, 30); // an item nobody has set up: required, never in stock
    const plan = (await api("designer", "POST", "/process-plans", { code: "PP-IN", name: "Plan", mbom_revision_id: mbomRev })).body;
    await api("designer", "POST", `/process-plans/${plan.id}/operations`, { name: "Assemble", node_id: cell.id, run_minutes_per_unit: 1 });
    await api("designer", "POST", `/process-plans/${plan.id}/operations/OP10/resources`, { resource_type: "OPERATOR" });
    assert.equal((await api("designer", "POST", `/process-plans/${plan.id}/operations/OP10/materials`, { bom_line_id: nutLine })).status, 201);
    assert.equal((await api("designer", "POST", `/process-plans/${plan.id}/release`)).status, 200);
    wo = (await api("designer", "POST", "/work-orders", { plan: "PP-IN", quantity: 5 })).body;
    assert.equal((await api("designer", "POST", `/work-orders/${wo.id}/release`)).status, 200);
    assert.equal((await api("designer", "POST", `/work-orders/${wo.id}/operations/OP10/schedule`, { start: "2027-06-01T05:00:00Z", resource_ids: [asha.id], allow_overlap: true })).status, 200);
  });
  after(() => h?.close());

  test("locations hold stock; a lot is placed in them only up to what exists", async () => {
    assert.equal((await api("nobody", "GET", "/stock/locations")).status, 403);
    assert.equal((await api("designer", "POST", "/stock/locations", { code: "stores", name: "Main stores" })).status, 201);
    assert.equal((await api("designer", "POST", "/stock/locations", { code: "LINE-A", name: "Line A rack", node_id: cell.id })).status, 201);
    assert.equal((await api("designer", "POST", "/stock/locations", { code: "STORES", name: "again" })).status, 409);
    assert.equal((await api("designer", "POST", "/stock/locations", { code: "BAD", name: "x", node_id: 99999 })).status, 422);
    assert.equal((await api("designer", "POST", "/stock/locations", { code: "OLD", name: "Closed" })).status, 201);
    assert.equal((await api("designer", "PATCH", "/stock/locations/OLD", { status: "INACTIVE" })).status, 200);
    assert.deepEqual((await api("designer", "GET", "/stock/locations?status=ACTIVE")).body.items.map((l) => l.code), ["LINE-A", "STORES"]);

    assert.equal((await api("designer", "POST", "/lots", { item: "NUT", lot_number: "RCV-1", quantity: 100 })).status, 201);
    assert.equal((await api("designer", "POST", "/lots", { item: "NUT", lot_number: "EXP-1", quantity: 10, expires_on: "2020-01-01" })).status, 201);
    assert.equal((await receive({ item: "NUT", quantity: 5, location: "STORES" })).status, 422); // a lot item needs its lot
    assert.equal((await receive({ item: "NUT", lot_number: "RCV-1", quantity: 5, location: "OLD" })).status, 422); // inactive
    assert.equal((await receive({ item: "NUT", lot_number: "RCV-1", quantity: 5, location: "NOPE" })).status, 404);
    assert.equal((await receive({ item: "NUT", lot_number: "RCV-1", quantity: 60, location: "STORES" })).status, 201);
    const over = await receive({ item: "NUT", lot_number: "RCV-1", quantity: 50, location: "STORES" });
    assert.equal(over.status, 409, JSON.stringify(over.body)); // 40 not yet placed
    assert.equal((await receive({ item: "NUT", lot_number: "RCV-1", quantity: 40, location: "STORES" })).status, 201);
    assert.equal((await receive({ item: "NUT", lot_number: "EXP-1", quantity: 10, location: "STORES" })).status, 201);
    assert.equal((await receive({ item: "BOLT", quantity: 200, location: "STORES" })).status, 201);
    assert.equal((await receive({ item: "BOLT", lot_number: "L1", quantity: 1, location: "STORES" })).status, 422); // not a lot item
    assert.equal((await receive({ item: "BOLT", quantity: 0, location: "STORES" })).status, 422);
    assert.deepEqual((await stockOf("item=NUT")).map((r) => [r.lot_number, r.location, r.quantity, r.expired]), [["EXP-1", "STORES", 10, true], ["RCV-1", "STORES", 100, false]]);
  });

  test("an adjustment needs a reason and cannot take stock below zero", async () => {
    const adj = (body) => api("designer", "POST", "/stock/adjustments", { item: "BOLT", location: "STORES", ...body });
    assert.equal((await adj({ quantity: -5 })).status, 422); // no reason
    assert.equal((await adj({ quantity: 0, reason: "count" })).status, 422);
    assert.equal((await adj({ quantity: -1000, reason: "count" })).status, 409);
    const done = await adj({ quantity: -5, reason: "Cycle count: 5 damaged" });
    assert.equal(done.status, 201, JSON.stringify(done.body));
    assert.equal(done.body.kind, "ADJUST");
    assert.equal((await stockOf("item=BOLT"))[0].quantity, 195);
    const moves = (await api("designer", "GET", "/stock/movements?item=BOLT")).body;
    assert.deepEqual(moves.items.map((m) => [m.kind, m.quantity]), [["ADJUST", -5], ["RECEIPT", 200]]); // newest first, never edited
  });

  test("a stock-controlled item must be issued to the work order before the operation can start", async () => {
    const readiness = (await api("designer", "GET", `/work-orders/${wo.id}/operations/OP10/readiness`)).body;
    assert.equal(readiness.ready, false);
    assert.equal(readiness.material.status, "not_ready");
    assert.deepEqual(readiness.material.lines, [{ item: "NUT", required: 10, issued: 0, uom: "EA", ok: false }]);
    assert.ok(readiness.blockers.includes("material NUT: 0 of 10 issued to the work order"));
    const refused = await api("designer", "POST", `/work-orders/${wo.id}/operations/OP10/executions`, {});
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
  });

  test("a request is approved and then issued from stock, partly or whole, with the expiry gate", async () => {
    assert.equal((await api("designer", "POST", "/material-requests", { work_order: wo.number, lines: [] })).status, 422);
    assert.equal((await api("designer", "POST", "/material-requests", { work_order: "WO-NOPE", lines: [{ item: "NUT", quantity: 1 }] })).status, 404);
    assert.equal((await api("designer", "POST", "/material-requests", { work_order: wo.number, lines: [{ item: "NUT", quantity: 0 }] })).status, 422);
    assert.equal((await api("designer", "POST", "/material-requests", { work_order: wo.number, lines: [{ item: "NUT", quantity: 1 }, { item: "nut", quantity: 1 }] })).status, 422);
    const made = await api("designer", "POST", "/material-requests", { work_order: wo.number, purpose: "Assembly of the first five", lines: [{ item: "NUT", quantity: 10 }, { item: "BOLT", quantity: 5 }] });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const mr = made.body;
    assert.equal(mr.status, "SUBMITTED");
    assert.match(mr.number, /^MR-\d{6}$/);
    const issue = (body, who = "designer") => api(who, "POST", `/material-requests/${mr.number}/issue`, body);
    assert.equal((await issue({ lines: [{ item: "BOLT", location: "STORES", quantity: 1 }] })).status, 409); // not approved yet
    assert.equal((await api("designer", "POST", `/material-requests/${mr.number}/approve`, {})).body.status, "APPROVED");
    assert.equal((await api("designer", "POST", `/material-requests/${mr.number}/approve`, {})).status, 409); // once
    assert.equal((await issue({ lines: [{ item: "NUT", location: "STORES", quantity: 6 }] })).status, 422); // which lot?
    assert.equal((await issue({ lines: [{ item: "GHOST", location: "STORES", quantity: 1 }] })).status, 404);
    assert.equal((await issue({ lines: [{ item: "NUT", lot_number: "RCV-1", location: "STORES", quantity: 11 }] })).status, 409); // more than requested
    assert.equal((await issue({ lines: [{ item: "NUT", lot_number: "RCV-1", location: "LINE-A", quantity: 1 }] })).status, 409); // nothing there
    const first = await issue({ lines: [{ item: "NUT", lot_number: "RCV-1", location: "STORES", quantity: 6 }] });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.request.status, "APPROVED"); // partly issued
    assert.deepEqual(first.body.request.lines.map((l) => [l.item_number, l.quantity_issued, l.pending]), [["NUT", 6, 4], ["BOLT", 0, 5]]);
    assert.equal(first.body.movements[0].quantity, -6);
    assert.equal((await stockOf("item=NUT&lot=RCV-1"))[0].quantity, 94);
    // The expired lot: refused for a user without the permission, allowed for one who holds it and says why.
    const expired = { lines: [{ item: "NUT", lot_number: "EXP-1", location: "STORES", quantity: 4 }] };
    assert.equal((await issue(expired)).status, 409);
    assert.equal((await issue({ lines: [{ ...expired.lines[0], expiry_override_reason: "ok" }] }, "englead")).status, 422); // reason too short
    const overridden = await issue({ lines: [{ ...expired.lines[0], expiry_override_reason: "Retested and released, ticket 91" }] }, "englead");
    assert.equal(overridden.status, 200, JSON.stringify(overridden.body));
    assert.equal(overridden.body.movements[0].expiry_override_reason, "Retested and released, ticket 91");
    assert.equal(overridden.body.request.status, "APPROVED"); // BOLT still to issue
    // All or nothing: a bad second line leaves the first unissued.
    const mixed = await issue({ lines: [{ item: "BOLT", location: "STORES", quantity: 2 }, { item: "BOLT", location: "STORES", quantity: 999 }] });
    assert.equal(mixed.status, 409);
    assert.equal((await stockOf("item=BOLT"))[0].quantity, 195);
    const done = await issue({ lines: [{ item: "BOLT", location: "STORES", quantity: 5 }] });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.request.status, "FULFILLED");
    assert.equal((await api("designer", "POST", `/material-requests/${mr.number}/cancel`, {})).status, 409); // fulfilled
    assert.equal((await api("designer", "GET", `/material-requests?status=FULFILLED&work_order=${wo.number}`)).body.total, 1);
    assert.equal((await api("designer", "GET", `/stock/movements?request=${mr.number}`)).body.total, 3);
  });

  test("once the material is issued the operation can start", async () => {
    const readiness = (await api("designer", "GET", `/work-orders/${wo.id}/operations/OP10/readiness`)).body;
    assert.equal(readiness.material.status, "ready");
    assert.equal(readiness.ready, true, JSON.stringify(readiness.blockers));
    const started = await api("designer", "POST", `/work-orders/${wo.id}/operations/OP10/executions`, {});
    assert.equal(started.status, 201, JSON.stringify(started.body));
    assert.equal((await api("designer", "POST", `/executions/${started.body.execution.id}/consume`, { item: "NUT", lot_number: "RCV-1", quantity: 6 })).status, 201);
    assert.equal((await api("designer", "POST", `/executions/${started.body.execution.id}/end`, { accepted: 0, rejected: 0, complete: false })).status, 200);
  });

  test("returns put unused material back, never more than is outstanding", async () => {
    const ret = (body) => api("designer", "POST", "/stock/returns", { work_order: wo.number, ...body });
    // Issued 10 nuts (6 + 4), used 6: 4 are outstanding.
    assert.equal((await ret({ item: "NUT", lot_number: "EXP-1", location: "LINE-A", quantity: 5, reason: "excess" })).status, 409);
    assert.equal((await ret({ item: "NUT", lot_number: "EXP-1", location: "LINE-A", quantity: 1 })).status, 422); // a reason
    assert.equal((await ret({ item: "NUT", lot_number: "EXP-1", location: "OLD", quantity: 1, reason: "excess" })).status, 422);
    const back = await ret({ item: "NUT", lot_number: "EXP-1", location: "LINE-A", quantity: 4, reason: "Excess after the first build" });
    assert.equal(back.status, 201, JSON.stringify(back.body));
    assert.equal(back.body.kind, "RETURN");
    assert.equal(back.body.quantity, 4);
    assert.equal((await ret({ item: "NUT", lot_number: "EXP-1", location: "LINE-A", quantity: 1, reason: "again" })).status, 409); // nothing outstanding
    assert.deepEqual((await stockOf("item=NUT&location=LINE-A")).map((r) => [r.lot_number, r.quantity]), [["EXP-1", 4]]);
    // The work order now holds only what it used, so the material check no longer passes: 6 of 10.
    const readiness = (await api("designer", "GET", `/work-orders/${wo.id}/operations/OP10/readiness`)).body;
    assert.equal(readiness.material.lines[0].issued, 6);
  });

  test("the inventory view sets required against on hand, requested and issued, and flags a shortage", async () => {
    const view = (await api("designer", "GET", `/inventory?work_order=${wo.number}`)).body;
    assert.equal(view.demand, 5);
    const byItem = Object.fromEntries(view.lines.map((l) => [l.item_number, l]));
    assert.deepEqual([byItem.NUT.required, byItem.NUT.issued_qty, byItem.NUT.inventory_qty, byItem.NUT.shortage], [10, 6, 104, false]);
    assert.deepEqual([byItem.BOLT.required, byItem.BOLT.issued_qty, byItem.BOLT.inventory_qty], [5, 5, 190]);
    assert.deepEqual([byItem.GHOST.required, byItem.GHOST.inventory_qty, byItem.GHOST.shortage, byItem.GHOST.short_by], [5, 0, true, 5]);
    const byRevision = (await api("designer", "GET", `/inventory?mbom_revision_id=${mbomRev}`)).body;
    assert.equal(byRevision.demand, 5); // the open work orders built from this MBOM
    assert.equal((await api("designer", "GET", "/inventory")).status, 422);
    assert.equal((await api("nobody", "GET", `/inventory?work_order=${wo.number}`)).status, 403);
  });

  test("a request can be rejected with a note or cancelled before anything is issued", async () => {
    const make = async () => (await api("designer", "POST", "/material-requests", { work_order: wo.number, lines: [{ item: "BOLT", quantity: 1 }] })).body;
    const a = await make();
    assert.equal((await api("designer", "POST", `/material-requests/${a.number}/reject`, {})).status, 422);
    const rejected = await api("designer", "POST", `/material-requests/${a.number}/reject`, { note: "Use the stock on the line first" });
    assert.equal(rejected.body.status, "REJECTED");
    assert.equal(rejected.body.decision_note, "Use the stock on the line first");
    assert.equal((await api("designer", "POST", `/material-requests/${a.number}/approve`, {})).status, 409);
    const b = await make();
    assert.equal((await api("designer", "POST", `/material-requests/${b.number}/cancel`, {})).body.status, "CANCELLED");
    assert.equal((await api("nobody", "GET", "/material-requests")).status, 403);
    assert.equal((await api("designer", "GET", "/material-requests/MR-999999")).status, 404);
  });
});
