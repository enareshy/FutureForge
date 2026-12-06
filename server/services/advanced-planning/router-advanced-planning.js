// Advanced Planning API. Mounted by app.js behind the standard chain: authentication, usage metering, the customer's module
// licence and the installation entitlement. Inside the router, use the scoped guard so department users reach their own
// records, and follow the record recipe in docs/ACCESS_MANAGEMENT.md for every record type you add.
import { createScopedGuard } from "../access-control/guard.js";
import { ADVANCED_PLANNING_RESOURCES as R, SOURCE_MODULE } from "./constants.js";

export function createAdvancedPlanningRouter({ express, db, authAsync, wrap }) {
  const router = express.Router();
  const scoped = createScopedGuard(db);

  router.get(
    "/health",
    authAsync,
    scoped(R.overview, undefined, "read"),
    wrap(async (_req, res) => res.json({ status: "ok", source_module: SOURCE_MODULE }))
  );

  return router;
}
