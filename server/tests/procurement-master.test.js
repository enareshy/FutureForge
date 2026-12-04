process.env.FILE_STORAGE_PROVIDER = "memory";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { queryAll, queryOne, run } from "../db.js";
import { startAccessHarness } from "./access-harness.js";
import { migrateProcurementGrants } from "../services/procurement/migrate-grants.js";
import { taxOf } from "../services/procurement/master.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = {
  "iam.procurement.overview": ["read"],
  "iam.procurement.admin": ALL,
  "iam.procurement.vendors": ALL,
  "iam.procurement.sourcing": ALL,
  "iam.procurement.agreements": ALL,
  "iam.pdm.items": ["read"],
};
const GSTIN = "27ABCDE1234F1Z5"; // PAN ABCDE1234F inside

describe("Procurement: vendor master, documents, approved vendor list, terms, tax and settings", () => {
  let h;
  const api = (who, method, path, body) => h.api(who, method, `/api/v1/procurement${path}`, body);
  const item = (number) => Number(run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, ?, ?, 'PART', 'RELEASED')", [h.tenant, h.DESIGN, number, number]).lastInsertId);
  const vendor = async (code, qualify = true) => {
    assert.equal((await api("designer", "POST", "/vendors", { code, name: `Vendor ${code}` })).status, 201);
    if (qualify) assert.equal((await api("englead", "POST", `/vendors/${code}/status`, { status: "QUALIFIED" })).status, 200);
    return code;
  };
  const event = async (title, items) => {
    const created = await api("designer", "POST", "/sourcing", { title, scope: "Supply parts to the plant", lines: items.map((i) => ({ item: i, quantity: 10 })) });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    return created.body.number;
  };

  before(async () => {
    h = await startAccessHarness({ prefix: "procm", grants: GRANTS, supervisorGrants: { "iam.procurement.vendor-approval": ["execute"], "iam.procurement.sourcing-approval": ["execute"] } });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/procurement`, { enabled: true, source: "contract" })).status, 200);
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
  });
  after(() => h?.close());

  test("the vendor profile checks the GSTIN and the PAN, and links a category and payment terms of the same customer", async () => {
    await vendor("PM-V1");
    const cat = await api("designer", "POST", "/categories", { code: "BEARINGS", name: "Bearings" });
    assert.equal(cat.status, 201, JSON.stringify(cat.body));
    const terms = await api("designer", "POST", "/payment-terms", { code: "N45", name: "Net 45", net_days: 45 });
    assert.equal(terms.status, 201, JSON.stringify(terms.body));
    const bad = (body) => api("designer", "PATCH", "/vendors/PM-V1/profile", body);
    assert.equal((await bad({ country: "IN", tax_id: "NOT-A-GSTIN" })).status, 422);
    assert.equal((await bad({ country: "IN", tax_id: GSTIN, pan: "ZZZZZ9999Z" })).status, 422); // PAN differs from the GSTIN
    assert.equal((await bad({ currency: "rupees" })).status, 422);
    assert.equal((await bad({ category_id: 999999 })).status, 422);
    assert.equal((await bad({ risk: "EXTREME" })).status, 422);
    const ok = await bad({ country: "IN", tax_id: GSTIN, pan: "ABCDE1234F", currency: "inr", legal_name: "Vendor One Pvt Ltd", category_id: cat.body.id, payment_terms_id: terms.body.id, risk: "LOW", finance_reference: "SAP-10045" });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.currency, "INR");
    assert.equal(ok.body.usable, true);
    assert.equal((await api("designer", "GET", "/vendors/PM-V1/profile")).body.finance_reference, "SAP-10045");
    assert.equal((await api("designer", "POST", "/categories", { code: "BEARINGS", name: "Again" })).status, 409);
  });

  test("a required document needs an expiry date, and once it has expired the vendor can no longer be invited, issued to or awarded", async () => {
    await vendor("PM-V2");
    const it = "PM-ITEM-A";
    item(it);
    const ev = await event("Doc check", [it]);
    assert.equal((await api("designer", "POST", "/vendors/PM-V2/documents", { kind: "ISO 9001", required_for_qualification: true })).status, 422);
    assert.equal((await api("designer", "POST", "/vendors/PM-V2/documents", { kind: "ISO 9001", issued_on: "2025-01-10", expires_on: "2024-01-10" })).status, 422);
    const doc = await api("designer", "POST", "/vendors/PM-V2/documents", { kind: "ISO 9001", title: "ISO 9001:2015", number: "C-1", issued_on: "2023-01-01", expires_on: "2024-01-01", required_for_qualification: true });
    assert.equal(doc.status, 201, JSON.stringify(doc.body));
    assert.equal(doc.body.expired, true);
    const profile = (await api("designer", "GET", "/vendors/PM-V2/profile")).body;
    assert.equal(profile.status, "QUALIFIED");
    assert.equal(profile.usable, false);
    assert.equal(profile.qualification_lapses_on, "2024-01-01");
    const refused = await api("designer", "POST", `/sourcing/${ev}/bidders`, { vendor: "PM-V2" });
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.match(refused.body.error, /ISO 9001:2015 expired on 2024-01-01/);
    // renewing the document releases the vendor
    const renewed = await api("designer", "PATCH", `/vendors/PM-V2/documents/${doc.body.id}`, { expires_on: "2999-01-01" });
    assert.equal(renewed.status, 200, JSON.stringify(renewed.body));
    assert.equal((await api("designer", "GET", "/vendors/PM-V2/profile")).body.usable, true);
    assert.equal((await api("designer", "POST", `/sourcing/${ev}/bidders`, { vendor: "PM-V2" })).status, 201);
    // a document that lapses after the vendor was invited stops the RFP
    run(h.db, "UPDATE proc_vendor_documents SET expires_on = '2024-02-02' WHERE id = ?", [doc.body.id]);
    const patched = await api("designer", "PATCH", `/sourcing/${ev}`, { bids_due: "2999-12-31T10:00:00Z" });
    assert.ok(patched.status < 300, JSON.stringify(patched.body));
    const issue = await api("designer", "POST", `/sourcing/${ev}/issue`);
    assert.equal(issue.status, 409, JSON.stringify(issue.body));
    assert.match(issue.body.error, /expired/);
    assert.equal((await api("designer", "DELETE", `/vendors/PM-V2/documents/${doc.body.id}`)).status, 200);
    assert.equal((await api("designer", "GET", "/vendors/PM-V2/documents")).body.items.length, 0);
  });

  test("the approved vendor list ranks vendors per item, and a block stops the vendor for that item only", async () => {
    await vendor("PM-V3");
    await vendor("PM-V4");
    const itA = "PM-ITEM-B";
    const itB = "PM-ITEM-C";
    item(itA);
    item(itB);
    const set = (vendorCode, body) => api("designer", "POST", `/vendors/${vendorCode}/approved`, body);
    assert.equal((await set("PM-V3", { item: itA, status: "BLOCKED" })).status, 422); // a block needs a reason
    assert.equal((await set("PM-V3", { item: itA, category_id: 1, status: "APPROVED" })).status, 422); // item or category, not both
    assert.equal((await set("PM-V3", { item: itA, status: "PREFERRED" })).status, 201);
    assert.equal((await set("PM-V4", { item: itA, status: "APPROVED" })).status, 201);
    const list = (await api("designer", "GET", `/items/${itA}/vendors`)).body.items;
    assert.deepEqual(list.map((r) => [r.code, r.standing]), [["PM-V3", "PREFERRED"], ["PM-V4", "APPROVED"]]);
    // changing the standing replaces it, it does not add a second line
    assert.equal((await set("PM-V3", { item: itA, status: "BLOCKED", reason: "Failed incoming inspection three times" })).status, 201);
    const mine = (await api("designer", "GET", "/vendors/PM-V3/approved")).body.items;
    assert.equal(mine.length, 1);
    assert.equal(mine[0].status, "BLOCKED");
    const blockedEvent = await event("Blocked item", [itA]);
    const refused = await api("designer", "POST", `/sourcing/${blockedEvent}/bidders`, { vendor: "PM-V3" });
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.match(refused.body.error, /blocked on the approved vendor list for PM-ITEM-B/);
    const otherEvent = await event("Other item", [itB]);
    assert.equal((await api("designer", "POST", `/sourcing/${otherEvent}/bidders`, { vendor: "PM-V3" })).status, 201);
    assert.equal((await api("designer", "DELETE", `/vendors/PM-V3/approved/${mine[0].id}`)).body.items.length, 0);
    assert.equal((await api("designer", "POST", `/sourcing/${blockedEvent}/bidders`, { vendor: "PM-V3" })).status, 201);
  });

  test("tax codes carry the rate and the split, the split adds up, and the values are checked", async () => {
    const profile = await api("designer", "POST", "/tax-profiles", { code: "GST", name: "India GST", country: "IN" });
    assert.equal(profile.status, 201, JSON.stringify(profile.body));
    const add = (body) => api("designer", "POST", `/tax-profiles/${profile.body.id}/codes`, body);
    assert.equal((await add({ code: "GST18", name: "GST 18%", rate_percent: 18, split: "CGST_SGST", hsn_sac: "8482" })).status, 201);
    assert.equal((await add({ code: "IGST18", name: "IGST 18%", rate_percent: 18, split: "IGST" })).status, 201);
    assert.equal((await add({ code: "GST18", name: "Again", rate_percent: 18 })).status, 409);
    assert.equal((await add({ code: "BAD", name: "Bad", rate_percent: 180 })).status, 422);
    assert.equal((await add({ code: "BAD2", name: "Bad", rate_percent: 5, split: "HALF" })).status, 422);
    assert.equal((await add({ code: "BAD3", name: "Bad", rate_percent: 5, hsn_sac: "12" })).status, 422);
    const listed = (await api("designer", "GET", "/tax-profiles")).body.items.find((p) => p.code === "GST");
    assert.equal(listed.codes.length, 2);
    const codes = Object.fromEntries(listed.codes.map((c) => [c.code, c]));
    assert.deepEqual(taxOf(100001, codes.GST18), { total: 18000, cgst: 9000, sgst: 9000, igst: 0 }); // 18% of 1000.01 is 180.00 (minor units)
    const odd = taxOf(10005, codes.GST18); // 1800.9 -> 1801, halves differ by one paisa but add up
    assert.equal(odd.cgst + odd.sgst, odd.total);
    assert.deepEqual(taxOf(100000, codes.IGST18), { total: 18000, cgst: 0, sgst: 0, igst: 18000 });
  });

  test("settings: the order mode, whether the plant sees amounts and the default currency", async () => {
    const first = await api("designer", "GET", "/settings");
    assert.deepEqual([first.body.order_mode, first.body.site_sees_amounts, first.body.default_currency], ["PLATFORM", true, "INR"]);
    assert.equal((await api("designer", "PATCH", "/settings", { order_mode: "SOMETIMES" })).status, 422);
    assert.equal((await api("designer", "PATCH", "/settings", { default_currency: "rupee" })).status, 422);
    const changed = await api("designer", "PATCH", "/settings", { order_mode: "ERP", site_sees_amounts: false });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    assert.deepEqual([changed.body.order_mode, changed.body.site_sees_amounts], ["ERP", false]);
    assert.equal((await api("designer", "PATCH", "/settings", { default_currency: "usd" })).body.default_currency, "USD");
    assert.equal((await api("designer", "GET", "/settings")).body.order_mode, "ERP");
    assert.equal(queryAll(h.db, "SELECT 1 FROM proc_settings WHERE tenant_id = ?", [h.tenant]).length, 1);
  });

  test("department rules: a user of another department does not see the vendor or its documents", async () => {
    await vendor("PM-V5");
    assert.equal((await api("designer", "GET", "/vendors/PM-V5/profile")).status, 200);
    assert.notEqual((await api("mfg", "GET", "/vendors/PM-V5/profile")).status, 200);
    assert.notEqual((await api("mfg", "POST", "/vendors/PM-V5/documents", { kind: "x" })).status, 201);
    assert.equal((await api("nobody", "GET", "/vendors/PM-V5/profile")).status, 403);
  });

  test("the old MES core paths still answer, with the new permissions", async () => {
    const old = await h.api("designer", "GET", "/api/v1/mes-core/vendors");
    assert.equal(old.status, 200, JSON.stringify(old.body));
    assert.ok(old.body.total >= 1);
    const viaNew = await api("designer", "GET", "/vendors");
    assert.equal(viaNew.body.total, old.body.total);
    assert.equal((await h.api("designer", "POST", "/api/v1/mes-core/vendors", { code: "PM-OLD", name: "Created on the old path" })).status, 201);
    assert.equal((await api("designer", "GET", "/vendors/PM-OLD")).status, 200);
  });

  test("grants on the old MES procurement resources are copied once to the new ones, and not copied again", async () => {
    const perm = (resource, action) => Number(queryOne(h.db, "SELECT p.id FROM permissions p JOIN resources r ON r.id = p.resource_id WHERE r.code = ? AND p.action = ?", [resource, action]).id);
    const role = Number(queryOne(h.db, "SELECT id FROM roles ORDER BY id LIMIT 1").id);
    const user = Number(queryOne(h.db, "SELECT id FROM users ORDER BY id LIMIT 1").id);
    run(h.db, "INSERT INTO role_permissions (role_id, permission_id, effect, organization_id) VALUES (?, ?, 'allow', ?) ON CONFLICT DO NOTHING", [role, perm("iam.mes-core.procurement", "read"), h.DESIGN]);
    run(h.db, "INSERT INTO role_permissions (role_id, permission_id, effect, organization_id) VALUES (?, ?, 'allow', 0) ON CONFLICT DO NOTHING", [role, perm("iam.mes-core.procurement-approval", "execute")]);
    run(h.db, "INSERT INTO access_user_grants (tenant_id, user_id, permission_id, organization_id, effect, reason) VALUES (?, ?, ?, 0, 'allow', 'test') ON CONFLICT DO NOTHING", [h.tenant, user, perm("iam.mes-core.procurement", "update")]);
    run(h.db, "DELETE FROM proc_migrations");
    const has = (resource, action, extra = "") => queryAll(h.db, `SELECT 1 FROM role_permissions WHERE role_id = ? AND permission_id = ? ${extra}`, [role, perm(resource, action)]).length;
    assert.equal(migrateProcurementGrants(h.db), true);
    for (const target of ["vendors", "sourcing", "agreements", "receipts"]) assert.equal(has(`iam.procurement.${target}`, "read", `AND organization_id = ${h.DESIGN}`), 1, target);
    assert.equal(has("iam.procurement.vendor-approval", "execute"), 1);
    assert.equal(has("iam.procurement.sourcing-approval", "execute"), 1);
    assert.equal(queryAll(h.db, "SELECT 1 FROM access_user_grants WHERE user_id = ? AND permission_id = ?", [user, perm("iam.procurement.vendors", "update")]).length, 1);
    // an administrator removes a copied grant; the next start must not bring it back
    run(h.db, "DELETE FROM role_permissions WHERE role_id = ? AND permission_id = ?", [role, perm("iam.procurement.sourcing-approval", "execute")]);
    assert.equal(migrateProcurementGrants(h.db), false);
    assert.equal(has("iam.procurement.sourcing-approval", "execute"), 0);
    // the old grants are untouched
    assert.equal(has("iam.mes-core.procurement", "read", `AND organization_id = ${h.DESIGN}`), 1);
  });
});
