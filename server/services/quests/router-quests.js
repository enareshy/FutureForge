// REST router for the quest log (D15). Mounted at /api/quests and /api/v1/quests. Any signed-in person reads their own quests: each source inside is read
// with that person's own permissions, so nothing appears that they may not read. The only write is "Not now" (the person's own snooze).
import * as quests from "./index.ts";
import { isPlace } from "../game/places.ts";
import { HttpError } from "../../validation.js";

export function createQuestsRouter({ express, db, authAsync, wrap }) {
  const router = express.Router();
  const tenantOf = (req) => {
    if (!req.tenantId) throw new HttpError(409, "Select a customer to see your quests");
    return Number(req.tenantId);
  };
  router.get("/", authAsync, wrap(async (req, res) => {
    const place = req.query.place ? String(req.query.place) : undefined;
    if (place && !isPlace(place)) throw new HttpError(400, "That is not a place");
    res.json(await quests.questsFor(db, tenantOf(req), req.actor, { place }));
  }));
  router.post("/snooze", authAsync, wrap(async (req, res) => {
    res.status(201).json(await quests.snoozeQuest(db, tenantOf(req), req.actor, req.body?.key, { until: req.body?.until }));
  }));
  return router;
}
