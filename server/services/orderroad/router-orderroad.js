// REST router for the order road (D19). Mounted at /api/orders and /api/v1/orders. Reading needs the customer orders' read permission; each stop's
// records are shown only to people who may read that module (the others see the stop's state without record numbers). Read-only, cached 30 seconds per
// person and order; the browser refreshes on live events.
import { orderList, roadOf } from "./index.ts";
import { HttpError } from "../../validation.js";

const CACHE_MS = 30000;
const cache = new Map();

export function createOrderRoadRouter({ express, db, authAsync, wrap }) {
  const router = express.Router();
  const tenantOf = (req) => {
    if (!req.tenantId) throw new HttpError(409, "Select a customer to see its orders");
    return Number(req.tenantId);
  };
  router.get("/", authAsync, wrap(async (req, res) => res.json(await orderList(db, tenantOf(req), req.actor, { q: String(req.query.q ?? "") }))));
  router.get("/:ref/road", authAsync, wrap(async (req, res) => {
    const tenant = tenantOf(req);
    const key = `${tenant}:${req.actor.id}:${req.params.ref}`;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS && req.query.fresh !== "1") return res.json(hit.body);
    const body = await roadOf(db, tenant, req.actor, req.params.ref);
    cache.set(key, { at: Date.now(), body });
    if (cache.size > 2000) cache.delete(cache.keys().next().value);
    res.json(body);
  }));
  return router;
}
