process.env.FILE_STORAGE_PROVIDER = "memory";

// Forecast: lines by version, item and period, an import that is safe to repeat, and the same department rules as demand.
import { describe, test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { queryAll, run } from "../db.js";
import * as roles from "../services/roles.js";
import { listForecast, listForecastVersions, saveForecastLine } from "../services/advanced-planning/forecast.js";
import { startAccessHarness } from "./access-harness.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = { "iam.advanced-planning.overview": ["read"], "iam.advanced-planning.demand": ALL, "iam.pdm.items": ["read"] };

describe("Advanced Planning: forecast", () => {
  let h;
  const base = "/api/v1/advanced-planning";
  const api = (who, method, path, body) => h.api(who, method, `${base}${path}`, body);
  const actor = () => ({ id: h.people.designer.id, username: "designer" });
  const save = (body) => saveForecastLine(h.db, h.tenant, { version: "V1", item: "FC-A", period: "2027-03-01", quantity: 10, ...body }, actor(), null);
  before(async () => {
    h = await startAccessHarness({ prefix: "apfc", grants: GRANTS });
    for (const m of ["mes_core", "advanced_planning"]) assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/${m}`, { enabled: true, source: "contract" })).status, 200);
    for (const n of ["FC-A", "FC-B"]) run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, ?, ?, 'PART', 'RELEASED')", [h.tenant, h.DESIGN, n, `Name ${n}`]);
  });
  after(() => h?.close());
  beforeEach(() => { run(h.db, "DELETE FROM ap_forecast WHERE tenant_id = ?", [h.tenant]); run(h.db, "DELETE FROM ap_settings WHERE tenant_id = ?", [h.tenant]); });

  test("a line is created, updated and unchanged by version, item and period; a date moves to the start of its week", async () => {
    const a = await save({});
    assert.deepEqual([a.change, a.period_start, a.quantity, a.item, a.version], ["created", "2027-03-01", 10, "FC-A", "V1"]);
    assert.equal((await save({ quantity: 12 })).change, "updated");
    assert.equal((await save({ quantity: 12 })).change, "unchanged");
    const wed = await save({ period: "2027-03-10" });
    assert.deepEqual([wed.period_start, wed.change], ["2027-03-08", "created"]);
    assert.equal((await save({ period: "2027-03-14", quantity: 3 })).period_start, "2027-03-08", "Sunday belongs to the week that started on Monday");
    run(h.db, "INSERT INTO ap_settings (tenant_id, bucket) VALUES (?, 'day')", [h.tenant]);
    assert.equal((await save({ period: "2027-03-10", version: "D" })).period_start, "2027-03-10", "a day bucket keeps the day");
  });

  test("a refused line names its field", async () => {
    const refuse = (body, field) => assert.rejects(() => save(body), (e) => e.status === 422 && new RegExp(field).test(e.message));
    await refuse({ version: "" }, "version");
    await refuse({ version: "x".repeat(61) }, "version");
    await refuse({ item: "NOPE" }, "item");
    await refuse({ item: "" }, "item");
    await refuse({ quantity: -1 }, "quantity");
    await refuse({ quantity: "lots" }, "quantity");
    await refuse({ period: "2027-02-31" }, "period");
    await refuse({ period: "" }, "period");
    assert.equal((await save({ quantity: 0 })).quantity, 0, "zero is allowed: it cancels a period");
  });

  test("the list filters by version, item and dates and pages; versions are summarised", async () => {
    await save({}); await save({ period: "2027-04-05" }); await save({ item: "FC-B" }); await save({ version: "V2", period: "2027-06-07" });
    assert.equal((await listForecast(h.db, h.tenant, { version: "V1" })).total, 3);
    assert.equal((await listForecast(h.db, h.tenant, { version: "V1", item: "fc-b" })).items[0].item, "FC-B");
    assert.equal((await listForecast(h.db, h.tenant, { from: "2027-04-01", to: "2027-04-30" })).total, 1);
    assert.equal((await listForecast(h.db, h.tenant, { pageSize: 2 })).items.length, 2);
    assert.deepEqual((await listForecastVersions(h.db, h.tenant)).map((v) => [v.version, v.lines, v.first_period, v.last_period]), [["V1", 3, "2027-03-01", "2027-04-05"], ["V2", 1, "2027-06-07", "2027-06-07"]]);
  });

  test("a CSV import has a dry run that saves nothing, reports each row, and is safe to repeat", async () => {
    const text = "item,period,qty\nFC-A,2027-03-01,5\nFC-B,2027-03-08,7\nNOPE,2027-03-08,1\nFC-A,2027-03-02,9";
    const dry = await api("designer", "POST", "/forecast/import", { format: "csv", text, version: "V9", dry_run: true });
    assert.equal(dry.status, 200, JSON.stringify(dry.body));
    assert.deepEqual([dry.body.dry_run, dry.body.created, dry.body.failed], [true, 2, 2], JSON.stringify(dry.body.rows));
    assert.match(dry.body.rows.find((r) => r.status === "failed" && r.row === 4).message, /item/);
    assert.match(dry.body.rows.find((r) => r.row === 5).message, /duplicate of row 2/, "FC-A in the same week twice in one file");
    assert.equal((await listForecast(h.db, h.tenant, { version: "V9" })).total, 0);
    const real = await api("designer", "POST", "/forecast/import", { format: "csv", text, version: "V9" });
    assert.deepEqual([real.body.created, real.body.failed], [2, 2]);
    const again = await api("designer", "POST", "/forecast/import", { format: "csv", text, version: "V9" });
    assert.deepEqual([again.body.created, again.body.unchanged, again.body.failed], [0, 2, 2]);
    assert.equal((await api("designer", "POST", "/forecast/import", { format: "csv", text: "item,period\nFC-A,2027-03-01", version: "V9" })).status, 422, "no quantity column");
    assert.equal((await api("designer", "POST", "/forecast/import", { format: "json", rows: [{ item: "FC-A", period: "2027-05-03", quantity: 4, version: "V8" }] })).body.created, 1);
  });

  test("the routes: save, list, versions, delete, and the permissions behind them", async () => {
    assert.equal((await api("designer", "PUT", "/forecast", { version: "V1", item: "FC-A", period: "2027-03-01", quantity: 8 })).status, 200);
    const list = await api("designer", "GET", "/forecast?version=V1");
    assert.equal(list.body.total, 1);
    assert.equal((await api("designer", "GET", "/forecast/versions")).body[0].version, "V1");
    assert.equal((await api("designer", "PUT", "/forecast", { version: "V1", item: "NOPE", period: "2027-03-01", quantity: 1 })).status, 422);
    for (const [m, p, b] of [["GET", "/forecast"], ["PUT", "/forecast", {}], ["DELETE", "/forecast/1"], ["GET", "/forecast/versions"], ["POST", "/forecast/import", { format: "csv", text: "x" }]]) assert.equal((await api("nobody", m, p, b)).status, 403, `${m} ${p}`);
    const reader = roles.createRole(h.db, { code: "apfc.reader", name: "Forecast reader", description: "" }, null, null);
    for (const row of queryAll(h.db, "SELECT p.id FROM permissions p JOIN resources r ON r.id = p.resource_id WHERE r.code IN ('iam.advanced-planning.overview', 'iam.advanced-planning.demand') AND p.action = 'read'")) run(h.db, "INSERT INTO role_permissions (role_id, permission_id, effect, organization_id) VALUES (?, ?, 'allow', 0)", [reader.id, row.id]);
    roles.assignUserRole(h.db, h.people.nobody.id, reader.id, 0, null, null);
    assert.equal((await api("nobody", "GET", "/forecast")).status, 200);
    assert.equal((await api("nobody", "PUT", "/forecast", { version: "V1", item: "FC-A", period: "2027-03-08", quantity: 1 })).status, 403);
    assert.equal((await api("nobody", "DELETE", `/forecast/${list.body.items[0].id}`)).status, 403);
    assert.equal((await api("designer", "DELETE", `/forecast/${list.body.items[0].id}`)).status, 200);
    assert.equal((await api("designer", "DELETE", `/forecast/${list.body.items[0].id}`)).status, 404);
    assert.equal((await listForecast(h.db, h.tenant, {})).total, 0);
  });

  test("department rules: another department sees none of the lines and cannot delete them", async () => {
    assert.equal((await api("designer", "PUT", "/forecast", { version: "V1", item: "FC-A", period: "2027-03-01", quantity: 10 })).status, 200);
    const id = (await listForecast(h.db, h.tenant, {})).items[0].id;
    assert.equal((await api("mfg", "GET", "/forecast")).body.total, 0);
    assert.equal((await api("mfg", "GET", "/forecast/versions")).body.length, 0);
    assert.equal((await api("mfg", "DELETE", `/forecast/${id}`)).status, 404);
    assert.equal((await api("designer", "GET", "/forecast")).body.total, 1);
  });

  test("a file has a row limit, and a dry run reports what the real run would refuse for lack of rights", async () => {
    const big = "item,period,qty\n" + Array.from({ length: 20001 }, (_, i) => `FC-A,2027-03-01,${i}`).join("\n");
    const r = await api("designer", "POST", "/forecast/import", { format: "csv", text: big, version: "V1", dry_run: true });
    assert.equal(r.status, 422, "more than 20,000 rows");
    assert.match(JSON.stringify(r.body), /20,000/);
    assert.equal((await api("designer", "PUT", "/forecast", { version: "VR", item: "FC-A", period: "2027-03-01", quantity: 1 })).status, 200);
    const maker = roles.createRole(h.db, { code: "apfc.creator", name: "Forecast creator", description: "" }, null, null);
    for (const row of queryAll(h.db, "SELECT p.id FROM permissions p JOIN resources r ON r.id = p.resource_id WHERE r.code IN ('iam.advanced-planning.overview', 'iam.advanced-planning.demand') AND p.action IN ('read', 'create')")) run(h.db, "INSERT INTO role_permissions (role_id, permission_id, effect, organization_id) VALUES (?, ?, 'allow', 0)", [maker.id, row.id]);
    roles.assignUserRole(h.db, h.people.nobody.id, maker.id, 0, null, null);
    const text = "item,period,qty\nFC-A,2027-03-01,99";
    const dry = await api("nobody", "POST", "/forecast/import", { format: "csv", text, version: "VR", dry_run: true });
    const real = await api("nobody", "POST", "/forecast/import", { format: "csv", text, version: "VR" });
    assert.deepEqual([dry.body.rows[0].status, real.body.rows[0].status], ["failed", "failed"], "the dry run tells the truth");
    assert.equal((await listForecast(h.db, h.tenant, { version: "VR" })).items[0].quantity, 1);
  });

  test("forecast lines for different variants of one item and period are separate lines", async () => {
    const a = await save({ variant: "EU", quantity: 10 });
    const b = await save({ variant: "US", quantity: 7 });
    assert.deepEqual([a.change, b.change, a.variant, b.variant], ["created", "created", "EU", "US"]);
    assert.equal((await save({ variant: "EU", quantity: 10 })).change, "unchanged");
    assert.equal((await save({ variant: "eu", quantity: 12 })).change, "updated", "variants compare without regard to case");
    assert.equal((await save({ quantity: 3 })).change, "created", "no variant is a line of its own");
    assert.equal((await listForecast(h.db, h.tenant, { version: "V1" })).total, 3);
    const csv = "item,period,qty,variant\nFC-A,2027-03-08,4,EU\nFC-A,2027-03-08,5,US";
    assert.equal((await api("designer", "POST", "/forecast/import", { format: "csv", text: csv, version: "V1" })).body.created, 2);
  });
});
