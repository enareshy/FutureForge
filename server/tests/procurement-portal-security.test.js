process.env.FILE_STORAGE_PROVIDER = "memory";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { queryAll, run } from "../db.js";
import { totpCode } from "../crypto.js";
import * as roles from "../services/roles.js";
import { startAccessHarness } from "./access-harness.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = {
  "iam.procurement.overview": ["read"], "iam.procurement.admin": ALL, "iam.procurement.vendors": ALL, "iam.procurement.vendor-portal": ALL, "iam.procurement.sourcing": ALL,
  "iam.procurement.orders": [...ALL, "execute"], "iam.procurement.order-approval": ["execute"], "iam.mes-core.overview": ["read"], "iam.pdm.items": ["read"],
};

describe("Procurement pending round: vendor mail and two-factor sign-in for the portal", () => {
  let h;
  let LEAD;
  const api = (who, method, path, body) => h.api(who, method, `/api/v1/procurement${path}`, body);
  const portal = (token, method, path, body) => h.raw(method, `/api/v1/portal${path}`, body, token ? { "X-Portal-Token": token } : {});
  const PW = "correct-horse-battery";
  const step = () => Math.floor(Date.now() / 30000);
  const mailLog = async () => (await api("designer", "GET", "/portal/mail")).body.items;
  let T; let userId;

  before(async () => {
    h = await startAccessHarness({ prefix: "procpm", grants: GRANTS, supervisorGrants: { "iam.procurement.vendor-approval": ["execute"] } });
    const lead = roles.createRole(h.db, { code: "procpm.lead", name: "Lead", description: "" }, null, null);
    LEAD = "procpm.lead";
    for (const row of queryAll(h.db, "SELECT p.id FROM permissions p JOIN resources r ON r.id = p.resource_id WHERE r.code IN ('iam.procurement.order-approval', 'iam.procurement.orders') AND p.action = 'execute'")) {
      run(h.db, "INSERT INTO role_permissions (role_id, permission_id, effect, organization_id) VALUES (?, ?, 'allow', 0)", [lead.id, row.id]);
    }
    roles.assignUserRole(h.db, h.people.englead.id, lead.id, h.ENG, null, null);
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/procurement`, { enabled: true, source: "contract" })).status, 200);
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, 'PM-A', 'PM-A', 'PART', 'RELEASED')", [h.tenant, h.DESIGN]);
    assert.equal((await api("designer", "POST", "/vendors", { code: "PM-V1", name: "Vendor One" })).status, 201);
    assert.equal((await api("englead", "POST", "/vendors/PM-V1/status", { status: "QUALIFIED" })).status, 200);
    assert.equal((await api("designer", "PATCH", "/vendors/PM-V1/profile", { email: "ap@pm-v1.example" })).status, 200);
  });
  after(() => h?.close());

  test("the portal address and the mail switch are settings; the mail switch needs the address", async () => {
    assert.deepEqual((await api("designer", "GET", "/portal/settings")).body, { portal_base_url: "", vendor_mail: false, require_two_factor: false });
    assert.equal((await api("designer", "PUT", "/portal/settings", { vendor_mail: true })).status, 422, "messages contain links to the portal, so the address comes first");
    assert.equal((await api("designer", "PUT", "/portal/settings", { portal_base_url: "not a url" })).status, 422);
    assert.equal((await api("nobody", "PUT", "/portal/settings", { portal_base_url: "https://x.example" })).status, 403);
  });

  test("an invitation says why no mail was sent while mail is off, and queues the link once it is on", async () => {
    const off = await api("designer", "POST", "/portal/vendors/PM-V1/users", { email: "ana@pm-v1.example", display_name: "Ana" });
    assert.equal(off.status, 201);
    assert.deepEqual([off.body.mail.sent, /address is not set/.test(off.body.mail.reason)], [false, true]);
    assert.ok(off.body.invite_path, "the link is still given to the inviter");
    assert.equal((await api("designer", "PUT", "/portal/settings", { portal_base_url: "https://portal.example.com/", vendor_mail: true })).body.portal_base_url, "https://portal.example.com");
    const on = await api("designer", "POST", "/portal/vendors/PM-V1/users/" + off.body.user.id + "/reinvite");
    assert.equal(on.body.mail.sent, true);
    const log = await mailLog();
    assert.equal(log.length, 1);
    assert.equal(log[0].to, "ana@pm-v1.example");
    assert.match(log[0].subject, /invited to the supplier portal of Vendor One/);
    const stored = queryAll(h.db, "SELECT body FROM delivery_requests WHERE recipient_address = 'ana@pm-v1.example'")[0].body;
    assert.ok(stored.includes(`https://portal.example.com/portal/accept?token=${on.body.invite_token}`));
    const none = await api("designer", "POST", "/portal/vendors/PM-V1/users", { email: "quiet@pm-v1.example", display_name: "Quiet", send_email: false });
    assert.equal(none.body.mail.reason, "Not requested");
    assert.equal((await mailLog()).length, 1);
    T = (await portal(null, "POST", "/accept", { token: on.body.invite_token, password: PW })).body.token;
    userId = (await portal(T, "GET", "/users")).body.items.find((u) => u.email === "ana@pm-v1.example").id;
    const reset = await api("designer", "POST", `/portal/vendors/PM-V1/users/${userId}/reinvite`);
    assert.equal(reset.body.purpose, "PASSWORD_RESET");
    assert.match((await mailLog())[0].subject, /Reset your supplier portal password/);
  });

  test("a purchase order sent, a reminder and a request for quotation are mailed to the vendor's users and profile address", async () => {
    const before = (await mailLog()).length;
    run(h.db, "DELETE FROM proc_approval_rules WHERE tenant_id = ? AND record_kind = 'purchase_order'", [h.tenant]);
    assert.equal((await api("designer", "POST", "/approval-rules", { record_kind: "purchase_order", name: "One", priority: 100, stages: [{ role: LEAD, label: "Lead" }] })).status, 201);
    const o = await api("designer", "POST", "/orders", { vendor: "PM-V1", lines: [{ item: "PM-A", quantity: 5, unit_price_minor: 100, due_date: "2999-01-01" }] });
    await api("designer", "POST", `/orders/${o.body.number}/steps/submit`, {});
    await api("englead", "POST", `/orders/${o.body.number}/decide`, { decision: "approve" });
    assert.equal((await api("englead", "POST", `/orders/${o.body.number}/steps/send`, {})).status, 200);
    let log = (await mailLog()).slice(0, 2);
    assert.deepEqual(log.map((m) => m.to).sort(), ["ana@pm-v1.example", "ap@pm-v1.example"]);
    assert.ok(log.every((m) => m.subject === `Purchase order ${o.body.number} (revision 0)` && m.kind === "order-sent"));
    assert.equal((await api("designer", "POST", `/orders/${o.body.number}/remind`, { note: "Please confirm" })).status, 200);
    log = (await mailLog()).slice(0, 2);
    assert.ok(log.every((m) => m.kind === "order-reminder"));
    const rfq = await api("designer", "POST", "/sourcing", { title: "Bearings", scope: "Bearings", lines: [{ item: "PM-A", quantity: 10 }] });
    await api("designer", "POST", `/sourcing/${rfq.body.number}/bidders`, { vendor: "PM-V1" });
    await api("designer", "PATCH", `/sourcing/${rfq.body.number}`, { bids_due: "2999-12-31T10:00:00Z" });
    assert.equal((await api("designer", "POST", `/sourcing/${rfq.body.number}/issue`)).status, 200);
    assert.equal((await mailLog()).filter((m) => m.kind === "rfq-issued").length, 2);
    assert.equal((await mailLog()).length - before, 6);
    // with the switch off nothing is queued
    await api("designer", "PUT", "/portal/settings", { vendor_mail: false });
    await api("designer", "POST", `/orders/${o.body.number}/remind`, {});
    assert.equal((await mailLog()).length - before, 6);
  });

  test("two-factor: enrol with an authenticator code, then sign-in needs a code; each code works once and recovery codes work once", async () => {
    const start = await portal(T, "POST", "/two-factor/start");
    assert.equal(start.status, 200, JSON.stringify(start.body));
    assert.match(start.body.otpauth_uri, /^otpauth:\/\/totp\//);
    assert.equal((await portal(T, "POST", "/two-factor/confirm", { code: "000000" })).status, 422);
    const code = totpCode(start.body.secret, step());
    const done = await portal(T, "POST", "/two-factor/confirm", { code });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.recovery_codes.length, 8);
    assert.equal(queryAll(h.db, "SELECT totp_secret_enc FROM proc_vendor_users WHERE id = ?", [userId])[0].totp_secret_enc.includes(start.body.secret), false, "the secret is stored encrypted");
    const need = await portal(null, "POST", "/login", { email: "ana@pm-v1.example", password: PW });
    assert.equal(need.status, 401);
    assert.equal(need.body.details.two_factor_required, true);
    const next = totpCode(start.body.secret, step() + 1);
    const ok = await portal(null, "POST", "/login", { email: "ana@pm-v1.example", password: PW, code: next });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal((await portal(null, "POST", "/login", { email: "ana@pm-v1.example", password: PW, code: next })).status, 401, "a code is used once");
    assert.equal((await portal(null, "POST", "/login", { email: "ana@pm-v1.example", password: PW, code: "123456" })).status, 401);
    const recovery = done.body.recovery_codes[0];
    assert.equal((await portal(null, "POST", "/login", { email: "ana@pm-v1.example", password: PW, code: recovery })).status, 200);
    assert.equal((await portal(null, "POST", "/login", { email: "ana@pm-v1.example", password: PW, code: recovery })).status, 401, "a recovery code is used once");
    assert.equal((await portal(null, "POST", "/login", { email: "ana@pm-v1.example", password: "wrong-password-1", code: next })).status, 401);
    T = ok.body.token;
    assert.equal((await portal(T, "GET", "/me")).body.user.two_factor, true);
    assert.equal((await portal(T, "POST", "/two-factor/disable", { password: PW, code: "000000" })).status, 422);
    assert.equal((await portal(T, "POST", "/two-factor/start")).status, 409, "already on");
  });

  test("a lost device: an administrator resets the second factor, which ends the user's sessions", async () => {
    const colleague = await portal(T, "POST", "/users", { email: "cy@pm-v1.example", display_name: "Cy", send_email: false });
    const cy = (await portal(null, "POST", "/accept", { token: colleague.body.invite_token, password: PW })).body.token;
    assert.equal((await portal(cy, "POST", "/users/1/reset-two-factor")).status, 403, "an ordinary user cannot");
    const adminUsers = (await portal(T, "GET", "/users")).body.items;
    const cyId = adminUsers.find((u) => u.email === "cy@pm-v1.example").id;
    const start = await portal(cy, "POST", "/two-factor/start");
    await portal(cy, "POST", "/two-factor/confirm", { code: totpCode(start.body.secret, step()) });
    assert.equal((await portal(null, "POST", "/login", { email: "cy@pm-v1.example", password: PW })).status, 401);
    assert.equal((await portal(T, "POST", `/users/${cyId}/reset-two-factor`)).body.user.two_factor, false);
    assert.equal((await portal(cy, "GET", "/me")).status, 401);
    assert.equal((await portal(null, "POST", "/login", { email: "cy@pm-v1.example", password: PW })).status, 200);
    assert.ok(queryAll(h.db, "SELECT action FROM audit_logs WHERE action = 'procurement.portal.two_factor_reset'").length >= 1);
  });

  test("when the customer requires two-factor, an unenrolled user can only enrol; and it cannot be turned off", async () => {
    assert.equal((await api("designer", "PUT", "/portal/settings", { require_two_factor: true })).body.require_two_factor, true);
    const cy = (await portal(null, "POST", "/login", { email: "cy@pm-v1.example", password: PW })).body.token;
    assert.equal((await portal(cy, "GET", "/orders")).status, 403);
    assert.equal((await portal(cy, "GET", "/orders")).body.details.code, "two_factor_enrollment_required");
    assert.equal((await portal(cy, "GET", "/me")).body.two_factor_required_by_customer, true);
    const start = await portal(cy, "POST", "/two-factor/start");
    assert.equal((await portal(cy, "POST", "/two-factor/confirm", { code: totpCode(start.body.secret, step()) })).status, 200);
    assert.equal((await portal(cy, "GET", "/orders")).status, 200, "enrolled: the portal opens");
    assert.equal((await portal(cy, "POST", "/two-factor/disable", { password: PW, code: "000000" })).status, 409);
  });
});
