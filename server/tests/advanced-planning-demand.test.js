process.env.FILE_STORAGE_PROVIDER = "memory";

// Demand records: created with their own numbers, validated, filtered, cancelled, audited, and kept inside the department that owns them.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { queryAll, run } from "../db.js";
import { cancelDemand, createDemand, getDemand, listDemand, nextDemandNumber, updateDemand } from "../services/advanced-planning/demand.js";
import { updateSettings } from "../services/advanced-planning/settings.js";
import { startAccessHarness } from "./access-harness.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = { "iam.advanced-planning.overview": ["read"], "iam.advanced-planning.demand": ALL, "iam.pdm.items": ["read"] };
const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

describe("Advanced Planning: demand", () => {
  let h;
  const actor = () => ({ id: h.people.designer.id, username: "designer" });
  const make = (body = {}) => createDemand(h.db, h.tenant, { item: "AD-SHAFT", quantity: 10, due_date: day(14), ...body }, actor(), null);

  before(async () => {
    h = await startAccessHarness({ prefix: "apdem", grants: GRANTS });
    for (const n of ["AD-SHAFT", "AD-PLATE"]) run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, ?, ?, 'PART', 'RELEASED')", [h.tenant, h.DESIGN, n, `Item ${n}`]);
  });
  after(() => h?.close());

  test("a demand is created with the next number and a unit (EA unless given), and can be read and listed", async () => {
    const a = await make({ customer: "Acme", priority: 2 });
    assert.deepEqual([a.number, a.source, a.status, a.uom, a.priority, a.customer, a.item, a.quantity], ["DM-000001", "MANUAL", "OPEN", "EA", 2, "Acme", "AD-SHAFT", 10]);
    const b = await make({ item: "AD-PLATE", quantity: 4.5, uom: "M" });
    assert.deepEqual([b.number, b.uom, b.quantity], ["DM-000002", "M", 4.5]);
    assert.equal((await getDemand(h.db, h.tenant, "DM-000001")).customer, "Acme");
    assert.equal((await getDemand(h.db, h.tenant, a.id)).number, "DM-000001");
    assert.equal((await listDemand(h.db, h.tenant, {})).total, 2);
    assert.equal(await nextDemandNumber(h.db, h.tenant), "DM-000003");
  });

  test("numbers follow the customer's prefix and digits", async () => {
    await updateSettings(h.db, h.tenant, { number_prefix: "PLN", number_digits: 4 }, null, null);
    assert.equal((await make()).number, "PLN-0003");
    await updateSettings(h.db, h.tenant, { number_prefix: "DM", number_digits: 6 }, null, null);
  });

  test("an unknown item, no quantity, a bad date and a priority out of range are refused with the field named; a past due date is accepted with a warning", async () => {
    const refuse = (body, field) => assert.rejects(() => make(body), (e) => e.status === 422 && new RegExp(field).test(e.message));
    await refuse({ item: "NOPE" }, "item");
    await refuse({ quantity: 0 }, "quantity");
    await refuse({ quantity: "lots" }, "quantity");
    await refuse({ due_date: "next week" }, "due_date");
    await refuse({ due_date: undefined }, "due_date");
    await refuse({ priority: 9 }, "priority");
    await refuse({ external_ref: "SO-1" }, "line_ref"); // an external reference needs its line reference
    const late = await make({ due_date: day(-3) });
    assert.deepEqual(late.warnings, ["due date is in the past"]);
  });

  test("an update changes fields but never the number or the source; a cancelled demand cannot be edited", async () => {
    const d = await make({ customer: "Beta" });
    const u = await updateDemand(h.db, h.tenant, d.number, { quantity: 25, customer: "Beta Ltd", number: "HACK", source: "API" }, actor(), null);
    assert.deepEqual([u.number, u.source, u.quantity, u.customer], [d.number, "MANUAL", 25, "Beta Ltd"]);
    const c = await cancelDemand(h.db, h.tenant, d.number, actor(), null);
    assert.equal(c.status, "CANCELLED");
    await assert.rejects(() => updateDemand(h.db, h.tenant, d.number, { quantity: 1 }, actor(), null), (e) => e.status === 409);
    await assert.rejects(() => cancelDemand(h.db, h.tenant, d.number, actor(), null), (e) => e.status === 409);
    assert.equal((await getDemand(h.db, h.tenant, d.number)).status, "CANCELLED", "the record is kept");
  });

  test("the list filters by status, item, customer, date range and text, and paginates", async () => {
    const x = await make({ customer: "Zeta Corp", item: "AD-PLATE", due_date: day(100), external_ref: "SO-77", line_ref: "1" });
    assert.equal((await listDemand(h.db, h.tenant, { customer: "zeta" })).items[0].number, x.number);
    assert.ok((await listDemand(h.db, h.tenant, { item: "AD-PLATE" })).items.every((r) => r.item === "AD-PLATE"));
    assert.deepEqual((await listDemand(h.db, h.tenant, { from: day(90), to: day(110) })).items.map((r) => r.number), [x.number]);
    assert.ok((await listDemand(h.db, h.tenant, { status: "CANCELLED" })).items.every((r) => r.status === "CANCELLED"));
    assert.deepEqual((await listDemand(h.db, h.tenant, { q: "SO-77" })).items.map((r) => r.number), [x.number], "text search finds the external reference");
    const page = await listDemand(h.db, h.tenant, { pageSize: 2, page: 2 });
    assert.deepEqual([page.page, page.page_size, page.items.length <= 2], [2, 2, true]);
  });

  test("audit entries are written", () => {
    assert.ok(queryAll(h.db, "SELECT 1 FROM audit_logs WHERE action = 'advanced_planning.demand.create'").length >= 4);
    assert.ok(queryAll(h.db, "SELECT 1 FROM audit_logs WHERE action = 'advanced_planning.demand.cancel'").length >= 1);
  });

  test("a demand line can name a product variant; it is kept on update, shown in the list and limited in length", async () => {
    const v = await make({ variant: " Export-EU " });
    assert.equal(v.variant, "Export-EU", "trimmed");
    assert.equal((await make({})).variant, "", "none by default");
    assert.equal((await updateDemand(h.db, h.tenant, v.id, { quantity: 11 }, actor(), null)).variant, "Export-EU", "an update that does not name it keeps it");
    assert.equal((await updateDemand(h.db, h.tenant, v.id, { variant: "" }, actor(), null)).variant, "", "it can be cleared");
    await assert.rejects(() => make({ variant: "x".repeat(41) }), (e) => e.status === 422 && /variant/.test(e.message));
    assert.ok((await listDemand(h.db, h.tenant, {})).items.some((d) => d.variant === ""));
  });
});
