// D1: personas. A persona is a named kind of person in a customer's company; it gives each person their access and home.
//   - every customer, new or existing, gets the 17 standard personas once;
//   - adding a person to Buyer grants buyer access and nothing more; removing them takes it away;
//   - a customer's admin manages personas and their people over the API, only their own customer's;
//   - the plan_owner flag is readable (D4) and the home screen follows the persona;
//   - D13: Receiving makes the return and the non-conformance of a lot it rejects through an extra standard role, which a customer's admin may take off its Receiving
//     persona; customers that had their personas before get it once, and a removal is never undone.
// REQUIRES the dedicated PostgreSQL test instance (openTestDatabase refuses anything else).
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { migrate, openTestDatabase, queryOne, run } from "../db.js";
import { seedDatabase } from "../seed.js";
import { createApp } from "../app.js";
import { createTenantAsync } from "../services/tenants.js";
import { checkPermissionAsync } from "../services/authorization.js";
import * as personas from "../services/personas/index.ts";

function request(port, method, path, { token, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request({ hostname: "127.0.0.1", port, path, method, headers: { ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let parsed = text;
        try { parsed = text ? JSON.parse(text) : null; } catch { /* keep text */ }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}
const login = async (port, username, password) => (await request(port, "POST", "/api/auth/login", { body: { username, password } })).body?.token;
const can = async (db, userId, resource, action) => (await checkPermissionAsync(db, userId, resource, action)).allowed;
const newUser = (n) => ({ username: `p.user${n}`, email: `p.user${n}@example.test`, employee_id: `PU${n}`, display_name: `Person ${n}`, password: "Persona!Pass42" });

describe("personas", () => {
  let db, server, port, admin, helix, acme, byCode;

  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    server = http.createServer(createApp(db)); // starts the modules, so every resource the standard personas use exists
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    port = server.address().port;
    admin = await login(port, "admin", "HelixAdmin!42");
    helix = queryOne(db, "SELECT id FROM organizations WHERE code = 'helix'").id;
    acme = Number((await createTenantAsync(db, { code: "acme", name: "Acme Works" }, null, null)).id);
    byCode = async (tenant) => Object.fromEntries((await personas.listPersonas(db, tenant)).map((p) => [p.code, p]));
  });
  after(async () => {
    server?.close();
    await db.close();
  });

  test("every resource the standard personas use exists in the installation (no typos)", async () => {
    assert.deepEqual(await personas.missingStandardResources(db), []);
  });

  test("a new customer gets the 17 standard personas, once", async () => {
    const list = await personas.listPersonas(db, acme);
    assert.equal(list.length, 17);
    assert.deepEqual(list.map((p) => p.code).sort(), personas.standardPersonas().map((p) => p.code).sort());
    for (const p of list) {
      const extra = {
        receiving: ["persona.receiving.returns", "persona.receiving.lots"],
        planner: ["persona.planning.requisitions"],
        planning_head: ["persona.planning.requisitions", "persona.planning-head.reports"],
        supervisor: ["persona.supervisor.routes", "persona.supervisor.actions", "persona.supervisor.roster"],
        maintenance: ["persona.maintenance.units", "persona.maintenance.predictions"],
        dispatcher: ["persona.dispatcher.work-orders", "persona.storekeeper.items", "persona.dispatcher.lots"],
        buyer: ["persona.buyer.requisitions", "persona.buyer.work-orders", "persona.buyer.vendors", "persona.buyer.vendor-portal"],
        operator: ["persona.operator.materials", "persona.operator.non-conformance"],
        quality_inspector: ["persona.quality-inspector.receiving", "persona.quality-inspector.returns", "persona.quality-inspector.issues"],
        quality_manager: ["persona.quality-manager.receiving", "persona.quality-manager.verification", "persona.change-board", "persona.quality-manager.requirements"],
        executive: ["persona.change-board"],
        product_engineer: ["persona.product-engineer.definition", "persona.product-engineer.production", "persona.product-engineer.change", "persona.product-engineer.change-items"],
        storekeeper: ["persona.storekeeper.items", "persona.storekeeper.work-orders"],
      }[p.code] ?? [];
      extra.push("persona.inbox", "persona.saved-searches", "persona.projects.read"); // everyone keeps their own inbox and saved searches, and sees every project
      if (["sales", "sales_head", "planning_head"].includes(p.code)) extra.push("persona.projects.sales");
      if (["sales_head", "executive"].includes(p.code)) extra.push("persona.projects.close");
      if (["finance", "planning_head"].includes(p.code)) extra.push("persona.projects.expenses");
      assert.deepEqual(p.roles.map((r) => r.code).sort(), [`persona.${p.code}`, ...extra].sort(), `${p.code} has its role${extra.length ? " and its extra role" : ""}`);
      assert.ok(personas.homes().some((h) => h.key === p.home_key), `${p.code} has a real home`);
    }
    assert.equal(await personas.ensureStandardPersonas(db, acme), 0, "a second call changes nothing");
    assert.equal((await personas.listPersonas(db, acme)).length, 17);
  });

  test("an existing customer gets them on first use, and what it changed is not undone", async () => {
    run(db, "INSERT INTO organizations (code, name, kind, status) VALUES ('older-co', 'Older Co', 'tenant', 'active')");
    const older = queryOne(db, "SELECT id FROM organizations WHERE code = 'older-co'").id;
    assert.equal((await personas.listPersonas(db, older)).length, 0, "an existing customer has none before");
    assert.equal(await personas.ensureStandardPersonas(db, older), 17);
    const p = (await byCode(older)).sales;
    await personas.deletePersona(db, older, p.id);
    assert.equal(await personas.ensureStandardPersonas(db, older), 0);
    assert.equal((await personas.listPersonas(db, older)).length, 16, "a deleted persona does not come back");
    await personas.ensureAllTenants(db); // sets up every customer that has not been yet (the seeded one)
    assert.equal(await personas.ensureAllTenants(db), 0, "every customer is set up already");
    assert.equal((await personas.listPersonas(db, older)).length, 16, "and a customer that was set up is left as it is");
  });

  test("adding a person to Buyer grants buyer access and nothing more", async () => {
    const buyer = (await byCode(helix)).buyer;
    const before = await personas.listPeople(db, helix, buyer.id);
    const people = await personas.addPerson(db, helix, buyer.id, { new_user: newUser(1) });
    const u = people.find((x) => x.username === "p.user1");
    assert.equal(people.length, before.length + 1);
    // what a buyer does
    for (const [res, act] of [["iam.procurement.orders", "create"], ["iam.procurement.sourcing", "execute"], ["iam.procurement.requisitions", "update"], ["iam.workflow.tasks", "read"], ["iam.notifications.inbox", "read"], ["iam.procurement.vendor-portal", "update"]]) {
      assert.equal(await can(db, u.id, res, act), true, `${res} ${act}`);
    }
    // what a buyer does not do
    for (const [res, act] of [["iam.procurement.order-approval", "execute"], ["iam.procurement.requisition-approval", "execute"], ["iam.mes-core.work-orders", "create"], ["iam.users", "read"], ["iam.roles", "update"], ["iam.platform", "read"], ["iam.personas", "update"], ["iam.registry.definitions", "update"], ["iam.procurement.orders", "delete"]]) {
      assert.equal(await can(db, u.id, res, act), false, `${res} ${act} is not a buyer's`);
    }
    await personas.removePerson(db, helix, buyer.id, u.id);
    assert.equal(await can(db, u.id, "iam.procurement.orders", "create"), false, "leaving the persona takes the access away");
  });

  test("a person in two personas has both accesses; the lower sort order is their home", async () => {
    const all = await byCode(helix);
    const u = (await personas.addPerson(db, helix, all.receiving.id, { new_user: newUser(2) })).find((x) => x.username === "p.user2");
    await personas.addPerson(db, helix, all.buyer.id, { user_id: u.id });
    assert.equal(await can(db, u.id, "iam.procurement.receipts", "create"), true);
    assert.equal(await can(db, u.id, "iam.procurement.orders", "create"), true);
    const first = [all.receiving, all.buyer].sort((a, b) => a.sort_order - b.sort_order)[0];
    assert.equal((await personas.homeOf(db, helix, u.id)).persona.code, first.code);
  });

  test("plan_owner is readable, per person and per persona", async () => {
    const all = await byCode(helix);
    assert.equal(all.planning_head.plan_owner, true);
    assert.equal(all.planner.plan_owner, false, "a planner builds previews; only the planning head commits");
    assert.equal(all.buyer.plan_owner, false);
    const planner = (await personas.addPerson(db, helix, all.planning_head.id, { new_user: newUser(3) })).find((x) => x.username === "p.user3");
    const buyer = (await personas.listPeople(db, helix, all.buyer.id)).find((x) => x.username === "p.user2");
    assert.equal(await personas.isPlanOwner(db, helix, planner.id), true);
    assert.equal(await personas.isPlanOwner(db, helix, buyer.id), false);
    const token = await login(port, "p.user3", "Persona!Pass42");
    const me = await request(port, "GET", "/api/v1/personas/me", { token });
    assert.deepEqual([me.body.persona.code, me.body.plan_owner, me.body.home_key], ["planning_head", true, "planning"]);
  });

  test("a person lands on their own home; a person with no persona lands on the workspace", async () => {
    const all = await byCode(helix);
    await personas.addPerson(db, helix, all.operator.id, { new_user: newUser(4) });
    const ws = await request(port, "GET", "/api/workspace", { token: await login(port, "p.user4", "Persona!Pass42") });
    assert.equal(ws.status, 200);
    assert.deepEqual([ws.body.home.persona.code, ws.body.home.home_path], ["operator", "/shop-floor"]);
    const plain = await request(port, "GET", "/api/workspace", { token: admin });
    assert.deepEqual([plain.body.home.persona, plain.body.home.home_path], [null, "/"]);
  });

  test("the customer admin manages personas over the API: create, copy, rename, roles, people, delete", async () => {
    const api = (m, p, body) => request(port, m, `/api/v1/personas${p}`, { token: admin, body });
    const made = await api("POST", "", { code: "tool_setter", name: "Tool setter", home_key: "shop_floor", description: "Sets up tools" });
    assert.equal(made.status, 201);
    const id = made.body.id;
    assert.equal((await api("POST", "", { code: "tool_setter", name: "Again" })).status, 409, "the code is unique");
    assert.equal((await api("POST", "", { code: "Bad Code", name: "x" })).status, 400);
    assert.equal((await api("POST", "", { code: "x1", name: "x", home_key: "nowhere" })).status, 400);

    const roles = (await api("GET", "/roles")).body.items;
    const buyerRole = roles.find((r) => r.code === "persona.buyer");
    const withRole = await api("PUT", `/${id}/roles`, { role_ids: [buyerRole.id] });
    assert.deepEqual(withRole.body.roles.map((r) => r.code), ["persona.buyer"]);

    const copy = await api("POST", `/${id}/copy`, { code: "tool_setter_night", name: "Tool setter (night)" });
    assert.equal(copy.status, 201);
    assert.deepEqual([copy.body.roles.map((r) => r.code), copy.body.home_key, copy.body.people, copy.body.plan_owner], [["persona.buyer"], "shop_floor", 0, false]);

    const renamed = await api("PUT", `/${id}`, { name: "Tool preparer", plan_owner: true, home_key: "production", scope: { plant: "main" } });
    assert.deepEqual([renamed.body.name, renamed.body.plan_owner, renamed.body.home_path, renamed.body.scope], ["Tool preparer", true, "/production", { plant: "main" }]);

    const added = await api("POST", `/${id}/people`, { new_user: newUser(5) });
    assert.equal(added.status, 201);
    const person = added.body.items[0];
    assert.equal(await can(db, person.id, "iam.procurement.orders", "create"), true, "the persona's role reaches the person");
    assert.equal((await api("DELETE", `/${id}`)).status, 409, "a persona with people is not deleted");
    assert.equal((await api("DELETE", `/${id}/people/${person.id}`)).status, 200);
    assert.equal((await api("DELETE", `/${id}`)).status, 200);
    assert.equal((await api("GET", `/${id}`)).status, 404);
    assert.equal(queryOne(db, "SELECT count(*) AS n FROM groups WHERE code = ?", [`persona.${helix}.tool_setter`]).n, 0, "the backing group went with it");
    assert.equal((await api("GET", "/people/unassigned")).status, 200);
  });

  test("only someone with the permission manages personas", async () => {
    const reader = await login(port, "j.patel", "HelixUser!42");
    assert.equal((await request(port, "GET", "/api/v1/personas", { token: reader })).status, 403);
    assert.equal((await request(port, "POST", "/api/v1/personas", { token: reader, body: { code: "zz", name: "ZZ" } })).status, 403);
    assert.equal((await request(port, "GET", "/api/v1/personas/me", { token: reader })).status, 200, "everybody can see their own home");
    assert.equal((await request(port, "GET", "/api/v1/personas")).status, 401);
  });

  test("customers are separate: another customer's personas and people are out of reach", async () => {
    const mine = (await request(port, "GET", "/api/v1/personas", { token: admin })).body.items;
    const theirs = await personas.listPersonas(db, acme);
    assert.equal(mine.some((p) => theirs.some((t) => t.id === p.id)), false);
    assert.equal((await request(port, "GET", `/api/v1/personas/${theirs[0].id}`, { token: admin })).status, 404);
    assert.equal((await request(port, "PUT", `/api/v1/personas/${theirs[0].id}`, { token: admin, body: { name: "Hacked" } })).status, 404);
    const foreign = queryOne(db, "SELECT id FROM users WHERE tenant_id = ? LIMIT 1", [helix]);
    const acmeBuyer = theirs.find((t) => t.code === "buyer");
    await assert.rejects(() => personas.addPerson(db, acme, acmeBuyer.id, { user_id: foreign.id }), /Person not found/);
  });

  test("Receiving's extra role: given by default, removable per customer, given once to existing customers, and a removal is never undone", async () => {
    const api = (m, p, body) => request(port, m, `/api/v1/personas${p}`, { token: admin, body });
    const rights = [["iam.procurement.returns", "create"], ["iam.procurement.returns", "update"], ["iam.manufacturing-quality.issues", "create"]];
    const all = await byCode(helix);
    const clerk = (await personas.addPerson(db, helix, all.receiving.id, { new_user: newUser(40) })).find((x) => x.username === "p.user40");
    for (const [res, act] of rights) assert.equal(await can(db, clerk.id, res, act), true, `receiving may ${act} ${res}`);
    // the extra role holds only these rights: the main role does not, so removing the extra role is enough to take them away
    const main = queryOne(db, "SELECT id FROM roles WHERE code = 'persona.receiving'").id;
    assert.equal(queryOne(db, "SELECT count(*) AS n FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id JOIN resources r ON r.id = p.resource_id WHERE rp.role_id = ? AND r.code IN ('iam.procurement.returns', 'iam.manufacturing-quality.issues')", [main]).n * 1, 0);

    // this customer's admin takes it off its Receiving persona; another customer keeps it
    const kept = all.receiving.roles.filter((r) => r.code !== "persona.receiving.returns").map((r) => r.id);
    const removed = await api("PUT", `/${all.receiving.id}/roles`, { role_ids: kept });
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    assert.deepEqual(removed.body.roles.map((r) => r.code), ["persona.inbox", "persona.projects.read", "persona.receiving", "persona.receiving.lots", "persona.saved-searches"], "its other extra roles (the inbox, lots at the dock, saved searches) stay");
    for (const [res, act] of rights) assert.equal(await can(db, clerk.id, res, act), false, `after the removal receiving may not ${act} ${res}`);
    assert.equal(await can(db, clerk.id, "iam.procurement.receipts", "create"), true, "the rest of receiving's access is untouched");
    assert.ok((await byCode(acme)).receiving.roles.some((r) => r.code === "persona.receiving.returns"), "another customer is not affected");

    // the start-up pass and first use change nothing for a customer already on this version: the removal stays
    await personas.ensureAllTenants(db);
    await personas.ensureStandardPersonas(db, helix);
    assert.ok(!(await byCode(helix)).receiving.roles.some((r) => r.code === "persona.receiving.returns"), "a removal is never undone");

    // a customer that had its personas before this version gets the role once, at start-up
    const before = await byCode(acme);
    await personas.setPersonaRoles(db, acme, before.receiving.id, before.receiving.roles.filter((r) => r.code !== "persona.receiving.returns").map((r) => r.id));
    run(db, "UPDATE persona_setup SET standard_version = 1 WHERE tenant_id = ?", [acme]);
    await personas.ensureAllTenants(db);
    assert.ok((await byCode(acme)).receiving.roles.some((r) => r.code === "persona.receiving.returns"), "given on upgrade");
    assert.equal(Number(queryOne(db, "SELECT standard_version FROM persona_setup WHERE tenant_id = ?", [acme]).standard_version), personas.STANDARD_VERSION);
    // and only once: removed after the upgrade, it stays removed
    await personas.setPersonaRoles(db, acme, before.receiving.id, before.receiving.roles.filter((r) => r.code !== "persona.receiving.returns").map((r) => r.id));
    await personas.ensureAllTenants(db);
    assert.ok(!(await byCode(acme)).receiving.roles.some((r) => r.code === "persona.receiving.returns"));
  });
});
