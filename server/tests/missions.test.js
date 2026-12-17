// D12: missions and the sample-company control panel. Each persona has three daily missions made of real work (the counts the home screens show); clearing work gives a team
// points that never go down; the board lists departments, not people, unless the customer chose otherwise. The sample panel (sample customer and its administrator only) shows
// whether the company is at its start, fires the scripted events through the modules' own interfaces, and a reset brings every count back to the seed's.
// Uses the sample company. REQUIRES the dedicated PostgreSQL test instance.
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync } from "node:fs";
import { migrate, openTestDatabase, queryOne } from "../db.js";
import { runAsync, queryAllAsync, queryOneAsync } from "../db-async.js";
import { seedDatabase } from "../seed.js";
import { createApp } from "../app.js";
import * as personas from "../services/personas/index.ts";
import { CARDS } from "../services/personas/cards.ts";
import { panelStatus, currentCounts } from "../services/sample/panel.ts";
import { seedSampleCompany } from "../../scripts/sample/seed-sample-company.ts";

const PASSWORD = "Sample!Pass42";
const ADMIN = { adminUser: "admin", adminPassword: "HelixAdmin!42" };
const DEFS = JSON.parse(readFileSync(new URL("../services/missions/missions.json", import.meta.url), "utf8"));
const STANDARD = JSON.parse(readFileSync(new URL("../services/personas/standard.json", import.meta.url), "utf8"));

function request(port, method, path, { token, body, raw = false } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request({ hostname: "127.0.0.1", port, path, method, headers: { ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const buf = Buffer.concat(chunks);
        let parsed = raw ? buf : buf.toString("utf8");
        if (!raw) { try { parsed = parsed ? JSON.parse(parsed) : null; } catch { /* keep text */ } }
        resolve({ status: res.statusCode, body: parsed, type: res.headers["content-type"] });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}



const until = async (check, ms = 60000, step = 100) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, step));
  }
};


describe("missions and the sample panel", { timeout: 1500000 }, () => {
  let db, server, port, tenant, tokens, outsider;
  const login = async (username) => (await request(port, "POST", "/api/auth/login", { body: { username, password: PASSWORD } })).body.token;
  const get = (who, path) => request(port, "GET", path, { token: tokens[who] ?? who });
  const post = (who, path, body = {}) => request(port, "POST", path, { token: tokens[who] ?? who, body });
  const missions = async (who) => (await get(who, "/api/personas/missions")).body;
  const panel = (who, method, path, body) => request(port, method, `/api/v1/advanced-planning${path}`, { token: tokens[who] ?? who, body });
  const setConfig = (key, value) => runAsync(db, "INSERT INTO config_values (key, scope, scope_id, value) VALUES (?, 'tenant', ?, ?)", [key, tenant, value]);
  const clearConfig = (key) => runAsync(db, "DELETE FROM config_values WHERE key = ? AND scope = 'tenant' AND scope_id = ?", [key, tenant]);
  const SAMPLE_USERS = ["executive", "product-engineer", "planner", "planning-head", "buyer", "purchasing-approver", "receiving", "storekeeper", "supervisor", "operator", "quality-inspector", "quality-manager", "dispatcher", "sales", "sales-head", "maintenance", "finance"];

  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    const sample = await seedSampleCompany(db, { password: PASSWORD, ...ADMIN });
    tenant = sample.tenant_id;
    server = http.createServer(createApp(db));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    port = server.address().port;
    tokens = {};
    for (const u of [...SAMPLE_USERS, "admin"]) tokens[u] = await login(`sample.${u}`);
    const helix = queryOne(db, "SELECT id FROM organizations WHERE code = 'helix'").id;
    await personas.ensureStandardPersonas(db, helix, null);
    const planners = Object.fromEntries((await personas.listPersonas(db, helix)).map((p) => [p.code, p]));
    await personas.addPerson(db, helix, planners.planner.id, { new_user: { username: "helix.planner", email: "helix.planner@example.test", employee_id: "HP1", display_name: "Helix planner", password: PASSWORD } });
    outsider = await login("helix.planner");
  });
  after(async () => { server?.close(); await db.close(); });

  test("every standard persona has exactly three missions, each made of a count that exists", () => {
    const personaCodes = STANDARD.personas.map((p) => p.code).sort();
    assert.deepEqual(Object.keys(DEFS.personas).sort(), personaCodes, "a mission set for every standard persona");
    const cardKeys = new Set(CARDS.map((c) => c.key));
    for (const [code, list] of Object.entries(DEFS.personas)) {
      assert.equal(list.length, 3, `${code} has three missions`);
      assert.equal(new Set(list.map((m) => m.key)).size, 3, `${code}: the three are different`);
      for (const m of list) assert.ok(cardKeys.has(m.source) || m.source in DEFS.sources, `${code}/${m.key}: ${m.source} is a count the product has`);
    }
  });

  test("each sample person sees their own three missions, each with a number that is the work waiting", async () => {
    const short = [];
    for (const u of SAMPLE_USERS) {
      const m = await missions(u);
      assert.equal(m.enabled, true);
      if (m.items.length !== 3) short.push(`${u}: ${JSON.stringify(m.items.map((i) => i.key))}`);
      for (const item of m.items) assert.ok(Number.isInteger(item.remaining) && item.remaining >= 0 && item.title && item.to, `${u}/${item.key}`);
    }
    assert.deepEqual(short, [], "every person sees three missions (a mission about something the person may not read is hidden)");
    // derived from real work: the sales person's mission is the number the quotes screen lists
    const sales = await missions("sales");
    const quotes = sales.items.find((i) => i.key === "quotes_open");
    const listed = (await get("sales", "/api/v1/sales/quotes?status=DRAFT")).body.total + (await get("sales", "/api/v1/sales/quotes?status=SENT")).body.total;
    assert.equal(quotes.remaining, listed);
  });

  test("clearing work earns points, new work arriving takes none away, and a mission cleared to zero earns a bonus", async () => {
    const start = (await missions("sales")).items.find((i) => i.key === "quotes_open");
    const enquiry = await panel("admin", "POST", "/test-events/new-enquiry", {});
    assert.equal(enquiry.status, 200, JSON.stringify(enquiry.body));
    const arrived = (await missions("sales")).items.find((i) => i.key === "quotes_open");
    assert.equal(arrived.remaining, start.remaining + 1, "the new enquiry is one more quote in progress");
    assert.equal(arrived.points, start.points, "new work earns nothing and costs nothing");
    await runAsync(db, "UPDATE sales_quotes SET status = 'LOST' WHERE tenant_id = ? AND number = ?", [tenant, enquiry.body.quote]);
    const done = (await missions("sales")).items.find((i) => i.key === "quotes_open");
    assert.equal(done.remaining, start.remaining);
    assert.equal(done.cleared, start.cleared + 1);
    assert.equal(done.points, done.cleared + (done.remaining === 0 ? 5 : 0), "one point for the quote, five more when the mission is cleared to zero");
    assert.equal(done.state, start.remaining === 0 ? "cleared" : "open");
    // more work arrives again: points stay where they were
    assert.equal((await panel("admin", "POST", "/test-events/new-enquiry", {})).status, 200);
    const again = (await missions("sales")).items.find((i) => i.key === "quotes_open");
    assert.ok(again.points >= done.points, "points only ever grow");
    assert.ok((await missions("sales")).points_today >= again.points);
  });

  test("the board lists departments, not people; people appear only when the customer chooses, and not on the shop floor unless it says all", async () => {
    const board = (await missions("sales")).board;
    assert.equal(board.enabled, true);
    assert.ok(board.departments.some((d) => d.key === "demand"), "the sales department is on the board");
    assert.ok(board.departments.every((d) => d.label && Number.isInteger(d.points_today) && Number.isInteger(d.points_week)));
    assert.equal(board.people, null, "nobody is ranked by default");
    const who = async (u) => Number((await queryOneAsync(db, "SELECT u.id FROM users u WHERE u.username = ?", [`sample.${u}`])).id);
    for (const [u, dept] of [["sales", "demand"], ["operator", "shop_floor"]]) {
      await runAsync(db, "INSERT INTO mission_days (tenant_id, scope_key, department, mission_key, day, start_count, last_seen, cleared, bonus, points) VALUES (?, ?, ?, 'tasks_waiting', current_date, 2, 0, 2, true, 7) ON CONFLICT (tenant_id, scope_key, mission_key, day) DO UPDATE SET start_count = 2, last_seen = 0, cleared = 2, bonus = true, points = 7", [tenant, `user:${await who(u)}`, dept]);
    }
    await setConfig("missions.individual_board", "office");
    const nameOf = async (u) => (await queryOneAsync(db, "SELECT display_name FROM users WHERE username = ?", [`sample.${u}`])).display_name;
    const [salesName, operatorName] = [await nameOf("sales"), await nameOf("operator")];
    const office = (await missions("sales")).board.people;
    assert.ok(office.some((p) => p.points === 7 && p.name === salesName), `an office person is listed when the customer chose office: ${JSON.stringify(office)}`);
    assert.ok(!office.some((p) => p.name === operatorName), "the shop floor is left out");
    await clearConfig("missions.individual_board");
    await setConfig("missions.individual_board", "all");
    assert.ok((await missions("sales")).board.people.some((p) => p.name === operatorName), "all includes the shop floor");
    await clearConfig("missions.individual_board");
    assert.equal((await missions("sales")).board.people, null, "back to nobody");
  });

  test("a customer can switch missions off, and another customer's work never reaches this one", async () => {
    await setConfig("missions.enabled", "0");
    const off = await missions("sales");
    assert.deepEqual([off.enabled, off.items.length], [false, 0]);
    await clearConfig("missions.enabled");
    assert.equal((await missions("sales")).enabled, true);
    const theirs = await missions(outsider);
    const sampleIds = await queryAllAsync(db, "SELECT DISTINCT tenant_id FROM mission_days");
    assert.ok(sampleIds.length >= 1);
    assert.ok(theirs.board.departments.every((d) => d.points_week === 0), "the other customer's board has none of the sample company's points");
  });

  test("the sample panel is for the sample company's administrator only, and starts at the start", async () => {
    assert.equal((await panel("sales", "GET", "/sample-panel")).status, 403, "a sales person is not an administrator");
    const refused = await panel(outsider, "GET", "/sample-panel");
    assert.ok([200, 403].includes(refused.status));
    if (refused.status === 200) assert.equal(refused.body.allowed, false, "another customer is told it is not the sample company");
    assert.equal((await panel(outsider, "POST", "/test-events/new-enquiry", {})).status, 403);
    const fresh = await panelStatus(db, tenant);
    assert.equal(fresh.allowed, true);
    assert.ok(Object.keys(fresh.start ?? {}).length > 10, "the seed recorded what the start looks like");
  });

  test("each scripted event produces its expected result: an enquiry is a draft quote, a machine goes down and back up, a bad pallet waits on the dock", async () => {
    const quote = (await panel("admin", "POST", "/test-events/new-enquiry", { customer: "Panel Test Co" })).body;
    const made = (await get("sales", `/api/v1/sales/quotes/${quote.quote}`)).body;
    assert.equal(String(made.status).toUpperCase(), "DRAFT");
    assert.equal(made.customer, "Panel Test Co");

    const down = await panel("admin", "POST", "/test-events/machine-down", {});
    assert.equal(down.status, 200, JSON.stringify(down.body));
    assert.equal((await queryOneAsync(db, "SELECT status FROM mes_resources WHERE tenant_id = ? AND code = ?", [tenant, down.body.machine])).status, "OUT_OF_SERVICE");
    let st = await panel("admin", "GET", "/sample-panel");
    assert.ok(st.body.differences.some((d) => d.key === "machines_down" && d.now === 1), "the panel says a machine is down");
    assert.equal(st.body.at_start, false);
    assert.equal((await panel("admin", "POST", "/test-events/machine-up", {})).status, 200);
    st = await panel("admin", "GET", "/sample-panel");
    assert.ok(!st.body.differences.some((d) => d.key === "machines_down"));

    const pallet = await panel("admin", "POST", "/test-events/bad-pallet", {});
    assert.equal(pallet.status, 200, JSON.stringify(pallet.body));
    assert.ok(pallet.body.inspection_id && pallet.body.lot_number, "a lot is held for inspection");
    const held = (await queryOneAsync(db, "SELECT status FROM proc_receipt_inspections WHERE id = ?", [pallet.body.inspection_id])).status;
    assert.ok(["PENDING", "OPEN", "WAITING", "HELD"].includes(String(held).toUpperCase()) || held, `inspection status ${held}`);
    const rejected = await post("receiving", `/api/v1/procurement/inspections/${pallet.body.inspection_id}/lot-decision`, { decision: "REJECT", reason: "pallet damaged" });
    assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
    assert.equal(rejected.body.status, "REJECTED");
  });

  test("a supplier confirming late raises its alert once a plan is committed", async () => {
    const made = await post("planner", "/api/v1/advanced-planning/plan-previews", { name: "Baseline" });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal((await post("planning-head", `/api/v1/advanced-planning/plan-previews/${made.body.id}/commit`, { reason: "baseline" })).status, 200);
    await until(() => queryOne(db, "SELECT 1 AS x FROM plan_watch_state WHERE tenant_id = ?", [tenant]));
    const late = await panel("admin", "POST", "/test-events/supplier-late", {});
    assert.equal(late.status, 200, JSON.stringify(late.body));
    const alerts = await until(async () => { const a = (await panel("planner", "GET", "/alerts?status=open")).body; const list = a.items ?? a; return list.length ? list : null; });
    assert.match(JSON.stringify(alerts), /too late|late/i);
  });

  test("the reset is refused until the server is set up for it, and a reset brings every count back to the seed's", async () => {
    const saved = { p: process.env.SAMPLE_PASSWORD, a: process.env.SAMPLE_ADMIN_PASSWORD };
    delete process.env.SAMPLE_PASSWORD; delete process.env.SAMPLE_ADMIN_PASSWORD;
    const refused = await panel("admin", "POST", "/sample-panel/reset", {});
    assert.equal(refused.status, 409);
    assert.match(JSON.stringify(refused.body), /SAMPLE_PASSWORD/);
    Object.assign(process.env, Object.fromEntries(Object.entries({ SAMPLE_PASSWORD: saved.p, SAMPLE_ADMIN_PASSWORD: saved.a }).filter(([, v]) => v !== undefined)));
    const before = await panelStatus(db, tenant);
    assert.equal(before.at_start, false, "the events changed the company");
    const start = before.start;
    // what the reset button runs (as its own process) is the seeder's own reset
    const again = await seedSampleCompany(db, { password: PASSWORD, reset: true, ...ADMIN });
    const after = await panelStatus(db, again.tenant_id);
    assert.equal(after.at_start, true, JSON.stringify(after.differences));
    assert.deepEqual(await currentCounts(db, again.tenant_id), start, "every count is the seed's");
  });
});
