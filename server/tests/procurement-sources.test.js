process.env.FILE_STORAGE_PROVIDER = "memory";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { queryOne, run } from "../db.js";
import { startAccessHarness } from "./access-harness.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = {
  "iam.procurement.overview": ["read"], "iam.procurement.admin": ALL, "iam.procurement.vendors": ALL, "iam.procurement.requisitions": [...ALL, "execute"],
  "iam.procurement.orders": [...ALL, "execute"], "iam.mes-core.overview": ["read"], "iam.mes-core.inventory": ALL, "iam.pdm.items": ["read"],
};

describe("Procurement pending round: reorder-point and change-driven requisitions", () => {
  let h;
  let LOC;
  const api = (who, method, path, body) => h.api(who, method, `/api/v1/procurement${path}`, body);
  const item = (number) => Number(run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, ?, ?, 'PART', 'RELEASED')", [h.tenant, h.DESIGN, number, number]).lastInsertId);
  const stock = (itemId, quantity) => run(h.db, "INSERT INTO mes_stock_movements (tenant_id, organization_id, item_id, location_id, kind, quantity) VALUES (?, ?, ?, ?, 'RECEIPT', ?)", [h.tenant, h.DESIGN, itemId, LOC, quantity]);
  const ids = {};

  before(async () => {
    h = await startAccessHarness({ prefix: "procsrc", grants: GRANTS });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/procurement`, { enabled: true, source: "contract" })).status, 200);
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    for (const n of ["SR-A", "SR-B", "SR-C", "SR-D"]) ids[n] = item(n);
    LOC = Number(run(h.db, "INSERT INTO mes_stock_locations (tenant_id, organization_id, code, name) VALUES (?, ?, 'SR-STORES', 'Stores')", [h.tenant, h.DESIGN]).lastInsertId);
    assert.equal((await api("designer", "POST", "/vendors", { code: "SR-V1", name: "Vendor One" })).status, 201);
  });
  after(() => h?.close());

  test("a reorder point needs an order-up-to above it, an existing item and a known vendor", async () => {
    assert.equal((await api("designer", "PUT", "/reorder-points", { item: "SR-A", reorder_point: 10, order_up_to: 10 })).status, 422);
    assert.equal((await api("designer", "PUT", "/reorder-points", { item: "NOPE", reorder_point: 10, order_up_to: 50 })).status, 404);
    assert.equal((await api("designer", "PUT", "/reorder-points", { item: "SR-A", reorder_point: 10, order_up_to: 50, preferred_vendor: "NOPE" })).status, 404);
    const ok = await api("designer", "PUT", "/reorder-points", { item: "SR-A", reorder_point: 10, order_up_to: 50, preferred_vendor: "SR-V1" });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.deepEqual([ok.body.reorder_point, ok.body.order_up_to, ok.body.preferred_vendor], [10, 50, "SR-V1"]);
    assert.equal((await api("designer", "PUT", "/reorder-points", { item: "SR-A", reorder_point: 12, order_up_to: 60 })).body.reorder_point, 12, "saving again replaces it");
    await api("designer", "PUT", "/reorder-points", { item: "SR-A", reorder_point: 10, order_up_to: 50, preferred_vendor: "SR-V1" });
    for (const [n, p, u] of [["SR-B", 20, 100], ["SR-C", 5, 30]]) assert.equal((await api("designer", "PUT", "/reorder-points", { item: n, reorder_point: p, order_up_to: u })).status, 200);
    assert.equal((await api("designer", "GET", "/reorder-points")).body.items.length, 3);
  });

  test("items at or below their reorder point are proposed for the quantity that brings them up, counting stock, orders and requisitions", async () => {
    stock(ids["SR-B"], 80); // well above 20
    stock(ids["SR-C"], 5); // exactly at the point
    const p = (await api("designer", "GET", "/reorder-proposals")).body;
    assert.deepEqual(p.items.map((x) => [x.item, x.available, x.suggested_quantity]), [["SR-A", 0, 50], ["SR-C", 5, 25]]);
    assert.equal(p.items[0].preferred_vendor, "SR-V1");
    // an order still to arrive covers an item: 30 of SR-C on a sent order brings it above the point
    const po = Number(run(h.db, "INSERT INTO proc_orders (tenant_id, organization_id, number, vendor_id, status, currency, sent_at, approved_at) SELECT ?, ?, 'PO-SR1', id, 'SENT', 'INR', '2026-12-01 10:00:00', '2026-12-01 09:00:00' FROM mes_vendors WHERE code = 'SR-V1'", [h.tenant, h.DESIGN]).lastInsertId);
    run(h.db, "INSERT INTO proc_order_lines (tenant_id, order_id, line_no, item_id, quantity, unit_price_minor) VALUES (?, ?, 1, ?, 30, 100)", [h.tenant, po, ids["SR-C"]]);
    const covered = (await api("designer", "GET", "/reorder-proposals")).body.items.map((x) => x.item);
    assert.deepEqual(covered, ["SR-A"]);
    run(h.db, "UPDATE proc_order_lines SET received_quantity = 30 WHERE order_id = ?", [po]); // received but not booked into stock here: nothing still to arrive
    assert.deepEqual((await api("designer", "GET", "/reorder-proposals")).body.items.map((x) => x.item), ["SR-A", "SR-C"]);
  });

  test("a requisition made from the proposals carries the reorder source and the preferred vendor, and covers the item afterwards", async () => {
    assert.equal((await api("designer", "POST", "/reorder-proposals/requisition", { items: [] })).status, 422);
    assert.equal((await api("designer", "POST", "/reorder-proposals/requisition", { items: [{ item: "SR-B" }] })).status, 409, "SR-B is not at its reorder point");
    const made = await api("designer", "POST", "/reorder-proposals/requisition", { items: [{ item: "SR-A" }, { item: "SR-C", quantity: 40 }] });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal(made.body.source_kind, "REORDER");
    assert.match(made.body.source_ref, /^reorder:\d{4}-\d{2}-\d{2}$/);
    assert.deepEqual(made.body.lines.map((l) => [l.item_number ?? l.item, l.quantity]), [["SR-A", 50], ["SR-C", 40]]);
    assert.equal(made.body.lines[0].vendor_code, "SR-V1");
    assert.deepEqual((await api("designer", "GET", "/reorder-proposals")).body.items, [], "what is waiting on a requisition counts as covered");
    assert.equal((await api("designer", "DELETE", "/reorder-points/SR-C")).body.deleted, true);
    assert.equal((await api("designer", "DELETE", "/reorder-points/SR-C")).status, 404);
  });

  const change = (number, released, items) => {
    const id = Number(run(h.db, "INSERT INTO change_orders (tenant_id, order_number, title, status, released_at) VALUES (?, ?, ?, ?, ?)", [h.tenant, number, `Change ${number}`, released ? "RELEASED" : "DRAFT", released ? new Date().toISOString().slice(0, 19).replace("T", " ") : null]).lastInsertId);
    for (const [it, disposition] of items) run(h.db, "INSERT INTO change_affected_items (tenant_id, change_order_id, object_type, object_id, disposition) VALUES (?, ?, 'pdm_item', ?, ?)", [h.tenant, id, it, disposition]);
  };

  test("a released change proposes its new-revision items that nothing covers; the buyer sets the quantity", async () => {
    change("ECO-SR-1", true, [["SR-B", "NEW_REVISION"], ["SR-D", "NEW_REVISION"], ["SR-A", "NO_CHANGE"]]);
    change("ECO-SR-2", false, [["SR-D", "NEW_REVISION"]]);
    const p = (await api("designer", "GET", "/change-proposals")).body;
    assert.deepEqual(p.items.map((x) => [x.change, x.item]), [["ECO-SR-1", "SR-D"]], "SR-B is covered by stock; an unreleased change and other dispositions are not listed");
    assert.deepEqual(p.covered.map((x) => [x.item, x.on_hand]), [["SR-B", 80]]);
    assert.equal((await api("designer", "POST", "/change-proposals/requisition", { change: "ECO-SR-2", lines: [{ item: "SR-D", quantity: 5 }] })).status, 409, "not released");
    assert.equal((await api("designer", "POST", "/change-proposals/requisition", { change: "ECO-SR-1", lines: [{ item: "SR-C", quantity: 5 }] })).status, 422, "not affected by that change");
    assert.equal((await api("designer", "POST", "/change-proposals/requisition", { change: "ECO-SR-1", lines: [{ item: "SR-D", quantity: 0 }] })).status, 422);
    const made = await api("designer", "POST", "/change-proposals/requisition", { change: "ECO-SR-1", lines: [{ item: "SR-D", quantity: 12 }] });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.deepEqual([made.body.source_kind, made.body.source_ref], ["CHANGE", "ECO-SR-1"]);
    assert.deepEqual((await api("designer", "GET", "/change-proposals")).body.items, [], "taken up by a requisition");
    assert.equal((await api("designer", "GET", "/change-proposals?days=0")).status, 422);
  });

  test("proposals follow the requisition permissions", async () => {
    assert.equal((await api("nobody", "GET", "/reorder-proposals")).status, 403);
    assert.equal((await api("nobody", "POST", "/change-proposals/requisition", { change: "X", lines: [{ item: "SR-D", quantity: 1 }] })).status, 403);
    assert.equal((await api("nobody", "PUT", "/reorder-points", { item: "SR-A", reorder_point: 1, order_up_to: 2 })).status, 403);
    assert.equal(queryOne(h.db, "SELECT COUNT(*) AS c FROM proc_requisitions WHERE tenant_id = ? AND source_kind IN ('REORDER', 'CHANGE')", [h.tenant]).c, 2);
  });
});
