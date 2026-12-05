process.env.FILE_STORAGE_PROVIDER = "memory";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { run } from "../db.js";
import { startAccessHarness } from "./access-harness.js";
import { AI_SYNC_EVENT_TYPES } from "../services/ai-sync/index.js";
import { backfillTenant } from "../services/ai-sync/backfill.js";
import { DRIFT_KINDS, enterpriseCounts } from "../services/ai-sync/drift.js";
import { snapshotFor } from "../services/ai-sync/snapshots.js";
import { PROCUREMENT_EVENT_TYPES } from "../services/procurement/constants.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = { "iam.procurement.overview": ["read"], "iam.procurement.requisitions": ALL, "iam.mes-core.overview": ["read"], "iam.pdm.items": ["read"] };

describe("AI sync of purchasing records (enterprise side)", () => {
  let h;
  const ev = (type, id) => ({ event_type_code: type, tenant_id: h.tenant, source_object_id: id, source_module: "procurement" });
  const ids = {};

  before(async () => {
    h = await startAccessHarness({ prefix: "aisyncpr", grants: GRANTS });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/procurement`, { enabled: true, source: "contract" })).status, 200);
    const t = h.tenant; const org = h.DESIGN;
    ids.item = Number(run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, 'AS-A', 'AS-A', 'PART', 'RELEASED')", [t, org]).lastInsertId);
    ids.vendor = Number(run(h.db, "INSERT INTO mes_vendors (tenant_id, organization_id, code, name, status) VALUES (?, ?, 'AS-V1', 'Vendor', 'QUALIFIED')", [t, org]).lastInsertId);
    const made = await h.api("designer", "POST", "/api/v1/procurement/requisitions", { title: "Parts", source_kind: "SHORTAGE", lines: [{ item: "AS-A", quantity: 10, price_minor: 500 }] });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    ids.req = made.body.id;
    await h.api("designer", "POST", "/api/v1/procurement/requisitions", { title: "A template", is_template: true, lines: [{ item: "AS-A", quantity: 1 }] });
    ids.po = Number(run(h.db, "INSERT INTO proc_orders (tenant_id, organization_id, number, vendor_id, status, currency, subtotal_minor, total_minor, notes, sent_at) VALUES (?, ?, 'PO-AS1', ?, 'SENT', 'INR', 5000, 5000, 'internal remark', '2026-12-01 10:00:00')", [t, org, ids.vendor]).lastInsertId);
    const line = Number(run(h.db, "INSERT INTO proc_order_lines (tenant_id, order_id, line_no, item_id, quantity, unit_price_minor, received_quantity) VALUES (?, ?, 1, ?, 10, 500, 4)", [t, ids.po, ids.item]).lastInsertId);
    ids.inv = Number(run(h.db, "INSERT INTO proc_invoices (tenant_id, organization_id, number, vendor_id, vendor_invoice_number, invoice_date, currency, total_minor, status, hold, hold_reason, notes, tds_minor, finance_reference, payment_reference) VALUES (?, ?, 'INV-AS1', ?, 'V-9', '2026-12-02', 'INR', 5000, 'PAID', true, 'Price differs', 'secret note', 50, 'FIN-1', 'UTR-1')", [t, org, ids.vendor]).lastInsertId);
    run(h.db, "INSERT INTO proc_invoice_lines (tenant_id, invoice_id, line_no, order_id, order_line_id, quantity) VALUES (?, ?, 1, ?, ?, 4)", [t, ids.inv, ids.po, line]);
  });
  after(() => h?.close());

  test("every purchasing event the AI consumes is a registered procurement event type", () => {
    const proc = AI_SYNC_EVENT_TYPES.filter((t) => t.startsWith("Proc") && !t.startsWith("ProcPortal") && !t.startsWith("ProcReceipt") && !t.startsWith("ProcReturn") && !t.startsWith("ProcOutside"));
    assert.equal(proc.length, 14);
    const registered = new Set(PROCUREMENT_EVENT_TYPES.map((t) => t.code));
    for (const type of proc) assert.ok(registered.has(type), `${type} is not a procurement event type`);
  });

  test("snapshots carry a fixed status vocabulary and the customer's own wording, and nothing internal", () => {
    const req = snapshotFor(h.db, ev("ProcRequisitionApproved", ids.req));
    assert.deepEqual([req.number, req.status, req.status_label, req.source_kind, req.total_minor], [req.number, "DRAFT", "Draft", "SHORTAGE", 5000]);
    assert.deepEqual(req.lines, [{ item_number: "AS-A", quantity: 10, uom: "EA" }]);
    const po = snapshotFor(h.db, ev("ProcOrderChanged", ids.po));
    assert.deepEqual([po.number, po.status, po.vendor, po.lines], ["PO-AS1", "OPEN", "AS-V1", [{ item_number: "AS-A", quantity: 10, received: 4 }]]);
    assert.equal(JSON.stringify(po).includes("internal remark"), false, "order notes are not sent");
    const inv = snapshotFor(h.db, ev("ProcInvoicePaid", ids.inv));
    assert.deepEqual([inv.status, inv.orders, inv.on_hold, inv.vendor], ["DONE", ["PO-AS1"], true, "AS-V1"]);
    const text = JSON.stringify(inv);
    for (const secret of ["Price differs", "secret note", "FIN-1", "UTR-1", "tds"]) assert.equal(text.includes(secret), false, `${secret} is not sent`);
    assert.equal(snapshotFor(h.db, ev("ProcOrderChanged", 999999)), null, "a record that has gone has no snapshot");
  });

  test("a template is not a record, and a backfill sends requisitions, then orders, then invoices with the counts the drift check expects", async () => {
    const sent = [];
    const summary = await backfillTenant(h.db, h.tenant, { config: {}, send: async (e, snapshot) => (sent.push({ e, snapshot }), { duplicate: false }) });
    assert.deepEqual([summary.proc_requisitions, summary.proc_orders, summary.proc_invoices], [1, 1, 1]);
    const kinds = sent.filter((x) => x.e.source_module === "procurement").map((x) => x.e.source_object_type);
    assert.deepEqual(kinds, ["proc_requisition", "proc_order", "proc_invoice"]);
    const counts = enterpriseCounts(h.db, h.tenant);
    assert.deepEqual([counts.proc_requisitions, counts.proc_orders, counts.proc_invoices], [1, 1, 1]);
    for (const kind of ["proc_requisitions", "proc_orders", "proc_invoices"]) assert.ok(DRIFT_KINDS.includes(kind));
  });
});
