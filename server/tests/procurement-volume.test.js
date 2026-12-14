process.env.FILE_STORAGE_PROVIDER = "memory";

// Volume check (docs/PROCUREMENT_PHASE10.md). Seeds a realistic year of purchasing straight into the tables and times the screens and figures people
// wait for. It is slow to seed, so it only runs when PROC_VOLUME=1 (PROC_VOLUME_ORDERS sets the size, default 20000 orders with three lines each).
// The budgets are for a laptop-class database, per call; a failure means a query needs an index or a rewrite.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { run } from "../db.js";
import { startAccessHarness } from "./access-harness.js";

const ON = process.env.PROC_VOLUME === "1";
const ORDERS = Number(process.env.PROC_VOLUME_ORDERS || 20000);
const VENDORS = 200;
const ITEMS = 500;
const BUDGET_MS = Number(process.env.PROC_VOLUME_BUDGET_MS || 3000);
const ALL = ["read", "create", "update", "delete"];
const GRANTS = {
  "iam.procurement.overview": ["read"], "iam.procurement.admin": ALL, "iam.procurement.vendors": ALL, "iam.procurement.vendor-portal": ALL, "iam.procurement.sourcing": ALL,
  "iam.procurement.agreements": ALL, "iam.procurement.orders": [...ALL, "execute"], "iam.procurement.receipts": ["read", "update", "execute"], "iam.procurement.invoices": ALL,
  "iam.procurement.analytics": ["read"], "iam.mes-core.overview": ["read"], "iam.pdm.items": ["read"],
};

describe("Procurement volume", { skip: !ON }, () => {
  let h;
  const timings = [];
  const api = (method, path, body) => h.api("designer", method, `/api/v1/procurement${path}`, body);
  const timed = async (name, fn, { status = 200 } = {}) => {
    const t0 = performance.now();
    const res = await fn();
    const ms = Math.round(performance.now() - t0);
    timings.push([name, ms]);
    assert.equal(res.status, status, `${name}: ${JSON.stringify(res.body).slice(0, 200)}`);
    assert.ok(ms <= BUDGET_MS, `${name} took ${ms} ms, over the ${BUDGET_MS} ms budget`);
    return res;
  };

  before(async () => {
    h = await startAccessHarness({ prefix: "procvol", grants: GRANTS });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/procurement`, { enabled: true, source: "contract" })).status, 200);
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    const t = h.tenant; const org = h.DESIGN;
    const t0 = performance.now();
    run(h.db, `INSERT INTO mes_vendors (tenant_id, organization_id, code, name, status) SELECT ?, ?, 'VOL-' || lpad(g::text, 4, '0'), 'Volume vendor ' || g, 'QUALIFIED' FROM generate_series(1, ?) g`, [t, org, VENDORS]);
    run(h.db, `INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) SELECT ?, ?, 'VI-' || lpad(g::text, 4, '0'), 'Volume item ' || g, 'PART', 'RELEASED' FROM generate_series(1, ?) g`, [t, org, ITEMS]);
    // A year of orders, spread over the last 360 days; one in ten cancelled, the rest sent; each order has three lines.
    run(
      h.db,
      `INSERT INTO proc_orders (tenant_id, organization_id, number, vendor_id, mode, status, currency, subtotal_minor, tax_minor, total_minor, source_kind, created_at, submitted_at, approved_at, sent_at, acknowledged_at, closed_at, updated_at)
       SELECT ?, ?, 'PO-' || lpad(g::text, 7, '0'), v.id, 'PLATFORM', CASE WHEN g % 10 = 0 THEN 'CANCELLED' WHEN g % 3 = 0 THEN 'RECEIVED' ELSE 'SENT' END, 'INR', 300000, 0, 300000, 'MANUAL',
              (d || ' 08:00:00')::timestamptz, (d || ' 09:00:00')::timestamptz, (d || ' 17:00:00')::timestamptz, (d || ' 18:00:00')::timestamptz, CASE WHEN g % 5 = 0 THEN NULL ELSE (d || ' 20:00:00')::timestamptz END, CASE WHEN g % 3 = 0 THEN (d || ' 23:00:00')::timestamptz ELSE NULL END, (d || ' 23:00:00')::timestamptz
         FROM generate_series(1, ?) g
         JOIN LATERAL (SELECT to_char(current_date - ((g * 7) % 360), 'YYYY-MM-DD') AS d) dd ON true
         JOIN LATERAL (SELECT id FROM mes_vendors WHERE tenant_id = ? AND code = 'VOL-' || lpad(((g % ?) + 1)::text, 4, '0')) v ON true`,
      [t, org, ORDERS, t, VENDORS]
    );
    run(
      h.db,
      `INSERT INTO proc_order_lines (tenant_id, order_id, line_no, kind, item_id, quantity, uom, unit_price_minor, line_total_minor, received_quantity)
       SELECT o.tenant_id, o.id, n, 'ITEM', i.id, 10, 'EA', 8000 + ((o.id + n) % 5) * 1000, (8000 + ((o.id + n) % 5) * 1000) * 10, CASE WHEN o.status = 'RECEIVED' THEN 10 WHEN o.id % 2 = 0 THEN 4 ELSE 0 END
         FROM proc_orders o CROSS JOIN generate_series(1, 3) n
         JOIN LATERAL (SELECT id FROM pdm_items WHERE tenant_id = o.tenant_id AND item_number = 'VI-' || lpad((((o.id * 3 + n) % ?) + 1)::text, 4, '0')) i ON true
        WHERE o.tenant_id = ? AND o.number LIKE 'PO-%'`,
      [ITEMS, t]
    );
    run(h.db, `INSERT INTO proc_order_schedules (tenant_id, order_line_id, due_date, quantity, confirmed_date, received_quantity) SELECT l.tenant_id, l.id, to_char(current_date - (((l.id * 5) % 340)::int) + 20, 'YYYY-MM-DD'), l.quantity, NULL, l.received_quantity FROM proc_order_lines l WHERE l.tenant_id = ?`, [t]);
    run(
      h.db,
      `INSERT INTO mes_purchase_receipts (tenant_id, order_id, order_line_id, item_id, quantity, uom, received_at)
       SELECT l.tenant_id, l.order_id, l.id, l.item_id, l.received_quantity, 'EA', (current_date - (((l.id * 5) % 340)::int) + 22 + time '10:00')::timestamptz FROM proc_order_lines l WHERE l.tenant_id = ? AND l.received_quantity > 0`,
      [t]
    );
    run(
      h.db,
      `INSERT INTO proc_invoices (tenant_id, organization_id, receiving_site_id, number, vendor_id, vendor_invoice_number, invoice_date, due_date, currency, subtotal_minor, tax_minor, total_minor, status, match_status, routed_at)
       SELECT o.tenant_id, o.organization_id, o.organization_id, 'INV-' || lpad(o.id::text, 7, '0'), o.vendor_id, 'VI-' || o.id, to_char(current_date - ((o.id % 300)::int), 'YYYY-MM-DD'), to_char(current_date - ((o.id % 300)::int) + 30, 'YYYY-MM-DD'), 'INR', 300000, 0, 300000,
              CASE WHEN o.id % 4 = 0 THEN 'PAID' ELSE 'ROUTED' END, CASE WHEN o.id % 9 = 0 THEN 'MISMATCH' ELSE 'MATCHED' END, (current_date - ((o.id % 300)::int) + time '12:00')::timestamptz
         FROM proc_orders o WHERE o.tenant_id = ? AND o.status <> 'CANCELLED' AND o.id % 3 <> 1`,
      [t]
    );
    run(
      h.db,
      `INSERT INTO proc_invoice_lines (tenant_id, invoice_id, line_no, order_id, order_line_id, quantity, unit_price_minor, line_total_minor)
       SELECT i.tenant_id, i.id, l.line_no, l.order_id, l.id, l.quantity, l.unit_price_minor, l.line_total_minor FROM proc_invoices i JOIN proc_orders o ON o.number = 'PO-' || substr(i.number, 5) JOIN proc_order_lines l ON l.order_id = o.id WHERE i.tenant_id = ?`,
      [t]
    );
    run(h.db, "ANALYZE");
    console.log(`seeded ${ORDERS} orders in ${Math.round(performance.now() - t0)} ms`);
    // The long seed leaves the harness's pooled connection idle until the server closes it; the first call after it may be reset, so open a fresh one.
    for (let i = 0; i < 3; i += 1) { try { await api("GET", "/vendors?pageSize=1"); break; } catch { /* retry on a new connection */ } }
  });
  after(() => {
    console.log("\nVolume timings (ms):\n" + timings.map(([n, ms]) => `  ${String(ms).padStart(6)}  ${n}`).join("\n"));
    h?.close();
  });

  test("lists and lookups stay quick", async () => {
    await timed("vendors list", () => api("GET", "/vendors?pageSize=50"));
    await timed("orders list (first page)", () => api("GET", "/orders?pageSize=50"));
    await timed("orders list (a late page)", () => api("GET", `/orders?page=${Math.floor(ORDERS / 50) - 2}&pageSize=50`));
    await timed("orders search by number", () => api("GET", "/orders?q=PO-000150"));
    await timed("orders of one vendor", () => api("GET", "/orders?vendor=VOL-0007&pageSize=50"));
    await timed("late and open orders view", () => api("GET", "/orders?view=late&pageSize=50"));
    await timed("invoices list", () => api("GET", "/invoices?view=open&pageSize=50"));
    await timed("invoices on hold or mismatched", () => api("GET", "/invoices?view=mismatch&pageSize=50"));
    await timed("received, not invoiced", () => api("GET", "/invoices/received-not-invoiced"));
    await timed("one order in full", () => api("GET", "/orders/PO-0000150"));
  });

  test("the analytics answer over a year of purchasing", async () => {
    const year = "from=" + new Date(Date.now() - 360 * 86400000).toISOString().slice(0, 10) + "&to=" + new Date().toISOString().slice(0, 10);
    for (const group of ["vendor", "item", "month", "department", "category"]) await timed(`spend by ${group}`, () => api("GET", `/analytics/spend?${year}&group=${group}`));
    await timed("open commitments", () => api("GET", "/analytics/commitments"));
    await timed("savings", () => api("GET", `/analytics/savings?${year}`));
    await timed("cycle times", () => api("GET", `/analytics/cycle-times?${year}`));
    await timed("vendor scorecards (all vendors)", () => api("GET", `/analytics/vendors?${year}`));
    await timed("one vendor's trend over 12 months", () => api("GET", "/analytics/vendors/VOL-0007/trend?months=12"));
    await timed("cheapest vendors for an item", () => api("GET", "/analytics/items/VI-0007/cheapest-vendors"));
    await timed("trace of an order", () => api("GET", "/analytics/trace/orders/PO-0000150"));
  });

  test("the supplier portal answers a vendor with a long history", async () => {
    const inv = await api("POST", "/portal/vendors/VOL-0007/users", { email: "vol@vendor.example", display_name: "Vol" });
    assert.equal(inv.status, 201);
    const sign = await h.raw("POST", "/api/v1/portal/accept", { token: inv.body.invite_token, password: "correct-horse-battery" });
    const headers = { "X-Portal-Token": sign.body.token };
    const portal = (path) => h.raw("GET", `/api/v1/portal${path}`, null, headers);
    const orders = await timed("portal: my orders", () => portal("/orders"));
    assert.ok(orders.body.items.length > 0);
    await timed("portal: one order", () => portal(`/orders/${orders.body.items[0].number}`));
    await timed("portal: my invoices", () => portal("/invoices"));
    await timed("portal: my requests for quotation", () => portal("/rfqs"));
  });
});
