process.env.FILE_STORAGE_PROVIDER = "memory";

// Stage 3 foundations: the forecast table, the level and phantom columns, and the new settings.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { queryAll, queryOne, run } from "../db.js";
import { getSettings, updateSettings } from "../services/advanced-planning/settings.js";
import { startAccessHarness } from "./access-harness.js";

describe("Advanced Planning stage 3: schema and settings", () => {
  let h; let item;
  before(async () => {
    h = await startAccessHarness({ prefix: "ap3s", grants: { "iam.advanced-planning.overview": ["read"] } });
    item = Number(run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, 'S3-A', 'Part', 'PART', 'RELEASED')", [h.tenant, h.DESIGN]).lastInsertId);
  });
  after(() => h?.close());

  test("the forecast table has its columns, a unique line per version, item and period, and no negative quantity", () => {
    const cols = queryAll(h.db, "SELECT column_name FROM information_schema.columns WHERE table_name = 'ap_forecast'").map((c) => c.column_name);
    for (const c of ["version", "item_id", "period_start", "quantity", "notes", "organization_id", "created_by"]) assert.ok(cols.includes(c), c);
    const insert = (q, version = "V1") => run(h.db, "INSERT INTO ap_forecast (tenant_id, version, item_id, period_start, quantity) VALUES (?, ?, ?, '2027-03-01', ?)", [h.tenant, version, item, q]);
    insert(5);
    assert.throws(() => insert(6), "same version, item and period twice");
    assert.throws(() => insert(-1, "V2"));
    insert(0, "V3");
  });

  test("planned orders have a level (default 0) and item parameters a phantom flag (default false)", () => {
    run(h.db, "INSERT INTO ap_planned_orders (tenant_id, number, kind, item_id, quantity) VALUES (?, 'PL-S3', 'BUY', ?, 1)", [h.tenant, item]);
    assert.equal(Number(queryOne(h.db, "SELECT level FROM ap_planned_orders WHERE number = 'PL-S3'").level), 0);
    run(h.db, "INSERT INTO ap_item_params (tenant_id, item_id) VALUES (?, ?)", [h.tenant, item]);
    assert.equal(queryOne(h.db, "SELECT phantom FROM ap_item_params WHERE item_id = ?", [item]).phantom, false);
  });

  test("the new settings have defaults, round trip and are validated", async () => {
    const s = await getSettings(h.db, h.tenant);
    assert.deepEqual([s.forecast_version, s.forecast_fence_days, s.multi_level, s.include_forecast], ["", 14, true, true]);
    const next = await updateSettings(h.db, h.tenant, { forecast_version: "2027 plan", forecast_fence_days: 30, multi_level: false, include_forecast: false }, null, null);
    assert.deepEqual([next.forecast_version, next.forecast_fence_days, next.multi_level, next.include_forecast], ["2027 plan", 30, false, false]);
    assert.deepEqual(await getSettings(h.db, h.tenant), next);
    const refuse = (body, key) => assert.rejects(() => updateSettings(h.db, h.tenant, body, null, null), (e) => e.status === 422 && new RegExp(key).test(e.message));
    await refuse({ forecast_fence_days: -1 }, "forecast_fence_days");
    await refuse({ forecast_fence_days: 366 }, "forecast_fence_days");
    await refuse({ forecast_fence_days: 1.5 }, "forecast_fence_days");
    await refuse({ multi_level: "yes" }, "multi_level");
    await refuse({ include_forecast: 1 }, "include_forecast");
    await refuse({ forecast_version: "x".repeat(61) }, "forecast_version");
    assert.equal((await updateSettings(h.db, h.tenant, { bucket: "day" }, null, null)).forecast_version, "2027 plan", "a partial update keeps the rest");
  });
});
