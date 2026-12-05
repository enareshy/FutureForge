// Mail to vendors, through the platform's delivery layer (delivery_requests, channel "email"): invitations and password-reset links, a purchase order sent,
// an order reminder, a request for quotation issued. It is off until the customer gives the portal address and switches vendor mail on (portal settings).
// Mail is best-effort: a failure to queue never stops the order or the invitation, and the buyer can see every message and its delivery state in the mail log.
// The delivery layer's email transports queue the message and report it; actually reaching a mail server is that layer's provider setup (see the runbook).
import { queryAllAsync, queryOneAsync, runAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { submitRequestAsync } from "../delivery/requests.js";
import { invalidProcurement } from "../mes-core/errors.js";

const bad = (message) => invalidProcurement(message);

export async function getPortalSettings(db, tenantId) {
  const r = await queryOneAsync(db, "SELECT * FROM proc_portal_settings WHERE tenant_id = ?", [Number(tenantId)]);
  return { portal_base_url: r?.portal_base_url || "", vendor_mail: r?.vendor_mail === true, require_two_factor: r?.require_two_factor === true };
}

export async function updatePortalSettings(db, tenantId, body = {}) {
  const tenant = Number(tenantId);
  const cur = await getPortalSettings(db, tenant);
  let url = body.portal_base_url === undefined ? cur.portal_base_url : String(body.portal_base_url).trim().replace(/\/+$/, "");
  if (url && !/^https?:\/\/[^\s/]+(:\d+)?(\/[^\s]*)?$/i.test(url)) throw bad("portal_base_url must be a web address such as https://portal.example.com");
  const flag = (x, fallback) => (x === undefined ? fallback : x === true || x === "true");
  const mail = flag(body.vendor_mail, cur.vendor_mail);
  const two = flag(body.require_two_factor, cur.require_two_factor);
  if (mail && !url) throw bad("Give the portal address before switching vendor mail on: the messages contain links to it");
  await runAsync(
    db,
    "INSERT INTO proc_portal_settings (tenant_id, portal_base_url, vendor_mail, require_two_factor, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (tenant_id) DO UPDATE SET portal_base_url = EXCLUDED.portal_base_url, vendor_mail = EXCLUDED.vendor_mail, require_two_factor = EXCLUDED.require_two_factor, updated_at = EXCLUDED.updated_at",
    [tenant, url, mail, two, nowIso()]
  );
  return getPortalSettings(db, tenant);
}

async function queue(db, tenantId, { to, subject, body, kind, objectType = "", objectId = "", key }) {
  const made = await submitRequestAsync(db, {
    tenant_id: Number(tenantId), source_module: "procurement", channel: "email", recipient_address: to, subject, body, object_type: objectType, object_id: String(objectId), correlation_id: kind,
    idempotency_key: key ? `proc-mail:${key}` : undefined,
  });
  return made;
}

/** Who hears from the buyer at a vendor: the vendor's active portal users and the address on its profile, without duplicates. */
export async function vendorAddresses(db, tenantId, vendorId) {
  const users = await queryAllAsync(db, "SELECT email FROM proc_vendor_users WHERE tenant_id = ? AND vendor_id = ? AND status = 'ACTIVE'", [Number(tenantId), Number(vendorId)]);
  const profile = await queryOneAsync(db, "SELECT email FROM mes_vendors WHERE id = ?", [Number(vendorId)]);
  return [...new Set([...users.map((u) => u.email), profile?.email].filter((e) => e && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)).map((e) => String(e).toLowerCase()))];
}

/** A message to a vendor's people about a record. Returns how many were queued; never throws. */
export async function mailVendor(db, tenantId, vendorId, { kind, subject, lines, objectType, objectId, key }) {
  try {
    const s = await getPortalSettings(db, tenantId);
    if (!s.vendor_mail || !s.portal_base_url) return 0;
    const to = await vendorAddresses(db, tenantId, vendorId);
    const body = `${lines.join("\n")}\n\nOpen the supplier portal: ${s.portal_base_url}/portal`;
    for (const address of to) await queue(db, tenantId, { to: address, subject, body, kind, objectType, objectId, key: key ? `${key}:${address}` : undefined });
    return to.length;
  } catch {
    return 0;
  }
}

/** An invitation or a reset link to one person. Needs the portal address; the link is never sent without it. Returns { sent, reason }. */
export async function mailLink(db, tenantId, { to, name, vendorName, token, purpose }) {
  try {
    const s = await getPortalSettings(db, tenantId);
    if (!s.portal_base_url) return { sent: false, reason: "The portal address is not set (Supplier portal, settings)" };
    if (!s.vendor_mail) return { sent: false, reason: "Vendor mail is switched off (Supplier portal, settings)" };
    const link = `${s.portal_base_url}/portal/accept?token=${token}`;
    const reset = purpose === "PASSWORD_RESET";
    await queue(db, tenantId, {
      to, kind: reset ? "portal-reset" : "portal-invite", objectType: "mes_vendor", objectId: "", key: `link:${token.slice(0, 12)}`,
      subject: reset ? `Reset your supplier portal password (${vendorName})` : `You are invited to the supplier portal of ${vendorName}`,
      body: `Hello ${name},\n\n${reset ? "A new password was requested for your supplier portal account." : `You have been invited to the supplier portal for ${vendorName}.`}\nOpen this link to set your password. It works once and expires in 7 days:\n\n${link}\n\nIf you did not expect this message, ignore it.`,
    });
    return { sent: true, reason: "" };
  } catch (error) {
    return { sent: false, reason: `The message could not be queued: ${error.message}` };
  }
}

export async function mailLog(db, tenantId, { limit = 100 } = {}) {
  const rows = await queryAllAsync(
    db,
    "SELECT id, recipient_address, subject, status, attempt, correlation_id, object_type, object_id, queued_at FROM delivery_requests WHERE tenant_id = ? AND source_module = 'procurement' AND channel = 'email' ORDER BY id DESC LIMIT ?",
    [Number(tenantId), Math.min(500, Math.max(1, Number(limit) || 100))]
  );
  return { items: rows.map((r) => ({ id: Number(r.id), to: r.recipient_address, subject: r.subject, status: r.status, attempts: Number(r.attempt), kind: r.correlation_id, record: r.object_id || "", queued_at: r.queued_at })) };
}
