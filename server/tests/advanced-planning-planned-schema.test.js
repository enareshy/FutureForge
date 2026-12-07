process.env.FILE_STORAGE_PROVIDER = "memory";

// Stage 2 foundations: the planned-orders table, and Procurement accepting requisitions from planning.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { queryAll, run } from "../db.js";
import { startAccessHarness } from "./access-harness.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = { "iam.procurement.overview": ["read"], "iam.procurement.requisitions": [...ALL, "execute"], "iam.pdm.items": ["read"], "iam.advanced-planning.runs": ALL };

describe("Advanced Planning stage 2: schema", () => {
  let h;
  before(async () => {
    h = await startAccessHarness({ prefix: "apsch", grants: GRANTS });
    for (const m of ["mes_core", "procurement"]) assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/${m}`, { enabled: true, source: "contract" })).status, 200);
    run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, 'SC-A', 'Part', 'PART', 'RELEASED')", [h.tenant, h.DESIGN]);
  });
  after(() => h?.close());

  test("the planned orders table has its columns and checks", () => {
    const cols = queryAll(h.db, "SELECT column_name FROM information_schema.columns WHERE table_name = 'ap_planned_orders'").map((c) => c.column_name);
    for (const c of ["run_id", "number", "kind", "item_id", "quantity", "start_date", "due_date", "priority", "status", "pegging_json", "warnings_json", "plan_code", "vendor_id", "notes", "released_ref", "released_at", "released_by"]) assert.ok(cols.includes(c), c);
    const item = queryAll(h.db, "SELECT id FROM pdm_items WHERE item_number = 'SC-A'")[0].id;
    const insert = (kind, status, qty = 1) => run(h.db, "INSERT INTO ap_planned_orders (tenant_id, number, kind, item_id, quantity, status) VALUES (?, ?, ?, ?, ?, ?)", [h.tenant, `PL-T${Math.random()}`, kind, item, qty, status]);
    assert.throws(() => insert("SELL", "PROPOSED"));
    assert.throws(() => insert("MAKE", "WAITING"));
    assert.throws(() => insert("MAKE", "PROPOSED", 0));
    insert("BUY", "FIRM");
  });

  test("a requisition can come from planning, and the list can be filtered by it; other kinds are still refused", async () => {
    const made = await h.api("designer", "POST", "/api/v1/procurement/requisitions", { title: "Planned PL-1", source_kind: "PLANNING", source_ref: "PL-000001", lines: [{ kind: "ITEM", item: "SC-A", quantity: 3, price_minor: 100 }] });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.deepEqual([made.body.source_kind, made.body.source_ref], ["PLANNING", "PL-000001"]);
    const list = await h.api("designer", "GET", "/api/v1/procurement/requisitions?source_kind=PLANNING");
    assert.equal(list.body.items.length, 1);
    assert.equal((await h.api("designer", "POST", "/api/v1/procurement/requisitions", { title: "x", source_kind: "NOPE" })).status, 422);
  });
});
