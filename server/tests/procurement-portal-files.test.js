process.env.FILE_STORAGE_PROVIDER = "memory";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { queryAll, queryOne, run } from "../db.js";
import * as roles from "../services/roles.js";
import { startAccessHarness } from "./access-harness.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = {
  "iam.procurement.overview": ["read"], "iam.procurement.admin": ALL, "iam.procurement.vendors": ALL, "iam.procurement.vendor-portal": ALL, "iam.procurement.sourcing": ALL,
  "iam.procurement.orders": [...ALL, "execute"], "iam.procurement.order-approval": ["execute"], "iam.procurement.invoices": ALL, "iam.mes-core.overview": ["read"], "iam.pdm.items": ["read"],
};
const PDF = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(200, 65)]);

describe("Procurement pending round: portal files and invoices entered by vendors", () => {
  let h;
  let LEAD;
  const api = (who, method, path, body) => h.api(who, method, `/api/v1/procurement${path}`, body);
  const portal = (token, method, path, body) => h.raw(method, `/api/v1/portal${path}`, body, token ? { "X-Portal-Token": token } : {});
  const PW = "correct-horse-battery";
  let T1; let T2;
  const upload = (token, name, buffer, query = "") => new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port: h.port, path: `/api/v1/portal/files?name=${encodeURIComponent(name)}${query}`, method: "POST", headers: { "X-Portal-Token": token, "Content-Type": "application/octet-stream", "Content-Length": buffer.length } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => { const text = Buffer.concat(chunks).toString("utf8"); let body = text; try { body = JSON.parse(text); } catch { /* not json */ } resolve({ status: res.statusCode, body }); });
    });
    req.on("error", reject);
    req.end(buffer);
  });
  const download = (path, headers) => new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port: h.port, path, method: "GET", headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end();
  });
  const sentOrder = async (vendor, itemNumber, { quantity = 10, price = 1000 } = {}) => {
    run(h.db, "DELETE FROM proc_approval_rules WHERE tenant_id = ? AND record_kind = 'purchase_order'", [h.tenant]);
    assert.equal((await api("designer", "POST", "/approval-rules", { record_kind: "purchase_order", name: "One", priority: 100, stages: [{ role: LEAD, label: "Lead" }] })).status, 201);
    const made = await api("designer", "POST", "/orders", { vendor, lines: [{ item: itemNumber, quantity, unit_price_minor: price, due_date: "2999-01-01" }] });
    await api("designer", "POST", `/orders/${made.body.number}/steps/submit`, {});
    await api("englead", "POST", `/orders/${made.body.number}/decide`, { decision: "approve" });
    assert.equal((await api("englead", "POST", `/orders/${made.body.number}/steps/send`, {})).status, 200);
    return made.body;
  };

  before(async () => {
    h = await startAccessHarness({ prefix: "procpf", grants: GRANTS, supervisorGrants: { "iam.procurement.vendor-approval": ["execute"] } });
    const lead = roles.createRole(h.db, { code: "procpf.lead", name: "Lead", description: "" }, null, null);
    LEAD = "procpf.lead";
    for (const row of queryAll(h.db, "SELECT p.id FROM permissions p JOIN resources r ON r.id = p.resource_id WHERE r.code IN ('iam.procurement.order-approval', 'iam.procurement.orders') AND p.action = 'execute'")) {
      run(h.db, "INSERT INTO role_permissions (role_id, permission_id, effect, organization_id) VALUES (?, ?, 'allow', 0)", [lead.id, row.id]);
    }
    roles.assignUserRole(h.db, h.people.englead.id, lead.id, h.ENG, null, null);
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/procurement`, { enabled: true, source: "contract" })).status, 200);
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    for (const n of ["PF-A", "PF-B"]) run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, ?, ?, 'PART', 'RELEASED')", [h.tenant, h.DESIGN, n, n]);
    for (const code of ["PF-V1", "PF-V2"]) {
      assert.equal((await api("designer", "POST", "/vendors", { code, name: `Vendor ${code}` })).status, 201);
      assert.equal((await api("englead", "POST", `/vendors/${code}/status`, { status: "QUALIFIED" })).status, 200);
    }
    const tokens = [];
    for (const [code, email] of [["PF-V1", "a@pf-v1.example"], ["PF-V2", "b@pf-v2.example"]]) {
      const inv = await api("designer", "POST", `/portal/vendors/${code}/users`, { email, display_name: code });
      tokens.push((await portal(null, "POST", "/accept", { token: inv.body.invite_token, password: PW })).body.token);
    }
    [T1, T2] = tokens;
  });
  after(() => h?.close());

  test("a vendor uploads a document: type, content and size are checked, and only the vendor and the buyer can fetch it", async () => {
    const ok = await upload(T1, "ISO-9001.pdf", PDF, "&purpose=DOCUMENT");
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.deepEqual([ok.body.name, ok.body.size_bytes, ok.body.purpose, ok.body.reference], ["ISO-9001.pdf", PDF.length, "DOCUMENT", `portal-file:${ok.body.id}`]);
    assert.equal((await upload(T1, "run.exe", Buffer.from("MZ....."))).status, 422, "a program is not a document");
    assert.equal((await upload(T1, "fake.pdf", Buffer.from("this is not a pdf at all"))).status, 422, "the content must match the type");
    assert.equal((await upload(T1, "empty.pdf", Buffer.alloc(0))).status, 422);
    assert.equal((await upload(T1, "x.pdf", PDF, "&purpose=NOPE")).status, 422);
    assert.equal((await upload(T1, "virus.txt", Buffer.from("X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*"))).status, 422, "the virus scan refuses it");
    assert.equal((await upload(T1, "big.pdf", Buffer.concat([PDF, Buffer.alloc(10 * 1024 * 1024)]))).status, 413);
    assert.equal((await portal(T1, "GET", "/files")).body.items.length, 1);
    assert.equal((await portal(T2, "GET", "/files")).body.items.length, 0, "another vendor sees none of it");
    const mine = await download(`/api/v1/portal/files/${ok.body.id}/download`, { "X-Portal-Token": T1 });
    assert.equal(mine.status, 200);
    assert.equal(Buffer.compare(mine.body, PDF), 0);
    assert.equal(mine.headers["content-type"], "application/octet-stream");
    assert.match(mine.headers["content-disposition"], /^attachment; filename="ISO-9001.pdf"/);
    assert.equal(mine.headers["x-content-type-options"], "nosniff");
    assert.equal((await download(`/api/v1/portal/files/${ok.body.id}/download`, { "X-Portal-Token": T2 })).status, 404);
    assert.equal((await download(`/api/v1/portal/files/${ok.body.id}/download`, {})).status, 401);
    const staff = await download(`/api/v1/procurement/portal/files/${ok.body.id}/download`, { Authorization: `Bearer ${h.staffToken.designer}` });
    assert.equal(staff.status, 200);
    assert.equal(Buffer.compare(staff.body, PDF), 0);
    assert.equal((await download(`/api/v1/procurement/portal/files/${ok.body.id}/download`, { Authorization: `Bearer ${h.staffToken.nobody}` })).status, 403);
    assert.equal((await api("designer", "GET", "/portal/vendors/PF-V1/files")).body.items.length, 1);
    assert.equal((await api("designer", "GET", "/portal/vendors/PF-V2/files")).body.items.length, 0);
  });

  test("files can be attached to a bid, a document request and a shipping notice, but only the vendor's own", async () => {
    const f1 = (await upload(T1, "quote.pdf", PDF, "&purpose=BID")).body;
    const other = (await upload(T2, "theirs.pdf", PDF)).body;
    const rfq = await api("designer", "POST", "/sourcing", { title: "Bearings", scope: "Bearings", lines: [{ item: "PF-A", quantity: 10 }] });
    await api("designer", "POST", `/sourcing/${rfq.body.number}/bidders`, { vendor: "PF-V1" });
    await api("designer", "PATCH", `/sourcing/${rfq.body.number}`, { bids_due: "2999-12-31T10:00:00Z" });
    await api("designer", "POST", `/sourcing/${rfq.body.number}/issue`);
    const lines = [{ item: "PF-A", unit_price: 10 }];
    assert.equal((await portal(T1, "POST", `/rfqs/${rfq.body.number}/bid`, { lines, attachments: [other.reference] })).status, 404, "not the vendor's file");
    assert.equal((await portal(T1, "POST", `/rfqs/${rfq.body.number}/bid`, { lines, attachments: [f1.reference] })).status, 201);
    assert.equal((await portal(T1, "POST", `/rfqs/${rfq.body.number}/bid`, { lines, attachments: [f1.reference] })).status, 201, "revising the bid does not attach it twice");
    const files = (await api("designer", "GET", `/sourcing/${rfq.body.number}/files`)).body.items;
    assert.deepEqual(files.map((f) => [f.kind, f.vendor, f.file_reference]), [["bid", "PF-V1", f1.reference]]);
    // a document request carries the file; approving keeps it
    const doc = await portal(T1, "POST", "/documents/requests", { kind: "ISO 9001 certificate", file: f1.id });
    assert.equal(doc.status, 201);
    assert.equal(doc.body.payload.file_reference, f1.reference);
    assert.equal((await api("designer", "POST", `/portal/requests/${doc.body.id}/decide`, { decision: "approve" })).body.status, "APPROVED");
    assert.equal((await api("designer", "GET", "/vendors/PF-V1/documents")).body.items[0].file_reference, f1.reference);
    // a shipping notice
    const o = await sentOrder("PF-V1", "PF-A");
    const asn = await portal(T1, "POST", `/orders/${o.number}/shipping-notices`, { asn_number: "S-1", lines: [{ line_no: 1, quantity: 10, lot_number: "L1" }], file: f1.id });
    assert.equal(asn.status, 201, JSON.stringify(asn.body));
    assert.equal(asn.body.shipping_notices[0].file_reference, f1.reference);
    assert.equal((await portal(T1, "POST", `/orders/${o.number}/shipping-notices`, { asn_number: "S-2", lines: [{ line_no: 1, quantity: 1 }], file: other.id })).status, 404);
  });

  test("a vendor enters its own invoice against its sent orders; it is routed and matched like any other, and says so", async () => {
    const o = await sentOrder("PF-V1", "PF-B", { quantity: 10, price: 1000 });
    const mine = await sentOrder("PF-V2", "PF-B", { quantity: 5, price: 500 });
    const draft = await api("designer", "POST", "/orders", { vendor: "PF-V1", lines: [{ item: "PF-B", quantity: 1, unit_price_minor: 1, due_date: "2999-01-01" }] });
    const file = (await upload(T1, "invoice.pdf", PDF, "&purpose=INVOICE")).body;
    const body = { vendor_invoice_number: "PF-INV-1", invoice_date: "2026-12-01", file: file.id, lines: [{ order: o.number, line: 1, quantity: 10, unit_price_minor: 1100 }] };
    assert.equal((await portal(T1, "POST", "/invoices", { ...body, lines: [{ order: mine.number, line: 1, quantity: 5 }] })).status, 422, "another vendor's order");
    assert.equal((await portal(T1, "POST", "/invoices", { ...body, lines: [{ order: draft.body.number, line: 1, quantity: 1 }] })).status, 422, "an order not sent");
    assert.equal((await portal(T1, "POST", "/invoices", { ...body, lines: [] })).status, 422);
    assert.equal((await portal(T1, "POST", "/invoices", { ...body, file: 999999 })).status, 404);
    const made = await portal(T1, "POST", "/invoices", { ...body, tds_minor: 5000 });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal(made.body.entered_by_you, true);
    assert.equal(made.body.status, "UNDER_REVIEW", "the price and the missing receipt put it on hold, as for staff");
    assert.equal((await portal(T1, "POST", "/invoices", body)).status, 409, "the same invoice number is booked once");
    const staff = (await api("designer", "GET", `/invoices/${made.body.number}`)).body;
    assert.equal(staff.entered_via, "PORTAL");
    assert.equal(staff.tds_minor, 0, "the deduction is the buyer's to set");
    assert.equal(staff.file_reference, file.reference);
    assert.equal(staff.hold, true);
    assert.deepEqual(staff.history.map((n) => n.kind).slice(0, 1), ["ROUTED"]);
    assert.equal(queryOne(h.db, "SELECT created_by FROM proc_invoices WHERE id = ?", [staff.id]).created_by, null);
    assert.equal((await portal(T2, "GET", "/invoices")).body.items.length, 0);
    assert.ok(queryAll(h.db, "SELECT action FROM proc_portal_log WHERE action = 'INVOICE'").length >= 1);
  });
});
