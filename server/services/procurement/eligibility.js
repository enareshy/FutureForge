// Why a qualified vendor still cannot be used: a document the vendor needs for its qualification has expired, or the approved vendor list
// blocks the vendor for an item of the event. Qualification itself (status QUALIFIED) is checked by the callers.
import { queryAllAsync } from "../../db-async.js";

const today = () => new Date().toISOString().slice(0, 10);

/** Reasons (strings) a vendor must not be used now; empty means nothing holds it. `eventId` adds the approved-list check for the event's items. */
export async function vendorHolds(db, tenantId, vendorId, { eventId = null, itemIds = [], on = today() } = {}) {
  const holds = [];
  const docs = await queryAllAsync(
    db,
    "SELECT kind, title, expires_on FROM proc_vendor_documents WHERE tenant_id = ? AND vendor_id = ? AND required_for_qualification = true AND expires_on IS NOT NULL AND expires_on <> '' AND expires_on < ? ORDER BY expires_on",
    [Number(tenantId), Number(vendorId), on]
  );
  for (const d of docs) holds.push(`${d.title || d.kind} expired on ${d.expires_on}`);
  if (eventId != null) {
    const blocked = await queryAllAsync(
      db,
      `SELECT i.item_number FROM proc_vendor_items a
         JOIN mes_sourcing_lines l ON l.item_id = a.item_id AND l.event_id = ?
         JOIN pdm_items i ON i.id = a.item_id
        WHERE a.tenant_id = ? AND a.vendor_id = ? AND a.status = 'BLOCKED'`,
      [Number(eventId), Number(tenantId), Number(vendorId)]
    );
    for (const b of blocked) holds.push(`blocked on the approved vendor list for ${b.item_number}`);
  }
  if (itemIds.length) {
    const marks = itemIds.map(() => "?").join(",");
    const blocked = await queryAllAsync(
      db,
      `SELECT i.item_number FROM proc_vendor_items a JOIN pdm_items i ON i.id = a.item_id WHERE a.tenant_id = ? AND a.vendor_id = ? AND a.status = 'BLOCKED' AND a.item_id IN (${marks})`,
      [Number(tenantId), Number(vendorId), ...itemIds.map(Number)]
    );
    for (const b of blocked) holds.push(`blocked on the approved vendor list for ${b.item_number}`);
  }
  return holds;
}

/** The first day a required document expires, i.e. the moment the vendor's qualification lapses (null when none is dated). */
export async function lapseDate(db, tenantId, vendorId) {
  const rows = await queryAllAsync(
    db,
    "SELECT MIN(expires_on) AS d FROM proc_vendor_documents WHERE tenant_id = ? AND vendor_id = ? AND required_for_qualification = true AND expires_on IS NOT NULL AND expires_on <> ''",
    [Number(tenantId), Number(vendorId)]
  );
  return rows[0]?.d || null;
}
