// Supplier portal (docs/PROCUREMENT_PHASE9.md). Vendor users are their own identity: separate table, separate sessions, never a row in `users`.
// Every function here takes the portal context `ctx` ({ tenantId, vendorId, vendorCode, user }) that the portal door built from the session, and
// filters by `ctx.vendorId` itself: the staff access rules (departments, record shares) do not apply to a vendor, so isolation is enforced here
// and tested. What a vendor does is done through the same services staff use, so the records, events and history are the same; the actor carries
// the vendor user's name ("vendor:CODE/Name"), and `proc_portal_log` keeps one row per action.
import { queryAllAsync, queryOneAsync, runAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { decryptSecret, encryptSecret, generateTotpSecret, hashPassword, hashPasswordAsync, otpauthUri, randomToken, sha256, totpCode, verifyPasswordAsync } from "../../crypto.js";
import { HttpError } from "../../validation.js";
import { writeAuditAsync } from "../audit.js";
import { loadWorkflowAsync, statusKind } from "../change/process.js";
import { declineBidder, recordBid, vendorRow } from "../mes-core/procurement.js";
import { invalidProcurement, procurementConflict, procurementNotFound } from "../mes-core/errors.js";
import * as v from "../mes-core/validation.js";
import { addAsn, listAsns } from "./inspection.js";
import { captureInvoice } from "./invoices.js";
import { ownedReference } from "./portal-files.js";
import { acknowledge, loadLines } from "./orders.js";
import { addDocument, updateVendorProfile, vendorProfile } from "./master.js";
import { ask } from "./sourcing-extras.js";
import { assertRateLimitAsync } from "../ratelimit.js";
import { publishProcurementEvent } from "./events.js";
import { getPortalSettings, mailLink } from "./mail.js";
import { MAX_PENDING_CATALOGUE, applyEntry, checkEntry, listCatalogue } from "./vendor-catalogue.js";

const bad = (message, details) => invalidProcurement(message, details);
const conflict = (message, details) => procurementConflict(message, details);
const json = (text, fallback) => { try { return JSON.parse(text); } catch { return fallback; } };
const SESSION_HOURS = 8;
const INVITE_DAYS = 7;
const MAX_FAILED = 5;
const LOCK_MINUTES = 15;
const MIN_PASSWORD = 10;
// Bounds on what one request may carry or leave waiting, so a vendor user cannot flood the buyer or the database.
const MAX_ROWS = 500;
const MAX_USERS_PER_VENDOR = 100;
const MAX_PENDING_DOCUMENTS = 20;
const MAX_FIELD = 1000;
const stamp = (ms) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const PROFILE_FIELDS = ["legal_name", "tax_id", "pan", "address", "email", "phone", "country"];
const DUMMY = hashPassword("not-a-real-password", "00".repeat(16));

const actorOf = (ctx) => ({ id: null, username: `vendor:${ctx.vendorCode}/${ctx.user.display_name}`, display_name: ctx.user.display_name, portal_vendor_user_id: ctx.user.id });

async function logAction(db, ctx, action, kind, ref, details = {}, ip = null) {
  await runAsync(db, "INSERT INTO proc_portal_log (tenant_id, vendor_id, vendor_user_id, action, record_kind, record_ref, details_json, ip) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [ctx.tenantId, ctx.vendorId, ctx.user.id, action, kind, String(ref || ""), JSON.stringify(details), ip || ""]);
}

// ── Vendor users: invitation, sign-in, sessions ───────────────────────────────

const userOut = (u) => ({ id: Number(u.id), email: u.email, display_name: u.display_name, role: u.role, status: u.status, two_factor: u.totp_enabled === true, last_login_at: u.last_login_at || null, invite_expires_at: u.status === "INVITED" ? u.invite_expires_at || null : null, created_at: u.created_at });

function passwordProblem(password, email) {
  const p = String(password ?? "");
  if (p.length < MIN_PASSWORD) return `The password must have at least ${MIN_PASSWORD} characters`;
  if (p.length > 200) return "The password is too long";
  if (email && p.toLowerCase() === String(email).toLowerCase()) return "The password must not be the email address";
  return null;
}

async function newInvite(db, id) {
  const token = randomToken(24);
  await runAsync(db, "UPDATE proc_vendor_users SET invite_hash = ?, invite_expires_at = ?, status = CASE WHEN status = 'ACTIVE' THEN status ELSE 'INVITED' END, updated_at = ? WHERE id = ?", [sha256(token), stamp(Date.now() + INVITE_DAYS * 86400000), nowIso(), id]);
  return token;
}

/** Invite a user of a vendor. The platform does not send mail: the link is returned for the inviter to pass on (or a notification rule on ProcPortalInvited can). */
export async function inviteUser(db, tenantId, vendorRef, body = {}, { actor = null, ip = null, byVendorUser = null } = {}) {
  const tenant = Number(tenantId);
  const vendor = await vendorRow(db, tenant, vendorRef);
  const email = v.text(body.email, { max: 200, label: "email", required: true, fail: bad }).toLowerCase();
  if (!EMAIL.test(email)) throw bad("email must be an email address");
  const name = v.text(body.display_name, { max: 120, label: "display_name", required: true, fail: bad });
  const role = body.role === undefined ? (byVendorUser ? "USER" : "ADMIN") : String(body.role).toUpperCase();
  if (!["ADMIN", "USER"].includes(role)) throw bad("role must be ADMIN or USER");
  if (await queryOneAsync(db, "SELECT id FROM proc_vendor_users WHERE email = ?", [email])) throw conflict(`${email} already has a portal account`);
  if (Number((await queryOneAsync(db, "SELECT COUNT(*) AS c FROM proc_vendor_users WHERE vendor_id = ?", [vendor.id])).c) >= MAX_USERS_PER_VENDOR) throw conflict(`A vendor can have at most ${MAX_USERS_PER_VENDOR} portal users`);
  if (await queryOneAsync(db, "SELECT id FROM users WHERE email = ?", [email])) throw conflict(`${email} belongs to a staff account; a vendor user needs its own email address`);
  const made = await runAsync(db, "INSERT INTO proc_vendor_users (tenant_id, vendor_id, email, display_name, role, status, invited_by_user_id, invited_by_vendor_user_id) VALUES (?, ?, ?, ?, ?, 'INVITED', ?, ?)", [tenant, vendor.id, email, name, role, actor?.id ?? null, byVendorUser?.id ?? null]);
  const token = await newInvite(db, Number(made.lastInsertId));
  await writeAuditAsync(db, { actor: actor || { id: null, username: `vendor:${vendor.code}/${byVendorUser?.display_name || ""}` }, action: "procurement.portal.invite", resourceType: "mes_vendor", resourceId: vendor.id, ip, details: { code: vendor.code, email, role } });
  await publishProcurementEvent(db, { eventType: "ProcPortalInvited", objectType: "mes_vendor", objectId: vendor.id, tenantId: tenant, payload: { vendor: vendor.code, email, role, expires_in_days: INVITE_DAYS } }, actor);
  const user = await queryOneAsync(db, "SELECT * FROM proc_vendor_users WHERE id = ?", [Number(made.lastInsertId)]);
  const mail = body.send_email === false ? { sent: false, reason: "Not requested" } : await mailLink(db, tenant, { to: email, name, vendorName: vendor.name, token, purpose: "INVITATION" });
  return { user: userOut(user), invite_token: token, invite_path: `/portal/accept?token=${token}`, expires_in_days: INVITE_DAYS, mail };
}

export async function reinviteUser(db, tenantId, vendorRef, userId, { actor = null, ip = null, byVendorUser = null, sendEmail = true } = {}) {
  const vendor = await vendorRow(db, tenantId, vendorRef);
  const user = await queryOneAsync(db, "SELECT * FROM proc_vendor_users WHERE id = ? AND vendor_id = ?", [Number(userId), vendor.id]);
  if (!user) throw procurementNotFound("Portal user", userId);
  // For a user who already signed in this is the password reset: the link sets a new password, and ends every session when used.
  const token = await newInvite(db, user.id);
  await writeAuditAsync(db, { actor: actor || { id: null, username: `vendor:${vendor.code}/${byVendorUser?.display_name || ""}` }, action: user.status === "ACTIVE" ? "procurement.portal.password_reset_link" : "procurement.portal.reinvite", resourceType: "mes_vendor", resourceId: vendor.id, ip, details: { code: vendor.code, email: user.email } });
  return { user: userOut({ ...user, invite_expires_at: stamp(Date.now() + INVITE_DAYS * 86400000), status: user.status === "ACTIVE" ? "ACTIVE" : "INVITED" }), purpose: user.status === "ACTIVE" ? "PASSWORD_RESET" : "INVITATION", mail: sendEmail ? await mailLink(db, tenantId, { to: user.email, name: user.display_name, vendorName: vendor.name, token, purpose: user.status === "ACTIVE" ? "PASSWORD_RESET" : "INVITATION" }) : { sent: false, reason: "Not requested" }, invite_token: token, invite_path: `/portal/accept?token=${token}`, expires_in_days: INVITE_DAYS };
}

export async function listUsers(db, tenantId, vendorRef) {
  const vendor = await vendorRow(db, tenantId, vendorRef);
  return { items: (await queryAllAsync(db, "SELECT * FROM proc_vendor_users WHERE vendor_id = ? ORDER BY id", [vendor.id])).map(userOut) };
}

export async function setUserStatus(db, tenantId, vendorRef, userId, status, { actor = null, ip = null, byVendorUser = null } = {}) {
  const vendor = await vendorRow(db, tenantId, vendorRef);
  const user = await queryOneAsync(db, "SELECT * FROM proc_vendor_users WHERE id = ? AND vendor_id = ?", [Number(userId), vendor.id]);
  if (!user) throw procurementNotFound("Portal user", userId);
  if (byVendorUser && Number(byVendorUser.id) === Number(user.id)) throw conflict("You cannot change your own access");
  if (status === "DISABLED") {
    await runAsync(db, "UPDATE proc_vendor_users SET status = 'DISABLED', updated_at = ? WHERE id = ?", [nowIso(), user.id]);
    await runAsync(db, "DELETE FROM proc_vendor_sessions WHERE vendor_user_id = ?", [user.id]);
  } else {
    // Enabling brings back an active user, or an invited one that never accepted (who needs a fresh link).
    if (user.status !== "DISABLED") return { user: userOut(user) };
    await runAsync(db, "UPDATE proc_vendor_users SET status = ?, failed_attempts = 0, locked_until = NULL, updated_at = ? WHERE id = ?", [user.password_hash ? "ACTIVE" : "INVITED", nowIso(), user.id]);
  }
  await writeAuditAsync(db, { actor: actor || { id: null, username: `vendor:${vendor.code}/${byVendorUser?.display_name || ""}` }, action: `procurement.portal.user.${status === "DISABLED" ? "disable" : "enable"}`, resourceType: "mes_vendor", resourceId: vendor.id, ip, details: { code: vendor.code, email: user.email } });
  return { user: userOut(await queryOneAsync(db, "SELECT * FROM proc_vendor_users WHERE id = ?", [user.id])) };
}

async function startSession(db, user, ip) {
  const token = randomToken(32);
  const expires = stamp(Date.now() + SESSION_HOURS * 3600000);
  await runAsync(db, "DELETE FROM proc_vendor_sessions WHERE expires_at < ?", [nowIso()]);
  await runAsync(db, "INSERT INTO proc_vendor_sessions (token_hash, vendor_user_id, expires_at, ip) VALUES (?, ?, ?, ?)", [sha256(token), user.id, expires, ip || ""]);
  await runAsync(db, "UPDATE proc_vendor_users SET last_login_at = ?, failed_attempts = 0, locked_until = NULL WHERE id = ?", [nowIso(), user.id]);
  return { token, expires_at: expires };
}

export async function acceptInvite(db, body = {}, ip = null) {
  await assertRateLimitAsync(db, { ip, action: "portal-accept", principal: "token" });
  const token = String(body.token ?? "");
  const user = token ? await queryOneAsync(db, "SELECT * FROM proc_vendor_users WHERE invite_hash = ? AND invite_hash <> ''", [sha256(token)]) : null;
  if (!user || !["INVITED", "ACTIVE"].includes(user.status) || !user.invite_expires_at || user.invite_expires_at < nowIso()) throw new HttpError(400, "The invitation is not valid or has expired; ask your buyer for a new one");
  const problem = passwordProblem(body.password, user.email);
  if (problem) throw bad(problem);
  const { hash, salt } = await hashPasswordAsync(String(body.password));
  const name = body.display_name === undefined || body.display_name === "" ? user.display_name : v.text(body.display_name, { max: 120, label: "display_name", fail: bad });
  await runAsync(db, "UPDATE proc_vendor_users SET password_hash = ?, password_salt = ?, display_name = ?, status = 'ACTIVE', invite_hash = '', invite_expires_at = NULL, failed_attempts = 0, locked_until = NULL, updated_at = ? WHERE id = ?", [hash, salt, name, nowIso(), user.id]);
  await runAsync(db, "DELETE FROM proc_vendor_sessions WHERE vendor_user_id = ?", [user.id]); // a new password ends every older session
  const vendor = await queryOneAsync(db, "SELECT code FROM mes_vendors WHERE id = ?", [user.vendor_id]);
  await writeAuditAsync(db, { actor: { id: null, username: `vendor:${vendor.code}/${name}` }, action: "procurement.portal.accept", resourceType: "mes_vendor", resourceId: user.vendor_id, ip, details: { email: user.email } });
  return { ...(await startSession(db, user, ip)), user: userOut({ ...user, display_name: name, status: "ACTIVE" }) };
}

export async function login(db, body = {}, ip = null) {
  const email = String(body.email ?? "").trim().toLowerCase();
  await assertRateLimitAsync(db, { ip, action: "portal-login", principal: email || "-" }, { username: email || "anonymous" });
  const password = String(body.password ?? "");
  const user = email ? await queryOneAsync(db, "SELECT * FROM proc_vendor_users WHERE email = ?", [email]) : null;
  const fail = () => new HttpError(401, "The email or password is not correct");
  if (!user || !user.password_hash) {
    await verifyPasswordAsync(password, DUMMY.hash, DUMMY.salt); // the same work whether or not the account exists
    throw fail();
  }
  if (user.status !== "ACTIVE") throw fail();
  if (user.locked_until && user.locked_until > nowIso()) throw new HttpError(429, `This account is locked for ${LOCK_MINUTES} minutes after repeated wrong passwords`);
  const wrongPassword = !(await verifyPasswordAsync(password, user.password_hash, user.password_salt));
  let secondFactorFailed = false;
  if (!wrongPassword && user.totp_enabled === true) {
    if (!String(body.code ?? "").trim()) throw new HttpError(401, "Enter the verification code from your authenticator app, or a recovery code", { two_factor_required: true });
    secondFactorFailed = !(await checkSecondFactor(db, user, String(body.code)));
  }
  if (wrongPassword || secondFactorFailed) {
    const failed = Number(user.failed_attempts) + 1;
    await runAsync(db, "UPDATE proc_vendor_users SET failed_attempts = ?, locked_until = ? WHERE id = ?", [failed, failed >= MAX_FAILED ? stamp(Date.now() + LOCK_MINUTES * 60000) : null, user.id]);
    if (failed >= MAX_FAILED) await writeAuditAsync(db, { actor: { id: null, username: `vendor-user:${user.email}` }, action: "procurement.portal.locked", resourceType: "mes_vendor", resourceId: user.vendor_id, ip, details: { email: user.email } });
    throw fail();
  }
  await writeAuditAsync(db, { actor: { id: null, username: `vendor-user:${user.email}` }, action: "procurement.portal.login", resourceType: "mes_vendor", resourceId: user.vendor_id, ip, details: { email: user.email } });
  return { ...(await startSession(db, user, ip)), user: userOut(user) };
}

export async function logout(db, token) {
  await runAsync(db, "DELETE FROM proc_vendor_sessions WHERE token_hash = ?", [sha256(token)]);
  return { signed_out: true };
}

/** The portal context for a session token, or null. A disabled user or an expired session never resolves. */
export async function authenticate(db, token) {
  if (!token) return null;
  const row = await queryOneAsync(
    db,
    `SELECT s.expires_at, u.*, vd.code AS vendor_code, vd.name AS vendor_name FROM proc_vendor_sessions s
       JOIN proc_vendor_users u ON u.id = s.vendor_user_id JOIN mes_vendors vd ON vd.id = u.vendor_id WHERE s.token_hash = ?`,
    [sha256(token)]
  );
  if (!row || row.status !== "ACTIVE" || row.expires_at < nowIso()) return null;
  const policy = await getPortalSettings(db, row.tenant_id);
  return { tenantId: Number(row.tenant_id), vendorId: Number(row.vendor_id), vendorCode: row.vendor_code, vendorName: row.vendor_name, mustEnrol: policy.require_two_factor && row.totp_enabled !== true, user: { id: Number(row.id), email: row.email, display_name: row.display_name, role: row.role, two_factor: row.totp_enabled === true } };
}

export const me = (ctx) => ({ user: ctx.user, vendor: { code: ctx.vendorCode, name: ctx.vendorName }, two_factor_required_by_customer: ctx.mustEnrol === true });

// ── Two-factor sign-in (authenticator app) ───────────────────────────────────

const RECOVERY_CODES = 8;
const newRecoveryCodes = () => Array.from({ length: RECOVERY_CODES }, () => randomToken(5).toUpperCase());

/** A code from the authenticator app (each 30-second step works once) or an unused recovery code. */
async function checkSecondFactor(db, user, code) {
  const text = code.replace(/\s+/g, "");
  if (/^\d{6}$/.test(text) && user.totp_secret_enc) {
    const secret = decryptSecret(user.totp_secret_enc);
    const now = Math.floor(Date.now() / 30000);
    for (const step of [now, now - 1, now + 1]) {
      if (step > Number(user.totp_last_step) && totpCode(secret, step) === text) {
        const taken = await runAsync(db, "UPDATE proc_vendor_users SET totp_last_step = ? WHERE id = ? AND totp_last_step < ?", [step, user.id, step]);
        return taken.changes > 0;
      }
    }
    return false;
  }
  const hashes = json(user.recovery_hashes_json, []);
  const hash = sha256(text.toUpperCase());
  if (!hashes.includes(hash)) return false;
  await runAsync(db, "UPDATE proc_vendor_users SET recovery_hashes_json = ? WHERE id = ?", [JSON.stringify(hashes.filter((h) => h !== hash)), user.id]);
  return true;
}

export async function startTwoFactor(db, ctx) {
  const user = await queryOneAsync(db, "SELECT * FROM proc_vendor_users WHERE id = ?", [ctx.user.id]);
  if (user.totp_enabled === true) throw conflict("Two-factor sign-in is already on; turn it off first to enrol a new device");
  const secret = generateTotpSecret();
  await runAsync(db, "UPDATE proc_vendor_users SET totp_pending_enc = ? WHERE id = ?", [encryptSecret(secret), user.id]);
  return { secret, otpauth_uri: otpauthUri(secret, user.email, `Supplier portal (${ctx.vendorCode})`) };
}

export async function confirmTwoFactor(db, ctx, body = {}, ip = null) {
  const user = await queryOneAsync(db, "SELECT * FROM proc_vendor_users WHERE id = ?", [ctx.user.id]);
  if (!user.totp_pending_enc) throw conflict("Start the enrolment first");
  const secret = decryptSecret(user.totp_pending_enc);
  const text = String(body.code ?? "").replace(/\s+/g, "");
  const now = Math.floor(Date.now() / 30000);
  const step = [now, now - 1, now + 1].find((st) => totpCode(secret, st) === text);
  if (!/^\d{6}$/.test(text) || step === undefined) throw bad("That code is not right; check the time on your device and try the next code");
  const codes = newRecoveryCodes();
  await runAsync(db, "UPDATE proc_vendor_users SET totp_secret_enc = ?, totp_pending_enc = '', totp_enabled = true, totp_last_step = ?, recovery_hashes_json = ? WHERE id = ?", [encryptSecret(secret), step, JSON.stringify(codes.map((c) => sha256(c))), user.id]);
  await logAction(db, ctx, "TWO_FACTOR_ON", "vendor_user", ctx.user.email, {}, ip);
  return { enabled: true, recovery_codes: codes, note: "Keep these recovery codes somewhere safe; each works once and they are not shown again." };
}

export async function disableTwoFactor(db, ctx, body = {}, ip = null) {
  const user = await queryOneAsync(db, "SELECT * FROM proc_vendor_users WHERE id = ?", [ctx.user.id]);
  if (user.totp_enabled !== true) return { enabled: false };
  if ((await getPortalSettings(db, ctx.tenantId)).require_two_factor) throw conflict("Your customer requires two-factor sign-in; it cannot be turned off");
  if (!(await verifyPasswordAsync(String(body.password ?? ""), user.password_hash, user.password_salt))) throw bad("The password is not correct");
  if (!(await checkSecondFactor(db, user, String(body.code ?? "")))) throw bad("The verification code is not right");
  await runAsync(db, "UPDATE proc_vendor_users SET totp_secret_enc = '', totp_pending_enc = '', totp_enabled = false, recovery_hashes_json = '[]' WHERE id = ?", [user.id]);
  await logAction(db, ctx, "TWO_FACTOR_OFF", "vendor_user", ctx.user.email, {}, ip);
  return { enabled: false };
}

/** A lost device: an administrator (the vendor's own, or the buyer) clears the user's second factor; the user's sessions end and they enrol again at the next sign-in. */
export async function resetTwoFactor(db, tenantId, vendorRef, userId, { actor = null, ip = null, byVendorUser = null } = {}) {
  const vendor = await vendorRow(db, tenantId, vendorRef);
  const user = await queryOneAsync(db, "SELECT * FROM proc_vendor_users WHERE id = ? AND vendor_id = ?", [Number(userId), vendor.id]);
  if (!user) throw procurementNotFound("Portal user", userId);
  await runAsync(db, "UPDATE proc_vendor_users SET totp_secret_enc = '', totp_pending_enc = '', totp_enabled = false, recovery_hashes_json = '[]' WHERE id = ?", [user.id]);
  await runAsync(db, "DELETE FROM proc_vendor_sessions WHERE vendor_user_id = ?", [user.id]);
  await writeAuditAsync(db, { actor: actor || { id: null, username: `vendor:${vendor.code}/${byVendorUser?.display_name || ""}` }, action: "procurement.portal.two_factor_reset", resourceType: "mes_vendor", resourceId: vendor.id, ip, details: { code: vendor.code, email: user.email } });
  return { user: userOut({ ...user, totp_enabled: false }) };
}

// ── Requests for quotation ────────────────────────────────────────────────────

async function myEvent(db, ctx, ref) {
  const row = await queryOneAsync(
    db,
    `SELECT e.*, b.status AS bidder_status FROM mes_sourcing_events e JOIN mes_sourcing_bidders b ON b.event_id = e.id AND b.vendor_id = ?
      WHERE e.tenant_id = ? AND e.status <> 'DRAFT' AND (e.number = ? OR e.id = ?)`,
    [ctx.vendorId, ctx.tenantId, String(ref), /^\d+$/.test(String(ref)) ? Number(ref) : -1]
  );
  if (!row) throw procurementNotFound("Request for quotation", ref);
  return row;
}

export async function listRfqs(db, ctx) {
  const rows = await queryAllAsync(db, "SELECT e.number, e.title, e.status, e.bids_due, b.status AS bidder_status FROM mes_sourcing_events e JOIN mes_sourcing_bidders b ON b.event_id = e.id AND b.vendor_id = ? WHERE e.tenant_id = ? AND e.status <> 'DRAFT' ORDER BY e.id DESC", [ctx.vendorId, ctx.tenantId]);
  return { items: rows.map((r) => ({ number: r.number, title: r.title, status: r.status, bids_due: r.bids_due || null, my_status: r.bidder_status, open: r.status === "RFP_ISSUED" && r.bidder_status !== "DECLINED" })) };
}

export async function getRfq(db, ctx, ref) {
  const e = await myEvent(db, ctx, ref);
  const lines = await queryAllAsync(db, "SELECT l.id, l.quantity, l.uom, i.item_number, i.name FROM mes_sourcing_lines l JOIN pdm_items i ON i.id = l.item_id WHERE l.event_id = ? ORDER BY l.id", [e.id]);
  const addenda = await queryAllAsync(db, "SELECT addendum_no, text, new_bids_due, created_at FROM proc_sourcing_addenda WHERE event_id = ? ORDER BY addendum_no", [e.id]);
  const files = await queryAllAsync(db, "SELECT title, file_reference, created_at FROM proc_attachments WHERE tenant_id = ? AND record_kind = 'sourcing_event' AND record_id = ? AND share_with_vendors = true ORDER BY id", [ctx.tenantId, e.id]);
  const questions = await queryAllAsync(db, "SELECT id, vendor_id, question, answer, shared, asked_at, answered_at FROM proc_sourcing_questions WHERE event_id = ? AND (vendor_id = ? OR (shared = true AND answer IS NOT NULL AND answer <> '')) ORDER BY id", [e.id, ctx.vendorId]);
  const bid = await queryOneAsync(db, "SELECT * FROM mes_sourcing_bids WHERE event_id = ? AND vendor_id = ?", [e.id, ctx.vendorId]);
  const bidLines = bid ? await queryAllAsync(db, "SELECT line_id, unit_price FROM mes_sourcing_bid_lines WHERE bid_id = ?", [bid.id]) : [];
  return {
    number: e.number, title: e.title, scope: e.scope, status: e.status, bids_due: e.bids_due || null, my_status: e.bidder_status, open: e.status === "RFP_ISSUED" && e.bidder_status !== "DECLINED",
    lines: lines.map((l) => ({ item: l.item_number, name: l.name, quantity: Number(l.quantity), uom: l.uom })),
    addenda: addenda.map((a) => ({ addendum_no: Number(a.addendum_no), text: a.text, new_bids_due: a.new_bids_due || null, created_at: a.created_at })),
    files: files.map((f) => ({ title: f.title, file_reference: f.file_reference, created_at: f.created_at })),
    questions: questions.map((q) => ({ id: Number(q.id), mine: q.vendor_id != null && Number(q.vendor_id) === ctx.vendorId, question: q.question, answer: q.answer || null, asked_at: q.asked_at, answered_at: q.answered_at || null })),
    my_bid: bid ? { currency: bid.currency, lead_time_days: bid.lead_time_days == null ? null : Number(bid.lead_time_days), total: Number(bid.total), notes: bid.notes, received_at: bid.received_at, lines: lines.map((l) => ({ item: l.item_number, unit_price: Number(bidLines.find((b) => Number(b.line_id) === Number(l.id))?.unit_price ?? 0) })) } : null,
  };
}

export async function askQuestion(db, ctx, ref, body = {}, ip = null) {
  const e = await myEvent(db, ctx, ref);
  if (String(body.question ?? "").length > 2000) throw bad("question is too long (2000 characters at most)");
  await ask(db, ctx.tenantId, e.id, { vendor: ctx.vendorCode, question: body.question }, actorOf(ctx), ip);
  await logAction(db, ctx, "QUESTION", "sourcing_event", e.number, {}, ip);
  return getRfq(db, ctx, e.number);
}

export async function submitBid(db, ctx, ref, body = {}, ip = null) {
  if (Array.isArray(body.lines) && body.lines.length > MAX_ROWS) throw bad(`A bid can have at most ${MAX_ROWS} lines`);
  const e = await myEvent(db, ctx, ref);
  if (e.bidder_status === "DECLINED") throw conflict("You declined this request; ask the buyer to invite you again");
  const attachments = [];
  for (const ref of Array.isArray(body.attachments) ? body.attachments.slice(0, 20) : []) attachments.push(await ownedReference(db, ctx, ref));
  await recordBid(db, ctx.tenantId, e.id, { vendor: ctx.vendorCode, lines: body.lines, currency: body.currency, lead_time_days: body.lead_time_days, notes: body.notes }, actorOf(ctx), ip);
  if (attachments.length) {
    const bid = await queryOneAsync(db, "SELECT id FROM mes_sourcing_bids WHERE event_id = ? AND vendor_id = ?", [e.id, ctx.vendorId]);
    for (const file of attachments) {
      if (await queryOneAsync(db, "SELECT id FROM proc_attachments WHERE record_kind = 'sourcing_bid' AND record_id = ? AND file_reference = ?", [bid.id, file])) continue;
      await runAsync(db, "INSERT INTO proc_attachments (tenant_id, record_kind, record_id, title, file_reference) VALUES (?, 'sourcing_bid', ?, ?, ?)", [ctx.tenantId, bid.id, "Sent by the vendor", file]);
    }
  }
  await logAction(db, ctx, "BID", "sourcing_event", e.number, { currency: body.currency || "INR" }, ip);
  return getRfq(db, ctx, e.number);
}

export async function declineRfq(db, ctx, ref, body = {}, ip = null) {
  const e = await myEvent(db, ctx, ref);
  await declineBidder(db, ctx.tenantId, e.id, { vendor: ctx.vendorCode }, actorOf(ctx), ip);
  await logAction(db, ctx, "DECLINE", "sourcing_event", e.number, { reason: v.text(body.reason, { max: 500, label: "reason", fail: bad }) }, ip);
  return getRfq(db, ctx, e.number);
}

// ── Purchase orders ───────────────────────────────────────────────────────────

async function myOrder(db, ctx, ref) {
  const row = await queryOneAsync(db, "SELECT * FROM proc_orders WHERE tenant_id = ? AND vendor_id = ? AND sent_at IS NOT NULL AND (number = ? OR id = ?)", [ctx.tenantId, ctx.vendorId, String(ref), /^\d+$/.test(String(ref)) ? Number(ref) : -1]);
  if (!row) throw procurementNotFound("Purchase order", ref);
  return row;
}

async function vendorState(db, ctx, row, cache) {
  if (row.workflow_id != null && !cache.has(row.workflow_id)) cache.set(row.workflow_id, await loadWorkflowAsync(db, ctx.tenantId, row.workflow_id));
  const kind = cache.get(row.workflow_id) ? statusKind(cache.get(row.workflow_id), row.status) : "";
  if (kind === "closed-negative") return "CANCELLED";
  if (row.closed_at || kind === "done") return "COMPLETE";
  if (row.acknowledged_at) return "ACKNOWLEDGED";
  // Goods already received on an order the vendor never acknowledged (it was delivered anyway) must not read "awaiting acknowledgement".
  const got = await queryOneAsync(db, "SELECT COALESCE(SUM(received_quantity), 0) AS got, COALESCE(SUM(quantity), 0) AS wanted FROM proc_order_lines WHERE order_id = ?", [row.id]);
  if (Number(got.got) > 0) return Number(got.got) >= Number(got.wanted) ? "DELIVERED" : "PARTLY_DELIVERED";
  return "AWAITING_ACKNOWLEDGEMENT";
}

const orderRow = (r, state) => ({ number: r.number, revision: Number(r.revision), state, currency: r.currency, total_minor: Number(r.total_minor), sent_at: r.sent_at, acknowledged_at: r.acknowledged_at || null });

export async function listOrders(db, ctx, { state } = {}) {
  const rows = await queryAllAsync(db, "SELECT * FROM proc_orders WHERE tenant_id = ? AND vendor_id = ? AND sent_at IS NOT NULL ORDER BY id DESC LIMIT 500", [ctx.tenantId, ctx.vendorId]);
  const cache = new Map();
  const out = [];
  for (const r of rows) {
    const s = await vendorState(db, ctx, r, cache);
    if (!state || String(state).toUpperCase() === s) out.push(orderRow(r, s));
  }
  return { items: out };
}

export async function getOrder(db, ctx, ref) {
  const row = await myOrder(db, ctx, ref);
  const state = await vendorState(db, ctx, row, new Map());
  const lines = await loadLines(db, row.id);
  const terms = row.payment_terms_id ? await queryOneAsync(db, "SELECT name, net_days FROM proc_payment_terms WHERE id = ?", [row.payment_terms_id]) : null;
  const pendingRevision = await queryOneAsync(db, "SELECT revision_no FROM proc_order_revisions WHERE order_id = ? AND state = 'PENDING'", [row.id]);
  return {
    ...orderRow(row, state), incoterms: row.incoterms || "", ship_to: row.ship_to || "", payment_terms: terms ? { name: terms.name, net_days: Number(terms.net_days) } : null, notes: row.notes || "",
    subtotal_minor: Number(row.subtotal_minor), tax_minor: Number(row.tax_minor), revision_in_review: pendingRevision != null,
    lines: lines.map((l) => ({
      line_no: l.line_no, item: l.item_number, description: l.description || l.item_name || "", quantity: l.quantity, uom: l.uom, unit_price_minor: l.unit_price_minor, tax_code: l.tax_code, line_total_minor: l.line_total_minor, received_quantity: l.received_quantity,
      outside_operation: l.outside ? { name: l.outside.operation_name, sent: l.outside.sent, returned_good: l.outside.returned_good, returned_rejected: l.outside.returned_rejected } : null,
      schedules: l.schedules.map((s) => ({ due_date: s.due_date, quantity: s.quantity, confirmed_date: s.confirmed_date, received_quantity: s.received_quantity })),
    })),
    shipping_notices: (await listAsns(db, ctx.tenantId, row.id)).items,
  };
}

export async function acknowledgeOrder(db, ctx, ref, body = {}, ip = null) {
  if (Array.isArray(body.confirmations) && body.confirmations.length > MAX_ROWS) throw bad(`At most ${MAX_ROWS} lines can be confirmed at once`);
  const row = await myOrder(db, ctx, ref);
  if ((await vendorState(db, ctx, row, new Map())) === "CANCELLED") throw conflict(`Purchase order ${row.number} was cancelled`);
  await acknowledge(db, ctx.tenantId, row.id, { confirmations: body.confirmations, note: body.note }, actorOf(ctx), ip);
  await logAction(db, ctx, "ACKNOWLEDGE", "purchase_order", row.number, { lines: Array.isArray(body.confirmations) ? body.confirmations.length : 0 }, ip);
  return getOrder(db, ctx, row.number);
}

export async function sendShippingNotice(db, ctx, ref, body = {}, ip = null) {
  if (Array.isArray(body.lines) && body.lines.length > MAX_ROWS) throw bad(`A shipping notice can have at most ${MAX_ROWS} lines`);
  const row = await myOrder(db, ctx, ref);
  if ((await vendorState(db, ctx, row, new Map())) === "CANCELLED") throw conflict(`Purchase order ${row.number} was cancelled`);
  const file = body.file ? await ownedReference(db, ctx, body.file) : "";
  await addAsn(db, ctx.tenantId, row.id, body, actorOf(ctx), ip);
  if (file) await runAsync(db, "UPDATE proc_asns SET file_reference = ? WHERE id = (SELECT MAX(id) FROM proc_asns WHERE order_id = ?)", [file, row.id]);
  await logAction(db, ctx, "SHIPPING_NOTICE", "purchase_order", row.number, { asn: body.asn_number || "" }, ip);
  return getOrder(db, ctx, row.number);
}

// ── Invoices and payments (read only) ─────────────────────────────────────────

const invoiceRow = (r) => ({
  entered_by_you: r.entered_via === "PORTAL",
  number: r.number, vendor_invoice_number: r.vendor_invoice_number, invoice_date: r.invoice_date, due_date: r.due_date || null, currency: r.currency, subtotal_minor: Number(r.subtotal_minor), tax_minor: Number(r.tax_minor), total_minor: Number(r.total_minor),
  status: r.status === "CANCELLED" ? "CANCELLED" : r.status === "PAID" ? "PAID" : r.hold ? "UNDER_REVIEW" : r.status === "HANDED_OFF" ? "APPROVED_FOR_PAYMENT" : "RECEIVED",
  paid_on: r.paid_on || null, payment_reference: r.status === "PAID" ? r.payment_reference || "" : "",
});

export async function listInvoices(db, ctx) {
  const rows = await queryAllAsync(db, "SELECT * FROM proc_invoices WHERE tenant_id = ? AND vendor_id = ? ORDER BY id DESC LIMIT 500", [ctx.tenantId, ctx.vendorId]);
  return { items: rows.map(invoiceRow) };
}

export async function getInvoice(db, ctx, ref) {
  const r = await queryOneAsync(db, "SELECT * FROM proc_invoices WHERE tenant_id = ? AND vendor_id = ? AND number = ?", [ctx.tenantId, ctx.vendorId, String(ref)]);
  if (!r) throw procurementNotFound("Invoice", ref);
  const lines = await queryAllAsync(db, "SELECT l.*, o.number AS order_number, ol.line_no AS order_line_no FROM proc_invoice_lines l JOIN proc_order_lines ol ON ol.id = l.order_line_id JOIN proc_orders o ON o.id = ol.order_id WHERE l.invoice_id = ? ORDER BY l.line_no", [r.id]);
  return { ...invoiceRow(r), lines: lines.map((l) => ({ line_no: Number(l.line_no), order: l.order_number, order_line: Number(l.order_line_no), quantity: Number(l.quantity), unit_price_minor: Number(l.unit_price_minor), line_total_minor: Number(l.line_total_minor) })) };
}


/** The vendor enters its own invoice against its sent orders. It is routed and matched exactly like one entered by staff; the buyer's TDS and the match result are not the vendor's to set. */
export async function enterInvoice(db, ctx, body = {}, ip = null) {
  if (!Array.isArray(body.lines) || !body.lines.length) throw bad("lines is required: [{ order, line, quantity }]");
  for (const [i, l] of body.lines.entries()) {
    const o = await queryOneAsync(db, "SELECT id, sent_at, workflow_id, status FROM proc_orders WHERE tenant_id = ? AND vendor_id = ? AND number = ?", [ctx.tenantId, ctx.vendorId, String(l.order ?? "").trim().toUpperCase()]);
    if (!o || !o.sent_at) throw bad(`Line ${i + 1}: ${l.order} is not one of your purchase orders`);
    if ((await vendorState(db, ctx, o, new Map())) === "CANCELLED") throw conflict(`Line ${i + 1}: ${l.order} was cancelled`);
  }
  const file = body.file ? await ownedReference(db, ctx, body.file) : "";
  const made = await captureInvoice(
    db, ctx.tenantId,
    { vendor: ctx.vendorCode, vendor_invoice_number: body.vendor_invoice_number, invoice_date: body.invoice_date, due_date: body.due_date, stated_total_minor: body.stated_total_minor, e_invoice_ref: body.e_invoice_ref, file_reference: file, currency: body.currency,
      lines: body.lines.map((l) => ({ order: l.order, line: l.line, quantity: l.quantity, unit_price_minor: l.unit_price_minor, tax_code: l.tax_code, description: l.description })) },
    actorOf(ctx), ip
  );
  await runAsync(db, "UPDATE proc_invoices SET entered_via = 'PORTAL', entered_by_vendor_user_id = ? WHERE id = ?", [ctx.user.id, made.id]);
  await logAction(db, ctx, "INVOICE", "invoice", made.number, { vendor_invoice_number: body.vendor_invoice_number }, ip);
  return getInvoice(db, ctx, made.number);
}

// ── Profile and documents: a request the buyer decides ────────────────────────

const requestOut = (r) => ({ id: Number(r.id), kind: r.kind, status: r.status, payload: json(r.payload_json, {}), requested_at: r.requested_at, decided_at: r.decided_at || null, decision_note: r.decision_note || "", apply_error: r.apply_error || "" });

export async function myProfile(db, ctx) {
  const p = await vendorProfile(db, ctx.tenantId, ctx.vendorCode);
  const docs = await queryAllAsync(db, "SELECT kind, title, number, issued_on, expires_on, note FROM proc_vendor_documents WHERE tenant_id = ? AND vendor_id = ? ORDER BY expires_on NULLS LAST, id", [ctx.tenantId, ctx.vendorId]);
  const pending = await queryAllAsync(db, "SELECT * FROM proc_vendor_change_requests WHERE tenant_id = ? AND vendor_id = ? ORDER BY id DESC LIMIT 50", [ctx.tenantId, ctx.vendorId]);
  return { code: p.code, name: p.name, ...Object.fromEntries(PROFILE_FIELDS.map((f) => [f, p[f]])), documents: docs.map((d) => ({ kind: d.kind, title: d.title, number: d.number, issued_on: d.issued_on || null, expires_on: d.expires_on || null, note: d.note })), requests: pending.map(requestOut) };
}

async function raiseRequest(db, ctx, kind, payload, ip) {
  const made = await runAsync(db, "INSERT INTO proc_vendor_change_requests (tenant_id, vendor_id, kind, payload_json, requested_by_vendor_user_id) VALUES (?, ?, ?, ?, ?)", [ctx.tenantId, ctx.vendorId, kind, JSON.stringify(payload), ctx.user.id]);
  await logAction(db, ctx, `REQUEST_${kind}`, "vendor", ctx.vendorCode, payload, ip);
  await publishProcurementEvent(db, { eventType: "ProcPortalRequest", objectType: "mes_vendor", objectId: ctx.vendorId, tenantId: ctx.tenantId, payload: { vendor: ctx.vendorCode, kind, request_id: Number(made.lastInsertId), by: ctx.user.display_name } }, null);
  return requestOut(await queryOneAsync(db, "SELECT * FROM proc_vendor_change_requests WHERE id = ?", [Number(made.lastInsertId)]));
}

export async function requestProfileChange(db, ctx, body = {}, ip = null) {
  const payload = {};
  for (const f of PROFILE_FIELDS) if (body[f] !== undefined) payload[f] = String(body[f]).slice(0, MAX_FIELD + 1);
  for (const [f, text] of Object.entries(payload)) if (text.length > MAX_FIELD) throw bad(`${f} is too long (${MAX_FIELD} characters at most)`);
  if (!Object.keys(payload).length) throw bad(`Give at least one of ${PROFILE_FIELDS.join(", ")}`);
  if (payload.email && !EMAIL.test(payload.email)) throw bad("email must be an email address");
  if (await queryOneAsync(db, "SELECT id FROM proc_vendor_change_requests WHERE tenant_id = ? AND vendor_id = ? AND kind = 'PROFILE' AND status = 'PENDING'", [ctx.tenantId, ctx.vendorId])) throw conflict("A change to your profile is already waiting for the buyer; withdraw it first to send another");
  return raiseRequest(db, ctx, "PROFILE", payload, ip);
}

export async function requestDocument(db, ctx, body = {}, ip = null) {
  const payload = {};
  for (const f of ["kind", "title", "number", "issued_on", "expires_on", "file_reference", "note"]) if (body[f] !== undefined) payload[f] = String(body[f]).slice(0, MAX_FIELD + 1);
  for (const [f, text] of Object.entries(payload)) if (text.length > MAX_FIELD) throw bad(`${f} is too long (${MAX_FIELD} characters at most)`);
  if (Number((await queryOneAsync(db, "SELECT COUNT(*) AS c FROM proc_vendor_change_requests WHERE tenant_id = ? AND vendor_id = ? AND kind = 'DOCUMENT' AND status = 'PENDING'", [ctx.tenantId, ctx.vendorId])).c) >= MAX_PENDING_DOCUMENTS) throw conflict(`${MAX_PENDING_DOCUMENTS} documents are already waiting for the buyer; wait for them to be decided first`);
  if (!String(payload.kind || "").trim()) throw bad("kind is required, for example ISO 9001 certificate");
  if (body.file) payload.file_reference = await ownedReference(db, ctx, body.file);
  return raiseRequest(db, ctx, "DOCUMENT", payload, ip);
}

/** The vendor's own list prices and the catalogue requests still waiting for the buyer. */
export async function myCatalogue(db, ctx) {
  const pending = await queryAllAsync(db, "SELECT * FROM proc_vendor_change_requests WHERE tenant_id = ? AND vendor_id = ? AND kind = 'CATALOGUE' ORDER BY id DESC LIMIT 100", [ctx.tenantId, ctx.vendorId]);
  return { ...(await listCatalogue(db, ctx.tenantId, { vendor: ctx.vendorCode })), requests: pending.map(requestOut) };
}

/** Asks to set or remove list prices: one request per entry (up to 50 at a time), each checked now so the vendor learns of a mistake at once. */
export async function requestCatalogue(db, ctx, body = {}, ip = null) {
  const entries = Array.isArray(body.entries) ? body.entries : [body];
  if (!entries.length || entries.length > 50) throw bad("Send between 1 and 50 entries at a time");
  const waiting = Number((await queryOneAsync(db, "SELECT COUNT(*) AS c FROM proc_vendor_change_requests WHERE tenant_id = ? AND vendor_id = ? AND kind = 'CATALOGUE' AND status = 'PENDING'", [ctx.tenantId, ctx.vendorId])).c);
  if (waiting + entries.length > MAX_PENDING_CATALOGUE) throw conflict(`At most ${MAX_PENDING_CATALOGUE} catalogue changes can wait for the buyer; ${waiting} already do`);
  const checked = [];
  for (const [n, entry] of entries.entries()) {
    try {
      const e = await checkEntry(db, ctx.tenantId, entry);
      if (e.action === "REMOVE" && !(await queryOneAsync(db, "SELECT id FROM proc_vendor_catalogue WHERE tenant_id = ? AND vendor_id = ? AND item_id = ?", [ctx.tenantId, ctx.vendorId, e.item.id]))) throw bad(`You have no list price for ${e.item.item_number}`);
      const keep = ["action", "item", "unit_price", "currency", "uom", "vendor_part_number", "min_order_quantity", "lead_time_days", "valid_from", "valid_to"];
      checked.push(Object.fromEntries(keep.filter((k) => entry[k] !== undefined && entry[k] !== null && entry[k] !== "").map((k) => [k, k === "unit_price" || k === "min_order_quantity" || k === "lead_time_days" ? Number(entry[k]) : String(entry[k]).slice(0, 200)])));
    } catch (error) {
      throw bad(entries.length > 1 ? `Entry ${n + 1}: ${error.message}` : error.message);
    }
  }
  const made = [];
  for (const payload of checked) made.push(await raiseRequest(db, ctx, "CATALOGUE", payload, ip));
  return { items: made };
}

export async function withdrawRequest(db, ctx, id) {
  const r = await queryOneAsync(db, "SELECT * FROM proc_vendor_change_requests WHERE id = ? AND tenant_id = ? AND vendor_id = ?", [Number(id), ctx.tenantId, ctx.vendorId]);
  if (!r) throw procurementNotFound("Request", id);
  if (r.status !== "PENDING") throw conflict(`The request is already ${r.status.toLowerCase()}`);
  await runAsync(db, "UPDATE proc_vendor_change_requests SET status = 'WITHDRAWN', decided_at = ? WHERE id = ?", [nowIso(), r.id]);
  return requestOut({ ...r, status: "WITHDRAWN" });
}

/** The buyer's side: pending requests, and the decision. Approving applies the change through the normal profile or document service (which validates it). */
export async function listChangeRequests(db, tenantId, { status = "PENDING" } = {}) {
  const rows = await queryAllAsync(db, "SELECT r.*, vd.code AS vendor_code, vd.name AS vendor_name, u.display_name AS by_name FROM proc_vendor_change_requests r JOIN mes_vendors vd ON vd.id = r.vendor_id LEFT JOIN proc_vendor_users u ON u.id = r.requested_by_vendor_user_id WHERE r.tenant_id = ? AND (? = 'ALL' OR r.status = ?) ORDER BY r.id DESC LIMIT 500", [Number(tenantId), String(status).toUpperCase(), String(status).toUpperCase()]);
  return { items: rows.map((r) => ({ ...requestOut(r), vendor: r.vendor_code, vendor_name: r.vendor_name, requested_by: r.by_name || "" })) };
}

export async function decideChangeRequest(db, tenantId, id, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const r = await queryOneAsync(db, "SELECT r.*, vd.code AS vendor_code FROM proc_vendor_change_requests r JOIN mes_vendors vd ON vd.id = r.vendor_id WHERE r.id = ? AND r.tenant_id = ?", [Number(id), tenant]);
  if (!r) throw procurementNotFound("Request", id);
  if (r.status !== "PENDING") throw conflict(`The request is already ${r.status.toLowerCase()}`);
  const decision = String(body.decision ?? "").toLowerCase();
  if (!["approve", "reject"].includes(decision)) throw bad("decision must be approve or reject");
  const note = v.text(body.note, { max: 1000, label: "note", fail: bad });
  if (decision === "reject" && !note) throw bad("Give the reason for rejecting, so the vendor knows what to change");
  const payload = json(r.payload_json, {});
  if (decision === "approve") {
    // A change that does not pass the vendor rules (a malformed GSTIN, say) stays pending with the reason, so the buyer can reject it or correct it with the vendor.
    try {
      if (r.kind === "PROFILE") await updateVendorProfile(db, tenant, r.vendor_code, payload, actor, ip);
      else if (r.kind === "CATALOGUE") await applyEntry(db, tenant, r.vendor_code, payload, actor, ip);
      else await addDocument(db, tenant, r.vendor_code, payload, actor, ip);
    } catch (error) {
      await runAsync(db, "UPDATE proc_vendor_change_requests SET apply_error = ? WHERE id = ?", [String(error.message || error).slice(0, 500), r.id]);
      throw bad(`The change cannot be applied: ${error.message}`);
    }
  }
  await runAsync(db, "UPDATE proc_vendor_change_requests SET status = ?, decided_by_user_id = ?, decided_at = ?, decision_note = ?, apply_error = '' WHERE id = ?", [decision === "approve" ? "APPROVED" : "REJECTED", actor?.id ?? null, nowIso(), note, r.id]);
  await writeAuditAsync(db, { actor, action: `procurement.portal.request.${decision}`, resourceType: "mes_vendor", resourceId: r.vendor_id, ip, details: { code: r.vendor_code, kind: r.kind, request_id: r.id } });
  return (await listChangeRequests(db, tenant, { status: "ALL" })).items.find((x) => x.id === Number(id));
}

/** What a vendor did in the portal, newest first (the buyer's view). */
export async function portalLog(db, tenantId, vendorRef, { limit = 100 } = {}) {
  const vendor = await vendorRow(db, tenantId, vendorRef);
  const rows = await queryAllAsync(db, "SELECT l.*, u.display_name FROM proc_portal_log l LEFT JOIN proc_vendor_users u ON u.id = l.vendor_user_id WHERE l.tenant_id = ? AND l.vendor_id = ? ORDER BY l.id DESC LIMIT ?", [Number(tenantId), vendor.id, Math.min(500, Math.max(1, Number(limit) || 100))]);
  return { items: rows.map((l) => ({ at: l.created_at, user: l.display_name || "", action: l.action, record_kind: l.record_kind, record_ref: l.record_ref, details: json(l.details_json, {}) })) };
}
