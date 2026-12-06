process.env.FILE_STORAGE_PROVIDER = "memory";

// Vendor catalogue lists: the vendor asks through the portal, the buyer approves, nothing changes before that, and a vendor sees only its own list.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { queryOne, run } from "../db.js";
import { startAccessHarness } from "./access-harness.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = { "iam.procurement.overview": ["read"], "iam.procurement.admin": ALL, "iam.procurement.vendors": ALL, "iam.procurement.vendor-portal": ALL, "iam.procurement.agreements": ALL, "iam.procurement.analytics": ["read"], "iam.mes-core.overview": ["read"], "iam.pdm.items": ["read"] };
const STRONG = "correct-horse-battery";

describe("Procurement vendor catalogue", () => {
  let h; let T1; let T2;
  const api = (method, path, body) => h.api("designer", method, `/api/v1/procurement${path}`, body);
  const portal = (token, method, path, body) => h.raw(method, `/api/v1/portal${path}`, body ?? null, token ? { "X-Portal-Token": token } : {});
  const onboard = async (code, email) => {
    const inv = await api("POST", `/portal/vendors/${code}/users`, { email, display_name: code });
    assert.equal(inv.status, 201);
    const sign = await portal(null, "POST", "/accept", { token: inv.body.invite_token, password: STRONG });
    assert.equal(sign.status, 201);
    return sign.body.token;
  };

  before(async () => {
    h = await startAccessHarness({ prefix: "proccat", grants: GRANTS });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/procurement`, { enabled: true, source: "contract" })).status, 200);
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    run(h.db, "INSERT INTO mes_vendors (tenant_id, organization_id, code, name, status) VALUES (?, ?, 'CT-V1', 'Catalogue one', 'QUALIFIED'), (?, ?, 'CT-V2', 'Catalogue two', 'QUALIFIED')", [h.tenant, h.DESIGN, h.tenant, h.DESIGN]);
    for (const n of ["CT-A", "CT-B"]) run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, ?, ?, 'PART', 'RELEASED')", [h.tenant, h.DESIGN, n, `Part ${n}`]);
    T1 = await onboard("CT-V1", "one@cat.example");
    T2 = await onboard("CT-V2", "two@cat.example");
  });
  after(() => h?.close());

  const decide = (id, body) => api("POST", `/portal/requests/${id}/decide`, body);

  test("a price request waits for the buyer and changes nothing until approved", async () => {
    const asked = await portal(T1, "POST", "/catalogue/requests", { item: "CT-A", unit_price: 12.5, currency: "INR", vendor_part_number: "X-100", lead_time_days: 14, min_order_quantity: 10, valid_to: "2999-12-31" });
    assert.equal(asked.status, 201, JSON.stringify(asked.body));
    const id = asked.body.items[0].id;
    assert.equal(asked.body.items[0].kind, "CATALOGUE");
    assert.deepEqual((await portal(T1, "GET", "/catalogue")).body.items, []);
    assert.equal((await portal(T1, "GET", "/catalogue")).body.requests.length, 1);
    assert.deepEqual((await api("GET", "/catalogue/vendor-lists")).body.items, [], "the buyer's list is unchanged");
    assert.equal((await decide(id, { decision: "reject" })).status, 422, "a rejection needs a reason");
    assert.equal((await decide(id, { decision: "approve" })).status, 200);
    const mine = (await portal(T1, "GET", "/catalogue")).body.items;
    assert.deepEqual(mine.map((r) => [r.item, r.unit_price, r.unit_price_minor, r.vendor_part_number, r.lead_time_days, r.min_order_quantity]), [["CT-A", 12.5, 1250, "X-100", 14, 10]]);
    assert.equal((await decide(id, { decision: "approve" })).status, 409, "decided once");
  });

  test("a vendor sees only its own list, and the buyer sees all", async () => {
    assert.equal((await portal(T2, "POST", "/catalogue/requests", { item: "CT-A", unit_price: 11, currency: "INR" })).status, 201);
    const request = (await api("GET", "/portal/requests")).body.items.find((r) => r.vendor === "CT-V2");
    assert.equal((await decide(request.id, { decision: "approve" })).status, 200);
    assert.deepEqual((await portal(T2, "GET", "/catalogue")).body.items.map((r) => [r.vendor, r.unit_price]), [["CT-V2", 11]]);
    assert.deepEqual((await portal(T1, "GET", "/catalogue")).body.items.map((r) => r.vendor), ["CT-V1"]);
    const all = (await api("GET", "/catalogue/vendor-lists")).body.items;
    assert.deepEqual(all.map((r) => r.vendor).sort(), ["CT-V1", "CT-V2"]);
    assert.equal((await api("GET", "/catalogue/vendor-lists?vendor=CT-V2")).body.items.length, 1);
  });

  test("mistakes are refused when asked, with a plain message", async () => {
    const ask = (b) => portal(T1, "POST", "/catalogue/requests", b);
    assert.equal((await ask({ item: "NOPE", unit_price: 1, currency: "INR" })).status, 422);
    assert.equal((await ask({ item: "CT-B", unit_price: 0, currency: "INR" })).status, 422);
    assert.equal((await ask({ item: "CT-B", unit_price: 5, currency: "RUPEES" })).status, 422);
    assert.equal((await ask({ item: "CT-B", unit_price: 5, currency: "INR", valid_from: "2027-02-01", valid_to: "2027-01-01" })).status, 422);
    assert.equal((await ask({ item: "CT-B", unit_price: 5, currency: "INR", valid_to: "soon" })).status, 422);
    assert.equal((await ask({ item: "CT-B", unit_price: 0.001, currency: "INR" })).status, 422, "below the smallest unit");
    assert.equal((await ask({ action: "REMOVE", item: "CT-B" })).status, 422, "nothing to remove");
    assert.equal((await ask({ entries: [] })).status, 422);
    const many = await ask({ entries: [{ item: "CT-B", unit_price: 5, currency: "INR" }, { item: "CT-B", unit_price: -1, currency: "INR" }] });
    assert.equal(many.status, 422);
    assert.match(many.body.error, /Entry 2/);
    assert.equal(queryOne(h.db, "SELECT COUNT(*) AS c FROM proc_vendor_change_requests WHERE tenant_id = ? AND kind = 'CATALOGUE' AND status = 'PENDING'", [h.tenant]).c, 0, "a bad batch leaves nothing behind");
  });

  test("a price in a currency with three decimals keeps them, and a price can be changed and removed", async () => {
    const batch = await portal(T1, "POST", "/catalogue/requests", { entries: [{ item: "CT-B", unit_price: 1.234, currency: "KWD" }, { item: "CT-A", unit_price: 13, currency: "INR" }] });
    assert.equal(batch.status, 201);
    for (const r of batch.body.items) assert.equal((await decide(r.id, { decision: "approve" })).status, 200);
    const mine = (await portal(T1, "GET", "/catalogue")).body.items;
    assert.deepEqual(mine.map((r) => [r.item, r.unit_price, r.unit_price_minor]), [["CT-A", 13, 1300], ["CT-B", 1.234, 1234]]);
    const gone = await portal(T1, "POST", "/catalogue/requests", { action: "REMOVE", item: "CT-B" });
    assert.equal(gone.status, 201);
    assert.equal((await decide(gone.body.items[0].id, { decision: "approve" })).status, 200);
    assert.deepEqual((await portal(T1, "GET", "/catalogue")).body.items.map((r) => r.item), ["CT-A"]);
  });

  test("the cheapest-vendor lookup names the list price as its source", async () => {
    const found = (await api("GET", "/analytics/items/CT-A/cheapest-vendors")).body;
    const by = Object.fromEntries(found.vendors.map((x) => [x.vendor, x]));
    assert.equal(by["CT-V1"].price_source, "vendor catalogue");
    assert.equal(by["CT-V1"].unit_price_minor, 1300);
    assert.equal(by["CT-V2"].unit_price_minor, 1100);
    assert.equal(found.cheapest, "CT-V2");
  });

  test("the buyer can also set a vendor's list price directly, and it is audited", async () => {
    const set = await api("PUT", "/vendors/CT-V2/catalogue", { item: "CT-B", unit_price: 99, currency: "INR" });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    assert.equal(set.body.unit_price_minor, 9900);
    assert.ok(queryOne(h.db, "SELECT COUNT(*) AS c FROM audit_logs WHERE action = 'procurement.catalogue.set'", []).c >= 3);
    assert.equal((await api("PUT", "/vendors/CT-NONE/catalogue", { item: "CT-B", unit_price: 1, currency: "INR" })).status, 404);
  });
});
