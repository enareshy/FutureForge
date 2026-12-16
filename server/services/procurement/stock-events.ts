// "Received goods are on the shelf": emitted when a lot becomes usable stock, either at once (no inspection applies) or when its inspection accepts it.
// A rejected lot never gets here. The event names the personas that care (stores, planning, the shop floor, the dock) so they are told live.
import { MES_CORE_RESOURCES } from "../mes-core/constants.js";
import { ADVANCED_PLANNING_RESOURCES } from "../advanced-planning/constants.js";
import { personaIdsWithAny } from "../personas/audience.ts";
import { ORDER_OBJECT, PROCUREMENT_RESOURCES } from "./constants.js";
import { publishProcurementEvent } from "./events.js";

type Db = any;

export async function announceStockReceived(
  db: Db,
  tenant: number,
  r: { orderId: number; organizationId?: number | null; order: string; vendor: string; item: string; lot: string; quantity: number; location?: string | null; how: "received" | "accepted" | "accepted_with_deviation" },
  actor: any = null
) {
  let persona_ids: number[] = [];
  try {
    persona_ids = await personaIdsWithAny(db, tenant, [MES_CORE_RESOURCES.inventory, MES_CORE_RESOURCES.execution, ADVANCED_PLANNING_RESOURCES.previews, PROCUREMENT_RESOURCES.receipts]);
  } catch {
    /* the announcement never stops the receipt */
  }
  return publishProcurementEvent(db, {
    eventType: "ProcStockReceived", objectType: ORDER_OBJECT, objectId: r.orderId, tenantId: tenant, organizationId: r.organizationId ?? null,
    payload: { event: "stock.received", number: r.order, vendor: r.vendor, item: r.item, lot_number: r.lot, quantity: r.quantity, location: r.location ?? null, how: r.how, persona_ids },
  }, actor);
}
