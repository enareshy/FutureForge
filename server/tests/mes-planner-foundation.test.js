process.env.FILE_STORAGE_PROVIDER = "memory";

// Foundation of MES detailed planning: the tables, the locked flag, the permission resource and the event code.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { queryAll, queryOne } from "../db.js";
import { EVENT_CODES, MES_CORE_RESOURCES } from "../services/mes-core/constants.js";
import { startAccessHarness } from "./access-harness.js";

describe("MES planning foundation", () => {
  let h;
  before(async () => { h = await startAccessHarness({ prefix: "mesplf", grants: { "iam.mes-core.overview": ["read"] } }); });
  after(() => h?.close());

  test("planning tables, the locked column, the permission resource and the event code exist", () => {
    const tables = queryAll(h.db, "SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_name IN ('mes_schedule_profiles', 'mes_schedule_runs', 'mes_planning_settings')").map((r) => r.table_name).sort();
    assert.deepEqual(tables, ["mes_planning_settings", "mes_schedule_profiles", "mes_schedule_runs"]);
    const locked = queryOne(h.db, "SELECT data_type FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'mes_work_order_operations' AND column_name = 'locked'");
    assert.equal(locked.data_type, "boolean");
    assert.equal(MES_CORE_RESOURCES.planning, "iam.mes-core.planning");
    assert.equal(EVENT_CODES.SCHEDULE_RUN_APPLIED, "MesScheduleRunApplied");
    const resource = queryOne(h.db, "SELECT code FROM resources WHERE code = 'iam.mes-core.planning'");
    assert.equal(resource?.code, "iam.mes-core.planning", "the resource is registered so it can be granted");
  });

  test("a run's status is limited to the known values", () => {
    const defs = queryOne(h.db, "SELECT pg_get_constraintdef(c.oid) AS def FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid WHERE t.relname = 'mes_schedule_runs' AND c.contype = 'c' AND pg_get_constraintdef(c.oid) LIKE '%PROPOSED%'");
    assert.match(defs.def, /PROPOSED.*APPLIED.*DISCARDED.*STALE/);
  });
});
