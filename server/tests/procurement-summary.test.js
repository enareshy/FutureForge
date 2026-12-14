process.env.FILE_STORAGE_PROVIDER = "memory";

// Stored spend summaries: the summary and the live read must give the same figures, for every grouping and for periods that start or end inside a month.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { queryAll, run } from "../db.js";
import * as roles from "../services/roles.js";
import { lastSettledMonth, splitPeriod } from "../services/procurement/summary.js";
import { startAccessHarness } from "./access-harness.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = { "iam.procurement.overview": ["read"], "iam.procurement.admin": ALL, "iam.procurement.vendors": ALL, "iam.procurement.orders": ALL, "iam.procurement.invoices": ALL, "iam.procurement.analytics": ["read"], "iam.mes-core.overview": ["read"], "iam.pdm.items": ["read"] };

describe("Procurement stored summaries", () => {
  let h;
  const api = (method, path, body) => h.api("designer", method, `/api/v1/procurement${path}`, body);

  before(async () => {
    h = await startAccessHarness({ prefix: "procsum", grants: GRANTS });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/procurement`, { enabled: true, source: "contract" })).status, 200);
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    // The designer may read analytics everywhere (a grant for all departments), which is what lets the summary answer.
    const everywhere = roles.createRole(h.db, { code: "procsum.everywhere", name: "Everywhere", description: "" }, null, null);
    for (const row of queryAll(h.db, "SELECT p.id FROM permissions p JOIN resources r ON r.id = p.resource_id WHERE r.code = 'iam.procurement.analytics' AND p.action = 'read'")) {
      run(h.db, "INSERT INTO role_permissions (role_id, permission_id, effect, organization_id) VALUES (?, ?, 'allow', 0)", [everywhere.id, row.id]);
    }
    roles.assignUserRole(h.db, h.people.designer.id, everywhere.id, 0, null, null);
    const t = h.tenant; const org = h.DESIGN;
    run(h.db, `INSERT INTO mes_vendors (tenant_id, organization_id, code, name, status) SELECT ?, ?, 'SUM-' || g, 'Summary vendor ' || g, 'QUALIFIED' FROM generate_series(1, 4) g`, [t, org]);
    run(h.db, `INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) SELECT ?, ?, 'SI-' || g, 'Summary item ' || g, 'PART', 'RELEASED' FROM generate_series(1, 6) g`, [t, org]);
    run(h.db, `INSERT INTO proc_orders (tenant_id, organization_id, number, vendor_id, mode, status, currency, subtotal_minor, tax_minor, total_minor, source_kind, created_at, approved_at, updated_at)
      SELECT ?, ?, 'PO-S' || g, v.id, 'PLATFORM', 'SENT', CASE WHEN g % 5 = 0 THEN 'USD' ELSE 'INR' END, 0, 0, 0, 'MANUAL', (d || ' 08:00:00')::timestamptz, (d || ' 09:00:00')::timestamptz, (d || ' 09:00:00')::timestamptz
        FROM generate_series(1, 120) g
        JOIN LATERAL (SELECT '2025-' || lpad((1 + g % 12)::text, 2, '0') || '-' || lpad((1 + g % 27)::text, 2, '0') AS d) dd ON true
        JOIN LATERAL (SELECT id FROM mes_vendors WHERE tenant_id = ? AND code = 'SUM-' || (1 + g % 4)) v ON true`, [t, org, t]);
    run(h.db, `INSERT INTO proc_order_lines (tenant_id, order_id, line_no, kind, item_id, quantity, uom, unit_price_minor, line_total_minor, received_quantity)
      SELECT o.tenant_id, o.id, n, 'ITEM', i.id, 10, 'EA', 1000 + n * 100, (1000 + n * 100) * 10, 5 FROM proc_orders o CROSS JOIN generate_series(1, 2) n
        JOIN LATERAL (SELECT id FROM pdm_items WHERE tenant_id = o.tenant_id AND item_number = 'SI-' || (1 + (o.id + n) % 6)) i ON true WHERE o.tenant_id = ?`, [t]);
    run(h.db, `INSERT INTO mes_purchase_receipts (tenant_id, order_id, order_line_id, item_id, quantity, uom, received_at)
      SELECT l.tenant_id, l.order_id, l.id, l.item_id, 5, 'EA', (o.approved_at::date + 10 + time '10:00')::timestamptz FROM proc_order_lines l JOIN proc_orders o ON o.id = l.order_id WHERE l.tenant_id = ?`, [t]);
    run(h.db, `INSERT INTO proc_invoices (tenant_id, organization_id, receiving_site_id, number, vendor_id, vendor_invoice_number, invoice_date, due_date, currency, subtotal_minor, tax_minor, total_minor, status, match_status)
      SELECT o.tenant_id, o.organization_id, o.organization_id, 'INV-' || o.number, o.vendor_id, 'V-' || o.number, to_char(o.approved_at::date + 20, 'YYYY-MM-DD'), to_char(o.approved_at::date + 50, 'YYYY-MM-DD'), o.currency, 0, 0, 0, 'ROUTED', 'MATCHED' FROM proc_orders o WHERE o.tenant_id = ? AND o.id % 3 = 0`, [t]);
    run(h.db, `INSERT INTO proc_invoice_lines (tenant_id, invoice_id, line_no, order_id, order_line_id, quantity, unit_price_minor, line_total_minor)
      SELECT i.tenant_id, i.id, l.line_no, l.order_id, l.id, l.quantity, l.unit_price_minor, l.line_total_minor FROM proc_invoices i JOIN proc_orders o ON 'INV-' || o.number = i.number JOIN proc_order_lines l ON l.order_id = o.id WHERE i.tenant_id = ?`, [t]);
    run(h.db, "INSERT INTO proc_exchange_rates (tenant_id, from_currency, to_currency, rate, effective_on) VALUES (?, 'USD', 'INR', 83, '2025-01-01')", [t]);
  });
  after(() => h?.close());

  const strip = (b) => ({ items: b.items, total: b.total });

  test("the split keeps whole settled months for the summary and the edges live", () => {
    const now = new Date("2026-12-06T00:00:00Z");
    assert.equal(lastSettledMonth(now), "2026-09");
    assert.deepEqual(splitPeriod("2025-01-01", "2025-12-31", now), { months: ["2025-01", "2025-02", "2025-03", "2025-04", "2025-05", "2025-06", "2025-07", "2025-08", "2025-09", "2025-10", "2025-11", "2025-12"], live: [] }); // 2025 is long settled
    const edge = splitPeriod("2025-01-15", "2025-03-10", now);
    assert.deepEqual(edge.months, ["2025-02"]);
    assert.deepEqual(edge.live, [["2025-01-15", "2025-01-31"], ["2025-03-01", "2025-03-10"]]);
    assert.deepEqual(splitPeriod("2026-11-01", "2026-11-30", now), { months: [], live: [["2026-11-01", "2026-11-30"]] });
    assert.deepEqual(splitPeriod("2026-08-01", "2026-12-06", now).months, ["2026-08", "2026-09"]);
  });

  test("every grouping gives the same figures from the summary as from the records", async () => {
    for (const range of ["from=2025-01-01&to=2025-12-31", "from=2025-02-10&to=2025-10-20"]) {
      for (const group of ["vendor", "item", "month", "department", "category"]) {
        const live = await api("GET", `/analytics/spend?${range}&group=${group}&source=live`);
        const stored = await api("GET", `/analytics/spend?${range}&group=${group}&source=summary`);
        assert.equal(live.status, 200); assert.equal(stored.status, 200, JSON.stringify(stored.body));
        assert.equal(live.body.source, "live");
        assert.equal(stored.body.source, "summary", `${group} ${range}`);
        assert.ok(stored.body.items.length > 0);
        assert.deepEqual(strip(stored.body), strip(live.body), `${group} ${range}`);
      }
    }
    const one = await api("GET", "/analytics/spend?from=2025-01-01&to=2025-12-31&group=item&vendor=SUM-2&source=summary");
    const live = await api("GET", "/analytics/spend?from=2025-01-01&to=2025-12-31&group=item&vendor=SUM-2&source=live");
    assert.deepEqual(strip(one.body), strip(live.body));
  });

  test("a late change shows after the month is rebuilt, and the status lists the built months", async () => {
    const before = await api("GET", "/analytics/spend?from=2025-03-01&to=2025-03-31&group=vendor&source=summary");
    run(h.db, "UPDATE proc_order_lines SET line_total_minor = line_total_minor + 100000 WHERE order_id IN (SELECT id FROM proc_orders WHERE tenant_id = ? AND to_char(approved_at AT TIME ZONE 'UTC', 'YYYY-MM') = '2025-03')", [h.tenant]);
    const stale = await api("GET", "/analytics/spend?from=2025-03-01&to=2025-03-31&group=vendor&source=summary");
    assert.deepEqual(strip(stale.body), strip(before.body), "the summary keeps what it was built with");
    const rebuilt = await api("POST", "/analytics/summaries/rebuild", { months: ["2025-03"] });
    assert.equal(rebuilt.status, 200); assert.deepEqual(rebuilt.body.rebuilt, ["2025-03"]);
    const fresh = await api("GET", "/analytics/spend?from=2025-03-01&to=2025-03-31&group=vendor&source=summary");
    const live = await api("GET", "/analytics/spend?from=2025-03-01&to=2025-03-31&group=vendor&source=live");
    assert.deepEqual(strip(fresh.body), strip(live.body));
    assert.ok(fresh.body.total.ordered_minor > before.body.total.ordered_minor);
    const status = await api("GET", "/analytics/summaries");
    assert.equal(status.status, 200);
    assert.ok(status.body.months.some((m) => m.month === "2025-03"));
    assert.equal(status.body.used_by_default, false);
    assert.equal((await api("POST", "/analytics/summaries/rebuild", { months: ["March"] })).status, 422);
  });
});
