process.env.FILE_STORAGE_PROVIDER = "memory";

// Advanced Planning foundation: tables, settings with their defaults and validation, and the import key.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { queryAll, queryOne, run } from "../db.js";
import { getSettings, updateSettings } from "../services/advanced-planning/settings.js";
import { startAccessHarness } from "./access-harness.js";

describe("Advanced Planning foundation", () => {
  let h;
  before(async () => { h = await startAccessHarness({ prefix: "apfound", grants: { "iam.advanced-planning.overview": ["read"] } }); });
  after(() => h?.close());

  test("the planning tables exist", () => {
    const names = queryAll(h.db, "SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_name IN ('ap_counters', 'ap_demand', 'ap_item_params', 'ap_runs', 'ap_settings') ORDER BY 1").map((r) => r.table_name);
    assert.deepEqual(names, ["ap_counters", "ap_demand", "ap_item_params", "ap_runs", "ap_settings"]);
  });

  test("settings start with their defaults and an update is validated and saved", async () => {
    assert.deepEqual(await getSettings(h.db, h.tenant), { horizon_days: 90, bucket: "week", number_prefix: "DM", number_digits: 6, count_requisitions: false, forecast_version: "", forecast_fence_days: 14, multi_level: true, include_forecast: true });
    const bad = (body, text) => assert.rejects(() => updateSettings(h.db, h.tenant, body, null, null), text);
    await bad({ bucket: "month" }, /bucket/);
    await bad({ horizon_days: 3 }, /horizon_days/);
    await bad({ horizon_days: 400 }, /horizon_days/);
    await bad({ number_prefix: "9X" }, /number_prefix/);
    await bad({ number_digits: 2 }, /number_digits/);
    await bad({ count_requisitions: "yes" }, /count_requisitions/);
    const saved = await updateSettings(h.db, h.tenant, { bucket: "day", horizon_days: 30, number_prefix: "PLN", number_digits: 5, count_requisitions: true }, { id: h.people.designer.id, username: "designer" }, null);
    assert.deepEqual(saved, { horizon_days: 30, bucket: "day", number_prefix: "PLN", number_digits: 5, count_requisitions: true, forecast_version: "", forecast_fence_days: 14, multi_level: true, include_forecast: true });
    assert.ok(queryAll(h.db, "SELECT 1 FROM audit_logs WHERE action = 'advanced_planning.settings'").length >= 1);
  });

  test("an external order line is unique per customer, while lines without an external reference are not", () => {
    const item = Number(run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, 'AP-FIRST', 'First', 'PART', 'RELEASED')", [h.tenant, h.DESIGN]).lastInsertId);
    const demand = (number, ext, line) => run(h.db, "INSERT INTO ap_demand (tenant_id, number, source, external_ref, line_ref, item_id, quantity, due_date) VALUES (?, ?, 'MANUAL', ?, ?, ?, 5, '2027-03-01')", [h.tenant, number, ext, line, item]);
    demand("DM-000901", "SO-1", "10");
    assert.throws(() => demand("DM-000902", "SO-1", "10"), /unique|duplicate/i);
    demand("DM-000903", "SO-1", "20");
    demand("DM-000904", "", "");
    demand("DM-000905", "", "");
    assert.equal(queryOne(h.db, "SELECT COUNT(*) AS c FROM ap_demand WHERE tenant_id = ?", [h.tenant]).c, 4);
  });
});
