process.env.FILE_STORAGE_PROVIDER = "memory";

// Item planning parameters: how an item is supplied (made, bought or stocked) and the numbers the planning runs use.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { queryAll, run } from "../db.js";
import { getParams, listParams, saveParams } from "../services/advanced-planning/params.js";
import { createDemand } from "../services/advanced-planning/demand.js";
import { startAccessHarness } from "./access-harness.js";

const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

describe("Advanced Planning: item parameters", () => {
  let h;
  const actor = () => ({ id: h.people.designer.id, username: "designer" });
  before(async () => {
    h = await startAccessHarness({ prefix: "appar", grants: { "iam.advanced-planning.overview": ["read"], "iam.advanced-planning.demand": ["read", "create"], "iam.pdm.items": ["read"] } });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/procurement`, { enabled: true, source: "contract" })).status, 200);
    for (const n of ["PA-GEAR", "PA-BOLT", "PA-RAW"]) run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, ?, ?, 'PART', 'RELEASED')", [h.tenant, h.DESIGN, n, `Name of ${n}`]);
    run(h.db, "INSERT INTO mes_process_plans (tenant_id, organization_id, code, revision, name, status) VALUES (?, ?, 'PP-GEAR', 1, 'Gear route', 'RELEASED')", [h.tenant, h.DESIGN]);
    run(h.db, "INSERT INTO mes_vendors (tenant_id, organization_id, code, name, status) VALUES (?, ?, 'PV-1', 'Vendor one', 'QUALIFIED')", [h.tenant, h.DESIGN]);
  });
  after(() => h?.close());

  test("an item with no parameters reads as not configured; saved parameters read back", async () => {
    const none = await getParams(h.db, h.tenant, "PA-GEAR");
    assert.deepEqual([none.configured, none.supply, none.item], [false, null, "PA-GEAR"]);
    const saved = await saveParams(h.db, h.tenant, "PA-GEAR", { supply: "MAKE", make_plan_code: "pp-gear", lead_time_days: 5, min_lot: 10, lot_multiple: 5, safety_stock: 20, yield_percent: 95 }, actor(), null);
    assert.deepEqual([saved.configured, saved.supply, saved.make_plan_code, saved.lead_time_days, saved.min_lot, saved.lot_multiple, saved.safety_stock, saved.yield_percent], [true, "MAKE", "PP-GEAR", 5, 10, 5, 20, 95]);
    const buy = await saveParams(h.db, h.tenant, "PA-BOLT", { supply: "BUY", preferred_vendor: "pv-1", lead_time_days: 14 }, actor(), null);
    assert.deepEqual([buy.supply, buy.preferred_vendor, buy.make_plan_code], ["BUY", "PV-1", ""]);
    const changed = await saveParams(h.db, h.tenant, "PA-GEAR", { lead_time_days: 7 }, actor(), null);
    assert.deepEqual([changed.lead_time_days, changed.supply, changed.make_plan_code], [7, "MAKE", "PP-GEAR"], "a partial save keeps what was not sent");
  });

  test("MAKE needs an existing plan; ranges and unknown things are refused with the field named", async () => {
    const refuse = (item, body, field) => assert.rejects(() => saveParams(h.db, h.tenant, item, body, actor(), null), (e) => e.status === 422 && new RegExp(field).test(e.message));
    await refuse("PA-RAW", { supply: "MAKE" }, "make_plan_code");
    await refuse("PA-RAW", { supply: "MAKE", make_plan_code: "NO-SUCH" }, "make_plan_code");
    await refuse("PA-RAW", { supply: "OTHER" }, "supply");
    await refuse("PA-RAW", { supply: "BUY", yield_percent: 150 }, "yield_percent");
    await refuse("PA-RAW", { supply: "BUY", yield_percent: 0 }, "yield_percent");
    await refuse("PA-RAW", { supply: "BUY", min_lot: -1 }, "min_lot");
    await refuse("PA-RAW", { supply: "BUY", lead_time_days: 1.5 }, "lead_time_days");
    await refuse("PA-RAW", { supply: "BUY", preferred_vendor: "NO-VENDOR" }, "preferred_vendor");
    await refuse("NO-ITEM", { supply: "STOCK" }, "item");
    const stock = await saveParams(h.db, h.tenant, "PA-RAW", { supply: "STOCK" }, actor(), null);
    assert.equal(stock.supply, "STOCK", "STOCK and BUY need no route");
  });

  test("the list filters by supply and text, and missing=true lists items with open demand and no parameters", async () => {
    assert.deepEqual((await listParams(h.db, h.tenant, { supply: "BUY" })).items.map((r) => r.item), ["PA-BOLT"]);
    assert.ok((await listParams(h.db, h.tenant, { q: "gear" })).items.some((r) => r.item === "PA-GEAR"));
    run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, 'PA-NEW', 'Brand new', 'PART', 'RELEASED')", [h.tenant, h.DESIGN]);
    assert.deepEqual((await listParams(h.db, h.tenant, { missing: true })).items, [], "no demand yet, so nothing is missing");
    await createDemand(h.db, h.tenant, { item: "PA-NEW", quantity: 4, due_date: day(9) }, actor(), null);
    await createDemand(h.db, h.tenant, { item: "PA-GEAR", quantity: 4, due_date: day(9) }, actor(), null);
    const missing = (await listParams(h.db, h.tenant, { missing: true })).items;
    assert.deepEqual(missing.map((r) => [r.item, r.configured, r.open_demand]), [["PA-NEW", false, 4]]);
  });

  test("a save is audited", () => {
    assert.ok(queryAll(h.db, "SELECT 1 FROM audit_logs WHERE action = 'advanced_planning.params.save'").length >= 3);
  });

  test("an assembly can be marked phantom (only a made item), the flag is validated and kept by a partial save", async () => {
    const a = await saveParams(h.db, h.tenant, "PA-NEW", { supply: "MAKE", make_plan_code: "PP-GEAR", phantom: true }, actor(), null).catch((e) => e);
    if (a instanceof Error) throw a;
    assert.equal(a.phantom, true);
    assert.equal((await saveParams(h.db, h.tenant, "PA-NEW", { lead_time_days: 2 }, actor(), null)).phantom, true, "a partial save keeps it");
    assert.equal((await listParams(h.db, h.tenant, { q: "PA-NEW" })).items[0].phantom, true);
    await assert.rejects(() => saveParams(h.db, h.tenant, "PA-NEW", { phantom: "yes" }, actor(), null), (e) => e.status === 422 && /phantom must be true or false/.test(e.message));
    await assert.rejects(() => saveParams(h.db, h.tenant, "PA-NEW", { supply: "BUY" }, actor(), null), (e) => e.status === 422 && /only a make item can be a phantom assembly/.test(e.message));
    assert.equal((await saveParams(h.db, h.tenant, "PA-NEW", { supply: "BUY", phantom: false }, actor(), null)).phantom, false);
    assert.equal((await getParams(h.db, h.tenant, "PA-NEW")).phantom, false);
  });
});
