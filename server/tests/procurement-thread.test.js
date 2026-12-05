process.env.FILE_STORAGE_PROVIDER = "memory";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { run } from "../db.js";
import { startAccessHarness } from "./access-harness.js";

const ALL = ["read", "create", "update", "delete"];
const RX = ["read", "execute"];
const GRANTS = {
  "iam.procurement.overview": ["read"], "iam.procurement.vendors": ALL, "iam.procurement.requisitions": ["read"], "iam.procurement.orders": ["read"], "iam.procurement.invoices": ["read"],
  "iam.mes-core.overview": ["read"], "iam.mes-core.work-orders": ["read"], "iam.mes-core.tracking": ["read"], "iam.mes-core.identities": ["read"], "iam.mes-core.inventory": ["read"], "iam.pdm.items": ["read"],
  "iam.thread.explorer": RX, "iam.thread.impact": RX, "iam.thread.paths": RX,
};

describe("Procurement pending round: requisitions, orders and invoices in the digital thread", () => {
  let h;
  const ids = {};
  const traverse = (who, type, id, direction = "BOTH", depth = 3) => h.api(who, "POST", "/api/v1/digital-thread/traverse", { root: `${type}:${id}`, direction, include_inactive: true, max_depth: depth });
  const refs = (res) => (res.body.nodes || []).map((n) => n.node_ref).sort();
  const edgeTypes = (res) => [...new Set((res.body.edges || []).map((e) => e.relationship_type))].sort();
  const ref = (type, id) => `${type}:${id}`;

  before(async () => {
    h = await startAccessHarness({ prefix: "procth", grants: GRANTS });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/procurement`, { enabled: true, source: "contract" })).status, 200);
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    const t = h.tenant; const org = h.DESIGN;
    ids.item = Number(run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, 'TH-A', 'TH-A', 'PART', 'RELEASED')", [t, org]).lastInsertId);
    ids.vendor = Number(run(h.db, "INSERT INTO mes_vendors (tenant_id, organization_id, code, name, status) VALUES (?, ?, 'TH-V1', 'Vendor', 'QUALIFIED')", [t, org]).lastInsertId);
    ids.req = Number(run(h.db, "INSERT INTO proc_requisitions (tenant_id, organization_id, number, title, status, currency) VALUES (?, ?, 'REQ-TH1', 'Parts', 'APPROVED', 'INR')", [t, org]).lastInsertId);
    ids.reqLine = Number(run(h.db, "INSERT INTO proc_requisition_lines (tenant_id, requisition_id, line_no, item_id, quantity) VALUES (?, ?, 1, ?, 10)", [t, ids.req, ids.item]).lastInsertId);
    ids.po = Number(run(h.db, "INSERT INTO proc_orders (tenant_id, organization_id, number, vendor_id, status, currency, sent_at) VALUES (?, ?, 'PO-TH1', ?, 'SENT', 'INR', '2026-12-01 10:00:00')", [t, org, ids.vendor]).lastInsertId);
    ids.poLine = Number(run(h.db, "INSERT INTO proc_order_lines (tenant_id, order_id, line_no, item_id, quantity, unit_price_minor, requisition_line_id) VALUES (?, ?, 1, ?, 10, 100, ?)", [t, ids.po, ids.item, ids.reqLine]).lastInsertId);
    ids.lot = Number(run(h.db, "INSERT INTO mes_lots (tenant_id, organization_id, item_id, lot_number, quantity_initial, quantity_remaining, source) VALUES (?, ?, ?, 'TH-LOT', 10, 10, 'RECEIVED')", [t, org, ids.item]).lastInsertId);
    run(h.db, "INSERT INTO mes_purchase_receipts (tenant_id, order_id, order_line_id, item_id, lot_id, quantity) VALUES (?, ?, ?, ?, ?, 10)", [t, ids.po, ids.poLine, ids.item, ids.lot]);
    ids.inv = Number(run(h.db, "INSERT INTO proc_invoices (tenant_id, organization_id, number, vendor_id, vendor_invoice_number, invoice_date, currency, status) VALUES (?, ?, 'INV-TH1', ?, 'V-1', '2026-12-02', 'INR', 'ROUTED')", [t, org, ids.vendor]).lastInsertId);
    run(h.db, "INSERT INTO proc_invoice_lines (tenant_id, invoice_id, line_no, order_id, order_line_id, quantity) VALUES (?, ?, 1, ?, ?, 10)", [t, ids.inv, ids.po, ids.poLine]);
  });
  after(() => h?.close());

  test("from an order the thread reaches its vendor, item, requisition, the lot received and the invoice", async () => {
    const res = await traverse("designer", "proc_order", ids.po);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    for (const wanted of [ref("proc_order", ids.po), ref("mes_vendor", ids.vendor), ref("pdm_item", ids.item), ref("proc_requisition", ids.req), ref("mes_lot", ids.lot), ref("proc_invoice", ids.inv)]) assert.ok(refs(res).includes(wanted), `${wanted} in ${refs(res)}`);
    for (const wanted of ["proc.order.with", "proc.order.buys", "proc.order.fulfils", "proc.order.received", "proc.invoice.bills"]) assert.ok(edgeTypes(res).includes(wanted), `${wanted} in ${edgeTypes(res)}`);
  });

  test("it is found from the other end too: from the lot to the order, from the invoice to the vendor, from the requisition to the order", async () => {
    assert.ok(refs(await traverse("designer", "mes_lot", ids.lot, "BOTH", 1)).includes(ref("proc_order", ids.po)));
    assert.ok(refs(await traverse("designer", "proc_invoice", ids.inv, "BOTH", 2)).includes(ref("mes_vendor", ids.vendor)));
    assert.ok(refs(await traverse("designer", "proc_requisition", ids.req, "BOTH", 1)).includes(ref("proc_order", ids.po)));
    assert.ok(refs(await traverse("designer", "mes_vendor", ids.vendor, "BOTH", 1)).includes(ref("proc_order", ids.po)));
  });

  test("a caller without the order permission does not see the order node", async () => {
    const res = await traverse("nobody", "mes_lot", ids.lot, "BOTH", 2);
    assert.ok(!refs(res).includes(ref("proc_order", ids.po)));
  });
});
