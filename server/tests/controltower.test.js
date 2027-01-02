process.env.FILE_STORAGE_PROVIDER = "memory";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { queryAll, queryOne, run } from "../db.js";
import { startAccessHarness } from "./access-harness.js";
import { agedLight, DEPARTMENTS } from "../services/controltower/tower.ts";

// D11: the control tower and the engineering view. A tile's number is the number the department's own screen lists (each test asks that screen's own endpoint),
// the light is how long something has waited by the customer's limits, a late order carries the cause (a supplier's later date), and an engineering change finds the
// orders that use the changed part. Reading the tower writes nothing.

const ALL = ["read", "create", "update", "delete"];
const GRANTS = {
  "iam.mes-core.overview": ["read"], "iam.mes-core.factory": ALL, "iam.mes-core.resources": ALL, "iam.mes-core.plans": ALL, "iam.mes-core.work-orders": ALL, "iam.mes-core.dispatch": ALL,
  "iam.mes-core.execution": ["read", "create", "update"], "iam.mes-core.inventory": ALL, "iam.mes-core.material-requests": ALL,
  "iam.pdm.overview": ["read"], "iam.pdm.items": ALL, "iam.bom.boms": ["read"], "iam.bom.revisions": ["read"], "iam.bom.whereused": ["read"], "iam.change.overview": ["read"], "iam.change.orders": ["read"], "iam.change.affected-items": ["read"],
  "iam.advanced-planning.overview": ["read"], "iam.advanced-planning.admin": ALL, "iam.advanced-planning.runs": ALL, "iam.advanced-planning.previews": ALL, "iam.advanced-planning.demand": ALL,
  "iam.sales.quotes": ["read"], "iam.procurement.requisitions": ["read"], "iam.procurement.receipts": ["read"], "iam.procurement.orders": ["read"], "iam.manufacturing-quality.issues": ["read"],
};
const DAY = 86400000;
const iso = (offsetDays) => new Date(Date.now() + offsetDays * DAY).toISOString().slice(0, 10);

describe("D11: control tower and engineering view", { timeout: 300000 }, () => {
  let h, t, plan, asm, comp, other, acmeDemand, bomRev, change, vendor, po, workOrders;
  const ap = (who, method, path, body) => h.api(who, method, `/api/v1/advanced-planning${path}`, body);
  const tower = async () => (await ap("designer", "GET", "/control-tower")).body;
  const tile = async (key) => (await tower()).departments.find((d) => d.key === key);
  const WATCHED = ["mes_work_orders", "mes_dispatch_lists", "plan_alerts", "ap_planned_orders", "sales_quotes", "pdm_items", "change_orders", "mes_stock_movements", "proc_orders", "quality_issues", "plan_previews"];
  const counts = () => Object.fromEntries(WATCHED.map((n) => [n, queryOne(h.db, `SELECT count(*) AS n FROM ${n}`).n]));

  const item = (number, name, objectId, extra = {}) => queryOne(h.db, "INSERT INTO pdm_items (tenant_id, item_number, name, object_id, attributes_json) VALUES (?, ?, ?, ?, ?::jsonb) RETURNING id", [t, number, name, objectId, JSON.stringify(extra)]).id;

  before(async () => {
    h = await startAccessHarness({ prefix: "d11tower", grants: GRANTS });
    t = h.tenant;
    for (const m of ["mes_core", "advanced_planning", "procurement", "sales", "manufacturing_quality", "pdm", "bom", "change_management"]) {
      assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${t}/modules/${m}`, { enabled: true, source: "contract" })).status, 200, m);
    }
    // parts: an assembly built from a component, and a part nothing uses
    asm = item("D11-ASM", "Pump assembly", 910001);
    comp = item("D11-COMP", "Impeller casting", 910002);
    other = item("D11-OTHER", "Unrelated part", 910003);
    const bom = queryOne(h.db, "INSERT INTO bom_headers (tenant_id, organization_id, bom_number, name, bom_type, owner_object_id, status) VALUES (?, ?, 'MBOM-D11-ASM', 'Pump assembly', 'MBOM', 910001, 'RELEASED') RETURNING id", [t, h.DESIGN]).id;
    bomRev = queryOne(h.db, "INSERT INTO bom_revisions (tenant_id, organization_id, bom_id, revision_number, status) VALUES (?, ?, ?, 'A', 'RELEASED') RETURNING id", [t, h.DESIGN, bom]).id;
    run(h.db, "UPDATE bom_headers SET current_revision_id = ? WHERE id = ?", [bomRev, bom]);
    run(h.db, "INSERT INTO bom_lines (tenant_id, bom_revision_id, parent_object_id, parent_object_type, child_object_id, child_object_type, quantity, uom, usage) VALUES (?, ?, '910001', 'pdm_item', '910002', 'pdm_item', 2, 'EA', 'MANUFACTURING')", [t, bomRev]);

    // a process plan and work orders: one for the assembly (late), one for the unrelated part
    const mes = (method, path, body) => h.api("designer", method, `/api/v1/mes-core${path}`, body);
    const site = (await mes("POST", "/factory/nodes", { node_type: "SITE", code: "D11-SITE", name: "Site", time_zone: "Asia/Kolkata" })).body;
    const area = (await mes("POST", "/factory/nodes", { node_type: "AREA", code: "D11-HALL", name: "Hall", parent_id: site.id, organization_id: h.DESIGN })).body;
    const prodLine = (await mes("POST", "/factory/nodes", { node_type: "LINE", code: "D11-L1", name: "Line", parent_id: area.id })).body;
    const cell = (await mes("POST", "/factory/nodes", { node_type: "CELL", code: "D11-C1", name: "Cell", parent_id: prodLine.id })).body;
    const bopId = Number(run(h.db, "INSERT INTO bom_headers (tenant_id, organization_id, bom_number, name, bom_type, status) VALUES (?, ?, 'BOP-D11', 'BOP', 'BOP', 'RELEASED')", [t, h.DESIGN]).lastInsertId);
    plan = (await mes("POST", "/process-plans", { code: "D11-PLAN", name: "Pump", mbom_revision_id: bomRev, bop_bom_id: bopId })).body;
    assert.ok(plan.id, JSON.stringify(plan));
    await mes("POST", `/process-plans/${plan.id}/operations`, { name: "Make", node_id: cell.id, run_minutes_per_unit: 1 });
    await mes("POST", `/process-plans/${plan.id}/operations/OP10/resources`, { resource_type: "OPERATOR" });
    assert.equal((await mes("POST", `/process-plans/${plan.id}/release`)).status, 200);
    workOrders = [];
    for (const [qty, itemId, due] of [[10, asm, iso(-3)], [5, other, iso(10)]]) {
      const wo = (await h.api("designer", "POST", "/api/v1/mes-core/work-orders", { plan: plan.code, quantity: qty, due_date: due })).body;
      assert.ok(wo.id, JSON.stringify(wo));
      run(h.db, "UPDATE mes_work_orders SET status = 'RELEASED', item_id = ?, mbom_revision_id = ?, customer = 'Acme', reference = ? WHERE id = ?", [itemId, itemId === asm ? bomRev : null, itemId === asm ? "CO-D11-1" : "", wo.id]);
      workOrders.push({ ...wo, itemId });
    }

    // customer demand, a planned order pegged to it, supply for the component from a supplier whose date moved later (the D5 supplier delay)
    acmeDemand = queryOne(h.db, "INSERT INTO ap_demand (tenant_id, number, external_ref, customer, item_id, quantity, due_date, status) VALUES (?, 'CO-D11-1', 'CO-D11-1', 'Acme', ?, 10, ?, 'OPEN') RETURNING id", [t, asm, iso(7)]).id;
    run(h.db, "INSERT INTO ap_planned_orders (tenant_id, kind, item_id, quantity, due_date, status, number, pegging_json, created_at) VALUES (?, 'MAKE', ?, 10, ?, 'PROPOSED', 'PL-D11-1', ?::jsonb, now() - interval '5 days')", [t, asm, iso(6), JSON.stringify([{ number: "CO-D11-1", quantity: 10 }])]);
    run(h.db, "INSERT INTO ap_planned_orders (tenant_id, kind, item_id, quantity, due_date, status, number, created_at) VALUES (?, 'BUY', ?, 20, ?, 'FIRM', 'PL-D11-2', now())", [t, comp, iso(3)]);
    vendor = queryOne(h.db, "INSERT INTO mes_vendors (tenant_id, code, name) VALUES (?, 'FOUNDRY', 'Acme Foundry') RETURNING id", [t]).id;
    po = queryOne(h.db, "INSERT INTO proc_orders (tenant_id, number, vendor_id, status, currency, sent_at) VALUES (?, 'PO-D11-1', ?, 'SENT', 'USD', now()) RETURNING id", [t, vendor]).id;
    const line = queryOne(h.db, "INSERT INTO proc_order_lines (tenant_id, order_id, line_no, quantity, item_id) VALUES (?, ?, 1, 20, ?) RETURNING id", [t, po, comp]).id;
    run(h.db, "INSERT INTO proc_order_schedules (tenant_id, order_line_id, due_date, quantity, confirmed_date) VALUES (?, ?, ?, 20, ?)", [t, line, iso(2), iso(12)]);
    // the plan watcher's alert for that delay
    run(h.db, "INSERT INTO plan_alerts (tenant_id, severity, title, cause, impacted_json, personas_json, keys_json, dedupe_key) VALUES (?, 'critical', ?, 'A supplier changed a delivery date.', ?::jsonb, '[]'::jsonb, '[]'::jsonb, 'k1')",
      [t, "D11-COMP will arrive too late — customer order CO-D11-1", JSON.stringify({ work_orders: [], shortages: [{ item: "D11-COMP", quantity: 20, customer_orders: ["CO-D11-1"], note: "arrives after it is needed" }], affected_work_orders: [], customer_orders: ["CO-D11-1"] })]);

    // other departments: a quote waiting, a purchase request, a delivery to receive, a shipment past its date, one sent late and one on time, a serious quality issue, stock at cost
    run(h.db, "INSERT INTO sales_quotes (tenant_id, number, customer, status, submitted_at) VALUES (?, 'Q-D11-1', 'Acme', 'SENT', now() - interval '5 days')", [t]);
    run(h.db, "INSERT INTO sales_quotes (tenant_id, number, customer, status) VALUES (?, 'Q-D11-2', 'Beta', 'DRAFT')", [t]);
    const req = queryOne(h.db, "INSERT INTO proc_requisitions (tenant_id, number, status, source_kind, source_ref, need_by, submitted_at) VALUES (?, 'PR-D11-1', 'APPROVED', 'PLANNING', 'PL-D11-2', ?, now() - interval '2 days') RETURNING id", [t, iso(3)]).id;
    run(h.db, "INSERT INTO proc_requisition_lines (tenant_id, requisition_id, line_no, quantity, item_id) VALUES (?, ?, 1, 20, ?)", [t, req, comp]);
    run(h.db, "INSERT INTO mes_dispatch_lists (tenant_id, seq, number, customer, status, planned_date) VALUES (?, 1, 'DL-D11-1', 'Acme', 'READY', ?)", [t, iso(-2)]);
    run(h.db, "INSERT INTO mes_dispatch_lists (tenant_id, seq, number, customer, status, planned_date, dispatched_at) VALUES (?, 2, 'DL-D11-2', 'Acme', 'DISPATCHED', ?, now() - interval '3 days')", [t, iso(-2)]); // sent a day early: on time
    run(h.db, "INSERT INTO mes_dispatch_lists (tenant_id, seq, number, customer, status, planned_date, dispatched_at) VALUES (?, 3, 'DL-D11-3', 'Acme', 'DISPATCHED', ?, now() - interval '1 days')", [t, iso(-4)]); // sent three days late
    run(h.db, "INSERT INTO quality_issues (tenant_id, code, title, severity, status, created_at) VALUES (?, 'QI-D11-1', 'Cracked casting', 'CRITICAL', 'OPEN', now() - interval '4 days')", [t]);
    const loc = queryOne(h.db, "INSERT INTO mes_stock_locations (tenant_id, code, name) VALUES (?, 'D11-STORE', 'Store') RETURNING id", [t]).id;
    run(h.db, "INSERT INTO mes_stock_movements (tenant_id, item_id, location_id, kind, quantity) VALUES (?, ?, ?, 'RECEIPT', 10)", [t, comp, loc]);
    run(h.db, "INSERT INTO mes_stock_movements (tenant_id, item_id, location_id, kind, quantity) VALUES (?, ?, ?, 'RECEIPT', 4)", [t, other, loc]); // no cost
    run(h.db, "INSERT INTO sales_item_costs (tenant_id, item_id, standard_cost) VALUES (?, ?, 12.5)", [t, comp]);

    // an engineering change on the component, released
    change = queryOne(h.db, "INSERT INTO change_orders (tenant_id, order_number, title, status, released_at) VALUES (?, 'ECO-D11-1', 'Thicker casting wall', 'RELEASED', now()) RETURNING id", [t]).id;
    run(h.db, "INSERT INTO change_affected_items (tenant_id, change_order_id, object_type, object_id, object_label) VALUES (?, ?, 'pdm_item', 'D11-COMP', 'Impeller casting')", [t, change]);
    // rows made straight in the database belong to a department, like rows made on the screens (screens list only what the person's department may see)
    for (const n of ["mes_dispatch_lists", "ap_demand", "proc_requisitions", "ap_planned_orders", "mes_stock_movements", "change_orders", "pdm_items", "proc_orders", "quality_issues", "sales_quotes"]) {
      run(h.db, `UPDATE ${n} SET organization_id = ? WHERE tenant_id = ? AND organization_id IS NULL`, [h.DESIGN, t]);
    }
  });
  after(async () => { await h?.close(); });

  test("a light is by how long something has waited, by the customer's limits; nothing waiting is green", () => {
    const s = { amber_days: 1, red_days: 3 };
    assert.equal(agedLight(0, 99, s), "green");
    assert.equal(agedLight(4, 0.2, s), "green");
    assert.equal(agedLight(4, 1, s), "amber");
    assert.equal(agedLight(4, 2.9, s), "amber");
    assert.equal(agedLight(4, 3, s), "red");
  });

  test("with no quote in progress the Sales line says so, not that nothing waits (a quote sent back waits for changes)", async () => {
    const sales = DEPARTMENTS.find((d) => d.key === "sales");
    const none = await sales.light({ db: h.db, tenant: 999999, now: new Date(), s: { amber_days: 1, red_days: 3 } }, 0);
    assert.deepEqual(none, { light: "green", why: "No quote is in progress." });
  });

  test("every department tile shows the number its own screen lists", async () => {
    const d = Object.fromEntries((await tower()).departments.map((x) => [x.key, x]));
    assert.deepEqual(Object.keys(d).sort(), ["buying", "dispatch", "planning", "quality", "receiving", "sales", "shop_floor"]);
    const total = async (url) => (await h.api("designer", "GET", url)).body.total;
    // sales: the quotes screen, quotes still in progress (draft and sent)
    assert.equal(d.sales.value, (await total("/api/v1/sales/quotes?status=DRAFT")) + (await total("/api/v1/sales/quotes?status=SENT")));
    // planning: the planned orders waiting for a decision (proposed and firm)
    assert.equal(d.planning.value, (await total("/api/v1/advanced-planning/planned-orders?status=PROPOSED")) + (await total("/api/v1/advanced-planning/planned-orders?status=FIRM")));
    // buying: the lines on the buying list
    const buying = (await h.api("designer", "GET", "/api/v1/procurement/plan-requisitions")).body.suppliers;
    assert.equal(d.buying.value, buying.reduce((n, g) => n + g.needs.reduce((m, need) => m + need.lines.length, 0), 0));
    // receiving: the orders on the dock list
    assert.equal(d.receiving.value, (await h.api("designer", "GET", "/api/v1/procurement/dock")).body.items.length);
    // shop floor: the work orders released or in progress
    assert.equal(d.shop_floor.value, (await total("/api/v1/mes-core/work-orders?status=RELEASED")) + (await total("/api/v1/mes-core/work-orders?status=IN_PROGRESS")));
    // quality: the open quality issues
    const issues = (await h.api("designer", "GET", "/api/v1/manufacturing-quality/issues?page_size=200")).body;
    assert.equal(d.quality.value, (issues.items ?? issues.data ?? []).filter((i) => !["CLOSED", "CANCELLED", "RESOLVED"].includes(String(i.status).toUpperCase())).length);
    // dispatch: the shipments still to send
    assert.equal(d.dispatch.value, (await total("/api/v1/mes-core/dispatch-lists?status=READY")) + (await total("/api/v1/mes-core/dispatch-lists?status=DRAFT")));
    assert.ok(Object.values(d).every((x) => typeof x.value === "number" && x.route.startsWith("/")), "each tile has a number and opens a screen");
  });

  test("the lights follow the waiting: an old quote is red, a shipment two days past its date is amber, a serious issue is red", async () => {
    const d = Object.fromEntries((await tower()).departments.map((x) => [x.key, x]));
    assert.equal(d.sales.light, "red", d.sales.why); // a quote sent 5 days ago, limit 3
    assert.equal(d.dispatch.light, "amber", d.dispatch.why); // planned 2 days ago and still to send: past the amber limit (1 day), not yet the red one (3)
    assert.equal(d.quality.light, "red", d.quality.why); // a critical issue
    assert.equal(d.shop_floor.light, "red", d.shop_floor.why); // a work order 3 days past due
    assert.match(d.sales.why, /waited 5 days/);
    // a customer who raises the red limit gets a different light from the same data: the limits are settings, not code
    run(h.db, "INSERT INTO config_values (key, scope, scope_id, value) VALUES ('controltower.red_days', 'tenant', ?, '10')", [t]);
    const later = await tile("sales");
    assert.equal(later.light, "amber", later.why);
    run(h.db, "DELETE FROM config_values WHERE key = 'controltower.red_days' AND scope = 'tenant' AND scope_id = ?", [t]);
    assert.equal((await tile("sales")).light, "red");
  });

  test("the headline: on-time delivery, late orders, bottleneck, stock value and open alerts, each read from where the data lives", async () => {
    const h1 = (await tower()).headline;
    // two shipments were sent in the window: one a day early, one three days late
    assert.equal(h1.on_time_delivery.value, 50);
    assert.equal(h1.on_time_delivery.total, 2);
    // stock at standard cost: 10 x 12.5, and the part without a cost is said to be left out
    assert.equal(h1.stock_value.value, 125);
    assert.equal(h1.stock_value.uncosted, 1);
    assert.match(h1.stock_value.why, /without a cost/);
    // open alerts: the count of the alerts table
    assert.equal(h1.open_alerts.value, queryOne(h.db, "SELECT count(*) AS n FROM plan_alerts WHERE tenant_id = ? AND status = 'open'", [t]).n);
    assert.equal(h1.open_alerts.critical, 1);
    // late orders: the order the plan says will be late, and the work order already past its due date
    assert.ok(h1.late_orders.value >= 1);
    assert.equal(h1.late_orders.value, h1.late_orders.already_late + h1.late_orders.will_be_late);
    assert.equal(h1.bottleneck === null || typeof h1.bottleneck.name === "string", true);
  });

  test("the late order caused by a supplier's delay can be opened, and says why: the supplier, the order, the new date", async () => {
    const t1 = await tower();
    const order = t1.late_orders.items.find((o) => o.number === "CO-D11-1");
    assert.ok(order, "the order the alert names is in the late list");
    assert.equal(order.customer, "Acme");
    // already late too: its work order is past due, so the state is the stronger one and it says how many days
    assert.equal(order.state, "late");
    assert.ok(order.days_late >= 3);
    const detail = (await ap("designer", "GET", `/control-tower/late/${encodeURIComponent(order.key)}`)).body;
    const why = detail.causes.map((c) => c.text).join(" | ");
    assert.match(why, /supplier changed a delivery date/i);
    assert.match(why, /Acme Foundry/);
    assert.match(why, /PO-D11-1/);
    assert.match(why, new RegExp(iso(12)));
    assert.match(why, new RegExp(`first promised ${iso(2)}`));
    assert.ok(detail.work_orders.some((w) => w.number === workOrders[0].number));
    assert.ok(detail.alert_id);
    assert.equal((await ap("designer", "GET", "/control-tower/late/order%7CNOPE")).status, 404);
  });

  test("the people who may not see the planning overview get nothing", async () => {
    assert.equal((await ap("nobody", "GET", "/control-tower")).status, 403);
    assert.equal((await ap("nobody", "GET", "/control-tower/engineering")).status, 403);
  });

  test("reading the tower and the engineering view changes nothing", async () => {
    const before = counts();
    await tower();
    await ap("designer", "GET", "/control-tower/engineering");
    await ap("designer", "GET", "/control-tower/engineering/changes/ECO-D11-1/impact");
    assert.deepEqual(counts(), before);
  });

  test("engineering view: the badge follows the PDM module switch, and names the system parts came from", async () => {
    let view = (await ap("designer", "GET", "/control-tower/engineering")).body;
    assert.equal(view.source.badge, "Source: FutureForge PDM");
    assert.equal(view.source.read_only, false);
    const asmRow = view.items.find((i) => i.item_number === "D11-ASM");
    assert.equal(asmRow.bom.number, "MBOM-D11-ASM");
    assert.equal(asmRow.bom.status, "RELEASED");
    assert.deepEqual(view.items.find((i) => i.item_number === "D11-COMP").changes.map((c) => [c.number, c.status]), [["ECO-D11-1", "RELEASED"]]);
    assert.ok(view.changes.some((c) => c.number === "ECO-D11-1" && c.released));
    // the customer switches the PDM module off: the data now comes from the engineering system they named, and is read-only here
    run(h.db, "INSERT INTO registry_licences (tenant_id, module_key, enabled) VALUES (?, 'mod-pdm', false) ON CONFLICT (tenant_id, module_key) DO UPDATE SET enabled = false", [t]);
    view = (await ap("designer", "GET", "/control-tower/engineering")).body;
    assert.equal(view.source.badge, "Source: Teamcenter");
    assert.equal(view.source.read_only, true);
    run(h.db, "INSERT INTO config_values (key, scope, scope_id, value) VALUES ('controltower.external_system', 'tenant', ?, '3DEXPERIENCE')", [t]);
    view = (await ap("designer", "GET", "/control-tower/engineering")).body;
    assert.equal(view.source.badge, "Source: 3DEXPERIENCE");
    run(h.db, "UPDATE registry_licences SET enabled = true WHERE tenant_id = ? AND module_key = 'mod-pdm'", [t]);
    run(h.db, "DELETE FROM config_values WHERE key = 'controltower.external_system' AND scope = 'tenant' AND scope_id = ?", [t]);
  });

  test("a released change finds the orders that use the changed part: the assembly's work order, the planned order and the customer order", async () => {
    const impact = (await ap("designer", "GET", "/control-tower/engineering/changes/ECO-D11-1/impact")).body;
    assert.equal(impact.change.released, true);
    assert.deepEqual(impact.parts.map((p) => p.item_number), ["D11-COMP"]);
    assert.deepEqual(impact.used_in.map((u) => [u.item_number, u.via]), [["D11-ASM", "D11-COMP"]]);
    // the work order of the assembly (built from a bill that lists the changed part); the work order of the unrelated part is not named
    assert.deepEqual(impact.work_orders.map((w) => w.number), [workOrders[0].number]);
    // the planned orders for the changed part and the assembly, and the customer order they are pegged to
    assert.deepEqual(impact.planned_orders.map((p) => p.number).sort(), ["PL-D11-1", "PL-D11-2"]);
    assert.deepEqual(impact.customer_orders.map((d) => d.number), ["CO-D11-1"]);
    assert.match(impact.summary, /1 open work order/);
    assert.equal((await ap("designer", "GET", "/control-tower/engineering/changes/NOPE/impact")).status, 404);
  });

  test("a part nothing uses has an empty impact: its change finds no orders", async () => {
    const c2 = queryOne(h.db, "INSERT INTO change_orders (tenant_id, order_number, title, status) VALUES (?, 'ECO-D11-2', 'Rename the unrelated part', 'DRAFT') RETURNING id", [t]).id;
    run(h.db, "INSERT INTO change_affected_items (tenant_id, change_order_id, object_type, object_id, object_label) VALUES (?, ?, 'pdm_item', 'D11-OTHER', 'x')", [t, c2]);
    const impact = (await ap("designer", "GET", "/control-tower/engineering/changes/ECO-D11-2/impact")).body;
    assert.equal(impact.change.released, false);
    assert.deepEqual(impact.used_in, []);
    assert.deepEqual(impact.work_orders.map((w) => w.number), [workOrders[1].number]); // its own open work order only
    assert.deepEqual(impact.customer_orders, []);
  });

  test("a Teamcenter export (sample file) comes in through the Exchange importer, is labelled, and importing it twice changes nothing more", async () => {
    const records = [
      { item_number: "D11-ASM", name: "Pump assembly", revision: "C", status: "Released" },
      { item_number: "TC-NEW-1", name: "Seal kit from Teamcenter", revision: "A", status: "In work", item_type: "PART" },
    ];
    const first = (await ap("designer", "POST", "/control-tower/engineering/import", { source_system: "Teamcenter", sample: true, records })).body;
    assert.equal(first.status, "COMPLETED", JSON.stringify(first));
    assert.equal(first.counts.records_created, 1);
    assert.equal(first.counts.records_updated, 1);
    const view = (await ap("designer", "GET", "/control-tower/engineering")).body;
    const created = view.items.find((i) => i.item_number === "TC-NEW-1");
    assert.equal(created.source, "Teamcenter");
    assert.equal(created.sample, true);
    // the part that was already there keeps what it had (its bill) and now says where its engineering data comes from
    const updated = view.items.find((i) => i.item_number === "D11-ASM");
    assert.equal(updated.source, "Teamcenter");
    assert.equal(updated.bom.number, "MBOM-D11-ASM");
    const n = queryOne(h.db, "SELECT count(*) AS n FROM pdm_items WHERE tenant_id = ?", [t]).n;
    const again = (await ap("designer", "POST", "/control-tower/engineering/import", { source_system: "Teamcenter", sample: true, records })).body;
    assert.equal(again.counts.records_created, 0);
    assert.equal(queryOne(h.db, "SELECT count(*) AS n FROM pdm_items WHERE tenant_id = ?", [t]).n, n);
    // a file that names no system, or no parts, is refused in words
    assert.equal((await ap("designer", "POST", "/control-tower/engineering/import", { records })).status, 422);
    assert.equal((await ap("designer", "POST", "/control-tower/engineering/import", { source_system: "Teamcenter", records: [] })).status, 422);
  });
});
