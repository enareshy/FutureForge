// REST router for places (D16). Mounted at /api/places and /api/v1/places. Any signed-in person reads the places of their own customer; each place's
// numbers are read with that person's own permissions (a department they may not read comes back restricted, with no numbers).
import * as places from "./index.ts";
import { missionsFor } from "../missions/index.ts";
import { helperSettings, helperPatch, HELPER_PALETTE } from "../game/places.ts";
import { putValuesAsync } from "../config.js";
import { HttpError } from "../../validation.js";
import { homeSceneLayout } from "../mes-core/layouts.ts";

export function createPlacesRouter({ express, db, authAsync, canAsync, wrap, clientIp = (req) => req.ip }) {
  const router = express.Router();
  const tenantOf = (req) => {
    if (!req.tenantId) throw new HttpError(409, "Select a customer to see your factory");
    return Number(req.tenantId);
  };
  router.get("/", authAsync, wrap(async (req, res) => {
    const tenant = tenantOf(req);
    const out = await places.placesFor(db, tenant, req.actor, { site: req.query.site });
    // points today come from the missions service (one source of truth for points)
    const m = await missionsFor(db, tenant, req.actor).catch(() => null);
    res.json({ ...out, view: await places.homeView(db, tenant), points_today: m?.enabled ? m.points_today : null });
  }));
  // the drawing of the home site for the 3D home, for everyone who sees the home (the factory screens keep their own layout permission)
  router.get("/scene", authAsync, wrap(async (req, res) => {
    const tenant = tenantOf(req);
    const site = await places.homeSite(db, tenant, req.query.site);
    res.json({ layout: site?.published ? await homeSceneLayout(db, tenant, site.id) : null, plan: null });
  }));
  // D17: the helpers of the ten places and how they are shown; any signed-in person (the names are not secret)
  router.get("/helpers", authAsync, wrap(async (req, res) => res.json({ ...(await helperSettings(db, tenantOf(req))), palette: HELPER_PALETTE })));
  // rename helpers and pick colours: the customer's administrator of personas, and only when the customer allows renaming
  router.put("/helpers", authAsync, canAsync("iam.personas", "update"), wrap(async (req, res) => {
    const tenant = tenantOf(req);
    const current = await helperSettings(db, tenant);
    let values;
    try { values = helperPatch(req.body, current.renaming); } catch (e) { throw new HttpError(e.status ?? 422, e.message); }
    await putValuesAsync(db, { scope: "tenant", scopeId: tenant, values }, req.actor, clientIp(req));
    res.json({ ...(await helperSettings(db, tenant)), palette: HELPER_PALETTE });
  }));
  return router;
}
