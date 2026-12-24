// The dock challenge's "Not sure: ask Iris" (D20): the lot stays held for inspection (nothing is decided) and the Quality lab gets a quest: a direct
// message, through the notification service, to the people in the quality personas, with the receiver's note and a link to the lot at the dock. The
// inspection itself is read through procurement (its read check), so only someone who may see the lot can ask about it.
import { queryAllAsync } from "../../db-async.js";
import { HttpError } from "../../validation.js";
import { getInspection } from "../procurement/inspection.js";
import { deliverDirectAsync } from "../notifications/delivery.js";
import { placeSettings } from "../game/places.ts";

type Db = any;

export async function askQuality(db: Db, tenantId: number, actor: any, body: { inspection_id?: unknown; note?: unknown } = {}) {
  const tenant = Number(tenantId);
  const id = Number(body.inspection_id);
  if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, "Name the lot's inspection");
  const note = String(body.note ?? "").trim().slice(0, 500);
  if (note.length < 3) throw new HttpError(422, "Say in a few words what is not sure");
  const x: any = await getInspection(db, tenant, id);
  if (x.status !== "PENDING") throw new HttpError(409, "This lot is already decided");
  const people = await queryAllAsync(db, "SELECT DISTINCT u.id, u.username, u.display_name, u.email, u.organization_id, u.tenant_id FROM personas p JOIN group_members gm ON gm.group_id = p.group_id JOIN users u ON u.id = gm.user_id WHERE p.tenant_id = ? AND p.home_key = 'quality' AND u.id <> ?", [tenant, Number(actor.id)]);
  if (!people.length) throw new HttpError(409, "Nobody is in a quality persona yet to ask");
  const helper = (await placeSettings(db, tenant)).quality.helper_name;
  const who = actor.display_name || actor.username || "Receiving";
  let sent = 0;
  for (const user of people) {
    const made = await deliverDirectAsync(db, {
      user, tenantId: tenant, priority: "high",
      subject: `${helper}: a second look at lot ${x.lot_number} (${x.item}, ${x.order})`,
      body: `${who} is not sure about lot ${x.lot_number} of ${x.item} on ${x.order}: "${note}". It stays held for inspection until someone decides it.`,
      objectType: "quality_inspection", objectId: String(x.id), objectName: `Lot ${x.lot_number}`, deepLink: `/procurement/dock?show=inspect`,
    }).catch(() => null);
    if (made) sent += 1;
  }
  return { inspection_id: x.id, lot_number: x.lot_number, held: true, asked: sent };
}
