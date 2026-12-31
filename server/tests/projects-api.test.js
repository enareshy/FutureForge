// Projects (docs/superpowers/specs/2026-12-30-projects-design.md): sales opens a project (a customer contract) first; it has a number, a status, a
// manager and a team; everyone reads projects, sales opens and keeps them, the sales head closes them; a closed project takes nothing new.
// Uses the sample company. REQUIRES the dedicated PostgreSQL test instance.
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { migrate, openTestDatabase, queryOne } from "../db.js";
import { seedDatabase } from "../seed.js";
import { createApp } from "../app.js";
import { seedSampleCompany } from "../../scripts/sample/seed-sample-company.ts";

const PASSWORD = "Sample!Pass42";
const ADMIN = { adminUser: "admin", adminPassword: "HelixAdmin!42" };
const J = "/api/v1/projects";

function request(port, method, path, { token, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request({ hostname: "127.0.0.1", port, path, method, headers: { ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) } }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => { let parsed = text; try { parsed = text ? JSON.parse(text) : null; } catch { /* text */ } resolve({ status: res.statusCode, body: parsed }); });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe("projects", { timeout: 900000 }, () => {
  let db, server, port;
  const tokens = {};
  const as = (user) => async (method, path, body) => request(port, method, path, { token: tokens[user] ??= (await request(port, "POST", "/api/auth/login", { body: { username: user, password: PASSWORD } })).body.token, body });
  const userId = (name) => Number(queryOne(db, "SELECT id FROM users WHERE username = ?", [name]).id);

  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    await seedSampleCompany(db, { password: PASSWORD, ...ADMIN, log: (l) => process.env.SEED_LOG && console.log(`[seed] ${l}`) });
    server = http.createServer(createApp(db));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    port = server.address().port;
  });
  after(async () => { server?.close(); await db.close(); });

  test("sales opens a project: numbered PRJ-000001, status ENQUIRY, manager and team", async () => {
    const made = await as("sample.sales")("POST", J, { name: "Riverside pumps", customer: "Riverside Water", contract_ref: "RW-1", due_date: "2027-03-31", manager_user_id: userId("sample.planner"), members: [userId("sample.buyer")] });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.match(made.body.number, /^PRJ-\d{6}$/);
    assert.equal(made.body.status, "ENQUIRY");
    assert.equal(made.body.customer, "Riverside Water");
    assert.equal(made.body.manager.user_id, userId("sample.planner"));
    assert.deepEqual(made.body.members.map((m) => m.user_id), [userId("sample.buyer")]);
    const got = await as("sample.operator")("GET", `${J}/${made.body.number}`);
    assert.equal(got.status, 200);
    assert.equal(got.body.name, "Riverside pumps");
    const second = await as("sample.sales")("POST", J, { name: "Second", customer: "Someone" });
    assert.equal(Number(second.body.number.slice(4)), Number(made.body.number.slice(4)) + 1, "numbers follow on");
  });

  test("a project needs a name and a customer, and a due date after its start", async () => {
    const sales = as("sample.sales");
    assert.equal((await sales("POST", J, { customer: "X" })).status, 422);
    assert.equal((await sales("POST", J, { name: "X" })).status, 422);
    assert.equal((await sales("POST", J, { name: "X", customer: "Y", start_date: "2027-05-01", due_date: "2027-04-01" })).status, 422);
    assert.equal((await sales("POST", J, { name: "X", customer: "Y", manager_user_id: 999999 })).status, 422, "the manager is a user of the customer");
  });

  test("everyone reads projects; only sales may open one; only the sales head closes", async () => {
    const op = as("sample.operator");
    assert.equal((await op("GET", J)).status, 200);
    assert.equal((await op("POST", J, { name: "Nope", customer: "Nobody" })).status, 403);
    const made = (await as("sample.sales")("POST", J, { name: "To close", customer: "Closing Co" })).body;
    assert.equal((await as("sample.sales")("POST", `${J}/${made.number}/close`, { reason: "done" })).status, 403);
    const closed = await as("sample.sales-head")("POST", `${J}/${made.number}/close`, { reason: "done" });
    assert.equal(closed.status, 200, JSON.stringify(closed.body));
    assert.equal(closed.body.status, "CLOSED");
    assert.equal((await as("sample.sales-head")("POST", `${J}/${made.number}/lost`, { reason: "again" })).status, 409, "a closed project stays closed");
    assert.equal((await as("sample.sales-head")("POST", `${J}/${made.number}/cancel`, {})).status, 409, "a reason is needed, and it is closed");
  });

  test("sales keeps a project: details, manager and team", async () => {
    const sales = as("sample.sales");
    const made = (await sales("POST", J, { name: "Keep", customer: "Keeper" })).body;
    const patched = await sales("PATCH", `${J}/${made.number}`, { contract_ref: "K-9", manager_user_id: userId("sample.planning-head") });
    assert.equal(patched.status, 200, JSON.stringify(patched.body));
    assert.equal(patched.body.contract_ref, "K-9");
    const team = await sales("PUT", `${J}/${made.number}/members`, { user_ids: [userId("sample.buyer"), userId("sample.supervisor")] });
    assert.equal(team.status, 200);
    assert.equal(team.body.members.length, 2);
    assert.equal((await as("sample.operator")("PATCH", `${J}/${made.number}`, { name: "x" })).status, 403);
  });

  test("list filters by status and search; mine lists the projects I manage or am on", async () => {
    const sales = as("sample.sales");
    await sales("POST", J, { name: "Filter one", customer: "Filterco", manager_user_id: userId("sample.supervisor") });
    const found = (await sales("GET", `${J}?q=Filterco`)).body;
    assert.ok(found.items.length >= 1 && found.items.every((p) => /Filterco|Filter/.test(`${p.name} ${p.customer}`)));
    const enquiries = (await sales("GET", `${J}?status=ENQUIRY`)).body.items;
    assert.ok(enquiries.length && enquiries.every((p) => p.status === "ENQUIRY"));
    const mine = (await as("sample.supervisor")("GET", `${J}?mine=1`)).body.items;
    assert.ok(mine.some((p) => p.customer === "Filterco"));
    assert.ok(mine.every((p) => p.manager?.user_id === userId("sample.supervisor") || p.members.some((m) => m.user_id === userId("sample.supervisor"))));
    assert.equal((await sales("GET", `${J}?status=NOPE`)).status, 422);
  });

  test("a closed project takes nothing new", async () => {
    const made = (await as("sample.sales")("POST", J, { name: "Closed", customer: "Closed Co" })).body;
    await as("sample.sales-head")("POST", `${J}/${made.number}/close`, { reason: "done" });
    const quote = await as("sample.sales")("POST", "/api/v1/sales/quotes", { project_id: made.id, customer: "Closed Co", lines: [] });
    assert.equal(quote.status, 409);
    assert.match(quote.body.error, /is closed/);
  });

  test("the team editor lists the customer's active people to those who keep projects, and searches them", async () => {
    const all = await as("sample.sales")("GET", `${J}/people`);
    assert.equal(all.status, 200, JSON.stringify(all.body));
    const names = all.body.items.map((p) => p.username);
    assert.ok(names.includes("sample.planner") && names.includes("sample.operator"), names.join(" "));
    assert.ok(!names.includes("admin"), "the installation's own administrator is not one of the customer's people");
    assert.deepEqual(Object.keys(all.body.items[0]).sort(), ["name", "user_id", "username"], "names only, nothing more about a person");
    const found = await as("sample.sales")("GET", `${J}/people?q=planning`);
    assert.deepEqual(found.body.items.map((p) => p.username), ["sample.planning-head"]);
    assert.equal((await as("sample.operator")("GET", `${J}/people`)).status, 403, "only people who may change a project's team see the list");
  });

  test("the list filters by a team member (manager or on the team), from the people on projects", async () => {
    const managed = (await as("sample.sales")("POST", J, { name: "Filter managed", customer: "Filter Co", manager_user_id: userId("sample.storekeeper") })).body;
    const member = (await as("sample.sales")("POST", J, { name: "Filter member", customer: "Filter Co", members: [userId("sample.storekeeper")] })).body;
    const other = (await as("sample.sales")("POST", J, { name: "Filter other", customer: "Filter Co" })).body;
    const listed = await as("sample.operator")("GET", `${J}?customer=Filter%20Co&person=${userId("sample.storekeeper")}`);
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    assert.deepEqual(listed.body.items.map((p) => p.number).sort(), [managed.number, member.number].sort());
    assert.ok(!listed.body.items.some((p) => p.number === other.number));
    assert.equal((await as("sample.operator")("GET", `${J}?person=nobody`)).status, 422, "a person is a user id");

    const people = await as("sample.operator")("GET", `${J}/team-members`);
    assert.equal(people.status, 200, JSON.stringify(people.body));
    const names = people.body.items.map((x) => x.username);
    assert.ok(names.includes("sample.storekeeper"), names.join(" "));
    assert.ok(!names.includes("sample.receiving"), "only people who manage or are on a project");
    assert.deepEqual(Object.keys(people.body.items[0]).sort(), ["name", "user_id", "username"]);
  });

  test("the list filters by customer, exactly and ignoring capitals, from the customers that have projects", async () => {
    const a = (await as("sample.sales")("POST", J, { name: "Cust A1", customer: "Harbour Water" })).body;
    const b = (await as("sample.sales")("POST", J, { name: "Cust A2", customer: "Harbour Water" })).body;
    await as("sample.sales")("POST", J, { name: "Cust B", customer: "Harbour Water South" });
    const numbers = async (customer) => (await as("sample.operator")("GET", `${J}?customer=${encodeURIComponent(customer)}&page_size=200`)).body.items.map((p) => p.number).sort();
    assert.deepEqual(await numbers("Harbour Water"), [a.number, b.number].sort());
    assert.deepEqual(await numbers("harbour water"), [a.number, b.number].sort(), "capitals do not matter");
    assert.deepEqual(await numbers("Harbour"), [], "a part of the name is not the customer");
    assert.deepEqual(await numbers("%"), [], "% is a character, not a wildcard");

    const listed = await as("sample.operator")("GET", `${J}/customers`);
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    const harbour = listed.body.items.find((c) => c.customer === "Harbour Water");
    assert.deepEqual(harbour, { customer: "Harbour Water", projects: 2 });
    assert.ok(listed.body.items.some((c) => c.customer === "Harbour Water South"));
    const names = listed.body.items.map((c) => c.customer);
    assert.deepEqual(names, [...names].sort((x, y) => x.localeCompare(y)), "in name order");
  });
});
