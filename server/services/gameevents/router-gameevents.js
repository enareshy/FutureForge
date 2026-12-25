// REST router for event quests (D18). Mounted at /api/game/events and /api/v1/game/events (/api/events is the platform's domain event registry).
// Reading an event needs the plan previews' read permission (the moves are previews); playing it forward starts simulations (the previews' create
// permission, as for any simulation); Go commits through the plan previews, which allow only the planning head, and sends the move to them otherwise.
import * as events from "./index.ts";
import { askQuality } from "../gamedock/index.ts";
import { HttpError } from "../../validation.js";

const PREVIEWS = "iam.advanced-planning.previews";

export function createGameEventsRouter({ express, db, authAsync, canAsync, wrap, clientIp = (req) => req.ip }) {
  const router = express.Router();
  const tenantOf = (req) => {
    if (!req.tenantId) throw new HttpError(409, "Select a customer to see this event");
    return Number(req.tenantId);
  };
  router.get("/:id", authAsync, canAsync(PREVIEWS, "read"), wrap(async (req, res) => res.json(await events.eventFor(db, tenantOf(req), req.actor, req.params.id))));
  router.post("/:id/play", authAsync, canAsync(PREVIEWS, "create"), wrap(async (req, res) => res.status(202).json(await events.playForward(db, tenantOf(req), req.actor, req.params.id))));
  router.post("/:id/go", authAsync, canAsync(PREVIEWS, "read"), wrap(async (req, res) => res.json(await events.goMove(db, tenantOf(req), req.actor, req.params.id, req.body || {}, clientIp(req)))));
  return router;
}

// The dock challenge's "Not sure: ask Iris" (D20), mounted at /api/game/dock: anyone who may read the lot's inspection.
export function createGameDockRouter({ express, db, authAsync, canAsync, wrap }) {
  const router = express.Router();
  router.post("/ask-quality", authAsync, canAsync("iam.procurement.inspection", "read"), wrap(async (req, res) => {
    if (!req.tenantId) throw new HttpError(409, "Select a customer first");
    res.json(await askQuality(db, Number(req.tenantId), req.actor, req.body || {}));
  }));
  return router;
}
