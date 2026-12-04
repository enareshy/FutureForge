process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { queryOne, run } from "../db.js";
import * as users from "../services/users.js";
import * as roles from "../services/roles.js";
import { startAccessHarness } from "./access-harness.js";

// Custom properties: the platform team adds global ones, a customer's administrator adds the customer's own, and a customer never sees
// another customer's. Values are checked on the record's own access rules.
describe("custom properties on existing records", () => {
  let h;
  let otherTenant;
  let partA;
  let partB;
  const PW = "AclHarness!4242";

  before(async () => {
    h = await startAccessHarness({
      prefix: "prop",
      grants: { "iam.metadata": ["read", "create", "update"], "iam.pdm.items": ["read", "update"] },
    });
    run(h.db, "INSERT INTO organizations (code, name, kind, status) VALUES ('prop-other', 'Other customer', 'tenant', 'active')", []);
    otherTenant = Number(queryOne(h.db, "SELECT id FROM organizations WHERE code = 'prop-other'").id);
    run(h.db, "UPDATE organizations SET tenant_id = id WHERE id = ?", [otherTenant]);
    const other = users.createUser(h.db, { username: "prop.otheradmin", email: "prop.otheradmin@harness.example", employee_id: "HPROP999", display_name: "other admin", organization_id: otherTenant, password: PW });
    const adminRole = queryOne(h.db, "SELECT id FROM roles WHERE code = 'prop.admin'").id;
    roles.assignUserRole(h.db, other.id, adminRole, otherTenant, null, null);
    h.otherToken = (await login("prop.otheradmin")).token;

    partA = Number(run(h.db, "INSERT INTO pdm_items (item_ref, tenant_id, organization_id, item_number, name) VALUES ('PROP-A', ?, ?, 'PROP-A-1', 'part a')", [h.tenant, h.tenant]).lastInsertId);
    partB = Number(run(h.db, "INSERT INTO pdm_items (item_ref, tenant_id, organization_id, item_number, name) VALUES ('PROP-B', ?, ?, 'PROP-B-1', 'part b')", [otherTenant, otherTenant]).lastInsertId);
  });

  after(() => h?.close());

  async function login(username) {
    const res = await fetch(`http://127.0.0.1:${h.port}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username, password: PW }) });
    return res.json();
  }
  async function asOther(method, path, body) {
    const res = await fetch(`http://127.0.0.1:${h.port}${path}`, { method, headers: { "Content-Type": "application/json", Authorization: `Bearer ${h.otherToken}` }, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }
  const codes = (res) => res.body.items.map((d) => d.code);

  test("a customer administrator adds the customer's own property; another customer does not see it", async () => {
    const made = await h.api("custadmin", "POST", "/api/v1/properties/definitions", { object_kind: "pdm_item", code: "cost_centre", label: "Cost centre", data_type: "text" });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal(made.body.scope, "customer");
    assert.deepEqual(codes(await h.api("custadmin", "GET", "/api/v1/properties/definitions?kind=pdm_item")), ["cost_centre"]);
    assert.deepEqual(codes(await asOther("GET", "/api/v1/properties/definitions?kind=pdm_item")), []);
  });

  test("another customer may use the same code for its own property, independently", async () => {
    const made = await asOther("POST", "/api/v1/properties/definitions", { object_kind: "pdm_item", code: "cost_centre", label: "Kostenstelle", data_type: "number" });
    assert.equal(made.status, 201);
    assert.equal((await h.api("custadmin", "GET", "/api/v1/properties/definitions?kind=pdm_item")).body.items[0].label, "Cost centre");
  });

  test("only the platform team can add a global property, and every customer sees it", async () => {
    const body = { object_kind: "pdm_item", code: "hazard_class", label: "Hazard class", data_type: "list", options: ["none", "flammable"], scope: "global" };
    assert.equal((await h.api("custadmin", "POST", "/api/v1/properties/definitions", body)).status, 403);
    assert.equal((await h.api("platform", "POST", "/api/v1/properties/definitions", body)).status, 201);
    assert.ok(codes(await h.api("custadmin", "GET", "/api/v1/properties/definitions?kind=pdm_item")).includes("hazard_class"));
    assert.ok(codes(await asOther("GET", "/api/v1/properties/definitions?kind=pdm_item")).includes("hazard_class"));
  });

  test("a customer cannot reuse a global code, change a global property, or touch another customer's", async () => {
    const dup = await h.api("custadmin", "POST", "/api/v1/properties/definitions", { object_kind: "pdm_item", code: "hazard_class", label: "x" });
    assert.equal(dup.status, 409);
    const defs = (await h.api("custadmin", "GET", "/api/v1/properties/definitions?kind=pdm_item")).body.items;
    const global = defs.find((d) => d.code === "hazard_class");
    const own = defs.find((d) => d.code === "cost_centre");
    assert.equal((await h.api("custadmin", "PUT", `/api/v1/properties/definitions/${global.id}`, { label: "hacked" })).status, 403);
    assert.equal((await asOther("PUT", `/api/v1/properties/definitions/${own.id}`, { label: "hacked" })).status, 404);
  });

  test("values are validated, saved per record, and visible only to the owning customer", async () => {
    const ok = await h.api("custadmin", "PUT", `/api/v1/properties/pdm_item/${partA}`, { values: { cost_centre: "CC-100", hazard_class: "flammable" } });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body.values, { cost_centre: "CC-100", hazard_class: "flammable" });
    assert.equal((await h.api("custadmin", "PUT", `/api/v1/properties/pdm_item/${partA}`, { values: { hazard_class: "radioactive" } })).status, 400);
    assert.equal((await h.api("custadmin", "PUT", `/api/v1/properties/pdm_item/${partA}`, { values: { nope: 1 } })).status, 400);
    // the other customer cannot reach the first customer's record at all
    assert.equal((await asOther("GET", `/api/v1/properties/pdm_item/${partA}`)).status, 404);
    // and its own record shows its own number-typed property, not the first customer's text one
    const mine = await asOther("PUT", `/api/v1/properties/pdm_item/${partB}`, { values: { cost_centre: "42" } });
    assert.equal(mine.status, 200);
    assert.equal(mine.body.values.cost_centre, 42);
    assert.ok(Object.hasOwn(mine.body.values, "hazard_class"), "global property is offered to every customer");
  });

  test("a user without rights on the record cannot read or write its properties", async () => {
    assert.ok([403, 404].includes((await h.api("nobody", "GET", `/api/v1/properties/pdm_item/${partA}`)).status));
    assert.ok([403, 404].includes((await h.api("nobody", "PUT", `/api/v1/properties/pdm_item/${partA}`, { values: { cost_centre: "x" } })).status));
  });

  test("a required property must have a value, and list columns return only the customer's own values", async () => {
    await h.api("custadmin", "POST", "/api/v1/properties/definitions", { object_kind: "pdm_item", code: "owner_team", label: "Owner team", required: true, show_in_list: true });
    assert.equal((await h.api("custadmin", "PUT", `/api/v1/properties/pdm_item/${partA}`, { values: { cost_centre: "CC-1" } })).status, 400);
    assert.equal((await h.api("custadmin", "PUT", `/api/v1/properties/pdm_item/${partA}`, { values: { owner_team: "Pumps" } })).status, 200);
    const cols = await h.api("custadmin", "POST", "/api/v1/properties/pdm_item/columns", { ids: [partA, partB] });
    assert.deepEqual(cols.body.defaults, ["owner_team"]);
    assert.ok(cols.body.definitions.some((d) => d.code === "hazard_class"), "every active property is offered for the column chooser");
    assert.deepEqual(cols.body.values[partA], { owner_team: "Pumps" });
    assert.equal(cols.body.values[partB], undefined, "another customer's record is not returned");
    const chosen = await h.api("custadmin", "POST", "/api/v1/properties/pdm_item/columns", { ids: [partA], codes: ["hazard_class"] });
    assert.deepEqual(chosen.body.values[partA], { hazard_class: "flammable" }, "the user's chosen columns, not the defaults");
  });

  test("a property can be switched off, and an unknown kind is refused", async () => {
    const defs = (await h.api("custadmin", "GET", "/api/v1/properties/definitions?kind=pdm_item")).body.items;
    const own = defs.find((d) => d.code === "cost_centre");
    assert.equal((await h.api("custadmin", "PUT", `/api/v1/properties/definitions/${own.id}`, { active: false })).status, 200);
    assert.ok(!codes(await h.api("custadmin", "GET", "/api/v1/properties/definitions?kind=pdm_item")).includes("cost_centre"));
    assert.equal((await h.api("custadmin", "GET", "/api/v1/properties/definitions?kind=spaceship")).status, 400);
  });
});
